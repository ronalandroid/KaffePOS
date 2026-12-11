-- Allow notifications.type = 'loyalty' (Kopi Passport reward alert, routes/loyalty.helpers.ts).
-- The old list was re-created by the startup schema bootstrap on every boot and did not include
-- 'loyalty', so the stamp that unlocked a reward failed with a check_violation. The startup
-- bootstrap now only adds this constraint when it is missing, so this migration owns the list.
-- Keep it in sync with NOTIFICATION_TYPES in backend/src/schema-bootstrap.ts.

alter table public.notifications
  drop constraint if exists notifications_type_check;

alter table public.notifications
  add constraint notifications_type_check
  check (type in ('system', 'info', 'success', 'warning', 'error', 'challenge', 'stock', 'business_alert', 'gamification', 'loyalty'));

-- Tracks which version of the startup schema bootstrap already ran, so later boots can skip
-- the ALTER TABLE statements (and their ACCESS EXCLUSIVE locks) entirely.
create table if not exists public.schema_bootstrap_state (
  id text primary key,
  checksum text not null,
  applied_at timestamptz not null default now()
);
