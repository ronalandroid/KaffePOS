import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import express from 'express';

const queryMock = vi.fn();

vi.mock('../../core', async () => {
  const actual = await vi.importActual<typeof import('../../core')>('../../core');
  return {
    ...actual,
    withTransaction: vi.fn(async (callback: (client: unknown) => unknown) => callback({ query: queryMock, release: vi.fn() })),
    requirePermission: vi.fn(() => (_req: unknown, _res: unknown, next: () => void) => next()),
    assertStoreOwned: vi.fn(),
  };
});

import financeRouter from '../finance';
import { errorHandler } from '../../core/errorHandler';

const storeId = randomUUID();
const expenseId = randomUUID();
let server: Server;
let baseUrl = '';

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { authUser: unknown }).authUser = { id: randomUUID(), role: 'owner' };
    next();
  });
  app.use(financeRouter);
  app.use(errorHandler);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

beforeEach(() => queryMock.mockReset());

const expensePayload = {
  id: expenseId,
  store_id: storeId,
  date: '2026-12-11T03:00:00.000Z',
  description: 'Beli es batu',
  amount: 15000,
  category: 'Operasional',
  source: 'cashier',
};

function postExpense(body: Record<string, unknown>) {
  return fetch(`${baseUrl}/api/expenses`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('replayed expense insert', () => {
  it('answers a replay of an already stored expense with the stored row', async () => {
    const stored = { ...expensePayload, date: new Date(expensePayload.date), amount: '15000', cashier: null };
    queryMock
      .mockResolvedValueOnce({ rows: [] }) // on conflict (id) do nothing
      .mockResolvedValueOnce({ rows: [stored] }); // lookup of the stored row

    const response = await postExpense(expensePayload);

    expect(response.status).toBe(200);
    expect((await response.json()).id).toBe(expenseId);
    expect(queryMock.mock.calls[0][0]).toContain('on conflict (id) do nothing');
  });

  it('answers 409 when the stored row with that id holds different data', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ ...expensePayload, amount: '99000' }] });

    const response = await postExpense(expensePayload);

    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe('CONFLICT');
  });

  it('answers 409 when the id belongs to another store, without returning that row', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ ...expensePayload, store_id: randomUUID() }] });

    const response = await postExpense(expensePayload);
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(JSON.stringify(body)).not.toContain('Beli es batu');
  });

  it('still answers 201 for a new expense', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ ...expensePayload }] });

    const response = await postExpense(expensePayload);

    expect(response.status).toBe(201);
  });
});

describe('unique violations the route does not resolve', () => {
  it('become 409, not 500', async () => {
    queryMock.mockRejectedValueOnce(Object.assign(new Error('duplicate key value violates unique constraint'), {
      code: '23505',
      constraint: 'cash_flow_pkey',
    }));

    const response = await fetch(`${baseUrl}/api/cash-flow`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: randomUUID(), store_id: storeId, type: 'out', amount: 5000 }),
    });

    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe('CONFLICT');
  });
});
