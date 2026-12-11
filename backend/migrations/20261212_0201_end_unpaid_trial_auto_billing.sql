-- Undo the old trial auto-conversion for accounts converted before the trial fix.
--
-- Until commit 01610a2, syncProfileSubscriptionState (backend/src/core/helpers.ts, as on
-- fix/post-insforge-cleanup) turned every expired Secangkir trial into:
--   * an ACTIVE public.subscriptions row: plan 'kopi_susu', billing_cycle 'monthly',
--     amount_paid 0, payment_amount 49000, payment_method 'auto_billing',
--     payment_ref 'AUTO-KOPI-SUSU-<user8>-<ms>', converted_from_subscription_id = the trial row;
--   * a PENDING public.payment_history row: plan 'kopi_susu', billing_cycle 'monthly',
--     amount 49000, payment_method 'auto_billing', the same payment_ref.
-- Nothing was ever charged for these. The owner decision is that a trial ends on the free
-- Secangkir plan, so these rows are ended and their bills cancelled.
--
-- Only rows with that exact shape are touched. A subscription is skipped if any successful,
-- non-zero payment is recorded against its payment_ref or id, so a paid subscription is never
-- ended. Paid activations use other payment methods and refs and are not matched at all.
-- Safe to re-run: the second run finds nothing active or pending to change.

-- 1. End the unpaid auto-converted subscriptions and move their owners back to the free plan.
with unpaid_auto as (
  select s.id, s.user_id
  from public.subscriptions s
  where s.status = 'active'
    and s.plan = 'kopi_susu'
    and s.billing_cycle = 'monthly'
    and s.payment_method = 'auto_billing'
    and s.payment_ref like 'AUTO-KOPI-SUSU-%'
    and coalesce(s.amount_paid, 0) = 0
    and not exists (
      select 1
      from public.payment_history ph
      where ph.status = 'success'
        and ph.amount > 0
        and (ph.payment_ref = s.payment_ref or ph.subscription_id = s.id)
    )
),
ended as (
  update public.subscriptions s
  set
    status = 'cancelled',
    expires_at = case when s.expires_at is null or s.expires_at > now() then now() else s.expires_at end,
    updated_at = now()
  from unpaid_auto u
  where s.id = u.id
  returning s.id, s.user_id
)
update public.profiles p
set
  tier = 'basic',
  tier_expires_at = null,
  is_pro = false,
  pro_plan = null,
  pro_order_id = null,
  pro_activated_at = null,
  pro_expires_at = null,
  updated_at = now()
where p.id in (select user_id from ended)
  -- Leave a profile alone if the user still has another live subscription (for example a paid one).
  and not exists (
    select 1
    from public.subscriptions other
    where other.user_id = p.id
      and other.status = 'active'
      and other.id not in (select id from ended)
      and (other.expires_at is null or other.expires_at > now())
  );

-- 2. Cancel every still-pending Rp49.000 bill the auto-conversion created, including ones whose
--    subscription was already replaced by a real payment.
update public.payment_history
set
  status = 'cancelled',
  payment_note = 'Dibatalkan. Setelah trial, akun kembali ke Secangkir gratis dan tidak ada tagihan.'
where status = 'pending'
  and payment_method = 'auto_billing'
  and plan = 'kopi_susu'
  and billing_cycle = 'monthly'
  and amount = 49000
  and payment_ref like 'AUTO-KOPI-SUSU-%';
