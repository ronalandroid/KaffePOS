import { z } from 'zod';

export const stockRestockInputSchema = z.object({
  store_id: z.string().uuid(),
  qty: z.number().positive('Jumlah restock harus lebih dari 0.'),
  total_cost: z.number().nonnegative('Total biaya tidak boleh negatif.').default(0),
  restock_id: z.string().uuid().optional().nullable(),
});

export type StockRestockInput = z.infer<typeof stockRestockInputSchema>;

/**
 * New stock and weighted cost per unit after buying `qty` units for `totalCost`.
 * Stock below zero (sales recorded offline past the last unit) carries no value, so it
 * does not drag the new cost down.
 */
export function calculateRestock(input: { stockBefore: number; costBefore: number; qty: number; totalCost: number }) {
  const stockAfter = input.stockBefore + input.qty;
  const valuedStock = Math.max(input.stockBefore, 0);
  const valuedUnits = valuedStock + input.qty;
  const costPerUnit = valuedUnits > 0
    ? (valuedStock * input.costBefore + input.totalCost) / valuedUnits
    : input.costBefore;
  return { stockAfter, costPerUnit };
}
