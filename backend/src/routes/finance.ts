/**
 * Finance routes — expenses, cash flow, cash register.
 * Extracted from monolith index.ts — exact same behavior.
 */
import { Router } from 'express';
import { z } from 'zod';
import {
  withTransaction,
  ApiError,
  requirePermission,
  assertStoreOwned,
  pickDefined,
  buildUpdateClause,
  buildPaginationMeta,
  parsePaginationQuery,
  expenseColumns,
  cashFlowColumns,
  cashRegisterColumns,
} from '../core';
import { hasPermission } from '../lib/accessControl';
import { resolveReplayedInsert } from '../lib/idempotentInsert';

const router = Router();
const storeIdSchema = z.string().uuid();

// Full ISO timestamps are stored as-is. A bare 'YYYY-MM-DD' (older POS builds sent
// this for opening cash, and those writes may still sit in offline queues) is pinned
// to noon WIB so it lands on the same calendar day in both UTC and WIB views.
export const financeDateSchema = z.union([
  z.string().datetime({ offset: true }),
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/).transform((day) => `${day}T12:00:00+07:00`),
]);

const expenseWriteSchema = z.object({
  id: z.string().uuid().optional(),
  store_id: z.string().uuid(),
  date: financeDateSchema.optional(),
  description: z.string().trim().min(1),
  amount: z.number().positive(),
  category: z.string().trim().min(1).default('Operasional'),
  cashier: z.string().trim().optional().nullable(),
  source: z.enum(['cashier', 'inventory']).default('cashier'),
});
const cashFlowWriteSchema = z.object({
  id: z.string().uuid().optional(),
  store_id: z.string().uuid(),
  date: financeDateSchema.optional(),
  type: z.enum(['in', 'out']),
  amount: z.number().positive(),
  description: z.string().trim().optional().nullable(),
  cashier: z.string().trim().optional().nullable(),
});
const cashRegisterWriteSchema = z.object({
  id: z.string().uuid().optional(),
  store_id: z.string().uuid(),
  date: financeDateSchema.optional(),
  amount: z.number().nonnegative(),
  note: z.string().trim().optional().nullable(),
  opened_by: z.string().trim().min(1),
});
const cashRegisterUpdateSchema = cashRegisterWriteSchema
  .pick({ date: true, amount: true, note: true, opened_by: true })
  .partial();

router.get('/api/expenses', async (req, res, next) => {
  try {
    const storeId = storeIdSchema.parse(req.query.storeId);
    const pagination = parsePaginationQuery(req.query, { defaultLimit: 500, maxLimit: 1000 });
    const result = await withTransaction(async (client) => {
      await assertStoreOwned(client, storeId, req.authUser!.id);
      return client.query(
        `
          select ${expenseColumns}
          from public.expenses
          where store_id = $1
          order by date desc, created_at desc
          limit $2 offset $3
        `,
        [storeId, pagination.limit, pagination.offset],
      );
    });

    res.json({ items: result.rows, pagination: buildPaginationMeta({ ...pagination, returned: result.rows.length }) });
  } catch (error) {
    next(error);
  }
});

