import type { NextFunction, Request, Response } from 'express';
import { env } from '../core/env';
import { ApiError } from '../core/errors';

export const POS_QRIS_DISABLED_MESSAGE =
  'QRIS lewat KaffePOS belum bisa dipakai. Pilih Tunai atau Transfer, lalu terima pembayaran ke rekening atau QRIS toko kamu sendiri.';

export function isPosQrisEnabled(source: { POS_QRIS_ENABLED?: string } = env) {
  return source.POS_QRIS_ENABLED === 'true';
}

/**
 * Gate for creating a new POS QRIS payment (a cafe's customer paying a sale through Mayar).
 *
 * POS QRIS is off for launch: MayarPaymentProvider uses the single platform MAYAR_API_KEY, so every
 * sale would settle into KaffePOS's Mayar account and nothing pays the cafe out. Only creation is
 * blocked; webhooks and status checks for orders created earlier keep working.
 *
 * Required before setting POS_QRIS_ENABLED=true (audit ids):
 * - pos-qris-funds-single-platform-account: per-store Mayar keys or split settlement plus a payout ledger.
 * - pos-qris-paid-but-not-recorded-on-stock: a paid QRIS order must deduct stock like a cash sale.
 * - pos-qris-ignores-modifiers: the QRIS amount and order lines must include menu modifiers.
 * - pos-payment-no-reconciliation: reconcile POS payment orders against Mayar settlements.
 */
export function requirePosQrisEnabled(_req: Request, _res: Response, next: NextFunction) {
  if (!isPosQrisEnabled()) {
    // 409, not 503: the error handler hides 5xx messages, and the cashier needs to read this one.
    next(new ApiError(409, POS_QRIS_DISABLED_MESSAGE));
    return;
  }
  next();
}
