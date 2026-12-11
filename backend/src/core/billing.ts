/**
 * Subscription billing domain helpers.
 * Extracted from monolith index.ts.
 */
import { env } from './env';
import { ApiError, log, serializeError } from './errors';
import type { PoolClient } from './db';
import { syncProfileSubscriptionState, insertNotification } from './helpers';

export type SubscriptionPaymentMode =
  | 'manual'
  | 'disabled'
  | 'mayar_sandbox'
  | 'mayar_production';

/** API key present — enough to create payments and run status checks. */
export function isMayarApiKeyConfigured() {
  return Boolean(env.MAYAR_API_KEY?.trim());
}

/** Webhook token present — required to accept Mayar webhooks. */
export function isMayarWebhookTokenConfigured() {
  return Boolean(env.MAYAR_WEBHOOK_TOKEN?.trim());
}

/**
 * Mayar is only "configured" when both the API key and the webhook token are set:
 * without the token every webhook is rejected and paid orders would never settle.
 */
export function isMayarConfigured() {
  return isMayarApiKeyConfigured() && isMayarWebhookTokenConfigured();
}

/** Public webhook URL to register in Mayar → Integrasi → Webhook (without the token). */
export function getMayarWebhookUrl() {
  if (env.MAYAR_CALLBACK_URL) return env.MAYAR_CALLBACK_URL;
  const path = env.MAYAR_WEBHOOK_PATH.startsWith('/') ? env.MAYAR_WEBHOOK_PATH : `/${env.MAYAR_WEBHOOK_PATH}`;
  return `${env.API_BASE_URL.replace(/\/+$/, '')}${path}`;
}

export function isActivePaymentGatewayConfigured() {
  const provider = env.PAYMENT_INTEGRATION_ENABLED === 'false' ? 'disabled' : env.PAYMENT_GATEWAY_PROVIDER;
  return provider === 'mayar' && isMayarConfigured();
}

export function resolveSubscriptionPaymentConfig() {
  const provider = env.PAYMENT_INTEGRATION_ENABLED === 'false' ? 'disabled' : env.PAYMENT_GATEWAY_PROVIDER;
  const gatewayConfigured = provider === 'mayar' && isMayarConfigured();
  const requestedMode = env.SUBSCRIPTION_PAYMENT_MODE;
  const gatewayEnvironment = env.MAYAR_ENVIRONMENT;
  const isProductionGateway = gatewayEnvironment === 'production';
  let mode: SubscriptionPaymentMode;

  if (provider === 'disabled' || requestedMode === 'disabled') {
    mode = 'disabled';
  } else if (requestedMode === 'auto') {
    mode = gatewayConfigured ? (isProductionGateway ? 'mayar_production' : 'mayar_sandbox') : 'manual';
  } else if (requestedMode === 'mayar_production' && !isProductionGateway) {
    mode = 'manual';
  } else if (requestedMode === 'mayar_sandbox' && isProductionGateway) {
    mode = 'manual';
  } else {
    mode = requestedMode;
  }

  const isProdMode = mode === 'mayar_production';
  const isSandboxMode = mode === 'mayar_sandbox';
  const onlinePaymentAvailable =
    gatewayConfigured && ((isProdMode && isProductionGateway) || (isSandboxMode && !isProductionGateway));
  const commerciallyReady = onlinePaymentAvailable && isProdMode && isProductionGateway;
  const manualActivationAvailable = mode === 'manual' || !onlinePaymentAvailable;
  const providerLabel = 'Mayar';

  return {
    mode,
    provider,
    environment: gatewayEnvironment,
    mayarEnvironment: env.MAYAR_ENVIRONMENT,
    onlinePaymentAvailable,
    manualActivationAvailable,
    commerciallyReady,
    message: onlinePaymentAvailable
      ? isProdMode
        ? `Pembayaran online ${providerLabel} production aktif.`
        : `Pembayaran online ${providerLabel} sandbox aktif untuk QA internal.`
      : 'Pembayaran online belum dibuka. Aktivasi langganan dilakukan manual oleh admin sampai payment gateway aktif.',
    recommendedAction: onlinePaymentAvailable
      ? 'Selesaikan pembayaran via checkout online.'
      : 'Hubungi admin untuk aktivasi manual setelah pembayaran transfer/QR manual.',
  };
}

export function requireOnlineSubscriptionPayment() {
  const paymentConfig = resolveSubscriptionPaymentConfig();
  if (!paymentConfig.onlinePaymentAvailable) {
    throw new ApiError(409, paymentConfig.message);
  }

  return paymentConfig;
}

export function isCommercialPaymentReady() {
  return resolveSubscriptionPaymentConfig().commerciallyReady;
}

