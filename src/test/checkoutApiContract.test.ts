import { beforeEach, describe, expect, it } from 'vitest';
import { ApiError, checkoutTransaction, getAllTransactionsInRange, restockInventoryItem } from '@/lib/backendApi';
import { getReportFetchRange } from '@/components/report/useReportTransactions';
import { createJsonResponse, getJsonRequestBody, installFetchMock } from '@/test/helpers/api';
import { seedStoredAuthSession } from '@/test/helpers/browser';

describe('checkout plan limit error', () => {
  beforeEach(() => {
    localStorage.clear();
    seedStoredAuthSession({ accessToken: 'token-checkout' });
  });

  it('keeps the server message and code for PLAN_LIMIT_REACHED instead of the generic 403 text', async () => {
    installFetchMock(() => createJsonResponse(
      {
        success: false,
        error: {
          code: 'PLAN_LIMIT_REACHED',
          message: 'Paket Secangkir sudah mencapai 100 transaksi bulan ini. Upgrade ke Kopi Susu untuk lanjut mencatat transaksi.',
        },
      },
      { status: 403 },
    ));

    const error = await checkoutTransaction({ id: 'x' }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      status: 403,
      code: 'PLAN_LIMIT_REACHED',
      message: expect.stringContaining('Paket Secangkir sudah mencapai 100 transaksi'),
    });
  });

  it('still hides other 403 messages behind the generic access text', async () => {
    installFetchMock(() => createJsonResponse(
      { success: false, error: { code: 'FORBIDDEN', message: 'internal detail' } },
      { status: 403 },
    ));

    const error = await checkoutTransaction({ id: 'x' }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ status: 403, code: 'FORBIDDEN' });
    expect((error as Error).message).not.toContain('internal detail');
  });
});

describe('report transactions', () => {
  beforeEach(() => {
    localStorage.clear();
    seedStoredAuthSession({ accessToken: 'token-report' });
  });

  it('pages through every transaction in the range instead of stopping at 500', async () => {
    const page = (count: number, offset: number) => Array.from({ length: count }, (_, index) => ({ id: `tx-${offset + index}` }));
    const { calls } = installFetchMock((call) => {
      const offset = Number(new URL(call.url, 'http://local').searchParams.get('offset'));
      return createJsonResponse({ items: offset === 0 ? page(1000, 0) : page(250, 1000) });
    });

    const result = await getAllTransactionsInRange('store-1', { from: '2026-12-01T00:00:00.000Z', to: null });

    expect(result.items).toHaveLength(1250);
    expect(result.truncated).toBe(false);
    expect(calls).toHaveLength(2);
    const firstUrl = new URL(calls[0].url, 'http://local');
    expect(firstUrl.pathname).toBe('/api/transactions');
    expect(firstUrl.searchParams.get('limit')).toBe('1000');
    expect(firstUrl.searchParams.get('from')).toBe('2026-12-01T00:00:00.000Z');
    expect(firstUrl.searchParams.has('to')).toBe(false);
    expect(new URL(calls[1].url, 'http://local').searchParams.get('offset')).toBe('1000');
  });

  it('loads the whole month and the trend window for "Bulan Ini"', () => {
    const now = new Date(2026, 11, 30, 15, 0, 0);
    const range = getReportFetchRange('bulanan', '2026-12-01', '2026-12-01', now);
    expect(new Date(range.from!).getTime()).toBe(new Date(2026, 11, 1).getTime());
    expect(range.to).toBeNull();

    const early = getReportFetchRange('bulanan', '2026-12-01', '2026-12-01', new Date(2026, 11, 3, 9, 0, 0));
    expect(new Date(early.from!).getTime()).toBe(new Date(2026, 10, 20).getTime());
  });

  it('uses the chosen dates for a custom report and no bounds for "Semua"', () => {
    const custom = getReportFetchRange('custom', '2026-10-01', '2026-11-15');
    expect(new Date(custom.from!).getTime()).toBe(new Date(2026, 9, 1, 0, 0, 0).getTime());
    expect(new Date(custom.to!).getTime()).toBe(new Date(2026, 10, 15, 23, 59, 59, 999).getTime());
    expect(getReportFetchRange('semua', '2026-10-01', '2026-11-15')).toEqual({ from: null, to: null });
  });
});

describe('inventory restock request', () => {
  it('posts a relative restock with an idempotency id', async () => {
    localStorage.clear();
    seedStoredAuthSession({ accessToken: 'token-inventory' });
    const { calls } = installFetchMock(() => createJsonResponse({ id: 'inv-1', stock: 9 }));

    await restockInventoryItem('inv-1', { store_id: 'store-1', qty: 5, total_cost: 100000, restock_id: 'restock-1' });

    expect(calls[0].url).toBe('/api/inventory/inv-1/restock');
    expect(calls[0].init.method).toBe('POST');
    expect(getJsonRequestBody(calls[0])).toEqual({ store_id: 'store-1', qty: 5, total_cost: 100000, restock_id: 'restock-1' });
  });
});
