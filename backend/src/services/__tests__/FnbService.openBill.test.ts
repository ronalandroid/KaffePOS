import { beforeEach, describe, expect, it, vi } from 'vitest';

const client = { query: vi.fn(), release: vi.fn() };

vi.mock('../../core', async () => {
  const actual = await vi.importActual<typeof import('../../core')>('../../core');
  return {
    ...actual,
    withTransaction: vi.fn(async (callback: (c: typeof client) => unknown) => callback(client)),
  };
});

import { FnbService } from '../FnbService';

const MY_STORE = '11111111-1111-4111-8111-111111111111';
const OTHER_STORE_BILL = '44444444-4444-4444-8444-444444444444';
const USER = '22222222-2222-4222-8222-222222222222';

const payload = {
  id: OTHER_STORE_BILL,
  store_id: MY_STORE,
  table_number: '5',
  order_type: 'dine_in',
  pax: 2,
  items: [],
  subtotal: 10000,
  discount: 0,
  tax: 0,
  service_charge: 0,
  total: 10000,
};

describe('FnbService.upsertOpenBill', () => {
  beforeEach(() => {
    client.query.mockReset();
  });

  it('only updates an existing bill that belongs to the same store', async () => {
    client.query
      .mockResolvedValueOnce({ rows: [{ id: MY_STORE }] }) // assertStoreOwned
      .mockResolvedValueOnce({ rows: [] }); // guarded upsert skipped: id belongs to another store

    await expect(FnbService.upsertOpenBill(payload, USER)).rejects.toMatchObject({ status: 409 });

    const upsertSql = String(client.query.mock.calls[1][0]);
    expect(upsertSql).toMatch(/on conflict \(id\) do update set[\s\S]*where public\.open_bills\.store_id = excluded\.store_id/);
  });

  it('returns the saved bill for the caller store', async () => {
    client.query
      .mockResolvedValueOnce({ rows: [{ id: MY_STORE }] })
      .mockResolvedValueOnce({ rows: [{ ...payload, id: 'bill-1', status: 'open', items: [] }] });

    const bill = await FnbService.upsertOpenBill({ ...payload, id: undefined }, USER);
    expect(bill.store_id).toBe(MY_STORE);
  });
});
