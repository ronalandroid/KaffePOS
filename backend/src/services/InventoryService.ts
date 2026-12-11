import {
  withTransaction,
  ApiError,
  assertStoreOwned,
  normalizeInventory,
  normalizeStockUnitConversion,
  pickDefined,
  buildUpdateClause,
  inventoryColumns,
  stockUnitConversionColumns,
  toNumber,
  type PoolClient,
} from '../core';
import { randomUUID } from 'node:crypto';
import { calculateRestock } from '../lib/stockRestock';
import { resolveReplayedInsert } from '../lib/idempotentInsert';

const STOCK_EPSILON = 1e-6;

// Manual stock changes reuse the 'opname' audit action (the only non-sale action the
// table allows); the reference prefix (EDIT:/RESTOCK:) tells them apart.
async function insertStockAudit(client: Pick<PoolClient, 'query'>, input: {
  storeId: string;
  reference: string;
  inventoryId: string;
  delta: number;
  stockBefore: number;
  stockAfter: number;
}) {
  await client.query(
    `
      insert into public.transaction_inventory_audit (
        store_id,
        transaction_id,
        inventory_id,
        action,
        qty_delta,
        stock_before,
        stock_after
      ) values ($1, $2, $3, 'opname', $4, $5, $6)
    `,
    [input.storeId, input.reference, input.inventoryId, input.delta, input.stockBefore, input.stockAfter],
  );
}

export class InventoryService {
  static async listInventory(storeId: string, userId: string) {
    const result = await withTransaction(async (client) => {
      await assertStoreOwned(client, storeId, userId);
      return client.query(
        `select ${inventoryColumns} from public.inventory where store_id = $1 order by name asc, created_at asc`,
        [storeId],
      );
    });
    return result.rows.map((row: Record<string, unknown>) => normalizeInventory(row));
  }

  static async createInventoryItem(payload: Record<string, any>, userId: string) {
    const result = await withTransaction(async (client) => {
      await assertStoreOwned(client, payload.store_id, userId);
      const inserted = await client.query(
        `
          insert into public.inventory (
            id, store_id, name, sku, stock, unit, base_unit, purchase_unit, conversion_ratio, min_stock, cost_per_unit, is_active
          ) values (
            coalesce($1, gen_random_uuid()),
            $2, $3, $4, $5, $6, coalesce($7, $6), coalesce($8, $6), coalesce($9, 1), $10, $11, coalesce($12, true)
          )
          on conflict (id) do nothing
          returning ${inventoryColumns}
        `,
        [
          payload.id ?? null,
          payload.store_id,
          payload.name,
          payload.sku ?? null,
          payload.stock,
          payload.unit,
          payload.base_unit ?? null,
          payload.purchase_unit ?? null,
          payload.conversion_ratio ?? null,
          payload.min_stock ?? 5,
          payload.cost_per_unit ?? 0,
          payload.is_active ?? true,
        ],
      );
      if (inserted.rows[0]) return inserted.rows[0];
      // Offline replay of a create that was already stored. Stock is not compared: sales
      // may have used it since.
      return resolveReplayedInsert(client, {
        table: 'inventory',
        columns: inventoryColumns,
        id: payload.id,
        storeId: payload.store_id,
        expected: { name: payload.name, unit: payload.unit },
      });
    });
    return normalizeInventory(result);
  }

