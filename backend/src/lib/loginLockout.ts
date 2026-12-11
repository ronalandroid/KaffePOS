/**
 * Failed-login lockouts.
 *
 * A lockout keyed on the email alone lets anyone who knows a merchant's email keep them out of
 * the POS with 5 wrong passwords every 15 minutes. Lockouts are now tracked per email + client
 * IP, so a guesser only locks themselves out. A much higher per-email ceiling still stops
 * password guessing spread across many IPs; only that ceiling emails the account owner.
 */
import type { Request } from 'express';
import { pool } from '../core/db';
import { ApiError, log, serializeError } from '../core/errors';
import { sendAccountLockoutEmail } from '../core/email';
import { writeAuditLog } from './auditLog';
import { getClientIp } from './clientIp';

export const LOGIN_LOCKOUT_PER_IP_MAX_FAILURES = 5;
export const LOGIN_LOCKOUT_PER_EMAIL_MAX_FAILURES = 30;

export function getLoginLockoutKeys(email: string, req: Request) {
  const ip = getClientIp(req) ?? 'unknown';
  return {
    emailKey: email,
    ipKey: `${email}|ip:${ip}`,
  };
}

async function ensureAccountLockoutTable() {
  await pool.query(`
    create table if not exists public.auth_account_lockouts (
      email text primary key,
      user_id uuid,
      failed_attempts integer not null default 0,
      locked_until timestamptz,
      last_failed_at timestamptz,
      notified_at timestamptz
    )
  `);
}

export async function assertLoginNotLocked(email: string, req: Request) {
  await ensureAccountLockoutTable();
  const { emailKey, ipKey } = getLoginLockoutKeys(email, req);
  const result = await pool.query(
    'select locked_until from public.auth_account_lockouts where email in ($1, $2) and locked_until > now() limit 1',
    [ipKey, emailKey],
  );
  if (result.rows[0]?.locked_until) {
    throw new ApiError(423, 'Akun terkunci sementara. Coba lagi dalam 15 menit.');
  }
}

async function bumpFailedAttempts(key: string, userId: string | null, maxFailures: number) {
  const result = await pool.query(
    `
      insert into public.auth_account_lockouts (email, user_id, failed_attempts, last_failed_at)
      values ($1, $2, 1, now())
      on conflict (email) do update set
        user_id = coalesce(public.auth_account_lockouts.user_id, excluded.user_id),
        failed_attempts = case
          when public.auth_account_lockouts.locked_until is not null and public.auth_account_lockouts.locked_until > now() then public.auth_account_lockouts.failed_attempts
          when public.auth_account_lockouts.last_failed_at < now() - interval '15 minutes' then 1
          else public.auth_account_lockouts.failed_attempts + 1
        end,
        last_failed_at = now(),
        locked_until = case
          when public.auth_account_lockouts.locked_until is not null and public.auth_account_lockouts.locked_until > now() then public.auth_account_lockouts.locked_until
          when public.auth_account_lockouts.last_failed_at >= now() - interval '15 minutes' and public.auth_account_lockouts.failed_attempts + 1 >= $3 then now() + interval '15 minutes'
          else null
        end,
        notified_at = case
          when public.auth_account_lockouts.last_failed_at >= now() - interval '15 minutes' and public.auth_account_lockouts.failed_attempts + 1 >= $3 then public.auth_account_lockouts.notified_at
          else null
        end
      returning failed_attempts, locked_until, notified_at
    `,
    [key, userId, maxFailures],
  );
  return result.rows[0] as { failed_attempts?: number; locked_until?: string | null; notified_at?: string | null } | undefined;
}

export async function recordFailedLogin(email: string, userId: string | null, req: Request) {
  await ensureAccountLockoutTable();
  const { emailKey, ipKey } = getLoginLockoutKeys(email, req);
  const ipState = await bumpFailedAttempts(ipKey, userId, LOGIN_LOCKOUT_PER_IP_MAX_FAILURES);
  const emailState = await bumpFailedAttempts(emailKey, userId, LOGIN_LOCKOUT_PER_EMAIL_MAX_FAILURES);

  await writeAuditLog({
    userId,
    action: 'auth.failed_login',
    ip: getClientIp(req),
    details: { email, failedAttempts: ipState?.failed_attempts ?? 1, failedAttemptsAllIps: emailState?.failed_attempts ?? 1 },
  });

  if (ipState?.locked_until && !ipState.notified_at) {
    await pool.query('update public.auth_account_lockouts set notified_at = now() where email = $1', [ipKey]);
    await writeAuditLog({
      userId,
      action: 'auth.account_lockout',
      ip: getClientIp(req),
      details: { email, scope: 'ip', lockedUntil: new Date(ipState.locked_until).toISOString() },
    });
  }

  if (emailState?.locked_until && !emailState.notified_at) {
    const lockedUntil = new Date(emailState.locked_until);
    await pool.query('update public.auth_account_lockouts set notified_at = now() where email = $1', [emailKey]);
    await writeAuditLog({
      userId,
      action: 'auth.account_lockout',
      ip: getClientIp(req),
      details: { email, scope: 'email', lockedUntil: lockedUntil.toISOString() },
    });
    await sendAccountLockoutEmail(email, lockedUntil).catch((error) => {
      log('warn', 'auth.lockout_email_failed', { email, error: serializeError(error) });
    });
  }
}

export async function clearFailedLogin(email: string, req: Request) {
  await ensureAccountLockoutTable();
  const { emailKey, ipKey } = getLoginLockoutKeys(email, req);
  await pool.query('delete from public.auth_account_lockouts where email in ($1, $2)', [ipKey, emailKey]);
}