import { z } from 'zod';
import {
  buildSubscriptionBillingQuote,
  isOncePerUserVoucher,
  normalizeSubscriptionVoucherCode,
  type SubscriptionPlanId,
  type BillingCycle,
  type SubscriptionPaymentMethodId,
} from '../lib/subscriptionBilling';

export const subscriptionPaymentMethodSchema = z.enum(['qris', 'bca_va', 'mandiri_bill', 'bni_va', 'bri_va']);
export const subscriptionPaymentRequestSchema = z.object({
  plan: z.enum(['kopi_susu', 'signature']),
  billingCycle: z.enum(['monthly', 'quarterly', 'semiannual', 'yearly']),
  paymentMethod: subscriptionPaymentMethodSchema,
  voucherCode: z.string().trim().max(64).optional().nullable(),
});

export const SECANGKIR_TRIAL_DAYS = 14;
export const SECANGKIR_TRIAL_GRACE_DAYS = 3;

export function calculateExpiryDate(
  billingCycle: 'free' | 'lifetime' | 'monthly' | 'quarterly' | 'semiannual' | 'yearly',
  from: Date = new Date(),
) {
  // 'lifetime' is the beli-putus (one-time purchase) cycle: no expiry, permanent access.
  if (billingCycle === 'free' || billingCycle === 'lifetime') return null;
  const expiresAt = new Date(from);
  const days = billingCycle === 'monthly' ? 30 : billingCycle === 'quarterly' ? 90 : billingCycle === 'semiannual' ? 180 : 365;
  expiresAt.setDate(expiresAt.getDate() + days);
  return expiresAt;
}

export function buildSubscriptionQuoteOrThrow(payload: {
  plan: SubscriptionPlanId;
  billingCycle: BillingCycle;
  paymentMethod: SubscriptionPaymentMethodId;
  voucherCode?: string | null;
  hasPaidBefore?: boolean;
}) {
  try {
    return buildSubscriptionBillingQuote(payload);
  } catch (error) {
    throw new ApiError(400, error instanceof Error ? error.message : 'Detail checkout tidak valid.');
  }
}

/** True once the user has a successful, non-zero subscription payment on record. */
export async function hasPaidSubscriptionBefore(db: Pick<PoolClient, 'query'>, userId: string) {
  const result = await db.query(
    `
      select 1
      from public.payment_history
      where user_id = $1
        and status = 'success'
        and amount > 0
      limit 1
    `,
    [userId],
  );
  return result.rows.length > 0;
}

/** Quote for a specific user, so first-purchase vouchers are checked against their payment history. */
export async function buildSubscriptionQuoteForUser(
  db: Pick<PoolClient, 'query'>,
  userId: string,
  payload: {
    plan: SubscriptionPlanId;
    billingCycle: BillingCycle;
    paymentMethod: SubscriptionPaymentMethodId;
    voucherCode?: string | null;
  },
) {
  const hasPaidBefore = payload.voucherCode?.trim() ? await hasPaidSubscriptionBefore(db, userId) : false;
  return buildSubscriptionQuoteOrThrow({ ...payload, hasPaidBefore });
}

/** Session columns returned to the app when a checkout reuses or creates a payment session. */
export const SUBSCRIPTION_SESSION_COLUMNS = `
  id, plan, billing_cycle, amount, currency_code, midtrans_order_id, redirect_url, payment_type,
  transaction_status, expires_at, paid_at, settled_at, created_at, updated_at, provider,
  provider_reference, merchant_order_id, payment_url, va_number, qr_string, payment_method,
  provider_status, internal_status
`;

/**
 * How long a 'creating' checkout row (reserved before the gateway call, see
 * lib/subscriptionCheckoutFlow.ts) counts as open. Longer than the slowest Mayar create (up to three
 * requests of 15 s each); after it the row stops blocking a new checkout.
 */
export const SUBSCRIPTION_CHECKOUT_CREATING_LEASE_MINUTES = 2;

/**
 * True for a checkout session replaced by a newer one (prepareSubscriptionCheckout). A later
 * terminal status overwrites transaction_status, so metadata.supersededAt is checked too.
 */
export function isSupersededCheckoutSession(row: Record<string, unknown> | null | undefined) {
  const metadata = (row?.metadata ?? {}) as Record<string, unknown>;
  return row?.transaction_status === 'superseded' || Boolean(metadata.supersededAt);
}

export function isCreatingCheckoutSession(row: Record<string, unknown> | null | undefined) {
  return row?.internal_status === 'creating';
}

/**
 * A reused session keeps its Mayar link, and the Mayar page lets the payer pick any method. When
 * the payer now asks for a different method, store that as the session's method and drop the VA
 * number or QR string issued for the old method, so the app never shows the old method's details.
 */
