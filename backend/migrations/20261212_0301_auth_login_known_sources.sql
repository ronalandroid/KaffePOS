-- Failed-login lockout hardening.
--
-- auth_login_known_sources remembers the client IPs that logged in successfully to an account
-- (kept 30 days). The per-email lockout ceiling only refuses logins from IPs that are not on
-- this list, so a third party spreading wrong passwords over many IPs can slow down unknown
-- sources but cannot keep the merchant out of a device they already use.
--
-- The index on auth_account_lockouts supports the periodic sweep that deletes expired rows
-- (one row per email + IP would otherwise grow without bound).
--
-- Every statement is idempotent.

create table if not exists public.auth_login_known_sources (
  email text not null,
  ip text not null,
  user_id uuid,
  last_success_at timestamptz not null default now(),
  primary key (email, ip)
);

create index if not exists auth_login_known_sources_last_success_idx
  on public.auth_login_known_sources (last_success_at);

create index if not exists auth_account_lockouts_last_failed_idx
  on public.auth_account_lockouts (last_failed_at);
