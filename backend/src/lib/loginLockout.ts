/**
 * Failed-login lockouts.
 *
 * A lockout keyed on the email alone lets anyone who knows a merchant's email keep them out of
 * the POS with 5 wrong passwords every 15 minutes. Lockouts are tracked per email + client IP,
 * so a guesser only locks themselves out. A much higher per-email ceiling still stops password
 * guessing spread across many IPs, but it only applies to unknown sources: an IP that logged in
 * successfully to the account in the last 30 days is never refused because of it. Only that
 * ceiling emails the account owner, and at most once per hour.
 */
import type { Request } from 'express';
import { pool } from '../core/db';
import { ApiError, log, serializeError } from '../core/errors';
import { sendAccountLockoutEmail } from '../core/email';
import { writeAuditLog } from './auditLog';
import { getClientIp } from './clientIp';

export const LOGIN_LOCKOUT_PER_IP_MAX_FAILURES = 5;
export const LOGIN_LOCKOUT_PER_EMAIL_MAX_FAILURES = 30;
/** How long a successful login keeps an IP trusted for the per-email ceiling. */
export const LOGIN_KNOWN_SOURCE_DAYS = 30;
/** How often expired lockout rows are swept, at most, per backend process. */
export const LOGIN_LOCKOUT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export const ACCOUNT_LOCKED_MESSAGE = 'Akun terkunci sementara. Coba lagi dalam 15 menit.';

export function getLoginLockoutKeys(email: string, req: Request) {
  const ip = getClientIp(req) ?? 'unknown';
  return {
    emailKey: email,
    ipKey: `${email}|ip:${ip}`,
  };
}

let tablesReady: Promise<void> | null = null;

async function ensureLockoutTables() {
  if (!tablesReady) {
    tablesReady = (async () => {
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
      await pool.query(`
        create table if not exists public.auth_login_known_sources (
          email text not null,
          ip text not null,
          user_id uuid,
          last_success_at timestamptz not null default now(),
          primary key (email, ip)
        )
      `);
    })().catch((error) => {
      tablesReady = null;
      throw error;
    });
  }
  await tablesReady;
}

/** Test hook: forget that the tables were created and when the last sweep ran. */
export function resetLoginLockoutStateForTests() {
  tablesReady = null;
  lastSweepAt = 0;
}

export async function assertLoginNotLocked(email: string, req: Request) {
  await ensureLockoutTables();
  const { emailKey, ipKey } = getLoginLockoutKeys(email, req);
  const ip = getClientIp(req);
  const result = await pool.query(
    `
      select l.email
      from public.auth_account_lockouts l
      where l.locked_until > now()
        and (
          l.email = $1
          or (
            l.email = $2
            and not exists (
              select 1
              from public.auth_login_known_sources k
              where k.email = $2
                and k.ip = $3
                and k.last_success_at > now() - make_interval(days => $4)
            )
          )
        )
      limit 1
    `,
    [ipKey, emailKey, ip ?? '', LOGIN_KNOWN_SOURCE_DAYS],
  );
  if (result.rows[0]) {
    throw new ApiError(423, ACCOUNT_LOCKED_MESSAGE);
  }
}