// Cashiers record drawer expenses during their shift. Purchase expenses that come
// from inventory restocks still need inventory rights.
router.post('/api/expenses', requirePermission('can_use_pos'), async (req, res, next) => {
  try {
    const payload = expenseWriteSchema.parse(req.body);
    if (payload.source === 'inventory' && !hasPermission(req.authUser!.role, 'can_manage_inventory')) {
      throw new ApiError(403, 'Akses tidak diizinkan untuk role akun ini.');
    }
    const { row, replayed } = await withTransaction(async (client) => {
      await assertStoreOwned(client, payload.store_id, req.authUser!.id);
      const inserted = await client.query(
        `
          insert into public.expenses (
            id, store_id, date, description, amount, category, cashier, source
          ) values (
            coalesce($1, gen_random_uuid()),
            $2, coalesce($3::timestamptz, now()), $4, $5, $6, $7, $8
          )
          on conflict (id) do nothing
          returning ${expenseColumns}
        `,
        [
          payload.id ?? null,
          payload.store_id,
          payload.date ?? null,
          payload.description,
          Math.round(payload.amount),
          payload.category,
          payload.cashier ?? null,
          payload.source,
        ],
      );
      if (inserted.rows[0]) return { row: inserted.rows[0], replayed: false };
      // An offline replay whose first attempt was stored: same data is a success.
      const existing = await resolveReplayedInsert(client, {
        table: 'expenses',
        columns: expenseColumns,
        id: payload.id,
        storeId: payload.store_id,
        expected: {
          date: payload.date,
          description: payload.description,
          amount: Math.round(payload.amount),
          category: payload.category,
          source: payload.source,
        },
      });
      return { row: existing, replayed: true };
    });

    res.status(replayed ? 200 : 201).json(row);
  } catch (error) {
    next(error);
  }
});

