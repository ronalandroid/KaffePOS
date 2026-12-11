import { describe, expect, it } from 'vitest';
import {
  isCreatingCheckoutSession,
  isSupersededCheckoutSession,
  prepareSubscriptionCheckout,
  relabelReusedCheckoutMethod,
} from './billing';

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
      && ['pending', 'unknown', 'creating'].includes(status)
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
    if (q.startsWith('update public.subscription_payment_sessions set payment_method = $2')) {
      const row = this.sessions.find((entry) => entry.id === params[0]);
      if (!row) return { rows: [] };
      row.payment_method = params[1];
      row.va_number = null;
      row.qr_string = null;
      row.metadata = { ...(row.metadata as Row), selectedPaymentMethod: params[2] };
      return { rows: [{ ...row }] };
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

  it('returns a session still being created so the caller can refuse a duplicate gateway call', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'creating', internal_status: 'creating', transaction_status: 'creating' });

    const result = await prepareSubscriptionCheckout(db, base);

    expect(result?.id).toBe('creating');
    expect(isCreatingCheckoutSession(result)).toBe(true);
  });

  it('ignores a creating session whose lease ran out', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'stale', internal_status: 'creating', transaction_status: 'creating', expires_at: new Date(Date.now() - 1000).toISOString() });

    expect(await prepareSubscriptionCheckout(db, base)).toBeNull();
  });

  it('counts a NGOPIHEMAT session still being created as open', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'creating-sig', plan: 'signature', amount: 119000, internal_status: 'creating', transaction_status: 'creating', metadata: { voucherCode: 'NGOPIHEMAT' } });

    await expect(prepareSubscriptionCheckout(db, { ...base, amount: 39000, voucherCode: 'NGOPIHEMAT' })).rejects.toMatchObject({ status: 409 });
  });
});

describe('relabelReusedCheckoutMethod', () => {
  it('stores the newly picked method and drops the old VA number and QR string', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'bca', payment_method: 'bca_va', va_number: '8800123', qr_string: null, metadata: { voucherCode: '', selectedPaymentMethod: 'bca_va' } });

    const row = await relabelReusedCheckoutMethod(db, { ...db.sessions[0] }, { paymentMethod: 'qris', paymentMethodLabel: 'qris' });

    expect(row).toMatchObject({ id: 'bca', payment_method: 'qris', va_number: null, qr_string: null });
    expect((db.sessions[0].metadata as Row).selectedPaymentMethod).toBe('qris');
  });

  it('leaves the session alone when the method did not change', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'qris', payment_method: 'qris' });

    const row = await relabelReusedCheckoutMethod(db, { ...db.sessions[0] }, { paymentMethod: 'qris', paymentMethodLabel: 'qris' });

    expect(row.id).toBe('qris');
    expect(db.queries).toHaveLength(0);
  });
});

describe('isSupersededCheckoutSession', () => {
  it('recognises a superseded session even after a later status overwrote transaction_status', () => {
    expect(isSupersededCheckoutSession({ transaction_status: 'superseded' })).toBe(true);
    expect(isSupersededCheckoutSession({ transaction_status: 'expired', metadata: { supersededAt: '2026-12-01T00:00:00Z' } })).toBe(true);
    expect(isSupersededCheckoutSession({ transaction_status: 'expired', metadata: {} })).toBe(false);
    expect(isSupersededCheckoutSession(null)).toBe(false);
  });
});
