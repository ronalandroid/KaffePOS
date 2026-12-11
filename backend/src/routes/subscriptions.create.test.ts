import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const runSubscriptionCheckout = vi.hoisted(() => vi.fn());

vi.mock('../core', async () => {
  const actual = await vi.importActual<typeof import('../core')>('../core');
  return {
    ...actual,
    pool: { query: vi.fn(async () => ({ rows: [] })) },
    paymentCreateRateLimiter: (_req: unknown, _res: unknown, next: () => void) => next(),
    requireOnlineSubscriptionPayment: vi.fn(() => ({ environment: 'sandbox', mode: 'mayar_sandbox', onlinePaymentAvailable: true })),
    buildSubscriptionQuoteForUser: vi.fn(async () => ({ total: 49000, planName: 'Kopi Susu', voucher: null })),
  };
});

vi.mock('../lib/subscriptionCheckoutFlow', () => ({ runSubscriptionCheckout }));
vi.mock('../payments/payment-provider.factory', () => ({ getActivePaymentProviderName: () => 'mayar' }));

import { getPermissionsForRole } from '../lib/accessControl';
import subscriptionsRouter from './subscriptions';

let server: Server;
let baseUrl = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authUser = { id: '11111111-1111-4111-8111-111111111111', email: 'owner@kaffepos.test', role: 'owner_admin', permissions: getPermissionsForRole('owner_admin') };
    next();
  });
  app.use(subscriptionsRouter);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status((error as { status?: number }).status ?? 500).json({ message: String((error as Error).message) });
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => runSubscriptionCheckout.mockReset());

function create() {
  return fetch(`${baseUrl}/api/subscriptions/payments/create`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ plan: 'kopi_susu', billingCycle: 'monthly', paymentMethod: 'bri_va' }),
  });
}

describe('POST /api/subscriptions/payments/create', () => {
  it('uses the shared checkout flow that calls Mayar outside the transaction', async () => {
    runSubscriptionCheckout.mockResolvedValueOnce({ reused: false, row: { id: 'new', amount: '49000', payment_url: 'https://mayar.test/pay/3' } });

    const res = await create();
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body).toMatchObject({ reused: false, payment: { id: 'new', amount: 49000 } });
    expect(runSubscriptionCheckout.mock.calls[0][0]).toMatchObject({
      plan: 'kopi_susu', billingCycle: 'monthly', paymentMethod: 'bri_va', amount: 49000, voucherCode: '', providerName: 'mayar',
    });
  });

  it('returns a reused session with 200', async () => {
    runSubscriptionCheckout.mockResolvedValueOnce({ reused: true, row: { id: 'old', amount: 49000, payment_method: 'bri_va' } });

    const res = await create();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body).toMatchObject({ reused: true, payment: { id: 'old', payment_method: 'bri_va' } });
  });
});
