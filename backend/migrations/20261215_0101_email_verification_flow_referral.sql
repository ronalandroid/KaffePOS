-- The referral code that came with a sign-up request is kept on that sign-up's verification flow.
-- When a flow is confirmed, the account takes its sign-up data (name, username, store name, trial
-- start, referral) from that flow only, so nothing an earlier sign-up for the same email chose
-- survives on the confirmed account.
--
-- Expired flow rows are deleted by the backend when a new flow starts (see
-- backend/src/lib/emailVerificationFlow.ts); the expires_at index below already exists.
--
-- Every statement is idempotent.

alter table public.email_verification_flows
  add column if not exists referral_code text;

create index if not exists email_verification_flows_expires_idx
  on public.email_verification_flows (expires_at);
