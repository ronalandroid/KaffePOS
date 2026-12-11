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
