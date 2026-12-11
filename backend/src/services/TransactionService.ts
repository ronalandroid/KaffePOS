import {
  withTransaction,
  ApiError,
  assertStoreOwned,
  normalizeTransaction,
  toNumber,
  transactionColumns,
  inventoryColumns,
  kitchenOrderColumns,
  fetchKitchenOrder,
  insertKitchenEvent,
  createKitchenOrderFromTransaction,
  insertNotification,
  log,
  serializeError,
  type PoolClient,
  type KitchenRealtimeEvent,
} from '../core';
import {
  normalizeKitchenStatus,
  terminalKitchenStatuses,
} from '../lib/kitchenStatus';
import {
  convertRecipeQuantityToBase,
  type UnitConversionRecord,
} from '../lib/stockEngine';

import {
  PLAN_LIMIT_REACHED_CODE,
  buildTransactionLimitMessage,
  resolveMonthlyTransactionLimit,
} from '../lib/transactionLimit';
import { ApiErrorWithCode } from '../core/errorHandler';

import { checkChallengeCompletionForUser } from '../routes/challenges';
import { domainEventBus } from '../architecture/eventBus';

type StockShortfall = {
  inventoryId: string | null;
  name: string;
  reason: 'missing_ingredient' | 'insufficient_stock';
  required: number;
  stockBefore: number | null;
};

/**
 * Runs side work (open bill status, challenges, notifications) inside the checkout
 * transaction without letting its failure poison the sale. A failed statement aborts a
 * Postgres transaction, and a swallowed error would turn the final COMMIT into a silent
 * ROLLBACK, so each step runs behind its own savepoint.
 */
async function runBestEffort(
  client: PoolClient,
  savepoint: string,
  event: string,
  context: Record<string, unknown>,
  step: () => Promise<unknown>,
) {
  await client.query(`savepoint ${savepoint}`);
  try {
    await step();
    await client.query(`release savepoint ${savepoint}`);
  } catch (err) {
    await client.query(`rollback to savepoint ${savepoint}`);
    log('warn', event, { error: serializeError(err), ...context });
  }
}

async function enforceMonthlyTransactionLimit(client: PoolClient, storeId: string, saleDate: string) {
  const ownerResult = await client.query(
    `
      select s.owner_id, p.tier, p.is_pro, p.pro_plan, p.pro_expires_at, p.tier_expires_at
      from public.stores s
      left join public.profiles p on p.id = s.owner_id
      where s.id = $1
      limit 1
    `,
    [storeId],
  );
  const owner = ownerResult.rows[0];
  const limit = resolveMonthlyTransactionLimit(owner);
  if (limit === -1) return null;

  // Serialize free-plan checkouts of one store so two devices cannot both record sale 100.
  await client.query(`select pg_advisory_xact_lock(hashtextextended('transaction-limit:' || $1::text, 0))`, [storeId]);
  const usage = await client.query(
    `
      select count(*)::int as used
      from public.transactions
      where store_id = $1
        and coalesce(is_void, false) = false
        and date >= (date_trunc('month', $2::timestamptz at time zone 'Asia/Jakarta') at time zone 'Asia/Jakarta')
        and date < ((date_trunc('month', $2::timestamptz at time zone 'Asia/Jakarta') + interval '1 month') at time zone 'Asia/Jakarta')
    `,
    [storeId, saleDate],
  );
  const used = Number(usage.rows[0]?.used ?? 0);
  if (used < limit) return null;
  return { limit, used, ownerId: owner?.owner_id ? String(owner.owner_id) : null };
}

async function getStoreNotificationContext(client: PoolClient, storeId: string) {
  const result = await client.query(
    `select id, owner_id, store_name from public.stores where id = $1 limit 1`,
    [storeId],
  );
  const row = result.rows[0];
  return row
    ? { ownerId: String(row.owner_id), storeName: String(row.store_name || 'Outlet') }
    : null;
}

