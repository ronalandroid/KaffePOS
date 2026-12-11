import { describe, expect, it } from 'vitest';
import { prepareSubscriptionCheckout } from './billing';

type Row = Record<string, unknown>;

/** In-memory subscription_payment_sessions + redemptions answering the queries prepareSubscriptionCheckout sends. */
class CheckoutDbStub {
  sessions: Row[] = [];
  redemptions: Row[] = [];
  queries: string[] = [];

  addSession(row: Partial<Row>) {
    this.sessions.push({
      id: `s-${this.sessions.length + 1}`,
      user_id: 'user-1',
      plan: 'kopi_susu',
      billing_cycle: 'monthly',
      amount: 49000,
      subscription_id: null,
      internal_status: 'pending',
      transaction_status: 'pending',
      expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      created_at: new Date(Date.now() + this.sessions.length).toISOString(),
      metadata: { voucherCode: '' },
      ...row,
    });
  }

  private isOpen(row: Row) {
    const status = String(row.internal_status ?? row.transaction_status);
    return row.subscription_id == null
      && ['pending', 'unknown'].includes(status)
      && (row.expires_at == null || new Date(String(row.expires_at)).getTime() > Date.now());
  }

  private voucherOf(row: Row) {
    return String((row.metadata as Row | undefined)?.voucherCode ?? '');
  }

  async query(sql: string, params: unknown[] = []) {
    const q = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    this.queries.push(q);
    if (q.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (q.includes('as voucher_code') && q.includes('and plan = $2')) {
      const rows = this.sessions
        .filter((row) => row.user_id === params[0] && row.plan === params[1] && row.billing_cycle === params[2] && this.isOpen(row))
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        .map((row) => ({ ...row, voucher_code: this.voucherOf(row) }));
      return { rows };
    }
    if (q.startsWith('update public.subscription_payment_sessions')) {
      const ids = params[0] as string[];
      for (const row of this.sessions) {
        if (ids.includes(String(row.id)) && row.subscription_id == null) {
          row.internal_status = 'cancelled';
          row.transaction_status = 'superseded';
        }
      }
      return { rows: [] };
    }
    if (q.startsWith('select 1 from public.subscription_voucher_redemptions')) {
      const used = this.redemptions.some((row) => row.user_id === params[0] && row.voucher_code === params[1] && row.status === 'redeemed')
        || this.sessions.some((row) => row.user_id === params[0] && this.voucherOf(row) === params[1]
          && (row.subscription_id != null || ['paid', 'settlement'].includes(String(row.internal_status ?? row.transaction_status))));
      return { rows: used ? [{ '?column?': 1 }] : [] };
    }
    if (q.startsWith('select 1 from public.subscription_payment_sessions')) {
      const open = this.sessions.some((row) => row.user_id === params[0] && this.voucherOf(row) === params[1] && this.isOpen(row));
      return { rows: open ? [{ '?column?': 1 }] : [] };
    }
    throw new Error(`Unexpected query: ${q}`);
  }
}

const base = { userId: 'user-1', plan: 'kopi_susu', billingCycle: 'monthly', amount: 49000, voucherCode: '' };

describe('prepareSubscriptionCheckout', () => {
  it('locks the user checkout before reading sessions', async () => {
    const db = new CheckoutDbStub();
    await prepareSubscriptionCheckout(db, base);
    expect(db.queries[0]).toContain("'subscription-checkout:'");
  });

  it('reuses the open session for the same plan and cycle even when another method is picked', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'qris-session', payment_method: 'qris', metadata: { voucherCode: '', selectedPaymentMethod: 'qris' } });

    const reused = await prepareSubscriptionCheckout(db, base);

    expect(reused?.id).toBe('qris-session');
    expect(reused).not.toHaveProperty('voucher_code');
    expect(db.sessions[0].internal_status).toBe('pending');
  });

  it('supersedes an older open session for the same plan and cycle when the amount changes', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'old', amount: 49000 });
    db.addSession({ id: 'other-plan', plan: 'signature', amount: 129000 });

    const reused = await prepareSubscriptionCheckout(db, { ...base, amount: 39000, voucherCode: 'NGOPIHEMAT' });

    expect(reused).toBeNull();
    expect(db.sessions.find((row) => row.id === 'old')).toMatchObject({ internal_status: 'cancelled', transaction_status: 'superseded' });
    expect(db.sessions.find((row) => row.id === 'other-plan')?.internal_status).toBe('pending');
  });

  it('refuses NGOPIHEMAT while another NGOPIHEMAT session is still open', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'ngopi-signature', plan: 'signature', amount: 119000, metadata: { voucherCode: 'NGOPIHEMAT' } });

    await expect(prepareSubscriptionCheckout(db, { ...base, amount: 39000, voucherCode: 'ngopihemat' })).rejects.toMatchObject({
      status: 409,
      message: expect.stringContaining('sedang dipakai di pembayaran lain yang belum selesai'),
    });
  });

  it('refuses NGOPIHEMAT once it has been redeemed or paid', async () => {
    const redeemed = new CheckoutDbStub();
    redeemed.redemptions.push({ user_id: 'user-1', voucher_code: 'NGOPIHEMAT', status: 'redeemed' });
    await expect(prepareSubscriptionCheckout(redeemed, { ...base, amount: 39000, voucherCode: 'NGOPIHEMAT' })).rejects.toMatchObject({ status: 400 });

    const paid = new CheckoutDbStub();
    paid.addSession({ id: 'paid', internal_status: 'paid', transaction_status: 'paid', metadata: { voucherCode: 'NGOPIHEMAT' } });
    await expect(prepareSubscriptionCheckout(paid, { ...base, amount: 39000, voucherCode: 'NGOPIHEMAT' })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('sudah pernah kamu pakai'),
    });
  });

  it('reuses the same NGOPIHEMAT checkout instead of refusing it', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'ngopi', amount: 39000, metadata: { voucherCode: 'NGOPIHEMAT' } });

    const reused = await prepareSubscriptionCheckout(db, { ...base, amount: 39000, voucherCode: 'NGOPIHEMAT' });
    expect(reused?.id).toBe('ngopi');
  });

  it('lets a reusable voucher open a new checkout without the once-per-user checks', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'sig10', plan: 'signature', billing_cycle: 'yearly', amount: 1174000, metadata: { voucherCode: 'SIGNATURE10' } });

    const result = await prepareSubscriptionCheckout(db, { ...base, plan: 'signature', amount: 116100, voucherCode: 'SIGNATURE10' });
    expect(result).toBeNull();
    expect(db.queries.some((q) => q.includes('subscription_voucher_redemptions'))).toBe(false);
  });
});
