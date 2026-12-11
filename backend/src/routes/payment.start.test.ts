import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const tx = vi.hoisted(() => ({ query: vi.fn() }));
const createPayment = vi.hoisted(() => vi.fn());

vi.mock('../core', async () => {
  const actual = await vi.importActual<typeof import('../core')>('../core');
  return {
    ...actual,
    pool: { query: vi.fn(async () => ({ rows: [] })) },
    paymentCreateRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
    requireOnlineSubscriptionPayment: vi.fn(() => ({ environment: 'sandbox', mode: 'mayar_sandbox', onlinePaymentAvailable: true })),
    buildSubscriptionQuoteForUser: vi.fn(async () => ({ total: 49000, planName: 'Kopi Susu', voucher: null })),
    withTransaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
    prepareSubscriptionCheckout: vi.fn(),
    ensureProfile: vi.fn(async () => ({ display_name: 'Owner', email: 'owner@kaffepos.test' })),
    syncProfileSubscriptionState: vi.fn(async () => null),
    getMayarWebhookUrl: vi.fn(() => 'https://api.example.test/webhooks/mayar'),
  };
});

vi.mock('../payments/payment-provider.factory', () => ({
  getActivePaymentProviderName: () => 'mayar',
  createPaymentProvider: () => ({ createPayment }),
}));

import { prepareSubscriptionCheckout } from '../core';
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
  createPayment.mockReset();
  vi.mocked(prepareSubscriptionCheckout).mockReset();
});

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

  it('creates the gateway payment and session in the same locked transaction when nothing is open', async () => {
    vi.mocked(prepareSubscriptionCheckout).mockResolvedValueOnce(null);
    createPayment.mockResolvedValueOnce({ paymentUrl: 'https://mayar.test/pay/2', providerReference: 'ref-2', paymentMethod: 'qris', providerStatus: 'PENDING', raw: {} });
    tx.query.mockImplementation(async (sql: string) => (sql.includes('insert into public.subscription_payment_sessions')
      ? { rows: [{ id: 'new', provider: 'mayar', merchant_order_id: 'MAYAR-KOPM-2', payment_url: 'https://mayar.test/pay/2', internal_status: 'pending' }] }
      : { rows: [] }));

    const res = await start('qris');
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.data).toMatchObject({ paymentId: 'new', paymentUrl: 'https://mayar.test/pay/2' });
    expect(createPayment).toHaveBeenCalledTimes(1);
    expect(tx.query.mock.calls.some(([sql]) => String(sql).includes('insert into public.subscription_payment_sessions'))).toBe(true);
  });
});