async function notificationExists(client: PoolClient, input: {
  userId: string;
  storeId: string;
  type: string;
  dedupeKey: string;
  hours?: number;
}) {
  const result = await client.query(
    `
      select id
      from public.notifications
      where user_id = $1
        and store_id = $2
        and type = $3
        and metadata->>'dedupeKey' = $4
        and created_at >= now() - ($5::text || ' hours')::interval
      limit 1
    `,
    [input.userId, input.storeId, input.type, input.dedupeKey, input.hours ?? 24],
  );
  return Boolean(result.rows[0]);
}

async function insertDedupedNotification(client: PoolClient, input: {
  userId: string;
  storeId: string;
  title: string;
  message: string;
  type: string;
  category: string;
  dedupeKey: string;
  metadata?: Record<string, unknown>;
  hours?: number;
}) {
  const exists = await notificationExists(client, {
    userId: input.userId,
    storeId: input.storeId,
    type: input.type,
    dedupeKey: input.dedupeKey,
    hours: input.hours,
  });
  if (exists) return;

  await insertNotification(
    client,
    input.userId,
    input.title,
    input.message,
    input.type,
    {
      category: input.category,
      dedupeKey: input.dedupeKey,
      ...(input.metadata ?? {}),
    },
    input.storeId,
  );
}

async function notifyAfterCheckout(client: PoolClient, input: {
  storeId: string;
  transactionId: string;
  cashierUserId: string;
  cashierName: string;
  total: number;
  date: string;
}) {
  const store = await getStoreNotificationContext(client, input.storeId);
  if (!store) return;

  const currency = new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  });

  const lowStock = await client.query(
    `
      select distinct i.id, i.name, i.stock, i.unit, i.min_stock
      from public.transaction_inventory_audit a
      join public.inventory i on i.id = a.inventory_id
      where a.store_id = $1
        and a.transaction_id = $2
        and a.action = 'sale'
        and i.is_active = true
        and i.stock <= i.min_stock
      order by i.name asc
      limit 5
    `,
    [input.storeId, input.transactionId],
  );

  for (const item of lowStock.rows) {
    await insertDedupedNotification(client, {
      userId: store.ownerId,
      storeId: input.storeId,
      title: 'Stok perlu restock',
      message: `${item.name} tersisa ${toNumber(item.stock)} ${item.unit || ''}, sudah di bawah batas minimum ${toNumber(item.min_stock)}.`,
      type: 'stock',
      category: 'stock',
      dedupeKey: `low-stock:${item.id}`,
      metadata: {
        inventoryId: item.id,
        stock: toNumber(item.stock),
        minStock: toNumber(item.min_stock),
        unit: item.unit ?? null,
      },
      hours: 12,
    });
  }

  const txDate = new Date(input.date);
  const dayKey = Number.isFinite(txDate.getTime())
    ? txDate.toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const hour = Number.isFinite(txDate.getTime()) ? txDate.getHours() : new Date().getHours();
  const daily = await client.query(
    `
      select count(*)::int as count, coalesce(sum(total), 0)::numeric as revenue
      from public.transactions
      where store_id = $1
        and is_void = false
        and date >= $2::date
        and date < ($2::date + interval '1 day')
    `,
    [input.storeId, dayKey],
  );
  const todayCount = Number(daily.rows[0]?.count ?? 0);
  const todayRevenue = toNumber(daily.rows[0]?.revenue);

  if (hour >= 20 && todayCount > 0) {
    await insertDedupedNotification(client, {
      userId: store.ownerId,
      storeId: input.storeId,
      title: 'Ringkasan penjualan hari ini',
      message: `${store.storeName}: ${todayCount} transaksi dengan omzet ${currency.format(todayRevenue)}.`,
      type: 'business_alert',
      category: 'business_alert',
      dedupeKey: `daily-summary:${dayKey}`,
      metadata: { date: dayKey, transactions: todayCount, revenue: todayRevenue },
      hours: 36,
    });
  }

  if ([10, 25, 50, 100].includes(todayCount)) {
    await insertDedupedNotification(client, {
      userId: store.ownerId,
      storeId: input.storeId,
      title: 'Kopi Score milestone tercapai',
      message: `${store.storeName} mencapai ${todayCount} transaksi hari ini. Momentum operasional sedang bagus.`,
      type: 'gamification',
      category: 'gamification',
      dedupeKey: `kopi-score:transactions:${dayKey}:${todayCount}`,
      metadata: { date: dayKey, transactions: todayCount },
      hours: 48,
    });
  }

  const staffCount = await client.query(
    `
      select count(*)::int as count
      from public.transactions
      where store_id = $1
        and is_void = false
        and cashier = $2
        and date >= date_trunc('month', $3::timestamptz)
        and date < date_trunc('month', $3::timestamptz) + interval '1 month'
    `,
    [input.storeId, input.cashierName, input.date],
  );
  const monthlyStaffTransactions = Number(staffCount.rows[0]?.count ?? 0);
  if ([10, 25, 50, 100].includes(monthlyStaffTransactions)) {
    await insertDedupedNotification(client, {
      userId: input.cashierUserId,
      storeId: input.storeId,
      title: 'Level kasir naik',
      message: `${input.cashierName} sudah mencatat ${monthlyStaffTransactions} transaksi bulan ini.`,
      type: 'gamification',
      category: 'gamification',
      dedupeKey: `staff-level:${input.cashierUserId}:${dayKey}:${monthlyStaffTransactions}`,
      metadata: { transactions: monthlyStaffTransactions },
      hours: 48,
    });
  }
}

