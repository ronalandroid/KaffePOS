import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { checkoutSchema } from '../transactions';

// The shape POSTab.tsx sends for a cash sale (see buildPosOrderIdentity in posHelpers.ts).
function posCashSale(overrides: Record<string, unknown> = {}) {
  return {
    id: randomUUID(),
    order_number: 'ORDER #A001-K3QZ',
    store_id: randomUUID(),
    date: new Date().toISOString(),
    items: [{ name: 'Kopi Susu', qty: 2, price: 18000, subtotal: 36000, menu_item_id: randomUUID(), note: null }],
    subtotal: 36000,
    discount: 0,
    discount_label: null,
    tax: 0,
    total: 36000,
    cogs: 9000,
    paid: 50000,
    change: 14000,
    method: 'Tunai',
    customer_name: null,
    cashier: 'Rina',
    note: 'Dine-In',
    order_type: 'dine_in',
    table_number: null,
    pax: 2,
    open_bill_id: null,
    is_void: false,
    void_reason: null,
    void_at: null,
    void_by: null,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('POST /api/transactions/checkout payload', () => {
  it('accepts the POS cash sale with a UUID id and a readable order number', () => {
    const parsed = checkoutSchema.safeParse(posCashSale());
    expect(parsed.success).toBe(true);
    expect(parsed.data?.order_number).toBe('ORDER #A001-K3QZ');
  });

  it('accepts an offline replay of the same sale', () => {
    const parsed = checkoutSchema.safeParse(posCashSale({ offline_replay: true, sync_status: 'pending', local_only: true }));
    expect(parsed.success).toBe(true);
    expect(parsed.data?.offline_replay).toBe(true);
  });

  it('still rejects the old "ORDER #" text id, which is why it moved to order_number', () => {
    expect(checkoutSchema.safeParse(posCashSale({ id: 'ORDER #A001-XYZW' })).success).toBe(false);
  });
});
