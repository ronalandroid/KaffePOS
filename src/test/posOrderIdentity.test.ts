import { describe, expect, it } from 'vitest';
import { buildPosOrderIdentity, getTransactionDisplayNumber } from '@/components/pos/posHelpers';
import { getAvailablePosPaymentMethods, POS_QRIS_ENABLED } from '@/lib/posPayments';
import { makeClientUuid } from '@/store/cache';

// Same pattern zod's z.string().uuid() accepts on POST /api/transactions/checkout.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('POS order identity', () => {
  it('uses a UUID as the transaction id and keeps the readable number separately', () => {
    const identity = buildPosOrderIdentity(0, makeClientUuid);

    expect(identity.id).toMatch(UUID_PATTERN);
    expect(identity.order_number).toMatch(/^ORDER #A001-[A-Z0-9]{1,4}$/);
  });

  it('rolls the letter after every 100 sales of the day', () => {
    expect(buildPosOrderIdentity(100, makeClientUuid).order_number).toMatch(/^ORDER #B001-/);
    expect(buildPosOrderIdentity(142, makeClientUuid).order_number).toMatch(/^ORDER #B043-/);
  });

  it('builds a UUID even without crypto.randomUUID', () => {
    const original = crypto.randomUUID;
    Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
    try {
      expect(makeClientUuid()).toMatch(UUID_PATTERN);
    } finally {
      Object.defineProperty(crypto, 'randomUUID', { value: original, configurable: true });
    }
  });

  it('shows the readable number on receipts and falls back to the id for older sales', () => {
    expect(getTransactionDisplayNumber({ id: 'f1e2d3c4-0000-4000-8000-000000000000', order_number: 'ORDER #A001-K3QZ' })).toBe('ORDER #A001-K3QZ');
    expect(getTransactionDisplayNumber({ id: 'ORDER #A009-OLD1', order_number: null })).toBe('ORDER #A009-OLD1');
  });
});

describe('POS payment methods', () => {
  it('hides QRIS from the cashier while POS QRIS is switched off', () => {
    expect(POS_QRIS_ENABLED).toBe(false);
    expect(getAvailablePosPaymentMethods()).toEqual(['Tunai', 'Transfer']);
    expect(getAvailablePosPaymentMethods(true)).toEqual(['Tunai', 'QRIS', 'Transfer']);
  });
});
