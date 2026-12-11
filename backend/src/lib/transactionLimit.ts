/**
 * Monthly transaction limit of the free plan (Secangkir), enforced at checkout.
 *
 * Mirrors buildSubscriptionAccess() in src/lib/subscriptionAccess.ts so the server
 * blocks exactly what the cashier UI blocks:
 * - an expired subscription or trial drops to Secangkir, limited to 100 sales a month
 * - an active trial (tier pro, plan secangkir, expiry set) gets Signature access, unlimited
 * - an active paid plan (Kopi Susu, Signature, Founder) is unlimited
 */
export const FREE_MONTHLY_TRANSACTION_LIMIT = 100;
export const PLAN_LIMIT_REACHED_CODE = 'PLAN_LIMIT_REACHED';

const PLAN_IDS = new Set(['secangkir', 'kopi_susu', 'signature', 'founder']);

export type PlanProfile = {
  tier?: unknown;
  is_pro?: unknown;
  pro_plan?: unknown;
  pro_expires_at?: unknown;
  tier_expires_at?: unknown;
} | null | undefined;

/** Returns the monthly sale limit for the store owner's profile, or -1 for unlimited. */
export function resolveMonthlyTransactionLimit(profile: PlanProfile, now = new Date()): number {
  if (!profile) return FREE_MONTHLY_TRANSACTION_LIMIT;

  const rawExpiry = profile.pro_expires_at || profile.tier_expires_at || null;
  if (rawExpiry) {
    const expiresAt = new Date(String(rawExpiry)).getTime();
    if (Number.isFinite(expiresAt) && expiresAt <= now.getTime()) {
      return FREE_MONTHLY_TRANSACTION_LIMIT;
    }
  }

  const hasPaidTier = profile.tier === 'pro' || profile.is_pro === true;
  if (!hasPaidTier) return FREE_MONTHLY_TRANSACTION_LIMIT;

  const plan = typeof profile.pro_plan === 'string' && PLAN_IDS.has(profile.pro_plan)
    ? profile.pro_plan
    : 'founder';
  if (plan !== 'secangkir') return -1;

  // Secangkir with an expiry date is the active trial, which unlocks Signature access.
  return rawExpiry ? -1 : FREE_MONTHLY_TRANSACTION_LIMIT;
}

export function buildTransactionLimitMessage(limit: number) {
  return `Paket Secangkir sudah mencapai ${limit} transaksi bulan ini. Upgrade ke Kopi Susu untuk lanjut mencatat transaksi.`;
}
