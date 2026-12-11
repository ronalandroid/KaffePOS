/**
 * Checkout chain settlement against a real Postgres.
 *
 * Runs the real settlement SQL (Mayar webhook, POST /api/payments/:id/check, runSubscriptionCheckout,
 * holdDuplicateCheckoutPayment, activatePaidSubscription) on a fresh database built by
 * backend/scripts/run-migrations.mjs (backend/bootstrap, then backend/migrations). Only the Mayar
 * API is faked.
 *
 * Needs the embedded-postgres package, which is not a dependency of this repo. Without it the
 * suite is skipped, not failed. To run it:
 *
 *   mkdir -p /tmp/kaffepos-pg && cd /tmp/kaffepos-pg && npm init -y && npm install embedded-postgres pg
 *   KAFFEPOS_EMBEDDED_PG_DIR=/tmp/kaffepos-pg \
 *     npx vitest run --config vitest.backend.config.ts backend/src/core/billingChain.pg.test.ts
 *
 * KAFFEPOS_EMBEDDED_PG_PORT picks the port (default: a free-looking one in 55400-55499). The server
 * uses a throwaway data directory and is stopped after the suite.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type EmbeddedPostgresInstance = {
  initialise(): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  createDatabase(name: string): Promise<void>;
};
type EmbeddedPostgresClass = new (options: Record<string, unknown>) => EmbeddedPostgresInstance;

async function loadEmbeddedPostgres(): Promise<EmbeddedPostgresClass | null> {
  const dir = process.env.KAFFEPOS_EMBEDDED_PG_DIR;
  try {
    const require = createRequire(dir ? join(resolve(dir), 'index.js') : import.meta.url);
    const mod = await import(pathToFileURL(require.resolve('embedded-postgres')).href);
    return (mod.default ?? mod) as EmbeddedPostgresClass;
  } catch {
    return null;
  }
}

const EmbeddedPostgres = await loadEmbeddedPostgres();

const mayar = vi.hoisted(() => ({
  createPayment: vi.fn(),
  checkTransactionStatus: vi.fn(),
  verifyCallback: vi.fn(),
}));

vi.mock('../payments/payment-provider.factory', () => ({
  getActivePaymentProviderName: () => 'mayar',
  createPaymentProvider: () => ({ providerName: 'mayar', ...mayar }),
}));

const REPO_ROOT = resolve(__dirname, '../../..');
const PLAN = 'kopi_susu';
const CYCLE = 'monthly';

function paidResult(merchantOrderId: string, providerReference: string | null, amount: number) {
  return {
    provider: 'mayar',
    signatureValid: true,
    eventType: 'payment.received',
    merchantOrderId,
    providerReference,
    orderIdCandidates: [merchantOrderId],
    referenceCandidates: providerReference ? [providerReference] : [],
    amount,
    paymentMethod: 'QRIS',
    rawStatus: 'paid',
    internalStatus: 'paid',
    paidAt: new Date().toISOString(),
    raw: {},
  };
}

(EmbeddedPostgres ? describe : describe.skip)('checkout chain settlement on Postgres', () => {
  let server: EmbeddedPostgresInstance;
  let dataDir = '';
  let pool: import('pg').Pool;
  let httpServer: Server;
  let baseUrl = '';
  let runSubscriptionCheckout: typeof import('../lib/subscriptionCheckoutFlow').runSubscriptionCheckout;
  let webhookHandler: (req: unknown, res: unknown, next: (error?: unknown) => void) => Promise<void>;

  beforeAll(async () => {
    const port = Number(process.env.KAFFEPOS_EMBEDDED_PG_PORT ?? 55400 + Math.floor(Math.random() * 100));
    dataDir = mkdtempSync(join(tmpdir(), 'kaffepos-billing-pg-'));
    server = new EmbeddedPostgres!({
      databaseDir: join(dataDir, 'data'),
      user: 'postgres',
      password: 'postgres',
      port,
      persistent: false,
      onLog: () => undefined,
      onError: () => undefined,
    });
    await server.initialise();
    await server.start();
    await server.createDatabase('kaffepos_billing');
    const databaseUrl = `postgres://postgres:postgres@localhost:${port}/kaffepos_billing`;

    // The real migration runner on an empty database: bootstrap SQL, then every migration.
    await promisify(execFile)(process.execPath, [join(REPO_ROOT, 'backend/scripts/run-migrations.mjs')], {
      cwd: dataDir,
      env: { ...process.env, DATABASE_URL: databaseUrl, DB_SSL: 'false' },
    });

    // core/env and core/db read these when first imported, below.
    process.env.DATABASE_URL = databaseUrl;
    process.env.DB_SSL = 'false';
    process.env.MAYAR_API_KEY = 'test-key';
    process.env.MAYAR_WEBHOOK_TOKEN = 'test-token';

    const core = await import('./index');
    pool = core.pool;
    // Widens the window between a settlement writing 'paid' on its row and the next step, so two
    // settlements of one chain overlap the way concurrent webhooks and manual checks do.
    await pool.query(`
      create or replace function public.test_slow_paid_update() returns trigger language plpgsql as $$
      begin
        if new.internal_status = 'paid' and old.internal_status is distinct from 'paid' then
          perform pg_sleep(0.4);
        end if;
        return new;
      end $$;
      drop trigger if exists test_slow_paid_update on public.subscription_payment_sessions;
      create trigger test_slow_paid_update before update on public.subscription_payment_sessions
        for each row execute function public.test_slow_paid_update();
    `);

    ({ runSubscriptionCheckout } = await import('../lib/subscriptionCheckoutFlow'));
    const webhooks = (await import('../routes/webhooks')).default;
    const layer = (webhooks as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: typeof webhookHandler }> } }> })
      .stack.find((entry) => entry.route?.path === '/api/webhooks/mayar' && entry.route.methods.post);
    webhookHandler = layer!.route!.stack[0].handle;

    const express = (await import('express')).default;
    const paymentRouter = (await import('../routes/payment')).default;
    const { getPermissionsForRole } = await import('../lib/accessControl');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.authUser = { id: String(req.headers['x-test-user']), email: 'owner@kaffepos.test', role: 'owner_admin', permissions: getPermissionsForRole('owner_admin') } as never;
      next();
    });
    app.use(paymentRouter);
    app.use((error: unknown, _req: import('express').Request, res: import('express').Response, _next: import('express').NextFunction) => {
      res.status((error as { status?: number }).status ?? 500).json({ message: String((error as Error).message), code: (error as { code?: string }).code });
    });
    httpServer = app.listen(0);
    baseUrl = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

    mayar.checkTransactionStatus.mockImplementation(async (input: { merchantOrderId: string; providerReference: string | null; amount: number }) => (
      paidResult(input.merchantOrderId, input.providerReference, input.amount)
    ));
    mayar.verifyCallback.mockImplementation(async (input: { body: Record<string, unknown> }) => input.body);
  }, 180_000);

  afterAll(async () => {
    await new Promise((done) => (httpServer ? httpServer.close(done) : done(undefined)));
    await pool?.end().catch(() => undefined);
    await server?.stop().catch(() => undefined);
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  }, 60_000);

  async function createOwner() {
    const result = await pool.query(
      `insert into public.profiles (email, username, display_name, role) values ($1, $1, 'Owner Chain', 'owner_admin') returning id`,
      [`chain-${Date.now()}-${Math.random().toString(36).slice(2)}@kaffepos.test`],
    );
    return String(result.rows[0].id);
  }

  async function insertSession(userId: string, row: { orderId: string; amount: number; status: string; transactionStatus?: string; metadata?: Record<string, unknown>; createdAt?: string }) {
    const result = await pool.query(
      `
        insert into public.subscription_payment_sessions (
          id, user_id, plan, billing_cycle, amount, currency_code, merchant_order_id, midtrans_order_id,
          provider_reference, provider, internal_status, transaction_status, expires_at, metadata, created_at
        ) values (gen_random_uuid(), $1, $2, $3, $4, 'IDR', $5, $5, $6, 'mayar', $7, $8, now() + interval '1 hour', $9::jsonb, $10)
        returning id
      `,
      [userId, PLAN, CYCLE, row.amount, row.orderId, `REF-${row.orderId}`, row.status, row.transactionStatus ?? row.status, JSON.stringify(row.metadata ?? {}), row.createdAt ?? new Date().toISOString()],
    );
    return String(result.rows[0].id);
  }

  function check(userId: string, sessionId: string) {
    return fetch(`${baseUrl}/api/payments/${sessionId}/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-user': userId },
      body: '{}',
    }).then(async (res) => ({ status: res.status, body: await res.json() }));
  }

  async function webhook(orderId: string, amount: number) {
    let error: unknown;
    const res = { statusCode: 200, body: undefined as unknown, status(code: number) { this.statusCode = code; return this; }, json(body: unknown) { this.body = body; return this; } };
    await webhookHandler({ body: paidResult(orderId, `REF-${orderId}`, amount), headers: {}, query: {}, rawBody: '{}' }, res, (e?: unknown) => { error = e; });
    return { status: error ? (error as { status?: number }).status ?? 500 : res.statusCode, error };
  }

  async function chainState(userId: string) {
    const sessions = await pool.query(
      `select id, merchant_order_id, subscription_id, metadata->>'manualReview' as manual_review from public.subscription_payment_sessions where user_id = $1 order by created_at`,
      [userId],
    );
    const subscriptions = await pool.query(
      `select id, status, expires_at from public.subscriptions where user_id = $1`,
      [userId],
    );
    return { sessions: sessions.rows, subscriptions: subscriptions.rows };
  }

  function expectOnePeriod(state: Awaited<ReturnType<typeof chainState>>) {
    expect(state.subscriptions).toHaveLength(1);
    expect(state.subscriptions[0].status).toBe('active');
    const days = (new Date(state.subscriptions[0].expires_at).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(25);
    expect(days).toBeLessThan(35);
    expect(state.sessions.filter((row) => row.subscription_id != null)).toHaveLength(1);
  }

  it('credits one period when two sessions of one chain are paid at the same time, without a deadlock', async () => {
    for (let round = 0; round < 3; round += 1) {
      const userId = await createOwner();
      const newer = await insertSession(userId, { orderId: `B-${round}-${userId.slice(0, 8)}`, amount: 44000, status: 'pending' });
      const older = await insertSession(userId, {
        orderId: `A-${round}-${userId.slice(0, 8)}`,
        amount: 49000,
        status: 'cancelled',
        transactionStatus: 'superseded',
        metadata: { supersededAt: new Date().toISOString(), supersededBySessionId: newer },
        createdAt: new Date(Date.now() - 60_000).toISOString(),
      });

      // The newer link settles through the webhook, the older one through the manual check.
      const [hook, manual] = await Promise.all([
        webhook(`B-${round}-${userId.slice(0, 8)}`, 44000),
        check(userId, older),
      ]);

      expect(hook.error).toBeUndefined();
      expect(hook.status).toBe(200);
      expect(manual.status).toBe(200);
      const state = await chainState(userId);
      expectOnePeriod(state);
      expect(state.sessions.filter((row) => row.manual_review === 'duplicate_checkout_payment')).toHaveLength(1);
    }
  }, 60_000);

  it('credits one period when both sessions are settled by manual checks at the same time', async () => {
    const userId = await createOwner();
    const first = await insertSession(userId, { orderId: `C1-${userId.slice(0, 8)}`, amount: 49000, status: 'pending' });
    const second = await insertSession(userId, { orderId: `C2-${userId.slice(0, 8)}`, amount: 44000, status: 'pending' });
    await pool.query(
      `update public.subscription_payment_sessions set metadata = metadata || jsonb_build_object('supersededBySessionId', $2::text) where id = $1`,
      [first, second],
    );

    const results = await Promise.all([check(userId, first), check(userId, second)]);

    expect(results.map((result) => result.status)).toEqual([200, 200]);
    expect(results.filter((result) => result.body.manualReview === true)).toHaveLength(1);
    expectOnePeriod(await chainState(userId));
  }, 60_000);

  it('does not add a second period when a superseded session is paid after the session that replaced it', async () => {
    const userId = await createOwner();
    const newer = await insertSession(userId, { orderId: `D-new-${userId.slice(0, 8)}`, amount: 44000, status: 'pending' });
    const older = await insertSession(userId, {
      orderId: `D-old-${userId.slice(0, 8)}`,
      amount: 49000,
      status: 'cancelled',
      transactionStatus: 'superseded',
      metadata: { supersededAt: new Date().toISOString(), supersededBySessionId: newer },
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    });

    expect((await check(userId, newer)).body.manualReview).toBeUndefined();
    const late = await check(userId, older);

    expect(late.status).toBe(200);
    expect(late.body.manualReview).toBe(true);
    const state = await chainState(userId);
    expectOnePeriod(state);
    expect(state.sessions.find((row) => row.id === newer)?.subscription_id).not.toBeNull();
    expect(state.sessions.find((row) => row.id === older)?.manual_review).toBe('duplicate_checkout_payment');
  }, 60_000);

  it('keeps the retry after a failed superseder in the same chain, so the old link and the retry credit one period', async () => {
    const userId = await createOwner();
    const user = { id: userId, email: 'owner@kaffepos.test', role: 'owner_admin', permissions: [] } as never;
    const checkoutInput = (amount: number) => ({
      user,
      plan: PLAN,
      billingCycle: CYCLE,
      paymentMethod: 'qris',
      amount,
      voucherCode: '',
      quote: { planName: 'Kopi Susu' },
      providerName: 'mayar' as const,
      paymentConfig: { environment: 'sandbox', mode: 'mayar_sandbox' },
    });
    const created = (merchantOrderId: string) => ({
      paymentUrl: `https://mayar.test/pay/${merchantOrderId}`,
      providerReference: `REF-${merchantOrderId}`,
      vaNumber: null,
      qrString: null,
      paymentMethod: 'QRIS',
      providerStatus: 'unpaid',
      providerTransactionId: `TRX-${merchantOrderId}`,
      raw: {},
    });

    // A: the payer sees a link. B: a new amount supersedes A, then Mayar fails. C: the retry.
    mayar.createPayment.mockImplementationOnce(async (input: { merchantOrderId: string }) => created(input.merchantOrderId));
    const a = await runSubscriptionCheckout(checkoutInput(49000));
    mayar.createPayment.mockImplementationOnce(async () => { throw new Error('Mayar timeout'); });
    await expect(runSubscriptionCheckout(checkoutInput(44000))).rejects.toThrow('Mayar timeout');
    mayar.createPayment.mockImplementationOnce(async (input: { merchantOrderId: string }) => created(input.merchantOrderId));
    const c = await runSubscriptionCheckout(checkoutInput(44000));

    expect(c.reused).toBe(false);
    const failed = await pool.query(
      `select metadata->>'supersededBySessionId' as next from public.subscription_payment_sessions where user_id = $1 and transaction_status = 'create_failed'`,
      [userId],
    );
    expect(failed.rows).toEqual([{ next: String(c.row.id) }]);

    // The payer pays the old link A from another tab and the retry C at the same time.
    const results = await Promise.all([
      webhook(String(a.row.merchant_order_id), 49000),
      check(userId, String(c.row.id)),
    ]);

    expect(results.map((result) => result.status)).toEqual([200, 200]);
    const state = await chainState(userId);
    expectOnePeriod(state);
    expect(state.sessions.filter((row) => row.manual_review === 'duplicate_checkout_payment')).toHaveLength(1);
  }, 60_000);
});