export async function relabelReusedCheckoutMethod(
  client: Pick<PoolClient, 'query'>,
  session: Record<string, unknown>,
  input: { paymentMethod: string; paymentMethodLabel: string },
): Promise<Record<string, unknown>> {
  if (String(session.payment_method ?? '') === input.paymentMethodLabel) return session;
  const result = await client.query(
    `
      update public.subscription_payment_sessions
      set
        payment_method = $2,
        va_number = null,
        qr_string = null,
        metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('selectedPaymentMethod', $3::text),
        updated_at = now()
      where id = $1
      returning ${SUBSCRIPTION_SESSION_COLUMNS}
    `,
    [session.id, input.paymentMethodLabel, input.paymentMethod],
  );
  return result.rows[0] ?? session;
}

/**
 * Run inside the checkout transaction, before creating a new payment with the gateway.
 *
 * One open checkout per user, plan and billing cycle: an unexpired pending session with the same
 * amount and voucher is returned for reuse (the Mayar link lets the buyer pick any method; the
 * caller relabels the method with relabelReusedCheckoutMethod). The returned row may still be
 * 'creating' while another request waits for the gateway. Older pending sessions for that plan and cycle with a different
 * amount or voucher are marked superseded so the app shows only the new one. A once-per-user
 * voucher (NGOPIHEMAT) is refused while another session using it is still open, or once it has
 * been redeemed or paid.
 */
export async function prepareSubscriptionCheckout(
  client: Pick<PoolClient, 'query'>,
  input: {
    userId: string;
    plan: string;
    billingCycle: string;
    amount: number;
    voucherCode?: string | null;
    /** Id of the session the caller is about to reserve. Stored on every session it supersedes. */
    supersededBySessionId?: string | null;
  },
): Promise<Record<string, unknown> | null> {
  const voucherCode = normalizeSubscriptionVoucherCode(input.voucherCode) ?? '';
  await client.query(
    `select pg_advisory_xact_lock(hashtextextended('subscription-checkout:' || $1::text, 0))`,
    [input.userId],
  );

  const pending = await client.query(
    `
      select ${SUBSCRIPTION_SESSION_COLUMNS}, coalesce(metadata->>'voucherCode', '') as voucher_code
      from public.subscription_payment_sessions
      where user_id = $1
        and plan = $2
        and billing_cycle = $3
        and subscription_id is null
        and coalesce(internal_status, transaction_status) in ('pending', 'unknown', 'creating')
        and (expires_at is null or expires_at > now())
      order by created_at desc
    `,
    [input.userId, input.plan, input.billingCycle],
  );

  const reusable = pending.rows.find(
    (row) => Math.round(Number(row.amount ?? 0)) === Math.round(input.amount) && String(row.voucher_code ?? '') === voucherCode,
  );
  if (reusable) {
    const { voucher_code: _voucherCode, ...session } = reusable;
    return session;
  }

  const supersedeIds = pending.rows.map((row) => String(row.id));
  // A session that superseded others and then failed (the Mayar create or the store write failed)
  // left the chain without an open successor, while an older link the payer already saw stays
  // payable. Link such a failed session to the new one, so the retry joins the same chain and
  // holdDuplicateCheckoutPayment still credits only one payment for the whole purchase. A store
  // failure also leaves a live Mayar link, so a failed session without a predecessor is linked too,
  // as long as its link could still be paid.
  const failedIds = input.supersededBySessionId
    ? (await client.query(
      `
        select id
        from public.subscription_payment_sessions
        where user_id = $1
          and plan = $2
          and billing_cycle = $3
          and subscription_id is null
          and transaction_status = 'create_failed'
          and coalesce(metadata->>'supersededBySessionId', '') = ''
          and created_at > now() - ($4::int || ' minutes')::interval
      `,
      [
        input.userId,
        input.plan,
        input.billingCycle,
        env.MAYAR_PAYMENT_DUE_MINUTES + SUBSCRIPTION_CHECKOUT_CREATING_LEASE_MINUTES,
      ],
    )).rows.map((row) => String(row.id))
    : [];

  if (supersedeIds.length > 0 || failedIds.length > 0) {
    // Row locks in id order, the same order settlement uses (lockCheckoutChainForSettlement), so a
    // checkout and a settlement touching the same sessions wait for each other instead of deadlocking.
    await client.query(
      `select id from public.subscription_payment_sessions where id = any($1::uuid[]) order by id for update`,
      [[...supersedeIds, ...failedIds]],
    );
  }

  if (supersedeIds.length > 0) {
    // Local status only: the old Mayar link stays payable. supersededBySessionId links the old and
    // new session into one checkout chain, so holdDuplicateCheckoutPayment credits only one paid
    // session per chain and holds a second payment for manual review.
    await client.query(
      `
        update public.subscription_payment_sessions
        set
          internal_status = 'cancelled',
          transaction_status = 'superseded',
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
            'supersededAt', now(),
            'supersededBySessionId', $2::text
          ),
          updated_at = now()
        where id = any($1::uuid[])
          and subscription_id is null
      `,
      [supersedeIds, input.supersededBySessionId ?? null],
    );
  }

  if (failedIds.length > 0) {
    // Status stays failed: only the chain link is added.
    await client.query(
      `
        update public.subscription_payment_sessions
        set
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
            'supersededBySessionId', $2::text,
            'linkedAfterFailureAt', now()
          ),
          updated_at = now()
        where id = any($1::uuid[])
          and subscription_id is null
          and coalesce(metadata->>'supersededBySessionId', '') = ''
      `,
      [failedIds, input.supersededBySessionId],
    );
  }

  if (voucherCode && isOncePerUserVoucher(voucherCode)) {
    const used = await client.query(
      `
        select 1
        from public.subscription_voucher_redemptions
        where user_id = $1 and voucher_code = $2 and status = 'redeemed'
        union all
        select 1
        from public.subscription_payment_sessions
        where user_id = $1
          and coalesce(metadata->>'voucherCode', '') = $2
          and (subscription_id is not null or coalesce(internal_status, transaction_status) in ('paid', 'settlement'))
        limit 1
      `,
      [input.userId, voucherCode],
    );
    if (used.rows.length > 0) {
      throw new ApiError(400, `Voucher ${voucherCode} sudah pernah kamu pakai. Hapus kodenya untuk lanjut bayar.`);
    }

    const open = await client.query(
      `
        select 1
        from public.subscription_payment_sessions
        where user_id = $1
          and coalesce(metadata->>'voucherCode', '') = $2
          and subscription_id is null
          and coalesce(internal_status, transaction_status) in ('pending', 'unknown', 'creating')
          and (expires_at is null or expires_at > now())
        limit 1
      `,
      [input.userId, voucherCode],
    );
    if (open.rows.length > 0) {
      throw new ApiError(
        409,
        `Voucher ${voucherCode} sedang dipakai di pembayaran lain yang belum selesai. Selesaikan pembayaran itu atau tunggu sampai kedaluwarsa, lalu coba lagi.`,
      );
    }
  }

  return null;
}

