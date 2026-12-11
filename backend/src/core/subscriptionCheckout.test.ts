import { describe, expect, it } from 'vitest';
import type { PoolClient } from './db';
import {
  holdDuplicateCheckoutPayment,
  isCreatingCheckoutSession,
  isSupersededCheckoutSession,
  lockCheckoutChainForSettlement,
  prepareSubscriptionCheckout,
  relabelReusedCheckoutMethod,
} from './billing';

type Row = Record<string, unknown>;

/** In-memory subscription_payment_sessions + redemptions answering the queries prepareSubscriptionCheckout sends. */
class CheckoutDbStub {
  sessions: Row[] = [];
  redemptions: Row[] = [];
  queries: string[] = [];
  rowLocks: string[][] = [];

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
    if (q.includes("transaction_status = 'create_failed'") && q.startsWith('select id from')) {
      const rows = this.sessions.filter((row) => row.user_id === params[0] && row.plan === params[1] && row.billing_cycle === params[2]
        && row.subscription_id == null && row.transaction_status === 'create_failed'
        && !(row.metadata as Row | undefined)?.supersededBySessionId
        && Date.now() - new Date(String(row.created_at)).getTime() < Number(params[3]) * 60_000);
      return { rows: rows.map((row) => ({ id: row.id })) };
    }
    if (q.startsWith('select id from public.subscription_payment_sessions where id = any($1::uuid[]) order by id for update')) {
      this.rowLocks.push([...(params[0] as string[])]);
      return { rows: [] };
    }
    if (q.startsWith('update public.subscription_payment_sessions') && q.includes("'linkedafterfailureat'")) {
      const ids = params[0] as string[];
      for (const row of this.sessions) {
        if (ids.includes(String(row.id)) && row.subscription_id == null && !(row.metadata as Row | undefined)?.supersededBySessionId) {
          row.metadata = { ...(row.metadata as Row), supersededBySessionId: params[1], linkedAfterFailureAt: 'now' };
        }
      }
      return { rows: [] };
    }
    if (q.startsWith('update public.subscription_payment_sessions')) {
      const ids = params[0] as string[];
      for (const row of this.sessions) {
        if (ids.includes(String(row.id)) && row.subscription_id == null) {
          row.internal_status = 'cancelled';
          row.transaction_status = 'superseded';
          row.metadata = { ...(row.metadata as Row), supersededAt: 'now', supersededBySessionId: params[1] ?? null };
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
    expect((db.sessions.find((row) => row.id === 'old')?.metadata as Row).supersededBySessionId).toBeNull();
    expect(db.sessions.find((row) => row.id === 'other-plan')?.internal_status).toBe('pending');
  });

  it('links a superseded session to the session that replaces it', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'old', amount: 49000, internal_status: 'creating', transaction_status: 'creating' });

    await prepareSubscriptionCheckout(db, { ...base, amount: 44000, voucherCode: 'KOPI10', supersededBySessionId: 'new-session' });

