import { describe, expect, it } from 'vitest';
import { activatePaidSubscription, buildSubscriptionQuoteForUser } from './billing';
import type { PoolClient } from './db';

type QueryResult = { rows: Record<string, unknown>[] };

class BillingClientStub {
  readonly profile = {
    id: 'user-1',
    email: 'owner@kaffepos.test',
    username: 'owner',
    display_name: 'Owner',
  };
  readonly store = { id: 'store-1' };
  readonly sessions = new Map<string, Record<string, unknown>>();
  readonly subscriptions: Record<string, unknown>[] = [];
  readonly paymentHistory: Record<string, unknown>[] = [];
  readonly notifications: Record<string, unknown>[] = [];
  readonly redemptions: Record<string, unknown>[] = [];
  cancelledActiveSubscriptions = 0;
  /** Simulates a database where migration 20261212_0202 (voucher redemptions) was never applied. */
  redemptionsTableMissing = false;

  constructor() {
    this.sessions.set('session-1', {
      id: 'session-1',
      user_id: 'user-1',
      subscription_id: null,
    });
  }

  readonly activationLocks: unknown[] = [];
  readonly queryLog: string[] = [];
  private lockTail: Promise<void> = Promise.resolve();

  /**
   * Runs fn as one transaction. pg_advisory_xact_lock waits for the previous holder's transaction
   * to finish, like Postgres releasing the lock at commit.
   */
  async transaction<T>(fn: (client: PoolClient) => Promise<T>) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const tx = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('pg_advisory_xact_lock')) {
          this.activationLocks.push(params[0]);
          const previous = this.lockTail;
          this.lockTail = previous.then(() => released);
          await previous;
          return { rows: [] };
        }
        return this.query(sql, params);
      },
    };
    try {
      return await fn(tx as unknown as PoolClient);
    } finally {
      release();
    }
  }

  async query(sql: string, params: unknown[] = []): Promise<QueryResult> {
    const normalizedSql = sql.replace(/\s+/g, ' ').trim().toLowerCase();
    this.queryLog.push(normalizedSql);
    // Yield like a real round trip, so concurrent activations interleave between statements.
    await new Promise((resolve) => setImmediate(resolve));

    if (normalizedSql.includes('pg_advisory_xact_lock')) {
      this.activationLocks.push(params[0]);
      return { rows: [] };
    }

    if (/^(savepoint|release savepoint|rollback to savepoint) /.test(normalizedSql)) {
      return { rows: [] };
    }

    if (this.redemptionsTableMissing && normalizedSql.includes('subscription_voucher_redemptions')) {
      throw new Error('relation "public.subscription_voucher_redemptions" does not exist');
    }

    if (normalizedSql.includes('from public.profiles') && normalizedSql.includes('where id = $1')) {
      return { rows: params[0] === this.profile.id ? [this.profile] : [] };
    }

    if (normalizedSql.includes("as voucher_code") && normalizedSql.includes('from public.subscription_payment_sessions where id = $1')) {
      const session = this.sessions.get(String(params[0]));
      const metadata = (session?.metadata ?? {}) as Record<string, unknown>;
      const quote = (metadata.quote ?? {}) as Record<string, unknown>;
      return { rows: session ? [{ voucher_code: metadata.voucherCode ?? '', discount: String(quote.discount ?? 0) }] : [] };
    }

    if (normalizedSql.startsWith('select 1 from public.subscription_voucher_redemptions')) {
      const [userId, code, sessionId, paymentRef] = params;
      const redeemed = this.redemptions.some((row) =>
        row.user_id === userId && row.voucher_code === code && row.status === 'redeemed' && row.payment_session_id !== sessionId);
      const paid = this.paymentHistory.some((row) =>
        row.user_id === userId && row.status === 'success' && Number(row.amount) > 0 && row.payment_ref !== paymentRef);
      return { rows: redeemed || paid ? [{ '?column?': 1 }] : [] };
    }

    if (normalizedSql.startsWith('insert into public.subscription_voucher_redemptions')) {
      const [userId, code, sessionId, paymentRef, discount, oncePerUser, status] = params;
      if (!this.redemptions.some((row) => row.payment_session_id === sessionId)) {
        this.redemptions.push({ user_id: userId, voucher_code: code, payment_session_id: sessionId, payment_ref: paymentRef, discount_amount: discount, once_per_user: oncePerUser, status });
      }
      return { rows: [] };
    }

    if (normalizedSql.includes('from public.subscription_payment_sessions ps join public.subscriptions s')) {
      const session = this.sessions.get(String(params[0]));
      const subscription = this.subscriptions.find((row) => row.id === session?.subscription_id);
      return { rows: subscription ? [subscription] : [] };
    }

    if (normalizedSql.includes('from public.subscriptions s') && normalizedSql.includes('and s.payment_ref = $2')) {
      return {
        rows: this.subscriptions.filter(
          (row) => row.user_id === params[0] && row.payment_ref === params[1],
        ).slice(0, 1),
      };
    }

    if (normalizedSql.includes('and plan = $2') && normalizedSql.includes('order by expires_at desc')) {
      return {
        rows: this.subscriptions
          .filter((row) =>
            row.user_id === params[0] &&
            row.status === 'active' &&
            row.plan === params[1] &&
            !['free', 'lifetime'].includes(String(row.billing_cycle)) &&
            row.payment_method !== 'auto_billing' &&
            row.expires_at != null &&
            new Date(String(row.expires_at)).getTime() > Date.now())
          .sort((a, b) => new Date(String(b.expires_at)).getTime() - new Date(String(a.expires_at)).getTime())
          .slice(0, 1),
      };
    }

    if (normalizedSql.includes('from public.stores')) {
      return { rows: [this.store] };
    }

    if (normalizedSql.startsWith('update public.subscriptions')) {
      this.cancelledActiveSubscriptions += this.subscriptions.filter(
        (row) => row.user_id === params[0] && row.status === 'active',
      ).length;
      for (const row of this.subscriptions) {
        if (row.user_id === params[0] && row.status === 'active') {
          row.status = 'cancelled';
        }
      }
      return { rows: [] };
    }

    if (normalizedSql.startsWith('insert into public.subscriptions')) {
      const subscription = {
        id: `subscription-${this.subscriptions.length + 1}`,
        user_id: params[0],
        store_id: params[1],
        tier: params[2],
        period: params[3],
        plan: params[4],
        billing_cycle: params[5],
        status: 'active',
        activated_at: params[6],
        expires_at: params[7],
        payment_amount: params[9],
        payment_method: params[10],
        payment_note: params[11],
        payment_ref: params[12],
        created_at: params[6],
        updated_at: params[6],
      };
      this.subscriptions.push(subscription);
      return { rows: [subscription] };
    }

    if (normalizedSql.includes('from public.payment_history')) {
      return {
        rows: this.paymentHistory.filter(
          (row) => row.user_id === params[0] && row.payment_ref === params[1],
        ).slice(0, 1),
      };
    }

    if (normalizedSql.startsWith('insert into public.payment_history')) {
      this.paymentHistory.push({
        id: `payment-${this.paymentHistory.length + 1}`,
        user_id: params[0],
        subscription_id: params[1],
        plan: params[2],
        billing_cycle: params[3],
        amount: params[4],
        payment_method: params[5],
        payment_note: params[6],
        payment_ref: params[7],
        status: 'success',
        paid_at: params[8],
      });
      return { rows: [] };
    }

    if (normalizedSql.startsWith('update public.subscription_payment_sessions')) {
      const session = this.sessions.get(String(params[0]));
      if (session) {
        session.subscription_id = params[1];
        session.transaction_status = 'settlement';
        session.paid_at ??= params[2];
        session.settled_at ??= params[2];
      }
      return { rows: [] };
    }

    if (normalizedSql.includes('from public.subscriptions') && normalizedSql.includes('order by activated_at')) {
      return { rows: this.subscriptions.slice(-1) };
    }

    if (normalizedSql.startsWith('update public.profiles')) {
      return { rows: [] };
    }

    if (normalizedSql.startsWith('insert into public.notifications')) {
      this.notifications.push({
        user_id: params[0],
        title: params[1],
        message: params[2],
        type: params[3],
        metadata: params[4],
      });
      return { rows: [] };
    }

    throw new Error(`Unexpected query: ${normalizedSql}`);
  }
}

