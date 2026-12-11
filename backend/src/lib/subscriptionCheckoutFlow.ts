/**
 * Subscription checkout shared by POST /api/payments/start and POST /api/subscriptions/payments/create.
 *
 * The gateway call can take up to ~45 s (three Mayar requests of 15 s each), so it never runs while
 * holding a pool connection, the per-user checkout lock or row locks:
 *   1. Short transaction: lock this user's checkouts, reuse or supersede open sessions, and reserve
 *      a session row in 'creating' state with its merchant order id. A second click or tab finds
 *      that row and is told to wait instead of opening a second gateway payment.
 *   2. The gateway call, outside any transaction.
 *   3. Short transaction: store the payment link on the reserved row, or mark it failed.
 */
import { randomUUID } from 'node:crypto';
import {
  ApiError,
  env,
  ensureProfile,
  getMayarWebhookUrl,
  isCreatingCheckoutSession,
  log,
  prepareSubscriptionCheckout,
  relabelReusedCheckoutMethod,
  serializeError,
  SUBSCRIPTION_CHECKOUT_CREATING_LEASE_MINUTES,
  SUBSCRIPTION_SESSION_COLUMNS,
  syncProfileSubscriptionState,
  withTransaction,
} from '../core';
import type { AuthenticatedUser } from '../core/middleware';
import { createPaymentProvider } from '../payments/payment-provider.factory';
import type { CreatePaymentResult, PaymentProviderName } from '../payments/payment-provider.types';

export const CHECKOUT_IN_PROGRESS_MESSAGE =
  'Link pembayaran untuk paket ini sedang dibuat. Tunggu beberapa detik, lalu tekan Bayar Sekarang lagi.';

function createSubscriptionOrderId(providerName: string, userId: string, plan: string, billingCycle: string) {
  const prefix = providerName.toUpperCase();
  const planCode = plan.replace(/[^a-z0-9]/gi, '').slice(0, 3).toUpperCase() || 'SUB';
  const cycleCode = billingCycle.replace(/[^a-z0-9]/gi, '').slice(0, 1).toUpperCase() || 'M';
  return `${prefix}-${planCode}${cycleCode}-${userId.slice(0, 8)}-${Date.now().toString(36)}`;
}

export type SubscriptionCheckoutInput = {
  user: AuthenticatedUser;
  plan: string;
  billingCycle: string;
  paymentMethod: string;
  amount: number;
  voucherCode: string;
  quote: { planName: string } & Record<string, unknown>;
  providerName: PaymentProviderName;
  paymentConfig: { environment: string; mode: string };
};