    expect(db.sessions[0]).toMatchObject({ internal_status: 'cancelled', transaction_status: 'superseded' });
    expect((db.sessions[0].metadata as Row).supersededBySessionId).toBe('new-session');
    const supersede = db.queries.find((q) => q.includes("'supersededbysessionid'"));
    expect(supersede).toContain('and subscription_id is null');
  });

  it('locks the sessions it changes in id order before updating them', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'b-old', amount: 49000 });
    db.addSession({ id: 'a-failed', amount: 44000, internal_status: 'failed', transaction_status: 'create_failed', metadata: { voucherCode: 'KOPI10' } });

    await prepareSubscriptionCheckout(db, { ...base, amount: 39000, voucherCode: 'NGOPIHEMAT', supersededBySessionId: 'new-session' });

    expect(db.rowLocks).toEqual([['b-old', 'a-failed']]);
    const lock = db.queries.findIndex((q) => q.includes('order by id for update'));
    const firstUpdate = db.queries.findIndex((q) => q.startsWith('update public.subscription_payment_sessions'));
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(firstUpdate);
  });

  it('links a superseder that failed to the retry, so the older link and the retry stay one chain', async () => {
    const db = new CheckoutDbStub();
    // A was shown to the payer, then superseded by B; B failed at Mayar or while storing its link.
    db.addSession({ id: 'a', amount: 49000, internal_status: 'cancelled', transaction_status: 'superseded', metadata: { voucherCode: '', supersededBySessionId: 'b' } });
    db.addSession({ id: 'b', amount: 44000, internal_status: 'failed', transaction_status: 'create_failed', metadata: { voucherCode: 'KOPI10' } });

    const reused = await prepareSubscriptionCheckout(db, { ...base, amount: 44000, voucherCode: 'KOPI10', supersededBySessionId: 'c' });

    expect(reused).toBeNull();
    const b = db.sessions.find((row) => row.id === 'b')!;
    expect(b).toMatchObject({ internal_status: 'failed', transaction_status: 'create_failed' });
    expect((b.metadata as Row).supersededBySessionId).toBe('c');
    // A keeps its own link to B, so A, B and C form one chain.
    expect((db.sessions.find((row) => row.id === 'a')!.metadata as Row).supersededBySessionId).toBe('b');
  });

  it('leaves failed sessions alone when they are old, already linked, or for another plan', async () => {
    const db = new CheckoutDbStub();
    db.addSession({ id: 'old-failed', transaction_status: 'create_failed', internal_status: 'failed', created_at: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString() });
    db.addSession({ id: 'linked-failed', transaction_status: 'create_failed', internal_status: 'failed', metadata: { voucherCode: '', supersededBySessionId: 'x' } });
    db.addSession({ id: 'plan-failed', plan: 'signature', transaction_status: 'create_failed', internal_status: 'failed' });

    await prepareSubscriptionCheckout(db, { ...base, supersededBySessionId: 'c' });

    expect((db.sessions[0].metadata as Row).supersededBySessionId).toBeUndefined();
    expect((db.sessions[1].metadata as Row).supersededBySessionId).toBe('x');
    expect((db.sessions[2].metadata as Row).supersededBySessionId).toBeUndefined();
    expect(db.rowLocks).toEqual([]);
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

/** Answers the queries holdDuplicateCheckoutPayment sends; `siblings` is what the chain query returns. */
function holdClient(siblings: Row[], options: { alreadyMarked?: boolean } = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      const q = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      calls.push({ sql: q, params });
      if (q.startsWith('with recursive chain')) return { rows: [{ id: 'sess-old', subscription_id: null, internal_status: 'paid' }, ...siblings] };
      if (q.includes("'manualreview', 'duplicate_checkout_payment'")) {
        return { rows: options.alreadyMarked ? [] : [{ id: params[0] }] };
      }
      return { rows: [] };
    },
  };
  return { client: client as unknown as PoolClient, calls };
}