function createPayload(overrides: Partial<Parameters<typeof activatePaidSubscription>[1]> = {}) {
  return {
    userId: 'user-1',
    plan: 'kopi_susu' as const,
    billingCycle: 'monthly' as const,
    paymentAmount: 49000,
    paymentMethod: 'qris',
    paymentRef: 'SUB-KOPI-SUSU-MONTHLY-user-1-1',
    paymentNote: 'Midtrans qris (sandbox)',
    paidAt: '2026-05-09T10:00:00.000Z',
    sessionId: 'session-1',
    ...overrides,
  };
}

describe('activatePaidSubscription idempotency', () => {
  it('does not duplicate subscriptions or payment history for duplicate payment_ref activation', async () => {
    const client = new BillingClientStub();

    await activatePaidSubscription(client as unknown as PoolClient, createPayload());
    await activatePaidSubscription(client as unknown as PoolClient, createPayload());

    expect(client.subscriptions).toHaveLength(1);
    expect(client.paymentHistory).toHaveLength(1);
    expect(client.sessions.get('session-1')?.subscription_id).toBe('subscription-1');
  });

  it('does not create another subscription or payment history when session already has a subscription', async () => {
    const client = new BillingClientStub();

    await activatePaidSubscription(client as unknown as PoolClient, createPayload());
    await activatePaidSubscription(client as unknown as PoolClient, createPayload({
      paymentRef: 'SUB-KOPI-SUSU-MONTHLY-user-1-duplicate-delivery',
    }));

    expect(client.subscriptions).toHaveLength(1);
    expect(client.paymentHistory).toHaveLength(1);
    expect(client.paymentHistory[0].payment_ref).toBe('SUB-KOPI-SUSU-MONTHLY-user-1-1');
    expect(client.sessions.get('session-1')?.subscription_id).toBe('subscription-1');
  });

  it('activates a lifetime (beli putus) plan with no expiry', async () => {
    const client = new BillingClientStub();

    await activatePaidSubscription(client as unknown as PoolClient, createPayload({
      plan: 'signature',
      billingCycle: 'lifetime',
      paymentMethod: 'manual_transfer',
      paymentRef: 'MANUAL-LIFETIME-1',
    }));

    expect(client.subscriptions).toHaveLength(1);
    expect(client.subscriptions[0].plan).toBe('signature');
    expect(client.subscriptions[0].billing_cycle).toBe('lifetime');
    // Null expiry = permanent access: isSubscriptionExpired treats it as never expiring.
    expect(client.subscriptions[0].expires_at).toBeNull();
  });
});