/** Longest supersede chain holdDuplicateCheckoutPayment follows. */
const CHECKOUT_CHAIN_MAX_DEPTH = 20;

/** Every session of the checkout chain `sessionId` belongs to, itself included, oldest first. */
async function readCheckoutChain(client: Pick<PoolClient, 'query'>, input: { userId: string; sessionId: string }) {
  const chain = await client.query(
    `
      with recursive chain(id, depth) as (
        select ps.id, 0
        from public.subscription_payment_sessions ps
        where ps.id = $1::uuid and ps.user_id = $2
        union
        select s.id, c.depth + 1
        from chain c
        join public.subscription_payment_sessions cs on cs.id = c.id
        join public.subscription_payment_sessions s
          on s.user_id = $2
         and s.id <> cs.id
         and (
           s.metadata->>'supersededBySessionId' = cs.id::text
           or cs.metadata->>'supersededBySessionId' = s.id::text
         )
        where c.depth < $3
      )
      select distinct s.id, s.subscription_id, s.internal_status, s.transaction_status, s.created_at
      from chain c
      join public.subscription_payment_sessions s on s.id = c.id
      order by s.created_at asc
    `,
    [input.sessionId, input.userId, CHECKOUT_CHAIN_MAX_DEPTH],
  );
  return chain.rows as Record<string, unknown>[];
}

/**
 * Lock order for settling a subscription payment session. Call it before locking the session row
 * itself. It takes the per-user activation advisory lock first (the same lock
 * activatePaidSubscription takes), then locks every session row of the checkout chain in id order.
 * Two settlements of one chain (two paid links, a webhook and a manual check) then run one after
 * the other instead of each holding its own row and waiting for the other's. Returns the chain,
 * read after the locks were taken.
 */
export async function lockCheckoutChainForSettlement(
  client: Pick<PoolClient, 'query'>,
  input: { userId: string; sessionId: string },
): Promise<Record<string, unknown>[]> {
  await client.query(
    `select pg_advisory_xact_lock(hashtextextended('subscription-activation:' || $1::text, 0))`,
    [input.userId],
  );
  const locked = new Set<string>();
  // A checkout committed between the read and the lock can add a session to the chain, so read
  // again after locking until no new session shows up.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const chain = await readCheckoutChain(client, input);
    const unlocked = chain.map((row) => String(row.id)).filter((id) => !locked.has(id));
    if (unlocked.length === 0) return chain;
    await client.query(
      `select id from public.subscription_payment_sessions where id = any($1::uuid[]) order by id for update`,
      [unlocked],
    );
    unlocked.forEach((id) => locked.add(id));
  }
  return readCheckoutChain(client, input);
}

