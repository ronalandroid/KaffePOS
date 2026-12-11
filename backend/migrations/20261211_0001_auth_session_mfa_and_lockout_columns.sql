-- Auth hardening columns.
--
-- 1. app_auth_sessions.mfa_verified_at: admin routes now require a TOTP/backup code per
--    session (POST /api/admin/mfa/verify stamps it), not just an enrolled MFA secret.
-- 2. admin_mfa_settings and auth_account_lockouts: the code has always used enabled_at,
--    backup_code_hashes and notified_at, but databases provisioned from backend/bootstrap got
--    tables without them (the runtime "create table if not exists" then does nothing). Add them
--    here so admin MFA and failed-login tracking work on every database.
--
-- Every statement is idempotent.

alter table public.app_auth_sessions
  add column if not exists mfa_verified_at timestamptz;

create table if not exists public.admin_mfa_settings (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  secret text not null,
  enabled_at timestamptz,
  backup_code_hashes text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.admin_mfa_settings
  add column if not exists enabled_at timestamptz,
  add column if not exists backup_code_hashes text[] not null default '{}';

create table if not exists public.auth_account_lockouts (
  email text primary key,
  user_id uuid,
  failed_attempts integer not null default 0,
  locked_until timestamptz,
  last_failed_at timestamptz,
  notified_at timestamptz
);

alter table public.auth_account_lockouts
  add column if not exists notified_at timestamptz;
