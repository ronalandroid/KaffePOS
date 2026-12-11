import { describe, expect, it } from 'vitest';
import { syncProfileSubscriptionState } from './helpers';
import type { PoolClient } from './db';

function createClient(subscription: Record<string, unknown>) {
  const queries: { sql: string; params: unknown[] }[] = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      const normalized = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      queries.push({ sql: normalized, params });
      if (normalized.startsWith('select') && normalized.includes('from public.subscriptions')) {
        return { rows: [subscription] };
      }
      return { rows: [] };
    },
  };
  return { client: client as unknown as PoolClient, queries };
}

describe('syncProfileSubscriptionState when the trial has ended', () => {
  const expiredTrial = {
    id: 'trial-1',
    user_id: 'user-1',
    store_id: 'store-1',
    plan: 'secangkir',
    billing_cycle: 'free',
    payment_ref: 'TRIAL-SECANGKIR-user-1',
    activated_at: '2026-01-01T00:00:00.000Z',
    expires_at: '2026-01-15T00:00:00.000Z',
    status: 'active',
  };

  it('drops the account to the free Secangkir plan without granting or billing a paid plan', async () => {
    const { client, queries } = createClient(expiredTrial);

    const result = await syncProfileSubscriptionState(client, 'user-1');

    expect(result).toBeNull();
    const expireTrial = queries.find((q) => q.sql.startsWith('update public.subscriptions'));
    expect(expireTrial?.sql).toContain("status = 'expired'");
    expect(expireTrial?.params).toEqual(['trial-1']);
    expect(queries.some((q) => q.sql.startsWith('insert into public.subscriptions'))).toBe(false);
    expect(queries.some((q) => q.sql.startsWith('insert into public.payment_history'))).toBe(false);

    const profileUpdate = queries.find((q) => q.sql.startsWith('update public.profiles'));
    expect(profileUpdate?.sql).toContain("tier = 'basic'");
    expect(profileUpdate?.sql).toContain('is_pro = false');

    const notification = queries.find((q) => q.sql.startsWith('insert into public.notifications'));
    const message = String(notification?.params[3]);
    expect(message).toContain('Secangkir gratis');
    expect(message).not.toMatch(/Rp49\.000|otomatis masuk Kopi Susu/);
  });

  it('keeps an active trial on its current plan', async () => {
    const { client, queries } = createClient({
      ...expiredTrial,
      expires_at: new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString(),
    });

    const result = await syncProfileSubscriptionState(client, 'user-1');

    expect(result?.id).toBe('trial-1');
    expect(queries.some((q) => q.sql.startsWith('update public.subscriptions'))).toBe(false);
  });
});
