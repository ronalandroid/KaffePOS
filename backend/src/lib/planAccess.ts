/**
 * Server-side copy of the plan rules in src/lib/subscriptionAccess.ts (buildSubscriptionAccess).
 * The frontend hides paid features; these checks stop a free or expired account from getting
 * them by calling the API directly. Keep the two in sync.
 */
import type { PoolClient } from 'pg';
import { ApiError } from '../core/errors';
import { syncProfileSubscriptionState } from '../core/helpers';

export type PlanId = 'secangkir' | 'kopi_susu' | 'signature' | 'founder';
export type PlanFeature = 'multi_cashier' | 'multi_outlet';

const PLAN_ORDER: PlanId[] = ['secangkir', 'kopi_susu', 'signature', 'founder'];

const FEATURE_PLAN_REQUIREMENTS: Record<PlanFeature, PlanId> = {
  multi_cashier: 'signature',
  multi_outlet: 'signature',
};

const FEATURE_DENIED_MESSAGES: Record<PlanFeature, string> = {
  multi_cashier: 'Akun kasir ada di paket Signature. Upgrade paket untuk menambah kasir.',
  multi_outlet: 'Tambah outlet ada di paket Signature. Upgrade paket untuk membuka outlet baru.',
};

export type PlanProfile = {
  tier?: unknown;
  is_pro?: unknown;
  pro_plan?: unknown;
  pro_expires_at?: unknown;
  tier_expires_at?: unknown;
};

function isPlanId(value: unknown): value is PlanId {
  return typeof value === 'string' && (PLAN_ORDER as string[]).includes(value);
}

/** Same result as accessPlan in buildSubscriptionAccess: an active trial counts as Signature. */
export function resolveAccessPlan(profile: PlanProfile | null | undefined, now = new Date()): PlanId {
  if (!profile) return 'secangkir';
  const rawExpiry = profile.pro_expires_at || profile.tier_expires_at || null;
  const expired = rawExpiry ? new Date(String(rawExpiry)).getTime() <= now.getTime() : false;
  const hasPaidTier = profile.tier === 'pro' || profile.is_pro === true;
  if (expired || !hasPaidTier) return 'secangkir';

  const plan: PlanId = isPlanId(profile.pro_plan) ? profile.pro_plan : 'founder';
  const hasActiveTrial = plan === 'secangkir' && Boolean(rawExpiry);
  return hasActiveTrial ? 'signature' : plan;
}

export function hasPlanFeature(profile: PlanProfile | null | undefined, feature: PlanFeature, now = new Date()) {
  return PLAN_ORDER.indexOf(resolveAccessPlan(profile, now)) >= PLAN_ORDER.indexOf(FEATURE_PLAN_REQUIREMENTS[feature]);
}

/** Throws 403 with an upgrade message when the owner's current plan lacks the feature. */
export async function assertPlanFeature(client: PoolClient, ownerId: string, feature: PlanFeature) {
  await syncProfileSubscriptionState(client, ownerId);
  const result = await client.query(
    `
      select tier, is_pro, pro_plan, pro_expires_at, tier_expires_at
      from public.profiles
      where id = $1
      limit 1
    `,
    [ownerId],
  );
  if (!hasPlanFeature(result.rows[0], feature)) {
    throw new ApiError(403, FEATURE_DENIED_MESSAGES[feature]);
  }
}
