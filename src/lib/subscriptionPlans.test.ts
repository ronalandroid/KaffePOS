import { describe, expect, it } from 'vitest';
import { SUBSCRIPTION_PLANS, TRIAL_MESSAGE } from './subscriptionPlans';

describe('trial copy', () => {
  it('says the trial ends on the free Secangkir plan instead of a paid plan', () => {
    const copy = [TRIAL_MESSAGE, ...SUBSCRIPTION_PLANS.secangkir.features].join(' ');
    expect(copy).toContain('Secangkir gratis');
    expect(copy).not.toMatch(/otomatis (menjadi|Rp)/i);
  });
});
