import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const file = resolve(process.cwd(), 'backend/migrations/20261212_0201_end_unpaid_trial_auto_billing.sql');
const sql = readFileSync(file, 'utf8');
const code = sql
  .split('\n')
  .filter((line) => !line.trim().startsWith('--'))
  .join('\n')
  .replace(/\s+/g, ' ')
  .toLowerCase();

describe('cleanup of the old trial auto-conversion', () => {
  it('only ends active, unpaid kopi_susu rows written by the old auto-billing', () => {
    const subscriptionUpdate = code.slice(code.indexOf('with unpaid_auto'), code.indexOf('update public.profiles'));
    for (const predicate of [
      "s.status = 'active'",
      "s.plan = 'kopi_susu'",
      "s.billing_cycle = 'monthly'",
      "s.payment_method = 'auto_billing'",
      "s.payment_ref like 'auto-kopi-susu-%'",
      'coalesce(s.amount_paid, 0) = 0',
    ]) {
      expect(subscriptionUpdate).toContain(predicate);
    }
    // A subscription with any successful non-zero payment is never touched.
    expect(subscriptionUpdate).toMatch(/not exists \( select 1 from public\.payment_history ph where ph\.status = 'success' and ph\.amount > 0/);
    expect(subscriptionUpdate).toContain("set status = 'cancelled'");
  });

  it('moves the owner back to the free plan only when nothing else is active', () => {
    const profileUpdate = code.slice(code.indexOf('update public.profiles'), code.indexOf('update public.payment_history'));
    expect(profileUpdate).toContain("tier = 'basic'");
    expect(profileUpdate).toContain('is_pro = false');
    expect(profileUpdate).toContain('pro_plan = null');
    expect(profileUpdate).toContain('where p.id in (select user_id from ended)');
    expect(profileUpdate).toMatch(/not exists \( select 1 from public\.subscriptions other where other\.user_id = p\.id and other\.status = 'active'/);
  });

  it('cancels only the pending Rp49.000 auto-billing bills', () => {
    const billUpdate = code.slice(code.indexOf('update public.payment_history'));
    for (const predicate of [
      "status = 'pending'",
      "payment_method = 'auto_billing'",
      "plan = 'kopi_susu'",
      'amount = 49000',
      "payment_ref like 'auto-kopi-susu-%'",
    ]) {
      expect(billUpdate).toContain(predicate);
    }
    expect(billUpdate).toContain("set status = 'cancelled'");
  });

  it('is non-destructive and the user-facing note follows the copy rules', () => {
    expect(code).not.toMatch(/\b(delete from|drop table|drop column|truncate)\b/);
    expect(sql).not.toContain('—');
    expect(sql).toContain('Setelah trial, akun kembali ke Secangkir gratis dan tidak ada tagihan.');
  });
});