async function bumpFailedAttempts(key: string, userId: string | null, maxFailures: number, resetNotifiedEachCycle: boolean) {
  // For the per-IP key notified_at only marks that the lock was audit-logged, so it resets with
  // each new cycle. For the per-email key it is kept, so the owner gets at most one email per hour.
  const result = await pool.query(
    `
      insert into public.auth_account_lockouts (email, user_id, failed_attempts, last_failed_at)
      values ($1, $2, 1, now())
      on conflict (email) do update set
        user_id = coalesce(public.auth_account_lockouts.user_id, excluded.user_id),
        failed_attempts = case
          when public.auth_account_lockouts.locked_until is not null and public.auth_account_lockouts.locked_until > now() then public.auth_account_lockouts.failed_attempts
          when public.auth_account_lockouts.last_failed_at is null or public.auth_account_lockouts.last_failed_at < now() - interval '15 minutes' then 1
          else public.auth_account_lockouts.failed_attempts + 1
        end,
        last_failed_at = now(),
        locked_until = case
          when public.auth_account_lockouts.locked_until is not null and public.auth_account_lockouts.locked_until > now() then public.auth_account_lockouts.locked_until
          when public.auth_account_lockouts.last_failed_at >= now() - interval '15 minutes' and public.auth_account_lockouts.failed_attempts + 1 >= $3 then now() + interval '15 minutes'
          else null
        end,
        notified_at = case
          when not $4::boolean then public.auth_account_lockouts.notified_at
          when public.auth_account_lockouts.last_failed_at >= now() - interval '15 minutes' and public.auth_account_lockouts.failed_attempts + 1 >= $3 then public.auth_account_lockouts.notified_at
          else null
        end
      returning failed_attempts, locked_until, notified_at
    `,
    [key, userId, maxFailures, resetNotifiedEachCycle],
  );
  return result.rows[0] as { failed_attempts?: number; locked_until?: string | null; notified_at?: string | null } | undefined;
}

/** Claims the hourly lockout email for this key. True only for the one caller that may send it. */
async function claimLockoutEmail(emailKey: string) {
  const result = await pool.query(
    `
      update public.auth_account_lockouts
      set notified_at = now()
      where email = $1
        and (notified_at is null or notified_at < now() - interval '1 hour')
      returning email
    `,
    [emailKey],
  );
  return Boolean(result.rows[0]);
}

let lastSweepAt = 0;

/**
 * Deletes lockout rows that no longer do anything (window over, lock expired, no recent email)
 * and known sources older than 30 days. Runs at most every few minutes per process, from the
 * failed-login path, so rotating IPs cannot grow the table without bound.
 */
export async function sweepExpiredLoginLockouts(now = Date.now()) {
  if (now - lastSweepAt < LOGIN_LOCKOUT_SWEEP_INTERVAL_MS) return false;
  lastSweepAt = now;
  await pool.query(
    `
      delete from public.auth_account_lockouts
      where (locked_until is null or locked_until < now())
        and (last_failed_at is null or last_failed_at < now() - interval '15 minutes')
        and (notified_at is null or notified_at < now() - interval '1 hour')
    `,
  );
  await pool.query(
    'delete from public.auth_login_known_sources where last_success_at < now() - make_interval(days => $1)',
    [LOGIN_KNOWN_SOURCE_DAYS],
  );
  return true;
}

export async function recordFailedLogin(email: string, userId: string | null, req: Request) {
  await ensureLockoutTables();
  const { emailKey, ipKey } = getLoginLockoutKeys(email, req);
  const ipState = await bumpFailedAttempts(ipKey, userId, LOGIN_LOCKOUT_PER_IP_MAX_FAILURES, true);
  const emailState = await bumpFailedAttempts(emailKey, userId, LOGIN_LOCKOUT_PER_EMAIL_MAX_FAILURES, false);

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

  if (emailState?.locked_until && await claimLockoutEmail(emailKey)) {
    const lockedUntil = new Date(emailState.locked_until);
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

  await sweepExpiredLoginLockouts().catch((error) => {
    log('warn', 'auth.lockout_sweep_failed', { error: serializeError(error) });
  });
}

/**
 * After a correct password: clear this source's failures and remember it as a known source.
 * The per-email counter is left to expire on its own, so a merchant logging in does not hand
 * someone guessing from other IPs a fresh batch of tries.
 */
export async function clearFailedLogin(email: string, req: Request, userId: string | null = null) {
  await ensureLockoutTables();
  const { ipKey } = getLoginLockoutKeys(email, req);
  await pool.query('delete from public.auth_account_lockouts where email = $1', [ipKey]);
  const ip = getClientIp(req);
  if (ip) {
    await pool.query(
      `
        insert into public.auth_login_known_sources (email, ip, user_id, last_success_at)
        values ($1, $2, $3, now())
        on conflict (email, ip) do update set
          last_success_at = now(),
          user_id = coalesce(excluded.user_id, public.auth_login_known_sources.user_id)
      `,
      [email, ip, userId],
    );
  }
}