async function notifyOfflineStockShortfall(client: PoolClient, input: {
  storeId: string;
  transactionId: string;
  orderLabel: string;
  shortfalls: StockShortfall[];
}) {
  const store = await getStoreNotificationContext(client, input.storeId);
  if (!store) return;
  const names = [...new Set(input.shortfalls.map((entry) => entry.name))].slice(0, 5).join(', ');
  await insertDedupedNotification(client, {
    userId: store.ownerId,
    storeId: input.storeId,
    title: 'Stok perlu dicek setelah sinkron offline',
    message: `Transaksi offline ${input.orderLabel} sudah tercatat, tapi stok ${names} tidak cukup atau bahannya sudah dihapus saat disinkronkan. Cek stok lalu lakukan stok opname.`,
    type: 'stock',
    category: 'stock',
    dedupeKey: `offline-stock-shortfall:${input.transactionId}`,
    metadata: { transactionId: input.transactionId, shortfalls: input.shortfalls },
    hours: 24 * 31,
  });
}

export class TransactionService {
  static async listTransactions(
    storeId: string,
    userId: string,
    pagination: { limit: number; offset: number },
    range: { from?: string; to?: string } = {},
  ) {
    const result = await withTransaction(async (client) => {
      await assertStoreOwned(client, storeId, userId);
      // Reports page through a date range; id breaks ties so offset paging is stable.
      return client.query(
        `
          select ${transactionColumns}
          from public.transactions
          where store_id = $1
            and ($4::timestamptz is null or date >= $4::timestamptz)
            and ($5::timestamptz is null or date <= $5::timestamptz)
          order by date desc, created_at desc, id desc
          limit $2 offset $3
        `,
        [storeId, pagination.limit, pagination.offset, range.from ?? null, range.to ?? null],
      );
    });
    return result.rows.map((row: Record<string, unknown>) => normalizeTransaction(row));
  }

  // Authoritative lifetime gamification points computed over the FULL transaction history
  // (the client cache is windowed to ~500). Mirrors calculateTransactionPoints() in
  // src/lib/gamification.ts: 10 base + upsell + basket + QRIS bonus per non-void sale.
  static async getStaffPerformance(storeId: string, userId: string, staffName: string) {
    const result = await withTransaction(async (client) => {
      await assertStoreOwned(client, storeId, userId);
      return client.query(
        `
          select
            coalesce(sum(p.pts) filter (where t.cashier = $2), 0)::int          as personal_points,
            (count(*) filter (where t.cashier = $2))::int                        as personal_transactions,
            coalesce(sum(p.pts), 0)::int                                         as team_points,
            (count(*))::int                                                      as team_transactions
          from public.transactions t
          cross join lateral (
            select coalesce(sum((it->>'qty')::numeric), 0) as item_count
            from jsonb_array_elements(coalesce(t.items, '[]'::jsonb)) it
          ) ic
          cross join lateral (
            select (
              10
              + (case when t.total >= 50000 then 8 else 0 end)
              + least(greatest(ic.item_count - 1, 0) * 2, 8)
              + (case when t.method = 'QRIS' then 2 else 0 end)
            ) as pts
          ) p
          where t.store_id = $1 and t.is_void = false
        `,
        [storeId, staffName],
      );
    });
    const row = result.rows[0] ?? {};
    return {
      personal: { points: Number(row.personal_points ?? 0), transactions: Number(row.personal_transactions ?? 0) },
      team: { points: Number(row.team_points ?? 0), transactions: Number(row.team_transactions ?? 0) },
    };
  }

