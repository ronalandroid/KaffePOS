import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tx = vi.hoisted(() => ({ query: vi.fn() }));
const createPayment = vi.hoisted(() => vi.fn());
const checkTransactionStatus = vi.hoisted(() => vi.fn());
const txState = vi.hoisted(() => ({ open: 0, count: 0 }));

vi.mock('../core', async () => {
  const actual = await vi.importActual<typeof import('../core')>('../core');
  return {
    ...actual,
    pool: { query: vi.fn(async () => ({ rows: [] })) },
    paymentCreateRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
    requireOnlineSubscriptionPayment: vi.fn(() => ({ environment: 'sandbox', mode: 'mayar_sandbox', onlinePaymentAvailable: true })),
    buildSubscriptionQuoteForUser: vi.fn(async () => ({ total: 49000, planName: 'Kopi Susu', voucher: null })),
    withTransaction: vi.fn(async (callback: (client: typeof tx) => unknown) => {
      txState.open += 1;
      txState.count += 1;
      try {
        return await callback(tx);
      } finally {
        txState.open -= 1;
      }
    }),
    prepareSubscriptionCheckout: vi.fn(),
    ensureProfile: vi.fn(async () => ({ display_name: 'Owner', email: 'owner@kaffepos.test' })),
    syncProfileSubscriptionState: vi.fn(async () => null),
    getMayarWebhookUrl: vi.fn(() => 'https://api.example.test/webhooks/mayar'),
    activatePaidSubscription: vi.fn(async () => null),
  };
});

vi.mock('../payments/payment-provider.factory', () => ({
  getActivePaymentProviderName: () => 'mayar',
  createPaymentProvider: () => ({ createPayment, checkTransactionStatus }),
}));

import { activatePaidSubscription, pool, prepareSubscriptionCheckout } from '../core';
import { getPermissionsForRole } from '../lib/accessControl';
import paymentRouter from './payment';

let server: Server;
let baseUrl = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authUser = { id: '11111111-1111-4111-8111-111111111111', email: 'owner@kaffepos.test', role: 'owner_admin', permissions: getPermissionsForRole('owner_admin') };
    next();
  });
  app.use(paymentRouter);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = (error as { status?: number }).status ?? 500;
    res.status(status).json({ message: String((error as Error).message) });
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  tx.query.mockReset();
  tx.query.mockImplementation(async () => ({ rows: [] }));
  createPayment.mockReset();
  vi.mocked(prepareSubscriptionCheckout).mockReset();
  txState.open = 0;
  txState.count = 0;
});

function sqlCalls(fragment: string) {
  return tx.query.mock.calls.filter(([sql]) => String(sql).includes(fragment));
}

