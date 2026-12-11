import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../core', async () => {
  const actual = await vi.importActual<typeof import('../core')>('../core');
  return {
    ...actual,
    requireAdmin: (_req: unknown, _res: unknown, next: () => void) => next(),
    withTransaction: vi.fn(async (callback: (client: unknown) => unknown) => callback({})),
    activatePaidSubscription: vi.fn(async () => ({
      subscription: { id: 'sub-1', user_id: 'user-1', plan: 'kopi_susu', billing_cycle: 'monthly', status: 'active' },
      email: null,
      displayName: 'Owner',
      plan: 'kopi_susu',
      paymentAmount: 49000,
    })),
  };
});

import { activatePaidSubscription } from '../core';
import adminRouter from './admin';

let server: Server;
let baseUrl = '';
const userId = randomUUID();

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(adminRouter);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(500).json({ message: String(error) });
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  vi.mocked(activatePaidSubscription).mockClear();
});

function activate(body: Record<string, unknown>) {
  return fetch(`${baseUrl}/api/admin/subscriptions/activate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, plan: 'kopi_susu', billingCycle: 'monthly', paymentAmount: 49000, ...body }),
  });
}

describe('POST /api/admin/subscriptions/activate', () => {
  it('activates from now by default, so an admin correction does not add a period', async () => {
    const res = await activate({});
    expect(res.status).toBe(201);
    expect(vi.mocked(activatePaidSubscription).mock.calls[0][1]).toMatchObject({ userId, extendSamePlan: false });
  });

  it('extends from the current expiry only when the admin asks for it', async () => {
    const res = await activate({ extendFromCurrentExpiry: true, paymentNote: 'Perpanjangan dari panel admin' });
    expect(res.status).toBe(201);
    expect(vi.mocked(activatePaidSubscription).mock.calls[0][1]).toMatchObject({ extendSamePlan: true });
  });
});
