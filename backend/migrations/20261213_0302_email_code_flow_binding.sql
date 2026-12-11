-- Bind each email verification code to the flow that requested it.
--
-- createEmailCode (backend/src/core/email.ts) returns an opaque flow token to the screen that
-- asked for the code and stores only its sha256 hash here. POST /api/auth/verification/confirm
-- needs that token back, so a code requested by someone else (for example an owner sign-up code
-- for an email a cashier login uses) cannot be typed into another person's code screen.
-- Codes stored before this column existed have no hash and can no longer be confirmed; they
-- expire within minutes and the screen offers a new code.
--
-- Every statement is idempotent.

alter table public.email_verification_codes
  add column if not exists flow_token_hash text;

create index if not exists email_verification_codes_flow_idx
  on public.email_verification_codes (email, flow_token_hash);
