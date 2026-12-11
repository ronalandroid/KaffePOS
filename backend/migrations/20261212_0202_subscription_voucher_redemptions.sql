-- Records which subscription voucher a settled payment used.
--
-- Vouchers themselves stay code constants (backend/src/lib/subscriptionBilling.ts); this table only
-- records redemptions. activatePaidSubscription writes one row per paid session that carried a
-- voucher, after rechecking eligibility under the per-user activation lock:
--   status 'redeemed'   the voucher applied and counts as used;
--   status 'ineligible' the payment settled at the discounted price but the user had already paid
--                       or redeemed a once-per-user voucher. Kept for admin review; nothing is
--                       charged or refunded automatically.
-- The partial unique index allows one 'redeemed' once-per-user voucher (NGOPIHEMAT) per user.

create table if not exists public.subscription_voucher_redemptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  voucher_code text not null,
  payment_session_id uuid references public.subscription_payment_sessions(id) on delete set null,
  payment_ref text,
  discount_amount integer not null default 0,
  once_per_user boolean not null default false,
  status text not null default 'redeemed',
  redeemed_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'subscription_voucher_redemptions_status_check'
  ) then
    alter table public.subscription_voucher_redemptions
      add constraint subscription_voucher_redemptions_status_check
      check (status in ('redeemed', 'ineligible'));
  end if;
end $$;

create unique index if not exists subscription_voucher_redemptions_session_key
  on public.subscription_voucher_redemptions (payment_session_id);

create unique index if not exists subscription_voucher_redemptions_once_per_user_key
  on public.subscription_voucher_redemptions (user_id, voucher_code)
  where once_per_user and status = 'redeemed';

create index if not exists subscription_voucher_redemptions_user_idx
  on public.subscription_voucher_redemptions (user_id, voucher_code);