  static async checkout(payload: any, authUser: { id: string; email: string | null }) {
    const result = await withTransaction(async (client) => {
      await assertStoreOwned(client, payload.store_id, authUser.id);

      // Serialize concurrent checkouts of the same client-generated id. Offline sync can
      // replay the same transaction from two devices at once; without this lock both would
      // pass the duplicate check below, double-deduct stock, and the loser would 500 on the
      // PK conflict. The xact lock auto-releases on commit/rollback so the loser then sees
      // the committed row and returns a clean `replayed: true`.
      await client.query('select pg_advisory_xact_lock(hashtextextended($1::text, 0))', [payload.id]);

      const existing = await client.query(
        `select ${transactionColumns} from public.transactions where id = $1 and store_id = $2 limit 1`,
        [payload.id, payload.store_id],
      );
      if (existing.rows[0]) {
        const existingKitchen = await client.query(
          `select id from public.kitchen_orders where store_id = $1 and transaction_id = $2 limit 1`,
          [payload.store_id, payload.id],
        );
        const kitchenOrder = existingKitchen.rows[0]?.id
          ? await fetchKitchenOrder(client, String(existingKitchen.rows[0].id))
          : null;
        return {
          transaction: existing.rows[0],
          kitchenOrder,
          replayed: true,
          limitReached: null,
        };
      }

      const isOfflineReplay = payload.offline_replay === true;
      const limitReached = await enforceMonthlyTransactionLimit(client, payload.store_id, payload.date);
      if (limitReached) {
        if (isOfflineReplay && limitReached.ownerId) {
          // The sale already happened offline and the device keeps it. Tell the owner so the
          // held sale is not missed; it can be sent again after upgrading.
          const ownerId = limitReached.ownerId;
          await runBestEffort(client, 'checkout_limit_notice', 'transaction.limit_notice_failed', { transactionId: payload.id }, () =>
            insertDedupedNotification(client, {
              userId: ownerId,
              storeId: payload.store_id,
              title: 'Transaksi offline tertahan',
              message: `Transaksi ${payload.order_number || payload.id} senilai ${new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(Math.max(0, Math.round(Number(payload.total ?? 0))))} belum tercatat karena batas ${limitReached.limit} transaksi paket Secangkir bulan ini sudah tercapai. Transaksi ini tetap tersimpan di perangkat kasir. Upgrade ke Kopi Susu, lalu buka Pusat Sinkronisasi dan ketuk Ulangi.`,
              type: 'warning',
              category: 'subscription',
              dedupeKey: `offline-sale-held:${payload.id}`,
              metadata: { transactionId: payload.id, limit: limitReached.limit, used: limitReached.used },
              hours: 24 * 31,
            }));
        }
        return { transaction: null, kitchenOrder: null, replayed: false, limitReached };
      }

      const safeSubtotal = Math.max(0, Math.round(payload.subtotal));
      const safeDiscount = Math.min(Math.max(0, Math.round(payload.discount)), safeSubtotal);
      const safeTax = Math.max(0, Math.round(payload.tax));
      const safeServiceCharge = Math.max(0, Math.round(payload.service_charge ?? 0));
      const safeTotal = Math.max(0, safeSubtotal - safeDiscount) + safeTax + safeServiceCharge;
      const safePaid = Math.max(0, Math.round(payload.paid));
      const safeChange = Math.max(0, safePaid - safeTotal);
      const safeOrderType = ['dine_in', 'takeaway', 'gofood', 'grabfood', 'shopeefood'].includes(String(payload.order_type))
        ? String(payload.order_type)
        : 'dine_in';
      const safePax = Math.max(1, Math.round(Number(payload.pax ?? 1)));

      let computedCogs = 0;
      const stockShortfalls: StockShortfall[] = [];
      const conversionResult = await client.query(
        `
          select ingredient_id, from_unit, to_unit, ratio, is_active
          from public.inventory_unit_conversions
          where store_id = $1 and is_active = true
        `,
        [payload.store_id],
      );
      const unitConversions = conversionResult.rows.map((row: Record<string, unknown>) => ({
        ingredient_id: row.ingredient_id == null ? null : String(row.ingredient_id),
        from_unit: String(row.from_unit ?? ''),
        to_unit: String(row.to_unit ?? ''),
        ratio: toNumber(row.ratio),
        is_active: row.is_active !== false,
      })) satisfies UnitConversionRecord[];

      for (const item of payload.items) {
        const qty = Math.max(0, item.qty);
        if (qty <= 0) continue;

        let menuId = item.menu_item_id ?? null;
        if (!menuId) {
          const menuLookup = await client.query(
            `
              select id
              from public.menu_items
              where store_id = $1 and name = $2
              order by created_at asc
              limit 1
            `,
            [payload.store_id, item.name],
          );
          menuId = menuLookup.rows[0]?.id ?? null;
        }

        if (!menuId) continue;

        const menuResult = await client.query(
          `select recipe from public.menu_items where id = $1 and store_id = $2 limit 1`,
          [menuId, payload.store_id],
        );
        const recipe = Array.isArray(menuResult.rows[0]?.recipe) ? menuResult.rows[0].recipe : [];

        for (const recipeItem of recipe) {
          const inventoryId = String(recipeItem?.matId ?? '');
          const inventoryResult = await client.query(
            `
              select ${inventoryColumns}
              from public.inventory
              where id = $1 and store_id = $2
              for update
            `,
            [inventoryId, payload.store_id],
          );

          const inventoryRow = inventoryResult.rows[0];
          if (!inventoryRow) {
            if (isOfflineReplay) {
              // The sale was already paid offline; a deleted ingredient must not erase it.
              stockShortfalls.push({
                inventoryId: inventoryId || null,
                name: String(item.name),
                reason: 'missing_ingredient',
                required: 0,
                stockBefore: null,
              });
              continue;
            }
            throw new ApiError(400, 'Bahan inventory tidak ditemukan untuk menu yang dijual.');
          }

          let requiredPerServing = 0;
          try {
            requiredPerServing = convertRecipeQuantityToBase({
              ingredientId: inventoryId,
              qty: Math.max(0, toNumber(recipeItem?.qty)),
              fromUnit: typeof recipeItem?.unit_reference === 'string'
                ? recipeItem.unit_reference
                : String(inventoryRow.base_unit ?? inventoryRow.unit ?? 'unit'),
              baseUnit: String(inventoryRow.base_unit ?? inventoryRow.unit ?? 'unit'),
              conversions: unitConversions,
            }).quantity;
          } catch (error) {
            throw new ApiError(400, error instanceof Error ? error.message : 'Konversi satuan resep tidak valid.');
          }

          const requiredQty = requiredPerServing * qty;
          if (requiredQty <= 0) continue;

          const stockBefore = toNumber(inventoryRow.stock);
          if (stockBefore < requiredQty) {
            if (!isOfflineReplay) {
              throw new ApiError(400, `Stok ${inventoryRow.name} tidak cukup untuk checkout.`);
            }
            // Offline sale already served: record it and let stock go below zero so the
            // owner sees the gap instead of losing the revenue.
            stockShortfalls.push({
              inventoryId: String(inventoryRow.id),
              name: String(inventoryRow.name),
              reason: 'insufficient_stock',
              required: requiredQty,
              stockBefore,
            });
          }

          const stockAfter = stockBefore - requiredQty;
          await client.query(
            `update public.inventory set stock = $1, updated_at = now() where id = $2`,
            [stockAfter, inventoryRow.id],
          );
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
              ) values ($1, $2, $3, 'sale', $4, $5, $6)
            `,
            [payload.store_id, payload.id, inventoryRow.id, -requiredQty, stockBefore, stockAfter],
          );

          computedCogs += toNumber(inventoryRow.cost_per_unit) * requiredQty;
        }
      }

      const insertResult = await client.query(
        `
          insert into public.transactions (
            id,
            order_number,
            store_id,
            date,
            items,
            subtotal,
            discount,
            discount_label,
            tax,
            service_charge,
            total,
            cogs,
            paid,
            change,
            method,
            customer_name,
            cashier,
            note,
            order_type,
            table_number,
            pax,
            is_void,
            created_at
          ) values (
            $1, $21, $2, $3::timestamptz, $4::jsonb, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, false, now()
          )
          returning ${transactionColumns}
        `,
        [
          payload.id,
          payload.store_id,
          payload.date,
          JSON.stringify(payload.items),
          safeSubtotal,
          safeDiscount,
          payload.discount_label ?? null,
          safeTax,
          safeServiceCharge,
          safeTotal,
          Math.max(Math.round(payload.cogs ?? Math.round(computedCogs)), Math.round(computedCogs)),
          safePaid,
          safeChange,
          payload.method,
          payload.customer_name ?? null,
          payload.cashier,
          payload.note ?? null,
          safeOrderType,
          payload.table_number ?? null,
          safePax,
          payload.order_number ?? null,
        ],
      );

      const logContext = { transactionId: payload.id };
      if (payload.open_bill_id) {
        await runBestEffort(client, 'checkout_open_bill', 'transaction.open_bill_update_failed', logContext, () =>
          client.query(
            `
              update public.open_bills
              set status = 'paid', updated_at = now()
              where id = $1 and store_id = $2
            `,
            [payload.open_bill_id, payload.store_id],
          ));
      }

      const kitchenOrder = await createKitchenOrderFromTransaction(client, payload, authUser);
      await runBestEffort(client, 'checkout_challenges', 'transaction.challenge_check_failed', logContext, () =>
        checkChallengeCompletionForUser(client, {
          storeId: payload.store_id,
          userId: authUser.id,
          metrics: { transactionId: payload.id },
        }));
      await runBestEffort(client, 'checkout_notify', 'transaction.notify_failed', logContext, () =>
        notifyAfterCheckout(client, {
          storeId: payload.store_id,
          transactionId: payload.id,
          cashierUserId: authUser.id,
          cashierName: payload.cashier,
          total: safeTotal,
          date: payload.date,
        }));
      if (stockShortfalls.length > 0) {
        log('warn', 'transaction.offline_replay_stock_shortfall', { ...logContext, shortfalls: stockShortfalls });
        await runBestEffort(client, 'checkout_shortfall_notice', 'transaction.shortfall_notice_failed', logContext, () =>
          notifyOfflineStockShortfall(client, {
            storeId: payload.store_id,
            transactionId: payload.id,
            orderLabel: payload.order_number || payload.id,
            shortfalls: stockShortfalls,
          }));
      }

      return {
        transaction: insertResult.rows[0],
        kitchenOrder,
        replayed: false,
        limitReached: null,
      };
    });

    if (result.limitReached) {
      throw new ApiErrorWithCode(403, buildTransactionLimitMessage(result.limitReached.limit), PLAN_LIMIT_REACHED_CODE);
    }

    if (!result.replayed) {
      domainEventBus.publish({
        name: 'order.checked_out',
        boundedContext: 'pos-order-service',
        storeId: String(payload.store_id),
        actorId: authUser.id,
        payload: {
          transactionId: String(payload.id),
          orderType: String(payload.order_type ?? 'dine_in'),
          tableNumber: payload.table_number ?? null,
          total: toNumber(result.transaction?.total),
        },
      });
    }

    return result;
  }

  static async voidTransaction(transactionId: string, body: any, authUser: { id: string; email: string | null }) {
    const result = await withTransaction(async (client) => {
      await assertStoreOwned(client, body.store_id, authUser.id);

      const currentResult = await client.query(
        `
          select ${transactionColumns}
          from public.transactions
          where id = $1 and store_id = $2
          for update
        `,
        [transactionId, body.store_id],
      );
      const current = currentResult.rows[0];
      if (!current) {
        throw new ApiError(404, 'Transaksi tidak ditemukan.');
      }
      if (current.is_void) {
        return { transaction: current, kitchenOrder: null, kitchenEvent: null };
      }

      const audits = await client.query(
        `
          select inventory_id, qty_delta
          from public.transaction_inventory_audit
          where transaction_id = $1
            and action = 'sale'
          order by created_at asc, id asc
        `,
        [transactionId],
      );

      for (const audit of audits.rows) {
        const inventoryResult = await client.query(
          `
            select ${inventoryColumns}
            from public.inventory
            where id = $1 and store_id = $2
            for update
          `,
          [audit.inventory_id, body.store_id],
        );
        const inventoryRow = inventoryResult.rows[0];
        if (!inventoryRow) continue;

        const stockBefore = toNumber(inventoryRow.stock);
        const restoreQty = Math.abs(toNumber(audit.qty_delta));
        const stockAfter = stockBefore + restoreQty;

        await client.query(
          `update public.inventory set stock = $1, updated_at = now() where id = $2`,
          [stockAfter, inventoryRow.id],
        );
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
            ) values ($1, $2, $3, 'void', $4, $5, $6)
          `,
          [body.store_id, transactionId, inventoryRow.id, restoreQty, stockBefore, stockAfter],
        );
      }

      const updated = await client.query(
        `
          update public.transactions
          set
            is_void = true,
            void_reason = $1,
            void_at = now(),
            void_by = $2
          where id = $3 and store_id = $4
          returning ${transactionColumns}
        `,
        [body.reason ?? null, body.void_by ?? null, transactionId, body.store_id],
      );

      const kitchenResult = await client.query(
        `
          select ${kitchenOrderColumns}
          from public.kitchen_orders
          where store_id = $1 and transaction_id = $2
          for update
        `,
        [body.store_id, transactionId],
      );
      const kitchenOrder = kitchenResult.rows[0];
      let kitchenEvent: KitchenRealtimeEvent | null = null;
      let fullKitchenOrder: Record<string, unknown> | null = null;

      if (kitchenOrder && !terminalKitchenStatuses.has(normalizeKitchenStatus(String(kitchenOrder.overall_status)))) {
        const oldStatus = normalizeKitchenStatus(String(kitchenOrder.overall_status));
        await client.query(
          `
            update public.kitchen_orders
            set
              overall_status = 'cancelled',
              status_version = status_version + 1,
              cancelled_reason = $1,
              updated_at = now()
            where id = $2 and store_id = $3
          `,
          [body.reason ?? null, kitchenOrder.id, body.store_id],
        );
        await client.query(
          `
            update public.kitchen_order_items
            set item_status = 'cancelled', status_version = status_version + 1, updated_at = now()
            where order_id = $1 and item_status not in ('served', 'completed', 'cancelled')
          `,
          [kitchenOrder.id],
        );
        const eventMeta = await insertKitchenEvent(client, {
          storeId: body.store_id,
          orderId: kitchenOrder.id,
          eventType: 'order_cancelled',
          oldStatus,
          newStatus: 'cancelled',
          changedBy: authUser.id,
          changedByName: body.void_by ?? authUser.email ?? null,
          data: { reason: body.reason ?? null, transactionId },
        });
        fullKitchenOrder = await fetchKitchenOrder(client, kitchenOrder.id);
        kitchenEvent = {
          id: eventMeta.id,
          type: 'order_cancelled',
          store_id: body.store_id,
          order_id: kitchenOrder.id,
          created_at: eventMeta.created_at,
          payload: { order: fullKitchenOrder, transactionId },
        };
      }

      return {
        transaction: updated.rows[0],
        kitchenOrder: fullKitchenOrder,
        kitchenEvent,
      };
    });

    domainEventBus.publish({
      name: 'order.voided',
      boundedContext: 'pos-order-service',
      storeId: String(body.store_id),
      actorId: authUser.id,
      payload: {
        transactionId,
        reason: body.reason ?? null,
      },
    });

    return result;
  }
}