router.delete('/api/expenses/:id', requirePermission('can_view_reports'), async (req, res, next) => {
  try {
    const expenseId = storeIdSchema.parse(req.params.id);
    await withTransaction(async (client) => {
      const result = await client.query(
        `
          delete from public.expenses e
          using public.stores s
          where e.store_id = s.id
            and e.id = $1
            and s.owner_id = $2
          returning e.id
        `,
        [expenseId, req.authUser!.id],
      );
      if (!result.rows[0]) {
        throw new ApiError(404, 'Pengeluaran tidak ditemukan.');
      }
    });

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
});

router.get('/api/cash-flow', async (req, res, next) => {
  try {
    const storeId = storeIdSchema.parse(req.query.storeId);
    const pagination = parsePaginationQuery(req.query, { defaultLimit: 500, maxLimit: 1000 });
    const result = await withTransaction(async (client) => {
      await assertStoreOwned(client, storeId, req.authUser!.id);
      return client.query(
        `
          select ${cashFlowColumns}
          from public.cash_flow
          where store_id = $1
          order by date desc, created_at desc
          limit $2 offset $3
        `,
        [storeId, pagination.limit, pagination.offset],
      );
    });

    res.json({ items: result.rows, pagination: buildPaginationMeta({ ...pagination, returned: result.rows.length }) });
  } catch (error) {
    next(error);
  }
});

// Kas masuk/keluar laci is a normal cashier duty, so any POS user may record it.
router.post('/api/cash-flow', requirePermission('can_use_pos'), async (req, res, next) => {
  try {
    const payload = cashFlowWriteSchema.parse(req.body);
    const { row, replayed } = await withTransaction(async (client) => {
      await assertStoreOwned(client, payload.store_id, req.authUser!.id);
      const inserted = await client.query(
        `
          insert into public.cash_flow (
            id, store_id, date, type, amount, description, cashier
          ) values (
            coalesce($1, gen_random_uuid()),
            $2, coalesce($3::timestamptz, now()), $4, $5, $6, $7
          )
          on conflict (id) do nothing
          returning ${cashFlowColumns}
        `,
        [
          payload.id ?? null,
          payload.store_id,
          payload.date ?? null,
          payload.type,
          Math.round(payload.amount),
          payload.description ?? null,
          payload.cashier ?? null,
        ],
      );
      if (inserted.rows[0]) return { row: inserted.rows[0], replayed: false };
      const existing = await resolveReplayedInsert(client, {
        table: 'cash_flow',
        columns: cashFlowColumns,
        id: payload.id,
        storeId: payload.store_id,
        expected: {
          date: payload.date,
          type: payload.type,
          amount: Math.round(payload.amount),
        },
      });
      return { row: existing, replayed: true };
    });

    res.status(replayed ? 200 : 201).json(row);
  } catch (error) {
    next(error);
  }
});

router.get('/api/cash-register', async (req, res, next) => {
  try {
    const storeId = storeIdSchema.parse(req.query.storeId);
    const pagination = parsePaginationQuery(req.query, { defaultLimit: 500, maxLimit: 1000 });
    const result = await withTransaction(async (client) => {
      await assertStoreOwned(client, storeId, req.authUser!.id);
      return client.query(
        `
          select ${cashRegisterColumns}
          from public.cash_register
          where store_id = $1
          order by date desc, created_at desc
          limit $2 offset $3
        `,
        [storeId, pagination.limit, pagination.offset],
      );
    });

    res.json({ items: result.rows, pagination: buildPaginationMeta({ ...pagination, returned: result.rows.length }) });
  } catch (error) {
    next(error);
  }
});

router.post('/api/cash-register', async (req, res, next) => {
  try {
    const payload = cashRegisterWriteSchema.parse(req.body);
    const { row, replayed } = await withTransaction(async (client) => {
      await assertStoreOwned(client, payload.store_id, req.authUser!.id);
      const inserted = await client.query(
        `
          insert into public.cash_register (
            id, store_id, date, amount, note, opened_by
          ) values (
            coalesce($1, gen_random_uuid()),
            $2, coalesce($3::timestamptz, now()), $4, $5, $6
          )
          on conflict (id) do nothing
          returning ${cashRegisterColumns}
        `,
        [
          payload.id ?? null,
          payload.store_id,
          payload.date ?? null,
          Math.round(payload.amount),
          payload.note ?? null,
          payload.opened_by,
        ],
      );
      if (inserted.rows[0]) return { row: inserted.rows[0], replayed: false };
      // The amount is left out: today's opening cash may have been corrected since.
      const existing = await resolveReplayedInsert(client, {
        table: 'cash_register',
        columns: cashRegisterColumns,
        id: payload.id,
        storeId: payload.store_id,
        expected: {
          date: payload.date,
          opened_by: payload.opened_by,
        },
      });
      return { row: existing, replayed: true };
    });

    res.status(replayed ? 200 : 201).json(row);
  } catch (error) {
    next(error);
  }
});

router.patch('/api/cash-register/:id', async (req, res, next) => {
  try {
    const registerId = storeIdSchema.parse(req.params.id);
    const parsed = cashRegisterUpdateSchema.parse(
      pickDefined(req.body as Record<string, unknown>, ['amount', 'note', 'opened_by', 'date']),
    );
    const isOwner = hasPermission(req.authUser!.role, 'can_view_reports');
    // Cashiers may correct today's opening cash, but not move an entry to another day.
    const payload = pickDefined(parsed, isOwner ? ['amount', 'note', 'opened_by', 'date'] : ['amount', 'note', 'opened_by']);
    if (typeof payload.amount === 'number') payload.amount = Math.round(payload.amount);
    const { clause, values } = buildUpdateClause(payload);

    const result = await withTransaction(async (client) => {
      const existing = await client.query(
        `
          select
            cr.id,
            cr.store_id,
            (cr.date at time zone 'Asia/Jakarta')::date = (now() at time zone 'Asia/Jakarta')::date as is_today
          from public.cash_register cr
          where cr.id = $1
          limit 1
        `,
        [registerId],
      );
      const row = existing.rows[0];
      if (!row) {
        throw new ApiError(404, 'Register kasir tidak ditemukan.');
      }
      // Same access rule as creating an entry: the owner, or a cashier actively assigned to the store.
      await assertStoreOwned(client, row.store_id, req.authUser!.id);
      if (!isOwner && !row.is_today) {
        throw new ApiError(403, 'Kasir hanya bisa mengubah modal awal hari ini. Minta pemilik toko untuk mengubah hari lain.');
      }

      return client.query(
        `
          update public.cash_register
          set ${clause}
          where id = $${values.length + 1}
          returning ${cashRegisterColumns}
        `,
        [...values, registerId],
      );
    });

    res.json(result.rows[0]);
  } catch (error) {
    next(error);
  }
});

export default router;
