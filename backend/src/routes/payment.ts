import { Router } from 'express';
import { getClientIp } from '../lib/clientIp';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  ApiError,
  pool,
  paymentCreateRateLimiter,
  requirePermission,
  serializeError,
  log,
  withTransaction,
  activatePaidSubscription,
  env,
  requireOnlineSubscriptionPayment,
  subscriptionPaymentRequestSchema,
  buildSubscriptionQuoteForUser,
  ensureProfile,
  syncProfileSubscriptionState,
  getMayarWebhookUrl,
} from '../core';
import { PaymentService, paymentCreateSchema } from '../services/PaymentService';
import { createPaymentProvider, getActivePaymentProviderName } from '../payments/payment-provider.factory';
import { requirePosQrisEnabled } from '../lib/posQris';

const router = Router();

let subscriptionSchemaReady: Promise<void> | null = null;

function ensureSubscriptionPaymentSchema() {
  subscriptionSchemaReady ??= pool.query(`
    alter table public.subscription_payment_sessions
      add column if not exists provider text,
      add column if not exists provider_reference text,
      add column if not exists merchant_order_id text,
      add column if not exists payment_url text,
      add column if not exists va_number text,
      add column if not exists qr_string text,
      add column if not exists payment_method text,
      add column if not exists provider_status text,
      add column if not exists internal_status text,
      add column if not exists callback_received_at timestamptz,
      add column if not exists expired_at timestamptz;

    create table if not exists public.payment_events (
      id uuid primary key default gen_random_uuid(),
      payment_id uuid,
      provider text not null,
      event_type text not null,
      provider_reference text,
      merchant_order_id text,
      raw_status text,
      internal_status text,
      payload jsonb not null default '{}'::jsonb,
      received_at timestamptz not null default now(),
      created_at timestamptz not null default now()
    );
  `).then(() => undefined);
  return subscriptionSchemaReady;
}

function createSubscriptionOrderId(providerName: string, userId: string, plan: string, billingCycle: string) {
  const prefix = providerName.toUpperCase();
  const planCode = plan.replace(/[^a-z0-9]/gi, '').slice(0, 3).toUpperCase() || 'SUB';
  const cycleCode = billingCycle.replace(/[^a-z0-9]/gi, '').slice(0, 1).toUpperCase() || 'M';
  return `${prefix}-${planCode}${cycleCode}-${userId.slice(0, 8)}-${Date.now().toString(36)}`;
}

async function createTransaction(req: Parameters<Parameters<typeof router.post>[1]>[0], res: Parameters<Parameters<typeof router.post>[1]>[1], next: Parameters<Parameters<typeof router.post>[1]>[2]) {
  const ip = getClientIp(req);
  const userAgent = req.headers['user-agent'] ?? null;
  let payload: z.infer<typeof paymentCreateSchema> | null = null;

  try {
    const parsedPayload = paymentCreateSchema.parse(req.body);
    payload = parsedPayload;
    const payment = await PaymentService.createTransaction({
      payload: parsedPayload,
      user: req.authUser!,
      ip,
      userAgent,
    });
    res.status(201).json(payment);
  } catch (error) {
    if (payload) {
      await PaymentService.logAttempt({
        userId: req.authUser?.id ?? null,
        storeId: payload.store_id,
        eventType: 'create_failed',
        ip,
        userAgent,
        metadata: { error: serializeError(error) },
      });
    } else if (error instanceof z.ZodError) {
      next(new ApiError(400, 'Payload pembayaran tidak valid.'));
      return;
    }
    next(error);
  }
}