export async function runSubscriptionCheckout(
  input: SubscriptionCheckoutInput,
): Promise<{ reused: boolean; row: Record<string, unknown> }> {
  const userId = input.user.id;
  const provider = createPaymentProvider(input.providerName);
  // Same label createPayment stores, so a reused session reads like a new one.
  const mapChannel = (provider as { mapPaymentMethodChannel?: (method: string) => string | undefined }).mapPaymentMethodChannel;
  const methodLabel = mapChannel?.call(provider, input.paymentMethod) ?? input.paymentMethod;
  const callbackUrl = getMayarWebhookUrl();

  const reservation = await withTransaction(async (client) => {
    const existing = await prepareSubscriptionCheckout(client, {
      userId,
      plan: input.plan,
      billingCycle: input.billingCycle,
      amount: input.amount,
      voucherCode: input.voucherCode,
    });
    if (existing) {
      if (isCreatingCheckoutSession(existing)) throw new ApiError(409, CHECKOUT_IN_PROGRESS_MESSAGE);
      const row = await relabelReusedCheckoutMethod(client, existing, {
        paymentMethod: input.paymentMethod,
        paymentMethodLabel: methodLabel,
      });
      return { reused: true as const, row };
    }

    const profile = await ensureProfile(client, input.user);
    await syncProfileSubscriptionState(client, userId);
    const storeResult = await client.query(
      `select id, store_name from public.stores where owner_id = $1 order by created_at asc limit 1`,
      [userId],
    );
    const store = storeResult.rows[0];
    const sessionId = randomUUID();
    const orderId = createSubscriptionOrderId(input.providerName, userId, input.plan, input.billingCycle);
    await client.query(
      `
        insert into public.subscription_payment_sessions (
          id, user_id, store_id, plan, billing_cycle, amount, currency_code,
          midtrans_order_id, merchant_order_id, transaction_status, internal_status, expires_at,
          metadata, updated_at, provider, payment_method
        ) values (
          $1, $2, $3, $4, $5, $6, 'IDR',
          $7, $7, 'creating', 'creating', now() + ($8::int || ' minutes')::interval,
          $9::jsonb, now(), $10, $11
        )
      `,
      [
        sessionId, userId, store?.id ?? null, input.plan, input.billingCycle, input.amount,
        orderId, SUBSCRIPTION_CHECKOUT_CREATING_LEASE_MINUTES,
        JSON.stringify({
          env: input.paymentConfig.environment,
          paymentMode: input.paymentConfig.mode,
          callbackUrl,
          selectedPaymentMethod: input.paymentMethod,
          voucherCode: input.voucherCode,
          quote: input.quote,
          storeName: store?.store_name ?? null,
        }),
        input.providerName,
        methodLabel,
      ],
    );
    return {
      reused: false as const,
      sessionId,
      orderId,
      customerName: (profile.display_name as string | null) ?? (profile.username as string | null) ?? 'KaffePOS User',
      customerEmail: (profile.email as string | null) ?? input.user.email ?? null,
    };
  });

  if (reservation.reused) return { reused: true, row: reservation.row };

  let payment: CreatePaymentResult;
  try {
    payment = await provider.createPayment({
      merchantOrderId: reservation.orderId,
      amount: input.amount,
      productDetails: `Langganan ${input.quote.planName} (${input.billingCycle})`,
      customerName: reservation.customerName,
      customerEmail: reservation.customerEmail,
      paymentMethod: input.paymentMethod,
      returnUrl: env.MAYAR_REDIRECT_URL ?? `${env.WEB_BASE_URL}/settings?billing=success&provider=${input.providerName}`,
      itemDetails: [{ name: `Langganan ${input.quote.planName}`, price: input.amount, quantity: 1 }],
      metadata: { kind: 'subscription', plan: input.plan, billingCycle: input.billingCycle },
    });
  } catch (error) {
    // No link reached the payer, so free the reservation for the next attempt. If this write fails
    // too, the creating lease runs out on its own.
    await withTransaction((client) => client.query(
      `
        update public.subscription_payment_sessions
        set
          internal_status = 'failed',
          transaction_status = 'create_failed',
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('createFailedAt', now()),
          updated_at = now()
        where id = $1
          and internal_status = 'creating'
      `,
      [reservation.sessionId],
    )).catch((markError) => log('error', 'subscription_checkout.mark_create_failed_failed', {
      sessionId: reservation.sessionId,
      merchantOrderId: reservation.orderId,
      error: serializeError(markError),
    }));
    throw error;
  }

  // Columns a webhook may already have written (a very fast payment, or a newer checkout that
  // superseded this one) keep their value: only a row still in 'creating' becomes 'pending'.
  const row = await withTransaction(async (client) => {
    const result = await client.query(
      `
        update public.subscription_payment_sessions
        set
          redirect_url = $2,
          payment_url = $2,
          provider_reference = coalesce($3, provider_reference),
          va_number = $4,
          qr_string = $5,
          payment_method = case when internal_status = 'creating' then coalesce($6, payment_method) else payment_method end,
          provider_status = case when internal_status = 'creating' then $7 else provider_status end,
          transaction_status = case when transaction_status = 'creating' then 'pending' else transaction_status end,
          internal_status = case when internal_status = 'creating' then 'pending' else internal_status end,
          expires_at = case
            when internal_status = 'creating' then now() + ($8::int || ' minutes')::interval
            else expires_at
          end,
          metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object(
            'providerTransactionId', $9::text,
            'providerRaw', $10::jsonb
          ),
          updated_at = now()
        where id = $1
        returning ${SUBSCRIPTION_SESSION_COLUMNS}
      `,
      [
        reservation.sessionId,
        payment.paymentUrl,
        payment.providerReference,
        payment.vaNumber,
        payment.qrString,
        payment.paymentMethod,
        payment.providerStatus,
        env.MAYAR_PAYMENT_DUE_MINUTES,
        payment.providerTransactionId ?? null,
        JSON.stringify(payment.raw ?? {}),
      ],
    );
    return result.rows[0] as Record<string, unknown> | undefined;
  }).catch((error) => {
    // The link exists at Mayar but is not stored. The row keeps its merchant order id, so a
    // webhook for it still finds the session.
    log('error', 'subscription_checkout.store_payment_failed', {
      sessionId: reservation.sessionId,
      merchantOrderId: reservation.orderId,
      error: serializeError(error),
    });
    throw error;
  });

  if (!row) throw new ApiError(500, 'Sesi pembayaran tidak ditemukan setelah link dibuat. Muat ulang halaman Langganan, lalu coba lagi.');
  return { reused: false, row };
}
