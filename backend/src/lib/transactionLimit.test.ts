import { describe, expect, it } from 'vitest';
import { FREE_MONTHLY_TRANSACTION_LIMIT, resolveMonthlyTransactionLimit } from './transactionLimit';

const now = new Date('2026-12-11T05:00:00.000Z');
const future = '2027-01-11T05:00:00.000Z';
const past = '2026-12-01T05:00:00.000Z';

describe('resolveMonthlyTransactionLimit', () => {
  it('limits a free Secangkir owner to 100 sales a month', () => {
    expect(FREE_MONTHLY_TRANSACTION_LIMIT).toBe(100);
    expect(resolveMonthlyTransactionLimit({ tier: 'free', is_pro: false, pro_plan: null }, now)).toBe(100);
    expect(resolveMonthlyTransactionLimit(null, now)).toBe(100);
  });

  it('gives an active trial unlimited sales', () => {
    expect(resolveMonthlyTransactionLimit({ tier: 'pro', is_pro: true, pro_plan: 'secangkir', pro_expires_at: future }, now)).toBe(-1);
  });

  it('drops an ended trial back to the free limit', () => {
    expect(resolveMonthlyTransactionLimit({ tier: 'pro', is_pro: true, pro_plan: 'secangkir', pro_expires_at: past }, now)).toBe(100);
  });

  it('gives active paid plans unlimited sales and expired ones the free limit', () => {
    for (const plan of ['kopi_susu', 'signature', 'founder']) {
      expect(resolveMonthlyTransactionLimit({ tier: 'pro', is_pro: true, pro_plan: plan, pro_expires_at: future }, now)).toBe(-1);
      expect(resolveMonthlyTransactionLimit({ tier: 'pro', is_pro: true, pro_plan: plan, pro_expires_at: past }, now)).toBe(100);
    }
  });

  it('matches the cashier UI for a pro tier without a plan name (treated as Founder)', () => {
    expect(resolveMonthlyTransactionLimit({ tier: 'pro', is_pro: true, pro_plan: null, pro_expires_at: null }, now)).toBe(-1);
  });

  it('reads tier_expires_at when pro_expires_at is empty', () => {
    expect(resolveMonthlyTransactionLimit({ tier: 'pro', pro_plan: 'signature', pro_expires_at: null, tier_expires_at: past }, now)).toBe(100);
  });
});
