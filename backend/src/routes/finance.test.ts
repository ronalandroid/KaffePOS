import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { z } from 'zod';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock('../core', async () => {
  const actual = await vi.importActual<typeof import('../core')>('../core');
  return {
    ...actual,
    withTransaction: vi.fn(async (callback: (client: typeof db) => unknown) => callback(db)),
    assertStoreOwned: vi.fn(async () => ({})),
  };
});

import { ApiError, assertStoreOwned } from '../core';
import { getPermissionsForRole, type UserRole } from '../lib/accessControl';
import financeRouter, { financeDateSchema } from './finance';

const storeId = randomUUID();
const userId = randomUUID();
let role: UserRole = 'cashier';
let server: Server;
let baseUrl = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.authUser = { id: userId, email: null, role, permissions: getPermissionsForRole(role) };
    next();
  });
  app.use(financeRouter);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (error instanceof z.ZodError) return res.status(400).json({ message: error.issues[0]?.message });
    if (error instanceof ApiError) return res.status(error.status).json({ message: error.message });
    return res.status(500).json({ message: String(error) });
  });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => {
  db.query.mockReset();
  vi.mocked(assertStoreOwned).mockClear();
  role = 'cashier';
});

function send(method: string, path: string, body: unknown) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('financeDateSchema', () => {
  it('keeps full ISO timestamps and pins a bare date to noon WIB', () => {
    expect(financeDateSchema.parse('2026-12-11T02:00:00.000Z')).toBe('2026-12-11T02:00:00.000Z');
    expect(financeDateSchema.parse('2026-12-11')).toBe('2026-12-11T12:00:00+07:00');
    expect(financeDateSchema.safeParse('besok').success).toBe(false);
  });
});

describe('POST /api/cash-register', () => {
  it('accepts the date-only value older POS builds queued for opening cash', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: 'cr1' }] });
    const res = await send('POST', '/api/cash-register', {
      store_id: storeId,
      date: '2026-12-11',
      amount: 500000,
      opened_by: 'Rina',
    });
    expect(res.status).toBe(201);
    expect(db.query.mock.calls[0][1][2]).toBe('2026-12-11T12:00:00+07:00');
  });
});

describe('cashier drawer entries', () => {
  it('lets a cashier record kas keluar for their store', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: 'cf1' }] });
    const res = await send('POST', '/api/cash-flow', { store_id: storeId, type: 'out', amount: 100000, description: 'Beli es' });
    expect(res.status).toBe(201);
    expect(assertStoreOwned).toHaveBeenCalledWith(db, storeId, userId);
  });

  it('lets a cashier record a drawer expense but not an inventory purchase', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: 'ex1' }] });
    const ok = await send('POST', '/api/expenses', { store_id: storeId, description: 'Es batu', amount: 20000 });
    expect(ok.status).toBe(201);

    const denied = await send('POST', '/api/expenses', {
      store_id: storeId,
      description: 'Beli susu',
      amount: 20000,
      source: 'inventory',
    });
    expect(denied.status).toBe(403);
  });
});

describe('PATCH /api/cash-register/:id', () => {
  const registerId = randomUUID();

  it("lets an assigned cashier fix today's opening cash, without moving its date", async () => {
    db.query
      .mockResolvedValueOnce({ rows: [{ id: registerId, store_id: storeId, is_today: true }] })
      .mockResolvedValueOnce({ rows: [{ id: registerId, amount: 450000 }] });

    const res = await send('PATCH', `/api/cash-register/${registerId}`, {
      amount: 450000.4,
      opened_by: 'Rina',
      date: '2026-12-01T00:00:00.000Z',
    });

    expect(res.status).toBe(200);
    expect(assertStoreOwned).toHaveBeenCalledWith(db, storeId, userId);
    const [updateSql, updateValues] = db.query.mock.calls[1];
    expect(updateSql).toContain('set amount = $1, opened_by = $2');
    expect(updateValues).toEqual([450000, 'Rina', registerId]);
  });

  it("refuses a cashier editing another day's opening cash", async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: registerId, store_id: storeId, is_today: false }] });
    const res = await send('PATCH', `/api/cash-register/${registerId}`, { amount: 1 });
    expect(res.status).toBe(403);
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it('returns 404 when the store is not accessible to the user', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ id: registerId, store_id: storeId, is_today: true }] });
    vi.mocked(assertStoreOwned).mockRejectedValueOnce(new ApiError(404, 'Toko tidak ditemukan atau tidak bisa diakses.'));
    const res = await send('PATCH', `/api/cash-register/${registerId}`, { amount: 1 });
    expect(res.status).toBe(404);
  });

  it('lets the owner change the date of any entry', async () => {
    role = 'owner_admin';
    db.query
      .mockResolvedValueOnce({ rows: [{ id: registerId, store_id: storeId, is_today: false }] })
      .mockResolvedValueOnce({ rows: [{ id: registerId }] });
    const res = await send('PATCH', `/api/cash-register/${registerId}`, { amount: 1, date: '2026-12-01' });
    expect(res.status).toBe(200);
    expect(db.query.mock.calls[1][1]).toEqual([1, '2026-12-01T12:00:00+07:00', registerId]);
  });
});