describe('activatePaidSubscription renewal', () => {
  const DAY = 24 * 60 * 60 * 1000;

  function seedActive(client: BillingClientStub, row: Partial<Record<string, unknown>>) {
    client.subscriptions.push({
      id: 'subscription-existing',
      user_id: 'user-1',
      plan: 'signature',
      billing_cycle: 'yearly',
      status: 'active',
      payment_ref: 'OLD-REF',
      ...row,
    });
  }

  it('adds the new period after the current expiry when the same plan is renewed early', async () => {
    const client = new BillingClientStub();
    const currentExpiry = new Date(Date.now() + 6 * DAY);
    seedActive(client, { expires_at: currentExpiry.toISOString() });

    await activatePaidSubscription(client as unknown as PoolClient, createPayload({
      plan: 'signature',
      billingCycle: 'yearly',
      paymentAmount: 1199000,
      paymentRef: 'RENEW-SIGNATURE-YEARLY',
    }));

    const renewed = client.subscriptions.find((row) => row.payment_ref === 'RENEW-SIGNATURE-YEARLY');
    const expected = new Date(currentExpiry);
    expected.setDate(expected.getDate() + 365);
    expect(renewed?.expires_at).toBe(expected.toISOString());
    expect(client.subscriptions.find((row) => row.id === 'subscription-existing')?.status).toBe('cancelled');
  });

  it('gives a second paid session for the same plan its own full period', async () => {
    const client = new BillingClientStub();
    client.sessions.set('session-2', { id: 'session-2', user_id: 'user-1', subscription_id: null });

    await activatePaidSubscription(client as unknown as PoolClient, createPayload({ paymentRef: 'QRIS-1' }));
    await activatePaidSubscription(client as unknown as PoolClient, createPayload({ paymentRef: 'VA-1', sessionId: 'session-2' }));

    const first = client.subscriptions.find((row) => row.payment_ref === 'QRIS-1');
    const second = client.subscriptions.find((row) => row.payment_ref === 'VA-1');
    const gap = new Date(String(second?.expires_at)).getTime() - new Date(String(first?.expires_at)).getTime();
    expect(Math.round(gap / DAY)).toBe(30);
  });

  it('starts from now when the current subscription is a different plan', async () => {
    const client = new BillingClientStub();
    seedActive(client, { plan: 'kopi_susu', billing_cycle: 'monthly', expires_at: new Date(Date.now() + 20 * DAY).toISOString() });

    const before = Date.now();
    await activatePaidSubscription(client as unknown as PoolClient, createPayload({
      plan: 'signature',
      billingCycle: 'monthly',
      paymentRef: 'UPGRADE-SIGNATURE',
    }));

    const upgraded = client.subscriptions.find((row) => row.payment_ref === 'UPGRADE-SIGNATURE');
    const days = (new Date(String(upgraded?.expires_at)).getTime() - before) / DAY;
    expect(Math.round(days)).toBe(30);
  });

  it('does not extend from an expired subscription', async () => {
    const client = new BillingClientStub();
    seedActive(client, { plan: 'kopi_susu', billing_cycle: 'monthly', expires_at: new Date(Date.now() - 2 * DAY).toISOString() });

    const before = Date.now();
    await activatePaidSubscription(client as unknown as PoolClient, createPayload({ paymentRef: 'AFTER-EXPIRY' }));

    const renewed = client.subscriptions.find((row) => row.payment_ref === 'AFTER-EXPIRY');
    const days = (new Date(String(renewed?.expires_at)).getTime() - before) / DAY;
    expect(Math.round(days)).toBe(30);
  });
});

