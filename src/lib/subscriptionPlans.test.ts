import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PRICING_SUB_HEADLINE, SUBSCRIPTION_PLANS, TRIAL_MESSAGE } from './subscriptionPlans';

// When a trial ends the account drops to free Secangkir and nothing is charged automatically.
const AUTO_CHARGE = /otomatis\s*(menjadi|masuk|Rp)|setelah itu mulai Rp/i;

describe('trial copy', () => {
  it('says the trial ends on the free Secangkir plan instead of a paid plan', () => {
    const copy = [TRIAL_MESSAGE, PRICING_SUB_HEADLINE, ...SUBSCRIPTION_PLANS.secangkir.features].join(' ');
    expect(copy).toContain('Secangkir gratis');
    expect(copy).not.toMatch(AUTO_CHARGE);
  });

  it.each([
    'src/components/dashboard/Dashboard.tsx',
    'src/components/settings/SubscriptionSection.tsx',
    'src/components/subscription/PricingPage.tsx',
    'backend/src/core/billing.ts',
    'backend/src/core/helpers.ts',
  ])('%s does not promise an automatic charge after the trial', (file) => {
    const source = readFileSync(resolve(process.cwd(), file), 'utf8');
    expect(source).not.toMatch(AUTO_CHARGE);
  });
});
