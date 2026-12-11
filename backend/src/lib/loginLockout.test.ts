import type { Request } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../core/db', () => ({ pool: { query: vi.fn() } }));
vi.mock('../core/email', () => ({ sendAccountLockoutEmail: vi.fn(async () => undefined) }));
vi.mock('./auditLog', () => ({ writeAuditLog: vi.fn(async () => undefined) }));

import { pool } from '../core/db';
import { sendAccountLockoutEmail } from '../core/email';
import {
  LOGIN_LOCKOUT_PER_EMAIL_MAX_FAILURES,
  LOGIN_LOCKOUT_PER_IP_MAX_FAILURES,
  assertLoginNotLocked,
  clearFailedLogin,
  getLoginLockoutKeys,
  recordFailedLogin,
  resetLoginLockoutStateForTests,
  sweepExpiredLoginLockouts,
  LOGIN_LOCKOUT_SWEEP_INTERVAL_MS,
} from './loginLockout';

const EMAIL = 'owner@kedai.id';

function requestFrom(ip: string) {
  return { ip, socket: { remoteAddress: ip }, headers: {}, get: () => undefined, header: () => undefined } as unknown as Request;
}

const query = pool.query as unknown as ReturnType<typeof vi.fn>;

describe('login lockout', () => {
  beforeEach(() => {
    query.mockReset();
    vi.mocked(sendAccountLockoutEmail).mockClear();
    resetLoginLockoutStateForTests();
  });

  it('keys the strict lockout on email plus client IP', () => {
    expect(getLoginLockoutKeys(EMAIL, requestFrom('203.0.113.5'))).toEqual({
      emailKey: EMAIL,
      ipKey: `${EMAIL}|ip:203.0.113.5`,
    });
    expect(getLoginLockoutKeys(EMAIL, requestFrom('198.51.100.7')).ipKey).not.toBe(
      getLoginLockoutKeys(EMAIL, requestFrom('203.0.113.5')).ipKey,
    );
  });

  it('counts a failure against the IP key at 5 and the email key at the higher ceiling', async () => {
    query.mockResolvedValue({ rows: [{ failed_attempts: 1, locked_until: null, notified_at: null }] });
    await recordFailedLogin(EMAIL, 'user-1', requestFrom('203.0.113.5'));

    const upserts = query.mock.calls.filter(([sql]) => String(sql).includes('insert into public.auth_account_lockouts'));
    expect(upserts.map(([, params]) => params)).toEqual([
      [`${EMAIL}|ip:203.0.113.5`, 'user-1', LOGIN_LOCKOUT_PER_IP_MAX_FAILURES, true],
      [EMAIL, 'user-1', LOGIN_LOCKOUT_PER_EMAIL_MAX_FAILURES, false],
    ]);
    expect(LOGIN_LOCKOUT_PER_EMAIL_MAX_FAILURES).toBeGreaterThan(LOGIN_LOCKOUT_PER_IP_MAX_FAILURES);
  });

  it('does not email the merchant when only one IP gets locked', async () => {
    const lockedUntil = new Date(Date.now() + 15 * 60_000).toISOString();
    query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('insert into public.auth_account_lockouts')) {
        return params[0] === EMAIL
          ? { rows: [{ failed_attempts: 5, locked_until: null, notified_at: null }] }
          : { rows: [{ failed_attempts: 5, locked_until: lockedUntil, notified_at: null }] };
      }
      return { rows: [] };
    });

    await recordFailedLogin(EMAIL, 'user-1', requestFrom('203.0.113.5'));
    expect(sendAccountLockoutEmail).not.toHaveBeenCalled();
  });

  it('emails the merchant once the per-email ceiling locks the account', async () => {
    const lockedUntil = new Date(Date.now() + 15 * 60_000).toISOString();
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('insert into public.auth_account_lockouts')) {
        return { rows: [{ failed_attempts: LOGIN_LOCKOUT_PER_EMAIL_MAX_FAILURES, locked_until: lockedUntil, notified_at: null }] };
      }
      if (sql.includes("notified_at < now() - interval '1 hour'")) return { rows: [{ email: EMAIL }] };
      return { rows: [] };
    });

    await recordFailedLogin(EMAIL, 'user-1', requestFrom('203.0.113.5'));
    expect(sendAccountLockoutEmail).toHaveBeenCalledTimes(1);
  });

  it('sends the lockout email at most once per hour per account', async () => {
    const lockedUntil = new Date(Date.now() + 15 * 60_000).toISOString();
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('insert into public.auth_account_lockouts')) {
        // A new lock cycle: the per-email row keeps notified_at from 20 minutes ago.
        expect(sql).toContain('when not $4::boolean then public.auth_account_lockouts.notified_at');
        return { rows: [{ failed_attempts: LOGIN_LOCKOUT_PER_EMAIL_MAX_FAILURES, locked_until: lockedUntil, notified_at: new Date(Date.now() - 20 * 60_000).toISOString() }] };
      }
      // The hourly claim finds notified_at still inside the hour, so no row comes back.
      if (sql.includes("notified_at < now() - interval '1 hour'")) return { rows: [] };
      return { rows: [] };
    });

    await recordFailedLogin(EMAIL, 'user-1', requestFrom('203.0.113.5'));
    expect(sendAccountLockoutEmail).not.toHaveBeenCalled();
  });

  it('does not refuse a correct password from an IP that logged in before', async () => {
    query.mockResolvedValue({ rows: [] });
    await assertLoginNotLocked(EMAIL, requestFrom('198.51.100.7'));
    const check = query.mock.calls.find(([sql]) => String(sql).includes('from public.auth_account_lockouts l'));
    const sql = String(check?.[0]);
    // The per-email lock only counts when this IP is not a known source for the account.
    expect(sql).toMatch(/l\.email = \$2\s+and not exists \([\s\S]*auth_login_known_sources/);
    expect(check?.[1]).toEqual([`${EMAIL}|ip:198.51.100.7`, EMAIL, '198.51.100.7', 30]);
  });

  it('sweeps expired lockout rows and stale known sources at most every few minutes', async () => {
    query.mockResolvedValue({ rows: [] });
    const start = Date.now() + 10 * LOGIN_LOCKOUT_SWEEP_INTERVAL_MS;
    expect(await sweepExpiredLoginLockouts(start)).toBe(true);
    expect(await sweepExpiredLoginLockouts(start + 1000)).toBe(false);
    expect(await sweepExpiredLoginLockouts(start + LOGIN_LOCKOUT_SWEEP_INTERVAL_MS)).toBe(true);
    const deletes = query.mock.calls.filter(([sql]) => String(sql).includes('delete from public.auth_account_lockouts'));
    expect(deletes).toHaveLength(2);
    expect(String(deletes[0][0])).toContain("last_failed_at < now() - interval '15 minutes'");
    expect(String(deletes[0][0])).toContain("locked_until < now()");
    const knownDeletes = query.mock.calls.filter(([sql]) => String(sql).includes('delete from public.auth_login_known_sources'));
    expect(knownDeletes).toHaveLength(2);
  });

  it('checks both the IP key and the per-email ceiling before login', async () => {
    query.mockResolvedValue({ rows: [] });
    await assertLoginNotLocked(EMAIL, requestFrom('198.51.100.7'));
    const check = query.mock.calls.find(([sql]) => String(sql).includes('from public.auth_account_lockouts l'));
    expect(check?.[1]?.slice(0, 2)).toEqual([`${EMAIL}|ip:198.51.100.7`, EMAIL]);

    query.mockResolvedValue({ rows: [{ email: EMAIL }] });
    await expect(assertLoginNotLocked(EMAIL, requestFrom('198.51.100.7'))).rejects.toMatchObject({ status: 423 });
  });

  it('clears this source after a successful login and remembers it as known', async () => {
    query.mockResolvedValue({ rows: [] });
    await clearFailedLogin(EMAIL, requestFrom('198.51.100.7'), 'user-1');
    const del = query.mock.calls.find(([sql]) => String(sql).includes('delete from public.auth_account_lockouts'));
    // Only the IP key: the per-email counter is left to expire, so a merchant login does not
    // give someone guessing from other IPs a fresh batch of tries.
    expect(del?.[1]).toEqual([`${EMAIL}|ip:198.51.100.7`]);
    const known = query.mock.calls.find(([sql]) => String(sql).includes('insert into public.auth_login_known_sources'));
    expect(known?.[1]).toEqual([EMAIL, '198.51.100.7', 'user-1']);
  });
});