async function createGenericSubscriptionPayment(req: Parameters<Parameters<typeof router.post>[1]>[0], res: Parameters<Parameters<typeof router.post>[1]>[1], next: Parameters<Parameters<typeof router.post>[1]>[2]) {
  try {
    const paymentConfig = requireOnlineSubscriptionPayment();
    const payload = subscriptionPaymentRequestSchema.parse(req.body);
    const quote = await buildSubscriptionQuoteForUser(pool, req.authUser!.id, payload);
    const amount = quote.total;
    if (amount <= 0) throw new ApiError(400, 'Total pembayaran tidak valid.');
    const voucherCode = quote.voucher?.code ?? '';
    const activeProvider = getActivePaymentProviderName();
    if (activeProvider === 'disabled') throw new ApiError(503, 'PAYMENT_DISABLED');
    await ensureSubscriptionPaymentSchema();

    const existingPending = await pool.query(
      `
        select id, provider, merchant_order_id, midtrans_order_id, redirect_url, payment_url, transaction_status, internal_status
        from public.subscription_payment_sessions
        where user_id = $1
          and plan = $2
          and billing_cycle = $3
          and amount = $4
          and coalesce(metadata->>'selectedPaymentMethod', '') = $5
          and coalesce(metadata->>'voucherCode', '') = $6
          and coalesce(internal_status, transaction_status) in ('pending', 'unknown')
          and (expires_at is null or expires_at > now())
        order by created_at desc
        limit 1
      `,
      [req.authUser!.id, payload.plan, payload.billingCycle, amount, payload.paymentMethod, voucherCode],
    );
    const existing = existingPending.rows[0];
    if (existing) {
      res.status(200).json({
        success: true,
        data: {
          paymentId: existing.id,
          provider: existing.provider ?? activeProvider,
          merchantOrderId: existing.merchant_order_id ?? existing.midtrans_order_id,
          paymentUrl: existing.payment_url ?? existing.redirect_url ?? null,
          status: existing.internal_status ?? existing.transaction_status ?? 'pending',
        },
      });
      return;
    }

    const profile = await withTransaction(async (client) => {
      const ensuredProfile = await ensureProfile(client, req.authUser!);
      await syncProfileSubscriptionState(client, req.authUser!.id);
      return ensuredProfile;
    });
    const storeResult = await pool.query(
      `select id, store_name from public.stores where owner_id = $1 order by created_at asc limit 1`,
      [req.authUser!.id],
    );
    const store = storeResult.rows[0];
    const orderId = createSubscriptionOrderId(activeProvider, req.authUser!.id, payload.plan, payload.billingCycle);
    const provider = createPaymentProvider(activeProvider);
    const dueMinutes = env.MAYAR_PAYMENT_DUE_MINUTES;
    const callbackUrl = getMayarWebhookUrl();
    const payment = await provider.createPayment({
      merchantOrderId: orderId,
      amount,
      productDetails: `Langganan ${quote.planName} (${payload.billingCycle})`,
      customerName: (profile.display_name as string | null) ?? (profile.username as string | null) ?? 'KaffePOS User',
      customerEmail: (profile.email as string | null) ?? req.authUser!.email ?? null,
      paymentMethod: payload.paymentMethod,
      returnUrl: env.MAYAR_REDIRECT_URL ?? `${env.WEB_BASE_URL}/settings?billing=success&provider=${activeProvider}`,
      itemDetails: [{ name: `Langganan ${quote.planName}`, price: amount, quantity: 1 }],
      metadata: { kind: 'subscription', plan: payload.plan, billingCycle: payload.billingCycle },
    });
    const sessionId = randomUUID();
    const inserted = await pool.query(
      `
        insert into public.subscription_payment_sessions (
          id, user_id, store_id, plan, billing_cycle, amount, currency_code,
          midtrans_order_id, redirect_url, transaction_status, expires_at, metadata, updated_at,
          provider, provider_reference, merchant_order_id, payment_url, va_number, qr_string,
          payment_method, provider_status, internal_status
        ) values (
          $1, $2, $3, $4, $5, $6, 'IDR', $7, $8, 'pending', now() + ($9::int || ' minutes')::interval, $10::jsonb, now(),
          $16, $11, $7, $8, $12, $13, $14, $15, 'pending'
        )
        returning id, provider, merchant_order_id, midtrans_order_id, payment_url, redirect_url, internal_status, transaction_status
      `,
      [sessionId, req.authUser!.id, store?.id ?? null, payload.plan, payload.billingCycle, amount, orderId, payment.paymentUrl, dueMinutes, JSON.stringify({ env: paymentConfig.environment, paymentMode: paymentConfig.mode, callbackUrl, selectedPaymentMethod: payload.paymentMethod, voucherCode, quote, storeName: store?.store_name ?? null, providerTransactionId: payment.providerTransactionId ?? null, providerRaw: payment.raw }), payment.providerReference, payment.vaNumber, payment.qrString, payment.paymentMethod, payment.providerStatus, activeProvider],
    );
    const row = inserted.rows[0];
    res.status(201).json({ success: true, data: { paymentId: row.id, provider: row.provider, merchantOrderId: row.merchant_order_id, paymentUrl: row.payment_url ?? row.redirect_url ?? null, status: row.internal_status ?? 'pending' } });
  } catch (error) {
    // 503, not 502: Cloudflare replaces 502/504 origin responses with its own HTML page, so the
    // app would lose this JSON message. 503 passes through unchanged.
    if (error instanceof ApiError && error.status === 503 && error.message.startsWith('Mayar ')) {
      log('warn', 'subscription_payment.provider_failed', { error: serializeError(error) });
      res.status(503).json({ success: false, message: error.message });
      return;
    }
    next(error);
  }
}

// POS QRIS entry point. Off unless POS_QRIS_ENABLED=true; see lib/posQris.ts for what must be fixed
// first (pos-qris-funds-single-platform-account, pos-qris-paid-but-not-recorded-on-stock,
// pos-qris-ignores-modifiers, pos-payment-no-reconciliation). Webhooks and the status route below
// stay open so orders created before the switch still settle.
router.post('/api/payment/create-transaction', requirePermission('can_use_pos'), requirePosQrisEnabled, paymentCreateRateLimiter, createTransaction);
router.post('/api/payment/create', requirePermission('can_use_pos'), requirePosQrisEnabled, paymentCreateRateLimiter, createTransaction);
router.post('/api/payments/start', requirePermission('can_manage_billing'), paymentCreateRateLimiter, createGenericSubscriptionPayment);
router.get('/api/payment/orders/:orderId', requirePermission('can_use_pos'), async (req, res, next) => {
  try {
    const orderId = z.string().trim().min(1).parse(req.params.orderId);
    const order = await PaymentService.getOrderStatus({ orderId, user: req.authUser! });
    res.json(order);
  } catch (error) {
    next(error);
  }
});