/**
 * Called for a paid checkout session before activatePaidSubscription credits it.
 *
 * Sessions that superseded one another (metadata.supersededBySessionId, written by
 * prepareSubscriptionCheckout) are one purchase: the payer changed the voucher or amount and got a
 * new link, but every older Mayar link stays payable. Only the first paid session of such a chain
 * is credited. A later payment in the same chain is not added as a second period: the session is
 * marked metadata.manualReview = 'duplicate_checkout_payment' and logged, so an admin can refund it
 * or credit it by hand with /api/admin/subscriptions/activate. Holding is the safe default because
 * proration and refunds are not decided yet, and the money stays recorded on the session (paid_at).
 *
 * When the session is credited, the other still-open sessions of its chain are closed, so a later
 * checkout does not reuse one of them and turn a new purchase into a held duplicate.
 *
 * Locks through lockCheckoutChainForSettlement (activation lock, then the chain rows in id order),
 * so two sessions of one chain settled at the same time are checked one after the other.
 */
export async function holdDuplicateCheckoutPayment(
  client: PoolClient,
  input: { userId: string; sessionId: string; paymentRef: string },
): Promise<{ held: boolean; duplicateOfSessionId: string | null }> {
  const chain = await lockCheckoutChainForSettlement(client, input);
  const siblings = chain.filter((row) => String(row.id) !== input.sessionId);
  const credited = siblings.find((row) => row.subscription_id != null);

  if (credited) {
    const marked = await client.query(
      `
        update public.subscription_payment_sessions
        set
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
            'manualReview', 'duplicate_checkout_payment',
            'duplicateOfSessionId', $2::text,
            'manualReviewAt', now()
          ),
          updated_at = now()
        where id = $1
          and subscription_id is null
          and coalesce(metadata->>'manualReview', '') = ''
        returning id
      `,
      [input.sessionId, String(credited.id)],
    );
    log('error', 'subscription_payment.duplicate_checkout_payment_held', {
      userId: input.userId,
      sessionId: input.sessionId,
      paymentRef: input.paymentRef,
      duplicateOfSessionId: credited.id,
    });
    // Tell the user once, not on every webhook retry.
    if (marked.rows.length > 0) {
      await insertNotification(
        client,
        input.userId,
        'Pembayaran kedua belum ditambahkan',
        `Kami menerima pembayaran ${input.paymentRef} untuk paket yang sudah kamu bayar lewat link sebelumnya. Pembayaran ini belum ditambahkan ke masa langganan. Hubungi tim KaffePOS dengan kode ${input.paymentRef} agar bisa diproses.`,
        'warning',
        { paymentRef: input.paymentRef, duplicateOfSessionId: credited.id },
      );
    }
    return { held: true, duplicateOfSessionId: String(credited.id) };
  }

  const openSiblingIds = siblings
    .filter((row) => ['pending', 'unknown', 'creating'].includes(String(row.internal_status ?? row.transaction_status)))
    .map((row) => row.id);
  if (openSiblingIds.length > 0) {
    await client.query(
      `
        update public.subscription_payment_sessions
        set
          internal_status = 'cancelled',
          transaction_status = 'superseded',
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
            'supersededAt', coalesce(metadata->'supersededAt', to_jsonb(now())),
            'closedByPaidSessionId', $2::text
          ),
          updated_at = now()
        where id = any($1::uuid[])
          and subscription_id is null
      `,
      [openSiblingIds, input.sessionId],
    );
  }
  return { held: false, duplicateOfSessionId: null };
}

/**
 * Records the voucher a paid session used. Called by activatePaidSubscription under the per-user
 * activation lock, before this payment is written to payment_history, so the eligibility recheck
 * only sees earlier payments. A once-per-user voucher that is no longer eligible (the user paid or
 * redeemed it in the meantime) is recorded as 'ineligible' for admin review; the payment itself is
 * still honoured because the money was received.
 */
