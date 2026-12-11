import { describe, expect, it, vi } from 'vitest';
import {
  DEMO_CASHIER_EMAIL,
  DEMO_DEFAULT_PASSWORD,
  DEMO_OWNER_EMAIL,
  DEMO_OWNER_ID,
  DEMO_STORE_ID,
  ensureDemoAccountsSeeded,
  isDemoAccountEmail,
} from '../DemoAccountService';

describe('DemoAccountService', () => {
  it('correctly identifies demo account emails case-insensitively', () => {
    expect(isDemoAccountEmail('demo@kaffepos.my.id')).toBe(true);
    expect(isDemoAccountEmail('  DEMO@kaffepos.my.id ')).toBe(true);
    expect(isDemoAccountEmail('kasir@kaffepos.my.id')).toBe(true);
    expect(isDemoAccountEmail('KASIR@kaffepos.my.id')).toBe(true);
    expect(isDemoAccountEmail('other@kaffepos.my.id')).toBe(false);
    expect(isDemoAccountEmail('user@gmail.com')).toBe(false);
  });

  it('exports standard demo account credentials', () => {
    expect(DEMO_OWNER_EMAIL).toBe('demo@kaffepos.my.id');
    expect(DEMO_CASHIER_EMAIL).toBe('kasir@kaffepos.my.id');
    expect(DEMO_DEFAULT_PASSWORD).toBe('DemoPassword123');
  });

  it('seeds demo accounts and catalog idempotently via queries', async () => {
    const executedQueries: Array<{ query: string; params?: unknown[] }> = [];

    const mockClient: any = {
      query: vi.fn().mockImplementation((query: string, params?: unknown[]) => {
        executedQueries.push({ query: query.trim(), params });
        if (query.includes('count(*)::int as cnt from public.menu_items')) {
          return Promise.resolve({ rows: [{ cnt: 0 }] });
        }
        if (query.includes('from public.subscriptions where user_id = $1 and status = $2')) {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({ rows: [] });
      }),
    };

    await ensureDemoAccountsSeeded(mockClient);

    expect(mockClient.query).toHaveBeenCalled();
    const queryTexts = executedQueries.map((q) => q.query);

    // Verifies cleanup of previous collisions
    expect(queryTexts.some((q) => q.includes('delete from public.app_auth_credentials'))).toBe(true);
    expect(queryTexts.some((q) => q.includes('delete from public.profiles'))).toBe(true);

    // Verifies upserting owner & cashier profiles
    expect(queryTexts.some((q) => q.includes('insert into public.profiles'))).toBe(true);

    // Verifies upserting credentials
    expect(queryTexts.some((q) => q.includes('insert into public.app_auth_credentials'))).toBe(true);

    // Verifies store creation and cashier outlet assignment
    expect(queryTexts.some((q) => q.includes('insert into public.stores'))).toBe(true);
    expect(queryTexts.some((q) => q.includes('insert into public.cashier_outlet_assignments'))).toBe(true);

    // Verifies demo inventory, menu items, open bills, and purchase orders
    expect(queryTexts.some((q) => q.includes('insert into public.inventory'))).toBe(true);
    expect(queryTexts.some((q) => q.includes('insert into public.menu_items'))).toBe(true);
    expect(queryTexts.some((q) => q.includes('insert into public.open_bills'))).toBe(true);
    expect(queryTexts.some((q) => q.includes('insert into public.purchase_orders'))).toBe(true);
  });

  it('resets the demo store and removes what visitors added before the demo was view-only', async () => {
    const VISITOR_CASHIER = '44444444-4444-4444-8444-444444444444';
    const mockClient: any = {
      query: vi.fn().mockImplementation(async (query: string) => {
        if (query.includes('select distinct a.cashier_id')) return { rows: [{ cashier_id: VISITOR_CASHIER }] };
        if (query.includes('count(*)::int as cnt from public.menu_items')) return { rows: [{ cnt: 5 }] };
        if (query.includes('from public.subscriptions where user_id = $1 and status = $2')) return { rows: [{ id: 'sub' }] };
        return { rows: [] };
      }),
    };

    await ensureDemoAccountsSeeded(mockClient);
    const calls = mockClient.query.mock.calls.map(([sql, params]: [string, unknown[]]) => ({ sql: String(sql), params }));

    const store = calls.find((c: { sql: string }) => c.sql.includes('insert into public.stores'));
    for (const column of ['receipt_header = excluded.receipt_header', 'receipt_footer = excluded.receipt_footer', 'logo_url = null', 'logo_base64 = null', 'store_name = excluded.store_name']) {
      expect(store.sql).toContain(column);
    }

    const credentialDelete = calls.find((c: { sql: string }) => c.sql.includes('delete from public.app_auth_credentials where user_id = any'));
    expect(credentialDelete.params).toEqual([[VISITOR_CASHIER]]);
    expect(calls.some((c: { sql: string }) => c.sql.includes('delete from public.cashier_outlet_assignments where cashier_id = any'))).toBe(true);
    expect(calls.some((c: { sql: string }) => c.sql.includes("set email = null, account_status = 'inactive'"))).toBe(true);
    const storeDelete = calls.find((c: { sql: string }) => c.sql.includes('delete from public.stores where owner_id = $1 and id <> $2'));
    expect(storeDelete.params).toEqual([DEMO_OWNER_ID, DEMO_STORE_ID]);
    expect(calls.some((c: { sql: string }) => c.sql === 'release savepoint demo_visitor_cleanup')).toBe(true);
  });

  it('keeps demo login working when the visitor cleanup fails', async () => {
    const mockClient: any = {
      query: vi.fn().mockImplementation(async (query: string) => {
        if (query.includes('delete from public.stores where owner_id')) throw new Error('fk violation');
        if (query.includes('count(*)::int as cnt from public.menu_items')) return { rows: [{ cnt: 5 }] };
        if (query.includes('from public.subscriptions where user_id = $1 and status = $2')) return { rows: [{ id: 'sub' }] };
        return { rows: [] };
      }),
    };

    await expect(ensureDemoAccountsSeeded(mockClient)).resolves.toBeUndefined();
    const sqls = mockClient.query.mock.calls.map(([sql]: [string]) => String(sql));
    expect(sqls).toContain('rollback to savepoint demo_visitor_cleanup');
    expect(sqls.some((sql: string) => sql.includes('insert into public.cashier_outlet_assignments'))).toBe(true);
  });
});
