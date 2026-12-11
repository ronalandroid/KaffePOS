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
      [`${EMAIL}|ip:203.0.113.5`, 'user-1', LOGIN_LOCKOUT_PER_IP_MAX_FAILURES],
      [EMAIL, 'user-1', LOGIN_LOCKOUT_PER_EMAIL_MAX_FAILURES],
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
      return { rows: [] };
    });

    await recordFailedLogin(EMAIL, 'user-1', requestFrom('203.0.113.5'));
    expect(sendAccountLockoutEmail).toHaveBeenCalledTimes(1);
  });

  it('checks both the IP key and the per-email ceiling before login', async () => {
    query.mockResolvedValue({ rows: [] });
    await assertLoginNotLocked(EMAIL, requestFrom('198.51.100.7'));
    const check = query.mock.calls.find(([sql]) => String(sql).includes('select locked_until'));
    expect(check?.[1]).toEqual([`${EMAIL}|ip:198.51.100.7`, EMAIL]);

    query.mockResolvedValue({ rows: [{ locked_until: new Date().toISOString() }] });
    await expect(assertLoginNotLocked(EMAIL, requestFrom('198.51.100.7'))).rejects.toMatchObject({ status: 423 });
  });

  it('clears both keys after a successful login', async () => {
    query.mockResolvedValue({ rows: [] });
    await clearFailedLogin(EMAIL, requestFrom('198.51.100.7'));
    const del = query.mock.calls.find(([sql]) => String(sql).includes('delete from public.auth_account_lockouts'));
    expect(del?.[1]).toEqual([`${EMAIL}|ip:198.51.100.7`, EMAIL]);
  });
});