async function recordSessionVoucherRedemption(
  client: Pick<PoolClient, 'query'>,
  input: { userId: string; sessionId: string; paymentRef: string },
) {
  const sessionResult = await client.query(
    `
      select coalesce(metadata->>'voucherCode', '') as voucher_code,
        coalesce(metadata->'quote'->>'discount', '0') as discount
      from public.subscription_payment_sessions
      where id = $1 and user_id = $2
      limit 1
    `,
    [input.sessionId, input.userId],
  );
  const voucherCode = normalizeSubscriptionVoucherCode(String(sessionResult.rows[0]?.voucher_code ?? ''));
  if (!voucherCode) return null;

  const oncePerUser = isOncePerUserVoucher(voucherCode);
  let status: 'redeemed' | 'ineligible' = 'redeemed';
  if (oncePerUser) {
    const earlier = await client.query(
      `
        select 1
        from public.subscription_voucher_redemptions
        where user_id = $1
          and voucher_code = $2
          and status = 'redeemed'
          and payment_session_id is distinct from $3::uuid
        union all
        select 1
        from public.payment_history
        where user_id = $1
          and status = 'success'
          and amount > 0
          and payment_ref is distinct from $4
        limit 1
      `,
      [input.userId, voucherCode, input.sessionId, input.paymentRef],
    );
    if (earlier.rows.length > 0) {
      status = 'ineligible';
      log('warn', 'subscription_voucher.ineligible_at_settlement', {
        userId: input.userId,
        sessionId: input.sessionId,
        voucherCode,
      });
    }
  }

  const discount = Math.max(0, Math.round(Number(sessionResult.rows[0]?.discount ?? 0)) || 0);
  await client.query(
    `
      insert into public.subscription_voucher_redemptions (
        user_id, voucher_code, payment_session_id, payment_ref, discount_amount, once_per_user, status
      ) values ($1, $2, $3, $4, $5, $6, $7)
      on conflict do nothing
    `,
    [input.userId, voucherCode, input.sessionId, input.paymentRef, discount, oncePerUser, status],
  );
  return status;
}

