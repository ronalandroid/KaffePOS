// src/lib/posPayments.ts — which payment methods the cashier can pick at the POS.
//
// POS QRIS creates the charge in KaffePOS's own Mayar account, so the cafe's money would
// land with KaffePOS instead of the cafe. It is switched off for launch; the billing
// backend refuses POS QRIS too. Subscription payments to KaffePOS still use Mayar.
export type PosPaymentMethodId = 'Tunai' | 'QRIS' | 'Transfer';

export const POS_QRIS_ENABLED = false;

export const POS_QRIS_DISABLED_MESSAGE = 'Pembayaran QRIS lewat KaffePOS belum tersedia. Pakai Tunai atau Transfer.';

const ALL_POS_PAYMENT_METHODS: PosPaymentMethodId[] = ['Tunai', 'QRIS', 'Transfer'];

export function getAvailablePosPaymentMethods(qrisEnabled = POS_QRIS_ENABLED): PosPaymentMethodId[] {
  return ALL_POS_PAYMENT_METHODS.filter((method) => method !== 'QRIS' || qrisEnabled);
}

export type PosQrisStartDecision = 'disabled' | 'offline' | 'start';

/**
 * Whether a QRIS tap may start a payment. Only 'start' creates a payment and records the
 * payment_started analytics and ops events; a tap that can never succeed must not be
 * counted as a payment attempt.
 */
export function getPosQrisStartDecision(input: { isOnline: boolean; qrisEnabled?: boolean }): PosQrisStartDecision {
  if (!(input.qrisEnabled ?? POS_QRIS_ENABLED)) return 'disabled';
  if (!input.isOnline) return 'offline';
  return 'start';
}