  /**
   * Edits an inventory item. When the client sends `stock` together with
   * `expected_stock` (the value it loaded), the write only goes through if the server
   * still holds that value; otherwise sales recorded on other devices in between would be
   * overwritten. Stock changes are written to the inventory audit.
   */
  static async updateInventoryItem(itemId: string, body: Record<string, unknown>, userId: string) {
    const payload = pickDefined(body, [
      'name',
      'sku',
      'stock',
      'unit',
      'base_unit',
      'purchase_unit',
      'conversion_ratio',
      'min_stock',
      'cost_per_unit',
      'is_active',
    ]);
    const expectedStock = typeof body.expected_stock === 'number' && Number.isFinite(body.expected_stock)
      ? body.expected_stock
      : null;
    const { clause, values } = buildUpdateClause(payload);

    const result = await withTransaction(async (client) => {
      const existing = await client.query(
        `
          select i.id, i.store_id, i.stock
          from public.inventory i
          join public.stores s on s.id = i.store_id
          where i.id = $1 and s.owner_id = $2
          limit 1
          for update of i
        `,
        [itemId, userId],
      );
      const current = existing.rows[0];
      if (!current) throw new ApiError(404, 'Item inventory tidak ditemukan.');

      const stockBefore = toNumber(current.stock);
      const hasStockChange = payload.stock !== undefined && toNumber(payload.stock) !== stockBefore;
      if (hasStockChange && expectedStock !== null && Math.abs(stockBefore - expectedStock) > STOCK_EPSILON) {
        throw new ApiError(409, 'Stok bahan ini sudah berubah dari perangkat lain. Muat ulang halaman, lalu ubah stoknya lagi.');
      }

      const updated = await client.query(
        `
          update public.inventory
          set ${clause}, updated_at = now()
          where id = $${values.length + 1}
          returning ${inventoryColumns}
        `,
        [...values, itemId],
      );

      if (hasStockChange) {
        const stockAfter = toNumber(payload.stock);
        await insertStockAudit(client, {
          storeId: String(current.store_id),
          reference: `EDIT:${randomUUID()}`,
          inventoryId: itemId,
          delta: stockAfter - stockBefore,
          stockBefore,
          stockAfter,
        });
      }

      return updated;
    });
    return normalizeInventory(result.rows[0]);
  }

  /**
   * Adds purchased stock on top of what the server holds right now (not the device's
   * cached value), under a row lock, and recomputes the weighted cost per unit.
   * `restock_id` makes a retried request a no-op.
   */
  static async restockInventoryItem(
    itemId: string,
    input: { store_id: string; qty: number; total_cost: number; restock_id?: string | null },
    userId: string,
  ) {
    const result = await withTransaction(async (client) => {
      await assertStoreOwned(client, input.store_id, userId);
      const reference = input.restock_id ? `RESTOCK:${input.restock_id}` : `RESTOCK:${randomUUID()}`;

      const locked = await client.query(
        `
          select ${inventoryColumns}
          from public.inventory
          where id = $1 and store_id = $2
          for update
        `,
        [itemId, input.store_id],
      );
      const row = locked.rows[0];
      if (!row) throw new ApiError(404, 'Bahan baku tidak ditemukan. Muat ulang halaman lalu coba lagi.');

      if (input.restock_id) {
        const already = await client.query(
          `select id from public.transaction_inventory_audit where store_id = $1 and transaction_id = $2 limit 1`,
          [input.store_id, reference],
        );
        if (already.rows[0]) return row;
      }

      const stockBefore = toNumber(row.stock);
      const { stockAfter, costPerUnit } = calculateRestock({
        stockBefore,
        costBefore: toNumber(row.cost_per_unit),
        qty: input.qty,
        totalCost: input.total_cost,
      });

      const updated = await client.query(
        `
          update public.inventory
          set stock = $1, cost_per_unit = $2, updated_at = now()
          where id = $3 and store_id = $4
          returning ${inventoryColumns}
        `,
        [stockAfter, costPerUnit, itemId, input.store_id],
      );
      await insertStockAudit(client, {
        storeId: input.store_id,
        reference,
        inventoryId: itemId,
        delta: input.qty,
        stockBefore,
        stockAfter,
      });
      return updated.rows[0];
    });
    return normalizeInventory(result);
  }