export async function activatePaidSubscription(client: PoolClient, payload: {
  userId: string;
  plan: 'secangkir' | 'kopi_susu' | 'signature' | 'founder';
  billingCycle: 'free' | 'lifetime' | 'monthly' | 'quarterly' | 'semiannual' | 'yearly';
  paymentAmount: number;
  paymentMethod: string;
  paymentRef: string;
  paymentNote?: string | null;
  paidAt?: string;
  sessionId?: string | null;
  /**
   * When the user already has an active, unexpired period of the same plan, start the new period
   * at its end instead of now. On for real payments (early renewal, a second paid session) so no
   * paid day is lost. Admin manual activation passes false unless the admin asked to extend.
   */
  extendSamePlan?: boolean;
}) {
  const nowIso = payload.paidAt ?? new Date().toISOString();
  let expiresAt = calculateExpiryDate(payload.billingCycle)?.toISOString() ?? null;
  const extendSamePlan = payload.extendSamePlan ?? true;

  // Serialise every activation for this user. Without it, two sessions for the same plan settled
  // at the same moment both read the old row, the second cancels the first's new row, and one
  // paid period is lost. Every read below runs after the lock, so under READ COMMITTED it sees
  // what an earlier activation for this user committed.
  await client.query(
    `select pg_advisory_xact_lock(hashtextextended('subscription-activation:' || $1::text, 0))`,
    [payload.userId],
  );

  const profileResult = await client.query(
    `
      select id, email, username, display_name
      from public.profiles
      where id = $1
      limit 1
    `,
    [payload.userId],
  );
  const profile = profileResult.rows[0];
  if (!profile) {
    throw new ApiError(404, 'User tidak ditemukan.');
  }

  const sessionSubscriptionResult = payload.sessionId
    ? await client.query(
      `
        select
          s.id,
          s.user_id,
          s.store_id,
          s.tier,
          s.period,
          s.plan,
          s.billing_cycle,
          s.status,
          s.activated_at,
          s.expires_at,
          s.payment_ref,
          s.payment_amount,
          s.payment_method,
          s.payment_note,
          s.created_at,
          s.updated_at
        from public.subscription_payment_sessions ps
        join public.subscriptions s on s.id = ps.subscription_id
        where ps.id = $1
          and ps.user_id = $2
          and ps.subscription_id is not null
        limit 1
        for update of ps
      `,
      [payload.sessionId, payload.userId],
    )
    : { rows: [] };

  const existingSubscription = await client.query(
    `
      select
        s.id,
        s.user_id,
        s.store_id,
        s.tier,
        s.period,
        s.plan,
        s.billing_cycle,
        s.status,
        s.activated_at,
        s.expires_at,
        s.payment_ref,
        s.payment_amount,
        s.payment_method,
        s.payment_note,
        s.created_at,
        s.updated_at
      from public.subscriptions s
      where s.user_id = $1
        and s.payment_ref = $2
      limit 1
    `,
    [payload.userId, payload.paymentRef],
  );

  const storeResult = await client.query(
    `select id from public.stores where owner_id = $1 order by created_at asc limit 1`,
    [payload.userId],
  );
  const store = storeResult.rows[0];

  const sessionAlreadyActivated = Boolean(sessionSubscriptionResult.rows[0]);
  let subscription = sessionSubscriptionResult.rows[0] ?? existingSubscription.rows[0];

  if (!subscription && payload.sessionId) {
    // Voucher bookkeeping must never block a paid activation: the money was received. A savepoint
    // keeps a failure here (for example the redemptions table missing on an older database) from
    // aborting the surrounding transaction.
    await client.query('savepoint subscription_voucher_redemption');
    try {
      await recordSessionVoucherRedemption(client, {
        userId: payload.userId,
        sessionId: payload.sessionId,
        paymentRef: payload.paymentRef,
      });
      await client.query('release savepoint subscription_voucher_redemption');
    } catch (error) {
      await client.query('rollback to savepoint subscription_voucher_redemption');
      log('error', 'subscription_voucher.redemption_record_failed', {
        userId: payload.userId,
        sessionId: payload.sessionId,
        paymentRef: payload.paymentRef,
        error: serializeError(error),
      });
    }
  }

  if (!subscription) {
    // Renewing the same plan early (or paying a second session for it) must not throw away the
    // days already paid for: the new period starts when the current one ends. Plan changes still
    // start from now until proration is decided.
    // Rows written by the removed trial auto-conversion (payment_method 'auto_billing') were never
    // paid, so their remaining days are not carried over.
    const currentSamePlan = extendSamePlan
      ? await client.query(
        `
          select id, expires_at
          from public.subscriptions
          where user_id = $1
            and status = 'active'
            and plan = $2
            and billing_cycle not in ('free', 'lifetime')
            and coalesce(payment_method, '') <> 'auto_billing'
            and expires_at > now()
          order by expires_at desc
          limit 1
          for update
        `,
        [payload.userId, payload.plan],
      )
      : { rows: [] as Record<string, unknown>[] };
    const currentExpiry = currentSamePlan.rows[0]?.expires_at;
    if (currentExpiry && expiresAt) {
      const extendFrom = new Date(Math.max(Date.now(), new Date(String(currentExpiry)).getTime()));
      expiresAt = calculateExpiryDate(payload.billingCycle, extendFrom)?.toISOString() ?? expiresAt;
    }

    await client.query(
      `
        update public.subscriptions
        set
          status = 'cancelled',
          updated_at = now()
        where user_id = $1
          and status = 'active'
      `,
      [payload.userId],
    );

    const insertSubscription = await client.query(
      `
        insert into public.subscriptions (
          user_id,
          store_id,
          tier,
          period,
          plan,
          billing_cycle,
          status,
          activated_at,
          expires_at,
          amount_paid,
          payment_amount,
          payment_method,
          payment_note,
          payment_ref,
          updated_at
        ) values (
          $1, $2, $3, $4, $5, $6, 'active', $7, $8, $9, $10, $11, $12, $13, now()
        )
        returning
          id,
          user_id,
          store_id,
          tier,
          period,
          plan,
          billing_cycle,
          status,
          activated_at,
          expires_at,
          payment_ref,
          payment_amount,
          payment_method,
          payment_note,
          created_at,
          updated_at
      `,
      [
        payload.userId,
        store?.id ?? null,
        payload.plan === 'secangkir' ? 'basic' : 'pro',
        payload.billingCycle === 'free' ? 'free' : payload.billingCycle,
        payload.plan,
        payload.billingCycle,
        nowIso,
        expiresAt,
        payload.paymentAmount,
        payload.paymentAmount,
        payload.paymentMethod,
        payload.paymentNote ?? null,
        payload.paymentRef,
      ],
    );
    subscription = insertSubscription.rows[0];
  }

  const existingPaymentHistory = await client.query(
    `
      select id
      from public.payment_history
      where user_id = $1
        and payment_ref = $2
      limit 1
    `,
    [payload.userId, payload.paymentRef],
  );

  const shouldSkipPaymentHistory =
    sessionAlreadyActivated && subscription.payment_ref !== payload.paymentRef;

  if (!shouldSkipPaymentHistory && !existingPaymentHistory.rows[0]) {
    await client.query(
      `
        insert into public.payment_history (
          user_id,
          subscription_id,
          plan,
          billing_cycle,
          amount,
          payment_method,
          payment_note,
          payment_ref,
          status,
          paid_at
        ) values (
          $1, $2, $3, $4, $5, $6, $7, $8, 'success', $9
        )
      `,
      [
        payload.userId,
        subscription.id,
        payload.plan,
        payload.billingCycle,
        payload.paymentAmount,
        payload.paymentMethod,
        payload.paymentNote ?? null,
        payload.paymentRef,
        nowIso,
      ],
    );
  }

  if (payload.sessionId) {
    await client.query(
      `
        update public.subscription_payment_sessions
        set
          subscription_id = $2,
          transaction_status = 'settlement',
          paid_at = coalesce(paid_at, $3),
          settled_at = coalesce(settled_at, $3),
          updated_at = now()
        where id = $1
      `,
      [payload.sessionId, subscription.id, nowIso],
    );
  }

  await syncProfileSubscriptionState(client, payload.userId);

  if (!sessionAlreadyActivated && !existingPaymentHistory.rows[0]) {
    await insertNotification(
      client,
      payload.userId,
      'Langganan aktif',
      `Pembayaran paket ${payload.plan} sudah diterima dan langganan kamu aktif.`,
      'success',
      { paymentRef: payload.paymentRef, billingCycle: payload.billingCycle, paymentMethod: payload.paymentMethod },
    );
  }

  return {
    subscription,
    email: (profile.email as string | null) ?? null,
    displayName: (profile.display_name as string | null) ?? (profile.username as string | null) ?? 'KaffePOS',
    plan: payload.plan,
    paymentAmount: payload.paymentAmount,
  };
}

