-- Owner sign-ups for an email that an owner typed in as a cashier login.
--
-- Cashier logins are now created unverified, and a cashier verifies the email on first login.
-- Until then, the real owner of that address can still sign up as an owner: the sign-up is kept
-- here and only takes the email over from the unverified cashier login after the code sent to
-- that email is confirmed (purpose 'owner_claim' in email_verification_codes).
--
-- Every statement is idempotent.

create table if not exists public.pending_owner_email_claims (
  email text primary key,
  password_hash text not null,
  display_name text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists pending_owner_email_claims_expires_idx
  on public.pending_owner_email_claims (expires_at);