describe('activatePaidSubscription locking and admin start date', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('takes a per-user activation lock before reading any subscription', async () => {
    const client = new BillingClientStub();
    await activatePaidSubscription(client as unknown as PoolClient, createPayload());

    expect(client.activationLocks).toEqual(['user-1']);
    expect(client.queryLog[0]).toContain('pg_advisory_xact_lock');
    expect(client.queryLog[0]).toContain("'subscription-activation:'");
  });

  it('keeps both paid periods when two sessions for the same plan settle at the same moment', async () => {
    const client = new BillingClientStub();
    client.sessions.set('session-2', { id: 'session-2', user_id: 'user-1', subscription_id: null });

    await Promise.all([
      client.transaction((tx) => activatePaidSubscription(tx, createPayload({ paymentRef: 'QRIS-1' }))),
      client.transaction((tx) => activatePaidSubscription(tx, createPayload({ paymentRef: 'VA-1', sessionId: 'session-2' }))),
    ]);

    const active = client.subscriptions.filter((row) => row.status === 'active');
    expect(active).toHaveLength(1);
    const days = (new Date(String(active[0].expires_at)).getTime() - Date.now()) / DAY;
    expect(Math.round(days)).toBe(60);
    expect(client.paymentHistory).toHaveLength(2);
  });

  it('starts from now when extendSamePlan is false, even with an active period of the same plan', async () => {
    const client = new BillingClientStub();
    client.subscriptions.push({
      id: 'subscription-existing', user_id: 'user-1', plan: 'kopi_susu', billing_cycle: 'monthly',
      status: 'active', payment_ref: 'OLD-REF', expires_at: new Date(Date.now() + 20 * DAY).toISOString(),
    });

    const before = Date.now();
    await activatePaidSubscription(client as unknown as PoolClient, createPayload({
      paymentRef: 'MANUAL-1', sessionId: null, paymentMethod: 'manual_transfer', extendSamePlan: false,
    }));

    const manual = client.subscriptions.find((row) => row.payment_ref === 'MANUAL-1');
    expect(Math.round((new Date(String(manual?.expires_at)).getTime() - before) / DAY)).toBe(30);
    expect(client.queryLog.some((sql) => sql.includes('order by expires_at desc'))).toBe(false);
  });

  it('does not carry over days from an unpaid trial auto-conversion row', async () => {
    const client = new BillingClientStub();
    client.subscriptions.push({
      id: 'subscription-auto', user_id: 'user-1', plan: 'kopi_susu', billing_cycle: 'monthly',
      status: 'active', payment_ref: 'AUTO-KOPI-SUSU-user-1-1', payment_method: 'auto_billing',
      expires_at: new Date(Date.now() + 25 * DAY).toISOString(),
    });

    const before = Date.now();
    await activatePaidSubscription(client as unknown as PoolClient, createPayload({ paymentRef: 'FIRST-PAID' }));

    const paid = client.subscriptions.find((row) => row.payment_ref === 'FIRST-PAID');
    expect(Math.round((new Date(String(paid?.expires_at)).getTime() - before) / DAY)).toBe(30);
  });
});