function start(paymentMethod: string) {
  return fetch(`${baseUrl}/api/payments/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ plan: 'kopi_susu', billingCycle: 'monthly', paymentMethod }),
  });
}

describe('POST /api/payments/start', () => {
  it('returns the open session for the same plan and cycle instead of creating a second payment', async () => {
    vi.mocked(prepareSubscriptionCheckout).mockResolvedValueOnce({
      id: 'existing', provider: 'mayar', merchant_order_id: 'MAYAR-KOPM-1', payment_url: 'https://mayar.test/pay/1', internal_status: 'pending',
    });

    const res = await start('bca_va');
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data).toMatchObject({ paymentId: 'existing', paymentUrl: 'https://mayar.test/pay/1' });
    expect(vi.mocked(prepareSubscriptionCheckout).mock.calls[0][1]).toMatchObject({ plan: 'kopi_susu', billingCycle: 'monthly', amount: 49000 });
    expect(createPayment).not.toHaveBeenCalled();
  });

  it('updates the stored method when the reused session was opened with another method', async () => {
    vi.mocked(prepareSubscriptionCheckout).mockResolvedValueOnce({
      id: 'existing', provider: 'mayar', merchant_order_id: 'MAYAR-KOPM-1', payment_url: 'https://mayar.test/pay/1', internal_status: 'pending', payment_method: 'qris', qr_string: 'QR-OLD',
    });
    tx.query.mockImplementation(async (sql: string, params: unknown[]) => (sql.includes('set\n        payment_method = $2')
      ? { rows: [{ id: params[0], provider: 'mayar', merchant_order_id: 'MAYAR-KOPM-1', payment_url: 'https://mayar.test/pay/1', internal_status: 'pending', payment_method: params[1], qr_string: null }] }
      : { rows: [] }));

    const res = await start('bca_va');

    expect(res.status).toBe(200);
    const [relabel] = sqlCalls('payment_method = $2');
    expect(relabel?.[1]).toEqual(['existing', 'bca_va', 'bca_va']);
    expect(String(relabel?.[0])).toContain('qr_string = null');
    expect(createPayment).not.toHaveBeenCalled();
  });

  it('refuses a second checkout while the first is still waiting for Mayar', async () => {
    vi.mocked(prepareSubscriptionCheckout).mockResolvedValueOnce({ id: 'busy', internal_status: 'creating', transaction_status: 'creating' });

    const res = await start('qris');
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.message).toContain('sedang dibuat');
    expect(createPayment).not.toHaveBeenCalled();
  });

  it('reserves the session, calls Mayar outside any transaction, then stores the link', async () => {
    vi.mocked(prepareSubscriptionCheckout).mockResolvedValueOnce(null);
    let openTransactionsDuringCall = -1;
    createPayment.mockImplementationOnce(async () => {
      openTransactionsDuringCall = txState.open;
      return { paymentUrl: 'https://mayar.test/pay/2', providerReference: 'ref-2', vaNumber: null, qrString: null, paymentMethod: 'qris', providerStatus: 'PENDING', raw: {} };
    });
    tx.query.mockImplementation(async (sql: string, params: unknown[]) => (sql.includes('then redirect_url else $2')
      ? { rows: [{ id: params[0], provider: 'mayar', merchant_order_id: 'MAYAR-KOPM-2', payment_url: params[1], internal_status: 'pending' }] }
      : { rows: [] }));

    const res = await start('qris');
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(openTransactionsDuringCall).toBe(0);
    expect(txState.count).toBe(2);
    const [reserve] = sqlCalls('insert into public.subscription_payment_sessions');
    expect(String(reserve?.[0])).toContain("'creating', 'creating'");
    const reservedId = (reserve?.[1] as unknown[])[0];
    const reservedOrderId = (reserve?.[1] as unknown[])[6];
    expect(createPayment.mock.calls[0][0]).toMatchObject({ merchantOrderId: reservedOrderId, amount: 49000 });
    const [store] = sqlCalls('then redirect_url else $2');
    expect((store?.[1] as unknown[]).slice(0, 2)).toEqual([reservedId, 'https://mayar.test/pay/2']);
    expect(body.data).toMatchObject({ paymentId: reservedId, paymentUrl: 'https://mayar.test/pay/2', status: 'pending' });
    expect(vi.mocked(prepareSubscriptionCheckout).mock.calls[0][1]).toMatchObject({ supersededBySessionId: reservedId });
  });

  it('answers 409 and keeps the link off the row when a newer checkout superseded it during the Mayar call', async () => {
    vi.mocked(prepareSubscriptionCheckout).mockResolvedValueOnce(null);
    createPayment.mockResolvedValueOnce({ paymentUrl: 'https://mayar.test/pay/old', providerReference: 'ref-old', vaNumber: null, qrString: null, paymentMethod: 'qris', providerStatus: 'PENDING', raw: {} });
    tx.query.mockImplementation(async (sql: string, params: unknown[]) => (sql.includes('then redirect_url else $2')
      ? { rows: [{ id: params[0], provider: 'mayar', merchant_order_id: 'MAYAR-KOPM-old', payment_url: null, internal_status: 'cancelled', transaction_status: 'superseded' }] }
      : { rows: [] }));

    const res = await start('qris');
    const body = await res.json();

    expect(res.status).toBe(409);
    expect(body.message).toContain('sudah diganti oleh permintaan yang lebih baru');
    expect(JSON.stringify(body)).not.toContain('https://mayar.test/pay/old');
    const [store] = sqlCalls('then redirect_url else $2');
    expect(String(store?.[0])).toContain("payment_url = case when internal_status in ('cancelled', 'failed', 'expired') then payment_url else $2 end");
    expect(String(store?.[0])).toContain("'providerPaymentUrl', $2::text");
  });

  it('releases the reservation when storing the link fails, so an immediate retry is not blocked', async () => {
    vi.mocked(prepareSubscriptionCheckout).mockResolvedValueOnce(null);
    createPayment.mockResolvedValueOnce({ paymentUrl: 'https://mayar.test/pay/3', providerReference: 'ref-3', providerTransactionId: 'trx-3', vaNumber: null, qrString: null, paymentMethod: 'qris', providerStatus: 'PENDING', raw: {} });
    tx.query.mockImplementation(async (sql: string) => {
      if (sql.includes('then redirect_url else $2')) throw new Error('connection reset');
      return { rows: [] };
    });

    const res = await start('qris');

    expect(res.status).toBe(500);
    const [reserve] = sqlCalls('insert into public.subscription_payment_sessions');
    const reservedId = (reserve?.[1] as unknown[])[0];
    const [failed] = sqlCalls("'storeFailedAt', now()");
    expect(String(failed?.[0])).toContain("internal_status = 'failed'");
    expect(String(failed?.[0])).toContain("transaction_status = 'create_failed'");
    expect(String(failed?.[0])).toContain("and internal_status = 'creating'");
    expect(failed?.[1]).toEqual([reservedId, 'ref-3', 'https://mayar.test/pay/3', 'trx-3']);
  });

  it('marks the reserved session failed when Mayar refuses, so the next attempt is not blocked', async () => {
    vi.mocked(prepareSubscriptionCheckout).mockResolvedValueOnce(null);
    const { ApiError } = await vi.importActual<typeof import('../core')>('../core');
    createPayment.mockRejectedValueOnce(new ApiError(503, 'Mayar create payment gagal (500).'));
    tx.query.mockImplementation(async () => ({ rows: [] }));

    const res = await start('qris');
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.message).toBe('Mayar create payment gagal (500).');
    const [reserve] = sqlCalls('insert into public.subscription_payment_sessions');
    const [failed] = sqlCalls("transaction_status = 'create_failed'");
    expect(failed?.[1]).toEqual([(reserve?.[1] as unknown[])[0]]);
    expect(String(failed?.[0])).toContain("and internal_status = 'creating'");
  });
});

describe('POST /api/payments/:paymentId/check', () => {
  const paymentId = '22222222-2222-4222-8222-222222222222';

  it('holds a paid superseded session for review when its checkout chain was already credited', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({
      rows: [{ id: paymentId, user_id: '11111111-1111-4111-8111-111111111111', provider: 'mayar', merchant_order_id: 'MAYAR-KOPM-old', amount: 49000, plan: 'kopi_susu', billing_cycle: 'monthly' }],
    } as never);
    checkTransactionStatus.mockResolvedValueOnce({
      merchantOrderId: 'MAYAR-KOPM-old', providerReference: 'ref-old', amount: 49000, rawStatus: 'paid', internalStatus: 'paid', paymentMethod: 'qris', paidAt: '2026-12-11T01:00:00.000Z', raw: {},
    });
    vi.mocked(activatePaidSubscription).mockClear();
    tx.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('with recursive chain')) return { rows: [{ id: 'sess-new', subscription_id: 'sub-1', internal_status: 'paid' }] };
      if (sql.includes("'manualReview', 'duplicate_checkout_payment'")) return { rows: [{ id: params[0] }] };
      return { rows: [] };
    });

    const res = await fetch(`${baseUrl}/api/payments/${paymentId}/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ status: 'paid', manualReview: true });
    expect(activatePaidSubscription).not.toHaveBeenCalled();
  });

  it('takes the activation lock and the chain row locks before locking the session row', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({
      rows: [{ id: paymentId, user_id: '11111111-1111-4111-8111-111111111111', provider: 'mayar', merchant_order_id: 'MAYAR-KOPM-a', amount: 49000, plan: 'kopi_susu', billing_cycle: 'monthly' }],
    } as never);
    checkTransactionStatus.mockResolvedValueOnce({
      merchantOrderId: 'MAYAR-KOPM-a', providerReference: 'ref-a', amount: 49000, rawStatus: 'paid', internalStatus: 'paid', paymentMethod: 'qris', paidAt: '2026-12-11T01:00:00.000Z', raw: {},
    });
    tx.query.mockReset();
    tx.query.mockImplementation(async (sql: string) => {
      if (sql.includes('with recursive chain')) return { rows: [{ id: paymentId, subscription_id: null, internal_status: 'pending' }] };
      return { rows: [] };
    });

    const res = await fetch(`${baseUrl}/api/payments/${paymentId}/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });

    expect(res.status).toBe(200);
    const sqls = tx.query.mock.calls.map(([sql]) => String(sql).replace(/\s+/g, ' '));
    const advisory = sqls.findIndex((sql) => sql.includes("'subscription-activation:'"));
    const chainLock = sqls.findIndex((sql) => sql.includes('order by id for update'));
    const rowLock = sqls.findIndex((sql) => sql.includes('where id = $1 for update'));
    expect(advisory).toBe(0);
    expect(chainLock).toBeGreaterThan(advisory);
    expect(rowLock).toBeGreaterThan(chainLock);
  });

  it('retries the settlement once when Postgres reports a deadlock instead of answering 500', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({
      rows: [{ id: paymentId, user_id: '11111111-1111-4111-8111-111111111111', provider: 'mayar', merchant_order_id: 'MAYAR-KOPM-a', amount: 49000, plan: 'kopi_susu', billing_cycle: 'monthly' }],
    } as never);
    checkTransactionStatus.mockResolvedValueOnce({
      merchantOrderId: 'MAYAR-KOPM-a', providerReference: 'ref-a', amount: 49000, rawStatus: 'paid', internalStatus: 'paid', paymentMethod: 'qris', paidAt: '2026-12-11T01:00:00.000Z', raw: {},
    });
    vi.mocked(activatePaidSubscription).mockClear();
    let deadlocks = 0;
    tx.query.mockReset();
    tx.query.mockImplementation(async (sql: string) => {
      if (sql.includes('where id = $1 for update') && deadlocks === 0) {
        deadlocks += 1;
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      }
      if (sql.includes('with recursive chain')) return { rows: [{ id: paymentId, subscription_id: null, internal_status: 'pending' }] };
      return { rows: [] };
    });

    const res = await fetch(`${baseUrl}/api/payments/${paymentId}/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });

    expect(res.status).toBe(200);
    expect(deadlocks).toBe(1);
    expect(activatePaidSubscription).toHaveBeenCalledTimes(1);
  });

  it('does not retry other database errors', async () => {
    vi.mocked(pool.query).mockResolvedValueOnce({
      rows: [{ id: paymentId, user_id: '11111111-1111-4111-8111-111111111111', provider: 'mayar', merchant_order_id: 'MAYAR-KOPM-a', amount: 49000, plan: 'kopi_susu', billing_cycle: 'monthly' }],
    } as never);
    checkTransactionStatus.mockResolvedValueOnce({
      merchantOrderId: 'MAYAR-KOPM-a', providerReference: 'ref-a', amount: 49000, rawStatus: 'paid', internalStatus: 'paid', paymentMethod: 'qris', paidAt: '2026-12-11T01:00:00.000Z', raw: {},
    });
    let attempts = 0;
    tx.query.mockReset();
    tx.query.mockImplementation(async (sql: string) => {
      if (sql.includes('where id = $1 for update')) {
        attempts += 1;
        throw Object.assign(new Error('boom'), { code: '23505' });
      }
      return { rows: [] };
    });

    const res = await fetch(`${baseUrl}/api/payments/${paymentId}/check`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });

    expect(res.status).toBe(500);
    expect(attempts).toBe(1);
  });
});
