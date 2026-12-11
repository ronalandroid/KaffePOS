import { describe, it, expect, beforeEach, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('../../core', async () => {
  const actual = await vi.importActual('../../core');
  return {
    ...actual,
    pool: { query: vi.fn() },
    withTransaction: vi.fn(async (callback) => callback({ query: vi.fn(), release: vi.fn() })),
    assertStoreOwned: vi.fn(),
    normalizeTransaction: vi.fn((row) => row),
    transactionColumns: '*',
    inventoryColumns: '*',
    kitchenOrderColumns: '*',
    fetchKitchenOrder: vi.fn().mockResolvedValue(null),
    insertKitchenEvent: vi.fn(),
    createKitchenOrderFromTransaction: vi.fn().mockResolvedValue({ id: randomUUID() }),
    insertNotification: vi.fn(),
    log: vi.fn(),
    serializeError: vi.fn((e: unknown) => String(e)),
    toNumber: vi.fn((v: unknown) => Number(v)),
    buildUpdateClause: vi.fn().mockReturnValue({ clause: 'x = $1', values: ['v'] }),
  };
});

vi.mock('../../routes/challenges', () => ({
  checkChallengeCompletionForUser: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../lib/stockEngine', () => ({
  convertRecipeQuantityToBase: vi.fn().mockReturnValue(0),
}));

import { withTransaction, assertStoreOwned, log, insertNotification } from '../../core';
import { checkChallengeCompletionForUser } from '../../routes/challenges';
import { convertRecipeQuantityToBase } from '../../lib/stockEngine';

describe('TransactionService', () => {
  const storeId = randomUUID();
  const userId = randomUUID();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  type FakeClientOptions = {
    profile?: Record<string, unknown>;
    used?: number;
    existingTx?: Record<string, unknown> | null;
    recipe?: Array<Record<string, unknown>>;
    inventory?: Record<string, Record<string, unknown>>;
    failOn?: RegExp;
  };

  // Answers checkout SQL by statement shape, so tests do not depend on query order.
  function createFakeClient(options: FakeClientOptions = {}) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const query = vi.fn(async (rawSql: string, params: unknown[] = []) => {
      const sql = rawSql.replace(/\s+/g, ' ').trim();
      calls.push({ sql, params });
      if (options.failOn?.test(sql)) throw new Error('simulated statement failure');
      if (sql.includes('from public.transactions where id = $1 and store_id = $2')) {
        return { rows: options.existingTx ? [options.existingTx] : [] };
      }
      if (sql.includes('left join public.profiles p on p.id = s.owner_id')) {
        return { rows: [{ owner_id: 'owner-1', ...(options.profile ?? { tier: 'free', is_pro: false, pro_plan: null }) }] };
      }
      if (sql.includes('count(*)::int as used')) return { rows: [{ used: options.used ?? 0 }] };
      if (sql.startsWith('select recipe from public.menu_items')) return { rows: [{ recipe: options.recipe ?? [] }] };
      if (sql.includes('from public.inventory where id = $1 and store_id = $2 for update')) {
        const row = options.inventory?.[String(params[0])];
        return { rows: row ? [row] : [] };
      }
      if (sql.startsWith('insert into public.transactions')) {
        return { rows: [{ id: params[0], store_id: params[1], order_number: params[20], total: params[9] }] };
      }
      if (sql.startsWith('select id, owner_id, store_name from public.stores')) {
        return { rows: [{ id: storeId, owner_id: 'owner-1', store_name: 'Kedai Uji' }] };
      }
      return { rows: [] };
    });
    return { client: { query, release: vi.fn() }, calls };
  }

  function useClient(client: { query: unknown; release: unknown }) {
    vi.mocked(withTransaction).mockImplementationOnce(async (callback) => callback(client as any));
  }

  function salePayload(overrides: Record<string, unknown> = {}) {
    return {
      id: randomUUID(),
      order_number: 'ORDER #A001-K3QZ',
      store_id: storeId,
      items: [{ name: 'Latte', qty: 1, price: 25000, menu_item_id: randomUUID() }],
      subtotal: 25000,
      discount: 0,
      tax: 0,
      total: 25000,
      paid: 25000,
      cashier: 'Budi',
      method: 'Tunai',
      date: '2026-12-11T05:00:00.000Z',
      ...overrides,
    };
  }

  const authUser = { id: userId, email: null };
  const milkId = randomUUID();

  describe('checkout side work', () => {
    it('keeps the sale when the challenge check fails, by rolling back only its savepoint', async () => {
      vi.mocked(checkChallengeCompletionForUser).mockRejectedValueOnce(new Error('challenge service down'));
      const { client, calls } = createFakeClient();
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      const result = await TransactionService.checkout(salePayload({ items: [] }), authUser);

      expect(result.transaction).toMatchObject({ order_number: 'ORDER #A001-K3QZ' });
      expect(calls.map((call) => call.sql)).toContain('rollback to savepoint checkout_challenges');
      expect(log).toHaveBeenCalledWith('warn', 'transaction.challenge_check_failed', expect.any(Object));
    });

    it('rolls back to a savepoint when a notification query fails instead of poisoning the transaction', async () => {
      const { client, calls } = createFakeClient({ failOn: /from public\.transaction_inventory_audit a join/ });
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      const result = await TransactionService.checkout(salePayload({ items: [] }), authUser);

      const sqls = calls.map((call) => call.sql);
      expect(sqls).toContain('savepoint checkout_notify');
      expect(sqls).toContain('rollback to savepoint checkout_notify');
      expect(sqls.indexOf('rollback to savepoint checkout_notify')).toBeGreaterThan(sqls.findIndex((sql) => sql.startsWith('insert into public.transactions')));
      expect(result.replayed).toBe(false);
      expect(log).toHaveBeenCalledWith('warn', 'transaction.notify_failed', expect.any(Object));
    });

    it('marks the open bill paid behind its own savepoint', async () => {
      const { client, calls } = createFakeClient({ failOn: /update public\.open_bills/ });
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      await TransactionService.checkout(salePayload({ items: [], open_bill_id: randomUUID() }), authUser);

      expect(calls.map((call) => call.sql)).toContain('rollback to savepoint checkout_open_bill');
    });

    it('stores the readable order number on the transaction', async () => {
      const { client, calls } = createFakeClient();
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      await TransactionService.checkout(salePayload({ items: [] }), authUser);

      const insert = calls.find((call) => call.sql.startsWith('insert into public.transactions'));
      expect(insert?.sql).toContain('order_number');
      expect(insert?.params[20]).toBe('ORDER #A001-K3QZ');
    });
  });

  describe('free plan monthly limit', () => {
    it('rejects sale 101 of the month with 403 PLAN_LIMIT_REACHED and records nothing', async () => {
      const { client, calls } = createFakeClient({ used: 100 });
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      const error = await TransactionService.checkout(salePayload(), authUser).catch((caught: unknown) => caught);

      expect(error).toMatchObject({ status: 403, code: 'PLAN_LIMIT_REACHED' });
      expect((error as Error).message).toContain('100 transaksi');
      expect(calls.some((call) => call.sql.startsWith('insert into public.transactions'))).toBe(false);
      expect(calls.some((call) => call.sql.includes('update public.inventory'))).toBe(false);
      expect(insertNotification).not.toHaveBeenCalled();
    });

    it('tells the owner when an offline sale is held back by the limit', async () => {
      const { client } = createFakeClient({ used: 100 });
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      await expect(TransactionService.checkout(salePayload({ offline_replay: true }), authUser))
        .rejects.toMatchObject({ status: 403, code: 'PLAN_LIMIT_REACHED' });
      expect(insertNotification).toHaveBeenCalledWith(
        client,
        'owner-1',
        'Transaksi offline tertahan',
        expect.stringContaining('tetap tersimpan di perangkat kasir'),
        'warning',
        expect.objectContaining({ transactionId: expect.any(String) }),
        storeId,
      );
    });

    it('allows sale 100 and counts under a per-store lock', async () => {
      const { client, calls } = createFakeClient({ used: 99 });
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      await TransactionService.checkout(salePayload({ items: [] }), authUser);

      const lock = calls.find((call) => call.sql.includes("'transaction-limit:'"));
      expect(lock?.params).toEqual([storeId]);
      expect(calls.some((call) => call.sql.startsWith('insert into public.transactions'))).toBe(true);
    });

    it('does not count sales for an active paid plan or trial', async () => {
      for (const profile of [
        { tier: 'pro', is_pro: true, pro_plan: 'kopi_susu', pro_expires_at: '2999-01-01T00:00:00.000Z' },
        { tier: 'pro', is_pro: true, pro_plan: 'secangkir', pro_expires_at: '2999-01-01T00:00:00.000Z' },
      ]) {
        const { client, calls } = createFakeClient({ profile, used: 500 });
        useClient(client);
        const { TransactionService } = await import('../TransactionService');

        await TransactionService.checkout(salePayload({ items: [] }), authUser);

        expect(calls.some((call) => call.sql.includes('count(*)::int as used'))).toBe(false);
      }
    });

    it('limits an owner whose trial ended', async () => {
      const { client } = createFakeClient({
        profile: { tier: 'pro', is_pro: true, pro_plan: 'secangkir', pro_expires_at: '2020-01-01T00:00:00.000Z' },
        used: 100,
      });
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      await expect(TransactionService.checkout(salePayload(), authUser)).rejects.toMatchObject({ code: 'PLAN_LIMIT_REACHED' });
    });

    it('returns an already recorded sale on replay without checking the limit again', async () => {
      const payload = salePayload();
      const { client, calls } = createFakeClient({ used: 100, existingTx: { id: payload.id, store_id: storeId } });
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      const result = await TransactionService.checkout(payload, authUser);

      expect(result.replayed).toBe(true);
      expect(calls.some((call) => call.sql.includes('count(*)::int as used'))).toBe(false);
    });
  });

  describe('stock at checkout', () => {
    const recipe = [{ matId: milkId, qty: 2, unit_reference: 'L' }];
    const lowMilk = { [milkId]: { id: milkId, name: 'Susu', stock: 1, unit: 'L', base_unit: 'L', cost_per_unit: 20000 } };

    it('rejects an online sale when stock is short', async () => {
      vi.mocked(convertRecipeQuantityToBase).mockReturnValue({ quantity: 2 } as any);
      const { client } = createFakeClient({ recipe, inventory: lowMilk });
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      await expect(TransactionService.checkout(salePayload(), authUser))
        .rejects.toMatchObject({ status: 400, message: 'Stok Susu tidak cukup untuk checkout.' });
    });

    it('records an offline sale even when stock ran out, lets stock go negative and tells the owner', async () => {
      vi.mocked(convertRecipeQuantityToBase).mockReturnValue({ quantity: 2 } as any);
      const { client, calls } = createFakeClient({ recipe, inventory: lowMilk });
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      const result = await TransactionService.checkout(salePayload({ offline_replay: true }), authUser);

      expect(result.replayed).toBe(false);
      const stockUpdate = calls.find((call) => call.sql.startsWith('update public.inventory set stock = $1'));
      expect(stockUpdate?.params).toEqual([-1, milkId]);
      const audit = calls.find((call) => call.sql.startsWith('insert into public.transaction_inventory_audit'));
      expect(audit?.params.slice(3)).toEqual([-2, 1, -1]);
      expect(insertNotification).toHaveBeenCalledWith(
        client,
        'owner-1',
        'Stok perlu dicek setelah sinkron offline',
        expect.stringContaining('Susu'),
        'stock',
        expect.any(Object),
        storeId,
      );
    });

    it('records an offline sale whose ingredient was deleted meanwhile, without touching stock', async () => {
      vi.mocked(convertRecipeQuantityToBase).mockReturnValue({ quantity: 2 } as any);
      const { client, calls } = createFakeClient({ recipe, inventory: {} });
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      const result = await TransactionService.checkout(salePayload({ offline_replay: true }), authUser);

      expect(result.transaction).toBeTruthy();
      expect(calls.some((call) => call.sql.startsWith('update public.inventory set stock'))).toBe(false);
      expect(log).toHaveBeenCalledWith('warn', 'transaction.offline_replay_stock_shortfall', expect.objectContaining({
        shortfalls: [expect.objectContaining({ reason: 'missing_ingredient' })],
      }));
    });

    it('still rejects a deleted ingredient for an online sale', async () => {
      vi.mocked(convertRecipeQuantityToBase).mockReturnValue({ quantity: 2 } as any);
      const { client } = createFakeClient({ recipe, inventory: {} });
      useClient(client);
      const { TransactionService } = await import('../TransactionService');

      await expect(TransactionService.checkout(salePayload(), authUser)).rejects.toMatchObject({ status: 400 });
    });
  });

  describe('listTransactions', () => {
    it('returns empty list when no transactions exist', async () => {
      const mockClient = {
        query: vi.fn().mockResolvedValue({ rows: [] }),
        release: vi.fn(),
      };
      vi.mocked(withTransaction).mockImplementationOnce(async (callback) => callback(mockClient as any));

      const { TransactionService } = await import('../TransactionService');
      const result = await TransactionService.listTransactions(storeId, userId, { limit: 50, offset: 0 });

      expect(result).toEqual([]);
      expect(assertStoreOwned).toHaveBeenCalledWith(mockClient, storeId, userId);
    });

    it('filters by the report date range so reports can page past the newest 500', async () => {
      const mockClient = {
        query: vi.fn().mockResolvedValue({ rows: [] }),
        release: vi.fn(),
      };
      vi.mocked(withTransaction).mockImplementationOnce(async (callback) => callback(mockClient as any));

      const { TransactionService } = await import('../TransactionService');
      await TransactionService.listTransactions(storeId, userId, { limit: 1000, offset: 2000 }, {
        from: '2026-12-01T00:00:00.000Z',
        to: '2026-12-31T23:59:59.999Z',
      });

      const [sql, params] = mockClient.query.mock.calls[0];
      expect(sql).toContain('date >= $4::timestamptz');
      expect(sql).toContain('date <= $5::timestamptz');
      expect(params).toEqual([storeId, 1000, 2000, '2026-12-01T00:00:00.000Z', '2026-12-31T23:59:59.999Z']);
    });
  });

  describe('getStaffPerformance', () => {
    it('maps the SQL aggregate into personal and team lifetime buckets', async () => {
      const mockClient = {
        query: vi.fn().mockResolvedValue({
          rows: [{ personal_points: 80, personal_transactions: 5, team_points: 200, team_transactions: 12 }],
        }),
        release: vi.fn(),
      };
      vi.mocked(withTransaction).mockImplementationOnce(async (callback) => callback(mockClient as any));

      const { TransactionService } = await import('../TransactionService');
      const result = await TransactionService.getStaffPerformance(storeId, userId, 'Budi');

      expect(result).toEqual({
        personal: { points: 80, transactions: 5 },
        team: { points: 200, transactions: 12 },
      });
      expect(assertStoreOwned).toHaveBeenCalledWith(mockClient, storeId, userId);
    });

    it('returns zeroes when the store has no transactions', async () => {
      const mockClient = {
        query: vi.fn().mockResolvedValue({ rows: [{ personal_points: 0, personal_transactions: 0, team_points: 0, team_transactions: 0 }] }),
        release: vi.fn(),
      };
      vi.mocked(withTransaction).mockImplementationOnce(async (callback) => callback(mockClient as any));

      const { TransactionService } = await import('../TransactionService');
      const result = await TransactionService.getStaffPerformance(storeId, userId, 'Nobody');

      expect(result).toEqual({ personal: { points: 0, transactions: 0 }, team: { points: 0, transactions: 0 } });
    });
  });
});