describe('voucher redemption at settlement', () => {
  function voucherSession(client: BillingClientStub, id: string, voucherCode: string, discount = 10000) {
    client.sessions.set(id, {
      id, user_id: 'user-1', subscription_id: null,
      metadata: { voucherCode, quote: { discount } },
    });
  }

  it('records NGOPIHEMAT as redeemed when the first paid session settles', async () => {
    const client = new BillingClientStub();
    voucherSession(client, 'session-v1', 'NGOPIHEMAT');

    await activatePaidSubscription(client as unknown as PoolClient, createPayload({
      sessionId: 'session-v1', paymentRef: 'NGOPI-1', paymentAmount: 39000,
    }));

    expect(client.redemptions).toEqual([
      expect.objectContaining({ voucher_code: 'NGOPIHEMAT', payment_session_id: 'session-v1', status: 'redeemed', once_per_user: true, discount_amount: 10000 }),
    ]);
  });

  it('marks a second NGOPIHEMAT payment ineligible at settlement but still activates it', async () => {
    const client = new BillingClientStub();
    voucherSession(client, 'session-v1', 'NGOPIHEMAT');
    voucherSession(client, 'session-v2', 'NGOPIHEMAT');

    await activatePaidSubscription(client as unknown as PoolClient, createPayload({ sessionId: 'session-v1', paymentRef: 'NGOPI-1', paymentAmount: 39000 }));
    await activatePaidSubscription(client as unknown as PoolClient, createPayload({ sessionId: 'session-v2', paymentRef: 'NGOPI-2', paymentAmount: 39000 }));

    expect(client.redemptions.map((row) => [row.payment_session_id, row.status])).toEqual([
      ['session-v1', 'redeemed'],
      ['session-v2', 'ineligible'],
    ]);
    expect(client.paymentHistory).toHaveLength(2);
    expect(client.sessions.get('session-v2')?.subscription_id).toBeTruthy();
  });

  it('rechecks eligibility against an earlier paid payment and ignores a duplicate delivery', async () => {
    const client = new BillingClientStub();
    voucherSession(client, 'session-v1', 'NGOPIHEMAT');

    await activatePaidSubscription(client as unknown as PoolClient, createPayload());
    await activatePaidSubscription(client as unknown as PoolClient, createPayload({ sessionId: 'session-v1', paymentRef: 'NGOPI-1' }));
    await activatePaidSubscription(client as unknown as PoolClient, createPayload({ sessionId: 'session-v1', paymentRef: 'NGOPI-1-replay' }));

    // The first payment (no voucher) was paid, so NGOPIHEMAT is no longer eligible; the replay adds nothing.
    expect(client.redemptions).toEqual([expect.objectContaining({ payment_session_id: 'session-v1', status: 'ineligible' })]);
  });

  it('still activates a paid voucher session when the redemption bookkeeping fails', async () => {
    const client = new BillingClientStub();
    client.redemptionsTableMissing = true;
    voucherSession(client, 'session-v1', 'NGOPIHEMAT');

    const result = await activatePaidSubscription(client as unknown as PoolClient, createPayload({
      sessionId: 'session-v1', paymentRef: 'NGOPI-1', paymentAmount: 39000,
    }));

    expect(result.subscription).toBeTruthy();
    expect(client.paymentHistory).toHaveLength(1);
    expect(client.sessions.get('session-v1')?.subscription_id).toBeTruthy();
    const savepointAt = client.queryLog.indexOf('savepoint subscription_voucher_redemption');
    const rollbackAt = client.queryLog.indexOf('rollback to savepoint subscription_voucher_redemption');
    expect(savepointAt).toBeGreaterThanOrEqual(0);
    expect(rollbackAt).toBeGreaterThan(savepointAt);
    expect(client.queryLog).not.toContain('release savepoint subscription_voucher_redemption');
  });

  it('releases the voucher savepoint when the redemption is recorded', async () => {
    const client = new BillingClientStub();
    voucherSession(client, 'session-v1', 'NGOPIHEMAT');

    await activatePaidSubscription(client as unknown as PoolClient, createPayload({ sessionId: 'session-v1', paymentRef: 'NGOPI-1' }));

    expect(client.queryLog).toContain('release savepoint subscription_voucher_redemption');
    expect(client.queryLog).not.toContain('rollback to savepoint subscription_voucher_redemption');
  });

  it('records a reusable voucher such as SIGNATURE10 as redeemed even on a renewal', async () => {
    const client = new BillingClientStub();
    voucherSession(client, 'session-sig', 'SIGNATURE10', 12900);

    await activatePaidSubscription(client as unknown as PoolClient, createPayload({ paymentRef: 'FIRST' }));
    await activatePaidSubscription(client as unknown as PoolClient, createPayload({ plan: 'signature', sessionId: 'session-sig', paymentRef: 'SIG-1' }));

    expect(client.redemptions).toEqual([expect.objectContaining({ voucher_code: 'SIGNATURE10', status: 'redeemed', once_per_user: false })]);
  });
});

