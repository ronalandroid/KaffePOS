-- One row per email verification flow (a sign-up, an owner sign-up for an email a cashier login
-- uses, or a code requested from the login screen).
--
-- The flow is keyed by the sha256 hash of the flow token that only the requesting screen holds
-- (email_verification_codes.flow_token_hash points at it). The password chosen at sign-up is kept
-- here, per flow, and only the flow whose token and code are confirmed sets the login password.
-- A second sign-up for the same email starts its own flow and cannot change another flow's
-- password, and resending a code needs the flow token, so nobody who only knows the email can
-- reissue or cancel someone else's code.
--
-- public.pending_owner_email_claims (keyed by email) is no longer read or written. Codes issued
-- before this table existed have no flow row and can no longer be confirmed; they expire within
-- minutes and the person signs up again.
--
-- Every statement is idempotent.

create table if not exists public.email_verification_flows (
  flow_token_hash text primary key,
  email text not null,
  purpose text not null,
  password_hash text,
  display_name text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists email_verification_flows_email_idx
  on public.email_verification_flows (email);

create index if not exists email_verification_flows_expires_idx
  on public.email_verification_flows (expires_at);