  static async deleteInventoryItem(itemId: string, userId: string) {
    await withTransaction(async (client) => {
      const result = await client.query(
        `
          delete from public.inventory i
          using public.stores s
          where i.store_id = s.id
            and i.id = $1
            and s.owner_id = $2
          returning i.id
        `,
        [itemId, userId],
      );
      if (!result.rows[0]) throw new ApiError(404, 'Item inventory tidak ditemukan.');
    });
  }

  static async listUnitConversions(storeId: string, userId: string) {
    const result = await withTransaction(async (client) => {
      await assertStoreOwned(client, storeId, userId);
      return client.query(
        `
          select ${stockUnitConversionColumns}
          from public.inventory_unit_conversions
          where store_id = $1
          order by created_at asc
        `,
        [storeId],
      );
    });
    return result.rows.map((row: Record<string, unknown>) => normalizeStockUnitConversion(row));
  }

  static async createUnitConversion(payload: Record<string, any>, userId: string) {
    const result = await withTransaction(async (client) => {
      await assertStoreOwned(client, payload.store_id, userId);
      if (payload.ingredient_id) {
        const ingredient = await client.query(
          `select id from public.inventory where id = $1 and store_id = $2 limit 1`,
          [payload.ingredient_id, payload.store_id],
        );
        if (!ingredient.rows[0]) {
          throw new ApiError(404, 'Bahan baku untuk konversi tidak ditemukan.');
        }
      }

      const inserted = await client.query(
        `
          insert into public.inventory_unit_conversions (
            id, store_id, ingredient_id, from_unit, to_unit, ratio, is_active
          ) values (
            coalesce($1, gen_random_uuid()), $2, $3, $4, $5, $6, coalesce($7, true)
          )
          on conflict (id) do nothing
          returning ${stockUnitConversionColumns}
        `,
        [
          payload.id ?? null,
          payload.store_id,
          payload.ingredient_id ?? null,
          payload.from_unit,
          payload.to_unit,
          payload.ratio,
          payload.is_active ?? true,
        ],
      );
      if (inserted.rows[0]) return inserted.rows[0];
      return resolveReplayedInsert(client, {
        table: 'inventory_unit_conversions',
        columns: stockUnitConversionColumns,
        id: payload.id,
        storeId: payload.store_id,
        expected: {
          ingredient_id: payload.ingredient_id ?? null,
          from_unit: payload.from_unit,
          to_unit: payload.to_unit,
          ratio: payload.ratio,
        },
      });
    });
    return normalizeStockUnitConversion(result);
  }

  static async updateUnitConversion(conversionId: string, body: Record<string, unknown>, userId: string) {
    const payload = pickDefined(body, ['ingredient_id', 'from_unit', 'to_unit', 'ratio', 'is_active']);
    const { clause, values } = buildUpdateClause(payload);

    const result = await withTransaction(async (client) => {
      const existing = await client.query(
        `
          select c.id
          from public.inventory_unit_conversions c
          join public.stores s on s.id = c.store_id
          where c.id = $1 and s.owner_id = $2
          limit 1
        `,
        [conversionId, userId],
      );
      if (!existing.rows[0]) throw new ApiError(404, 'Konversi satuan tidak ditemukan.');

      return client.query(
        `
          update public.inventory_unit_conversions
          set ${clause}, updated_at = now()
          where id = $${values.length + 1}
          returning ${stockUnitConversionColumns}
        `,
        [...values, conversionId],
      );
    });
    return normalizeStockUnitConversion(result.rows[0]);
  }

  static async deleteUnitConversion(conversionId: string, userId: string) {
    await withTransaction(async (client) => {
      const result = await client.query(
        `
          delete from public.inventory_unit_conversions c
          using public.stores s
          where c.store_id = s.id
            and c.id = $1
            and s.owner_id = $2
          returning c.id
        `,
        [conversionId, userId],
      );
      if (!result.rows[0]) throw new ApiError(404, 'Konversi satuan tidak ditemukan.');
    });
  }

}