describe('buildSubscriptionQuoteForUser', () => {
  function historyDb(rows: Record<string, unknown>[]) {
    const calls: { sql: string; params: unknown[] }[] = [];
    const db = {
      async query(sql: string, params: unknown[] = []) {
        calls.push({ sql: sql.replace(/\s+/g, ' ').trim().toLowerCase(), params });
        return { rows };
      },
    };
    return { db: db as unknown as PoolClient, calls };
  }
  const payload = { plan: 'kopi_susu' as const, billingCycle: 'monthly' as const, paymentMethod: 'qris' as const, voucherCode: 'NGOPIHEMAT' };

  it('gives NGOPIHEMAT to a user with no successful paid subscription', async () => {
    const { db, calls } = historyDb([]);
    const quote = await buildSubscriptionQuoteForUser(db, 'user-1', payload);
    expect(quote.total).toBe(39000);
    expect(calls[0].sql).toContain('from public.payment_history');
    expect(calls[0].sql).toContain("status = 'success'");
    expect(calls[0].sql).toContain('amount > 0');
    expect(calls[0].params).toEqual(['user-1']);
  });

  it('refuses NGOPIHEMAT on a renewal with a 400', async () => {
    const { db } = historyDb([{ '?column?': 1 }]);
    await expect(buildSubscriptionQuoteForUser(db, 'user-1', payload)).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('langganan berbayar pertama'),
    });
  });

  it('skips the history lookup when no voucher is entered', async () => {
    const { db, calls } = historyDb([]);
    const quote = await buildSubscriptionQuoteForUser(db, 'user-1', { ...payload, voucherCode: '' });
    expect(quote.total).toBe(49000);
    expect(calls).toHaveLength(0);
  });
});
