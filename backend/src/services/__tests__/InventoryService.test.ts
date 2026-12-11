import { describe, it, expect, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('../../core', async () => {
  const actual = await vi.importActual('../../core');
  return {
    ...actual,
    withTransaction: vi.fn(),
    assertStoreOwned: vi.fn(),
    normalizeInventory: vi.fn((row) => row),
    inventoryColumns: '*',
  };
});

import { withTransaction, assertStoreOwned } from '../../core';
import { InventoryService } from '../InventoryService';

const storeId = randomUUID();
const userId = randomUUID();
const itemId = randomUUID();

function createClient(options: { stock: number; cost?: number; restockSeen?: boolean }) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = vi.fn(async (rawSql: string, params: unknown[] = []) => {
    const sql = rawSql.replace(/\s+/g, ' ').trim();
    calls.push({ sql, params });
    if (sql.includes('for update')) {
      return { rows: [{ id: itemId, store_id: storeId, name: 'Susu', stock: options.stock, cost_per_unit: options.cost ?? 20000 }] };
    }
    if (sql.startsWith('select id from public.transaction_inventory_audit')) {
      return { rows: options.restockSeen ? [{ id: 'audit-1' }] : [] };
    }
    if (sql.startsWith('update public.inventory')) {
      return { rows: [{ id: itemId, stock: params[0] }] };
    }
    return { rows: [] };
  });
  vi.mocked(withTransaction).mockImplementationOnce(async (callback) => callback({ query, release: vi.fn() } as any));
  return calls;
}

describe('InventoryService.restockInventoryItem', () => {
  beforeEach(() => vi.clearAllMocks());

  it('adds the purchase to the stock the server holds now, under a row lock', async () => {
    // The device cached 10 L, but other devices sold 6 L: the server holds 4 L.
    const calls = createClient({ stock: 4, cost: 20000 });

    await InventoryService.restockInventoryItem(itemId, { store_id: storeId, qty: 5, total_cost: 110000, restock_id: randomUUID() }, userId);

    expect(assertStoreOwned).toHaveBeenCalledWith(expect.anything(), storeId, userId);
    const lockIndex = calls.findIndex((call) => call.sql.includes('for update'));
    const update = calls.find((call) => call.sql.startsWith('update public.inventory'));
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(update?.params.slice(0, 2)).toEqual([9, (4 * 20000 + 110000) / 9]);
    const audit = calls.find((call) => call.sql.startsWith('insert into public.transaction_inventory_audit'));
    expect(String(audit?.params[1])).toMatch(/^RESTOCK:/);
    expect(audit?.params.slice(3)).toEqual([5, 4, 9]);
  });

  it('ignores a retried restock with the same restock_id', async () => {
    const calls = createClient({ stock: 9, restockSeen: true });

    await InventoryService.restockInventoryItem(itemId, { store_id: storeId, qty: 5, total_cost: 0, restock_id: randomUUID() }, userId);

    expect(calls.some((call) => call.sql.startsWith('update public.inventory'))).toBe(false);
  });
});

describe('InventoryService.updateInventoryItem', () => {
  beforeEach(() => vi.clearAllMocks());

  it('refuses a stock edit made from a stale value with 409', async () => {
    const calls = createClient({ stock: 4 });

    await expect(InventoryService.updateInventoryItem(itemId, { stock: 15, expected_stock: 10 }, userId))
      .rejects.toMatchObject({ status: 409 });
    expect(calls.some((call) => call.sql.startsWith('update public.inventory'))).toBe(false);
  });

  it('applies a stock edit made from the current value and writes an audit row', async () => {
    const calls = createClient({ stock: 4 });

    await InventoryService.updateInventoryItem(itemId, { stock: 6, expected_stock: 4 }, userId);

    const audit = calls.find((call) => call.sql.startsWith('insert into public.transaction_inventory_audit'));
    expect(String(audit?.params[1])).toMatch(/^EDIT:/);
    expect(audit?.params.slice(3)).toEqual([2, 4, 6]);
  });

  it('edits name and minimum stock without touching stock', async () => {
    const calls = createClient({ stock: 4 });

    await InventoryService.updateInventoryItem(itemId, { name: 'Susu Segar', min_stock: 3 }, userId);

    expect(calls.some((call) => call.sql.startsWith('insert into public.transaction_inventory_audit'))).toBe(false);
  });
});