describe('holdDuplicateCheckoutPayment', () => {
  const input = { userId: 'user-1', sessionId: 'sess-old', paymentRef: 'MAYAR-KOPM-old' };

  it('holds a payment for a session whose checkout chain was already credited, and tells the user once', async () => {
    const { client, calls } = holdClient([
      { id: 'sess-new', subscription_id: 'sub-1', internal_status: 'paid', transaction_status: 'settlement' },
    ]);

    const result = await holdDuplicateCheckoutPayment(client, input);

    expect(result).toEqual({ held: true, duplicateOfSessionId: 'sess-new' });
    expect(calls[0].sql).toContain("'subscription-activation:'");
    const chain = calls.find((call) => call.sql.startsWith('with recursive chain'));
    expect(chain?.params).toEqual(['sess-old', 'user-1', 20]);
    expect(chain?.sql).toContain("s.metadata->>'supersededbysessionid' = cs.id::text");
    expect(chain?.sql).toContain("cs.metadata->>'supersededbysessionid' = s.id::text");
    const mark = calls.find((call) => call.sql.includes("'manualreview', 'duplicate_checkout_payment'"));
    expect(mark?.params).toEqual(['sess-old', 'sess-new']);
    expect(mark?.sql).toContain('and subscription_id is null');
    const notification = calls.find((call) => call.sql.startsWith('insert into public.notifications'));
    expect(notification?.params[2]).toBe('Pembayaran kedua belum ditambahkan');
    expect(String(notification?.params[3])).toContain('MAYAR-KOPM-old');
    expect(calls.some((call) => call.sql.includes("'closedbypaidsessionid'"))).toBe(false);
  });

  it('does not notify again when a webhook retry hits a payment already held', async () => {
    const { client, calls } = holdClient(
      [{ id: 'sess-new', subscription_id: 'sub-1', internal_status: 'paid' }],
      { alreadyMarked: true },
    );

    const result = await holdDuplicateCheckoutPayment(client, input);

    expect(result.held).toBe(true);
    expect(calls.some((call) => call.sql.startsWith('insert into public.notifications'))).toBe(false);
  });

  it('lets the first paid session of a chain through and closes the chain sessions still open', async () => {
    const { client, calls } = holdClient([
      { id: 'sess-new', subscription_id: null, internal_status: 'pending', transaction_status: 'pending' },
      { id: 'sess-older', subscription_id: null, internal_status: 'expired', transaction_status: 'expired' },
    ]);

    const result = await holdDuplicateCheckoutPayment(client, input);

    expect(result).toEqual({ held: false, duplicateOfSessionId: null });
    const close = calls.find((call) => call.sql.includes("'closedbypaidsessionid'"));
    expect(close?.params).toEqual([['sess-new'], 'sess-old']);
    expect(close?.sql).toContain("transaction_status = 'superseded'");
    expect(calls.some((call) => call.sql.startsWith('insert into public.notifications'))).toBe(false);
  });

  it('does nothing extra for a session that was never part of a chain', async () => {
    const { client, calls } = holdClient([]);

    const result = await holdDuplicateCheckoutPayment(client, input);

    expect(result.held).toBe(false);
    expect(calls.some((call) => call.sql.startsWith('update'))).toBe(false);
  });

  it('takes the activation lock, then locks every chain row in id order, before deciding', async () => {
    const { client, calls } = holdClient([
      { id: 'sess-new', subscription_id: null, internal_status: 'pending', transaction_status: 'pending' },
    ]);

    await holdDuplicateCheckoutPayment(client, input);

    expect(calls[0].sql).toContain("'subscription-activation:'");
    expect(calls[1].sql.startsWith('with recursive chain')).toBe(true);
    expect(calls[2].sql).toContain('order by id for update');
    expect(calls[2].params).toEqual([['sess-old', 'sess-new']]);
    // Read again under the lock; no new session showed up, so nothing else is locked.
    expect(calls[3].sql.startsWith('with recursive chain')).toBe(true);
    expect(calls.filter((call) => call.sql.includes('order by id for update'))).toHaveLength(1);
    const close = calls.findIndex((call) => call.sql.includes("'closedbypaidsessionid'"));
    expect(close).toBeGreaterThan(3);
  });
});

describe('lockCheckoutChainForSettlement', () => {
  it('locks a session that joined the chain between the read and the lock', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    let reads = 0;
    const client = {
      async query(sql: string, params: unknown[] = []) {
        const q = sql.replace(/\s+/g, ' ').trim().toLowerCase();
        calls.push({ sql: q, params });
        if (q.startsWith('with recursive chain')) {
          reads += 1;
          return { rows: reads === 1 ? [{ id: 'a' }, { id: 'b' }] : [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
        }
        return { rows: [] };
      },
    };

    const chain = await lockCheckoutChainForSettlement(client, { userId: 'user-1', sessionId: 'a' });

    expect(chain.map((row) => row.id)).toEqual(['a', 'b', 'c']);
    expect(calls.filter((call) => call.sql.includes('order by id for update')).map((call) => call.params[0])).toEqual([['a', 'b'], ['c']]);
  });
});
