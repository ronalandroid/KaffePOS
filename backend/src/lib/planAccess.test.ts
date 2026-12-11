import { describe, expect, it } from 'vitest';
// Parity check against the rules the app uses to hide paid features.
import { buildSubscriptionAccess } from '../../../src/lib/subscriptionAccess';
import { hasPlanFeature, resolveAccessPlan, type PlanProfile } from './planAccess';

const NOW = new Date('2026-12-11T00:00:00.000Z');
const FUTURE = '2027-01-11T00:00:00.000Z';
const PAST = '2026-12-01T00:00:00.000Z';

const profiles: Record<string, PlanProfile> = {
  free: { tier: 'free', is_pro: false, pro_plan: null, pro_expires_at: null },
  activeTrial: { tier: 'pro', is_pro: true, pro_plan: 'secangkir', pro_expires_at: FUTURE },
  expiredTrial: { tier: 'pro', is_pro: true, pro_plan: 'secangkir', pro_expires_at: PAST },
  kopiSusu: { tier: 'pro', is_pro: true, pro_plan: 'kopi_susu', pro_expires_at: FUTURE },
  signature: { tier: 'pro', is_pro: true, pro_plan: 'signature', pro_expires_at: FUTURE },
  expiredSignature: { tier: 'pro', is_pro: true, pro_plan: 'signature', pro_expires_at: PAST },
  founder: { tier: 'pro', is_pro: true, pro_plan: 'founder', pro_expires_at: null },
  paidUnknownPlan: { tier: 'pro', is_pro: true, pro_plan: 'legacy', pro_expires_at: null },
};

describe('server plan access matches the app rules', () => {
  for (const [name, profile] of Object.entries(profiles)) {
    it(`${name}`, () => {
      const app = buildSubscriptionAccess(profile as never, NOW);
      expect(resolveAccessPlan(profile, NOW)).toBe(app.accessPlan);
      expect(hasPlanFeature(profile, 'multi_cashier', NOW)).toBe(app.features.multi_cashier);
      expect(hasPlanFeature(profile, 'multi_outlet', NOW)).toBe(app.features.multi_outlet);
    });
  }

  it('denies multi cashier and multi outlet to free, Kopi Susu and expired accounts', () => {
    for (const name of ['free', 'expiredTrial', 'kopiSusu', 'expiredSignature']) {
      expect(hasPlanFeature(profiles[name], 'multi_cashier', NOW)).toBe(false);
      expect(hasPlanFeature(profiles[name], 'multi_outlet', NOW)).toBe(false);
    }
  });
});
