import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { restartSecangkirTrial } from '../core/billing';
import { applySignupFlowData } from './signupFlowData';
import { countRecentLoginFlows, deleteExpiredVerificationFlows, startVerificationFlow } from './emailVerificationFlow';

const flow = {
  email: 'pemilik@kedai.id',
  purpose: 'signup' as const,
  password_hash: 'hash-pemilik',
  display_name: 'Kopi Senja',
  referral_code: 'REF-PEMILIK',
  created_at: '2026-12-10T08:00:00.000Z',
  expires_at: '2026-12-11T08:00:00.000Z',
};

function fakeClient(handler: (sql: string, params: unknown[]) => { rows: unknown[] } | undefined = () => undefined) {
  return {
    query: vi.fn(async (sql: string, params: unknown[] = []) => handler(sql, params) ?? { rows: [] }),
  };
}

const sqlCalls = (client: ReturnType<typeof fakeClient>) =>
  client.query.mock.calls.map(([sql, params]) => ({ sql: sql.replace(/\s+/g, ' '), params }));

describe('applySignupFlowData', () => {
  it('resets name, username, store name, trial start and referral to the confirmed flow', async () => {
    const client = fakeClient((sql) => (sql.includes('update public.stores') ? { rows: [{ id: 'store-1' }] } : undefined));
    const result = await applySignupFlowData(client as never, 'user-1', flow);
    expect(result).toEqual({ applied: true, referralCode: 'REF-PEMILIK' });

    const calls = sqlCalls(client);
    // A username the same account already holds counts as free.
    expect(calls.find((c) => c.sql.includes('username') && c.sql.includes('id <> $2'))?.params).toEqual(['kopi_senja', 'user-1']);
    expect(calls.find((c) => c.sql.includes('update public.profiles'))?.params).toEqual(['user-1', 'kopi_senja', 'Kopi Senja']);
    expect(calls.find((c) => c.sql.includes('update public.stores'))?.params).toEqual(['user-1', 'Kedai Kopi Senja']);
    const trial = calls.find((c) => c.sql.includes('update public.subscriptions'));
    expect(trial?.params[0]).toBe('user-1');
    expect(trial?.params[1]).toBe(flow.created_at);
    expect(calls.find((c) => c.sql.includes('delete from public.referral_registrations'))?.params).toEqual(['user-1']);
  });

  it('a flow from the login screen (no sign-up data) changes nothing', async () => {
    const client = fakeClient();
    const result = await applySignupFlowData(client as never, 'user-1', { ...flow, password_hash: null, display_name: null, referral_code: null });
    expect(result).toEqual({ applied: false, referralCode: null });
    expect(client.query).not.toHaveBeenCalled();
  });
});

describe('restartSecangkirTrial', () => {
  it('moves the existing trial (also one already marked expired) to the confirmed start', async () => {
    const client = fakeClient((sql) => (sql.includes('update public.subscriptions') ? { rows: [{ id: 'sub-1' }] } : undefined));
    await restartSecangkirTrial(client as never, { userId: 'user-1', startedAt: '2026-12-10T08:00:00.000Z' });
    const update = sqlCalls(client).find((c) => c.sql.includes('update public.subscriptions'));
    expect(update?.sql).toContain("status in ('active', 'expired')");
    expect(update?.sql).toContain("status = 'active'");
    expect(update?.params).toEqual([
      'user-1',
      '2026-12-10T08:00:00.000Z',
      '2026-12-24T08:00:00.000Z',
      '2026-12-27T08:00:00.000Z',
    ]);
    expect(sqlCalls(client).some((c) => c.sql.includes('insert into public.subscriptions'))).toBe(false);
  });
});

describe('verification flow cleanup', () => {
  it('starting a flow deletes expired flows of the email and a bounded batch of others', async () => {
    const client = fakeClient();
    await startVerificationFlow(client as never, { email: 'pemilik@kedai.id', purpose: 'signup', referralCode: 'REF' });
    const calls = sqlCalls(client);
    const ownEmail = calls.findIndex((c) => c.sql.includes('delete from public.email_verification_flows where email = $1 and expires_at <= now()'));
    const global = calls.findIndex((c) => c.sql.includes('limit $1') && c.sql.includes('expires_at <= now()'));
    const insert = calls.findIndex((c) => c.sql.includes('insert into public.email_verification_flows'));
    expect(ownEmail).toBeGreaterThanOrEqual(0);
    expect(global).toBeGreaterThan(ownEmail);
    expect(insert).toBeGreaterThan(global);
    expect(calls[global].params).toEqual([200]);
    expect(calls[insert].params[5]).toBe('REF');
  });

  it('deleteExpiredVerificationFlows never touches live flows', async () => {
    const client = fakeClient();
    await deleteExpiredVerificationFlows(client as never, 'pemilik@kedai.id');
    for (const call of sqlCalls(client)) expect(call.sql).toContain('expires_at <= now()');
  });

  it('counts only recent live login flows of the email', async () => {
    const client = fakeClient(() => ({ rows: [{ count: 2 }] }));
    expect(await countRecentLoginFlows(client as never, 'pemilik@kedai.id')).toBe(2);
    const [call] = sqlCalls(client);
    expect(call.sql).toContain('password_hash is null');
    expect(call.sql).toContain('expires_at > now()');
    expect(call.params).toEqual(['pemilik@kedai.id', 60]);
  });

  it('adds the referral column with an idempotent migration', () => {
    const sql = readFileSync(resolve(process.cwd(), 'backend/migrations/20261215_0101_email_verification_flow_referral.sql'), 'utf8');
    expect(sql).toContain('add column if not exists referral_code text');
    expect(sql).not.toMatch(/\b(drop|delete from|truncate)\b/i);
  });
});