router.get('/api/payments/:paymentId/status', requirePermission('can_manage_billing'), async (req, res, next) => {
  try {
    const paymentId = z.string().uuid().parse(req.params.paymentId);
    const result = await pool.query(
      `
        select id, user_id, provider, merchant_order_id, midtrans_order_id, provider_reference,
          transaction_status, internal_status, redirect_url, payment_url, expires_at, paid_at, settled_at
        from public.subscription_payment_sessions
        where id = $1 and user_id = $2
        limit 1
      `,
      [paymentId, req.authUser!.id],
    );
    const row = result.rows[0];
    if (!row) throw new ApiError(404, 'Pembayaran tidak ditemukan.');
    res.json({
      paymentId: row.id,
      provider: row.provider ?? 'mayar',
      merchantOrderId: row.merchant_order_id ?? row.midtrans_order_id,
      providerReference: row.provider_reference ?? null,
      status: row.internal_status ?? row.transaction_status,
      paymentUrl: row.payment_url ?? row.redirect_url ?? null,
      expiresAt: row.expires_at ?? null,
      paidAt: row.paid_at ?? row.settled_at ?? null,
    });
  } catch (error) {
    next(error);
  }
});

router.post('/api/payments/:paymentId/check', requirePermission('can_manage_billing'), async (req, res, next) => {
  try {
    const paymentId = z.string().uuid().parse(req.params.paymentId);
    const sessionResult = await pool.query(
      `select * from public.subscription_payment_sessions where id = $1 and user_id = $2 limit 1`,
      [paymentId, req.authUser!.id],
    );
    const session = sessionResult.rows[0];
    if (!session) throw new ApiError(404, 'Pembayaran tidak ditemukan.');
    // Sessions created by a removed gateway cannot be re-checked automatically.
    const checkProvider = String(session.provider ?? getActivePaymentProviderName());
    if (checkProvider !== 'mayar') throw new ApiError(409, 'Cek status otomatis hanya tersedia untuk pembayaran Mayar.');
    const provider = createPaymentProvider('mayar');
    const checked = await provider.checkTransactionStatus({
      merchantOrderId: String(session.merchant_order_id ?? session.midtrans_order_id),
      providerReference: session.provider_reference ? String(session.provider_reference) : null,
      amount: Number(session.amount ?? 0),
    });
    if (checked.amount != null && Math.round(Number(session.amount ?? 0)) !== Math.round(checked.amount)) {
      throw new ApiError(400, 'Jumlah pembayaran tidak sesuai.');
    }
    const paidAt = checked.paidAt ?? new Date().toISOString();
    await withTransaction(async (client) => {
      // Lock the session row so this manual check can't race the webhook path into
      // a double activation; re-read subscription_id under the lock.
      const lockedResult = await client.query(
        `select subscription_id from public.subscription_payment_sessions where id = $1 for update`,
        [session.id],
      );
      const alreadyActivated = Boolean(lockedResult.rows[0]?.subscription_id);
      await client.query(
        `
          insert into public.payment_events (payment_id, provider, event_type, provider_reference, merchant_order_id, raw_status, internal_status, payload, signature_valid, processed_at)
          values ($1, $7, 'manual_check', $2, $3, $4, $5, $6::jsonb, true, now())
        `,
        [session.id, checked.providerReference, checked.merchantOrderId, checked.rawStatus, checked.internalStatus, JSON.stringify(checked.raw), checkProvider],
      ).catch(() => undefined);
      await client.query(
        `
          update public.subscription_payment_sessions
          set provider_reference = coalesce($2, provider_reference), payment_method = coalesce($3, payment_method),
              provider_status = $4, internal_status = $5, transaction_status = $5,
              paid_at = case when $5 = 'paid' then coalesce(paid_at, $6::timestamptz) else paid_at end,
              settled_at = case when $5 = 'paid' then coalesce(settled_at, $6::timestamptz) else settled_at end,
              updated_at = now()
          where id = $1
        `,
        [session.id, checked.providerReference, checked.paymentMethod, checked.rawStatus, checked.internalStatus, paidAt],
      );
      if (checked.internalStatus === 'paid' && !alreadyActivated) {
        await activatePaidSubscription(client, {
          userId: session.user_id as string,
          plan: session.plan,
          billingCycle: session.billing_cycle,
          paymentAmount: Number(session.amount ?? 0),
          paymentMethod: checked.paymentMethod ?? checkProvider,
          paymentRef: checked.merchantOrderId ?? String(session.merchant_order_id ?? session.midtrans_order_id),
          paymentNote: `${checkProvider} ${checked.paymentMethod ?? 'payment'}`,
          paidAt,
          sessionId: session.id,
        });
      }
    });
    res.json({ paymentId: session.id, provider: checkProvider, status: checked.internalStatus, merchantOrderId: checked.merchantOrderId });
  } catch (error) {
    next(error);
  }
});

export default router;
