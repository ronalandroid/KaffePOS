import { describe, expect, it } from 'vitest';
import { calculateRestock, stockRestockInputSchema } from './stockRestock';

describe('calculateRestock', () => {
  it('adds the purchase to the current server stock and weights the unit cost', () => {
    expect(calculateRestock({ stockBefore: 4, costBefore: 20000, qty: 5, totalCost: 110000 })).toEqual({
      stockAfter: 9,
      costPerUnit: (4 * 20000 + 110000) / 9,
    });
  });

  it('does not let negative stock from offline sales distort the new cost', () => {
    expect(calculateRestock({ stockBefore: -2, costBefore: 20000, qty: 5, totalCost: 125000 })).toEqual({
      stockAfter: 3,
      costPerUnit: 25000,
    });
  });
});

describe('stockRestockInputSchema', () => {
  it('rejects a zero or negative restock', () => {
    const base = { store_id: '6f1c2b8e-3f9a-4c1e-9d2b-7a8e5c4b3a21', total_cost: 0 };
    expect(stockRestockInputSchema.safeParse({ ...base, qty: 0 }).success).toBe(false);
    expect(stockRestockInputSchema.safeParse({ ...base, qty: -1 }).success).toBe(false);
    expect(stockRestockInputSchema.safeParse({ ...base, qty: 2 }).success).toBe(true);
  });
});