/**
 * Moves the free trial a sign-up started to `startedAt` (the confirmed sign-up), so a trial that
 * an earlier, unconfirmed sign-up for the same email started does not decide when it ends.
 * Starts the trial when there is none.
 */
export async function restartSecangkirTrial(client: PoolClient, payload: {
  userId: string;
  storeId?: string | null;
  startedAt: string;
}) {
  const activatedAt = new Date(payload.startedAt);
  const trialEndsAt = new Date(activatedAt);
  trialEndsAt.setDate(trialEndsAt.getDate() + SECANGKIR_TRIAL_DAYS);
  const graceEndsAt = new Date(trialEndsAt);
  graceEndsAt.setDate(graceEndsAt.getDate() + SECANGKIR_TRIAL_GRACE_DAYS);

  const updated = await client.query(
    `
      update public.subscriptions
      set activated_at = $2,
          trial_started_at = $2,
          expires_at = $3,
          trial_ends_at = $3,
          grace_ends_at = $4,
          status = 'active',
          updated_at = now()
      where id = (
        select id
        from public.subscriptions
        where user_id = $1
          and plan = 'secangkir'
          and billing_cycle = 'free'
          and period = 'trial'
          and status in ('active', 'expired')
        order by created_at desc
        limit 1
      )
      returning id
    `,
    [payload.userId, activatedAt.toISOString(), trialEndsAt.toISOString(), graceEndsAt.toISOString()],
  );

  if (!updated.rows[0]) {
    return activateSecangkirTrial(client, {
      userId: payload.userId,
      storeId: payload.storeId ?? null,
      activatedAt: activatedAt.toISOString(),
    });
  }

  await syncProfileSubscriptionState(client, payload.userId);
  return updated.rows[0];
}

export async function activateSecangkirTrial(client: PoolClient, payload: {
  userId: string;
  storeId?: string | null;
  activatedAt?: string;
}) {
  const activatedAt = payload.activatedAt ?? new Date().toISOString();
  const trialEndsAt = new Date(activatedAt);
  trialEndsAt.setDate(trialEndsAt.getDate() + SECANGKIR_TRIAL_DAYS);
  const graceEndsAt = new Date(trialEndsAt);
  graceEndsAt.setDate(graceEndsAt.getDate() + SECANGKIR_TRIAL_GRACE_DAYS);

  const existing = await client.query(
    `
      select id
      from public.subscriptions
      where user_id = $1
        and plan = 'secangkir'
        and billing_cycle = 'free'
        and status = 'active'
      limit 1
    `,
    [payload.userId],
  );

  if (existing.rows[0]) {
    await syncProfileSubscriptionState(client, payload.userId);
    return existing.rows[0];
  }

  const inserted = await client.query(
    `
      insert into public.subscriptions (
        user_id,
        store_id,
        tier,
        period,
        plan,
        billing_cycle,
        status,
        activated_at,
        expires_at,
        amount_paid,
        payment_amount,
        payment_method,
        payment_note,
        payment_ref,
        trial_started_at,
        trial_ends_at,
        grace_ends_at,
        updated_at
      ) values (
        $1, $2, 'pro', 'trial', 'secangkir', 'free', 'active', $3, $4, 0, 0, 'trial', $5, $6, $3, $4, $7, now()
      )
      returning id, user_id, store_id, plan, billing_cycle, status, activated_at, expires_at
    `,
    [
      payload.userId,
      payload.storeId ?? null,
      activatedAt,
      trialEndsAt.toISOString(),
      'Gratis 14 Hari • Full Akses Signature • Kembali ke Secangkir gratis setelah trial berakhir',
      `TRIAL-SECANGKIR-${payload.userId.slice(0, 8)}-${Date.now()}`,
      graceEndsAt.toISOString(),
    ],
  );

  await syncProfileSubscriptionState(client, payload.userId);
  await insertNotification(
    client,
    payload.userId,
    'Trial Signature aktif',
    'Gratis 14 hari full akses Signature sudah aktif. Setelah trial berakhir, akun kembali ke paket Secangkir gratis sampai kamu memilih paket berbayar.',
    'success',
    { plan: 'secangkir', accessPlan: 'signature', trialEndsAt: trialEndsAt.toISOString() },
  );

  return inserted.rows[0];
}
