import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { useStore } from '@/hooks/useStore';
import {
  ApiError,
  checkoutTransaction,
  createCashRegister,
  createInventoryItem,
  removeInventoryItem,
  updateInventoryItem,
} from '@/lib/backendApi';
import { classifySyncFailure, getPendingWrites } from '@/store/sync';
import {
  clearOfflineOutbox,
  enqueueOfflineOperation,
  readOfflineOutbox,
  resetOfflineQueueRuntimeForTests,
} from '@/lib/offlineQueue';
import { PAYLOAD_TOO_LARGE_MESSAGE } from '@/lib/errorMessages';
import { DEMO_VIEW_ONLY_MESSAGE, setDemoSession } from '@/lib/demoAccount';
import {
  OPENING_CASH_OFFLINE_KEY,
  enqueueOfflineOpeningCash,
  flushOfflineOpeningCash,
  getOfflineOpeningCash,
} from '@/store/openingCashQueue';
import DailyOpeningModal from '@/components/pos/DailyOpeningModal';
import type { CashRegister, Transaction } from '@/types';

vi.mock('@/lib/opsMetrics', () => ({ trackOpsEvent: vi.fn() }));

vi.mock('@/lib/backendApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/backendApi')>();
  return {
    ...actual,
    checkoutTransaction: vi.fn(),
    createCashRegister: vi.fn(),
    createInventoryItem: vi.fn(),
    removeInventoryItem: vi.fn(),
    updateInventoryItem: vi.fn(),
    getMyChallengeProgress: vi.fn().mockResolvedValue({ items: [], challenges: [] }),
  };
});

const STORE = 'store_sync3';
const SALE_ID = '0d9c8b7a-6f5e-4d3c-8b2a-19f8e7d6c5b4';
const globalToasts: string[] = [];
window.addEventListener('kaffepos-toast', (event) => globalToasts.push((event as CustomEvent<{ message: string }>).detail.message));
const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0));

function queueWrites(writes: unknown[]) {
  localStorage.setItem(`kpos_pending_writes_${STORE}`, JSON.stringify(writes));
}

async function queueOfflineSale() {
  await enqueueOfflineOperation(STORE, {
    operation: 'transaction.create',
    payload: { id: SALE_ID, store_id: STORE, items: [{ menu_item_id: 'menu_latte', qty: 1 }] },
    idempotencyKey: `transaction:${SALE_ID}`,
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  globalToasts.length = 0;
  setDemoSession(false);
  resetOfflineQueueRuntimeForTests();
  await clearOfflineOutbox(STORE);
  useStore.setState({
    storeId: STORE,
    isOnline: true,
    cashRegister: [],
    transactions: [],
    kitchenOrders: [],
    inventory: [],
    pendingSyncCount: 0,
    failedSyncCount: 0,
    syncStatus: 'online',
  });
});

describe('offline opening cash', () => {
  const save = (entry: Partial<CashRegister>) => useStore.getState().saveCashRegister(entry);

  it('keeps the entry until the server confirms it', async () => {
    enqueueOfflineOpeningCash({ amount: 200000, note: 'Saldo awal buka toko', opened_by: 'Rina', date: '2026-12-11T01:00:00.000Z' });
    const [queued] = getOfflineOpeningCash();
    expect(queued.id).toMatch(/^[0-9a-f-]{36}$/);
    let seenWhileSaving: unknown[] = [];
    vi.mocked(createCashRegister).mockImplementationOnce(async (payload) => {
      seenWhileSaving = getOfflineOpeningCash();
      return payload as unknown as CashRegister;
    });

    await flushOfflineOpeningCash(STORE, save);

    expect(seenWhileSaving).toHaveLength(1);
    expect(createCashRegister).toHaveBeenCalledWith(expect.objectContaining({ id: queued.id, amount: 200000, date: '2026-12-11T01:00:00.000Z' }));
    expect(getOfflineOpeningCash()).toEqual([]);
  });

  it('parks a refused entry in the sync center instead of losing it', async () => {
    enqueueOfflineOpeningCash({ amount: 200000, note: 'Saldo awal buka toko', opened_by: 'Rina', date: '2026-12-11T01:00:00.000Z' });
    vi.mocked(createCashRegister).mockRejectedValueOnce(new ApiError('Akun kasir nonaktif. Hubungi owner.', 403));

    const refused = await flushOfflineOpeningCash(STORE, save);

    expect(refused).toEqual(['Akun kasir nonaktif. Hubungi owner.']);
    expect(getOfflineOpeningCash()).toEqual([]);
    const outbox = await readOfflineOutbox(STORE);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({
      operation: 'legacy.pending_write',
      sync_status: 'failed',
      payload: { table: 'cash_register', op: 'insert', data: expect.objectContaining({ amount: 200000, store_id: STORE }) },
    });

    // Once the cashier is active again, the next sync sends it.
    vi.mocked(createCashRegister).mockResolvedValueOnce({ id: 'x' } as unknown as CashRegister);
    await useStore.getState().flushPending();
    expect(createCashRegister).toHaveBeenCalledTimes(2);
    expect((await readOfflineOutbox(STORE)).filter((item) => item.sync_status !== 'resolved')).toEqual([]);
  });

  it('keeps the entry on the device when the connection drops again', async () => {
    enqueueOfflineOpeningCash({ amount: 200000, note: 'Saldo awal buka toko', opened_by: 'Rina', date: '2026-12-11T01:00:00.000Z' });
    const flaky = vi.fn().mockRejectedValueOnce(new ApiError('Tidak bisa terhubung ke server.', 0));

    await flushOfflineOpeningCash(STORE, flaky);

    expect(getOfflineOpeningCash()).toHaveLength(1);
    expect(await readOfflineOutbox(STORE)).toEqual([]);
  });

  it('gives entries saved by older versions an id before sending them', async () => {
    localStorage.setItem(OPENING_CASH_OFFLINE_KEY, JSON.stringify([
      { amount: 100000, note: 'Saldo awal buka toko', opened_by: 'Rina', date: '2026-12-10T01:00:00.000Z' },
    ]));
    const flaky = vi.fn().mockRejectedValue(new ApiError('Tidak bisa terhubung ke server.', 0));

    await flushOfflineOpeningCash(STORE, flaky);
    await flushOfflineOpeningCash(STORE, flaky);

    const firstId = flaky.mock.calls[0][0].id;
    expect(firstId).toMatch(/^[0-9a-f-]{36}$/);
    expect(flaky.mock.calls[1][0].id).toBe(firstId);
  });

  it('does not show the demo account an offline save', async () => {
    setDemoSession(true);
    useStore.setState({ isOnline: false });
    const toast = { showToast: vi.fn() };
    const onDone = vi.fn();
    render(<DailyOpeningModal cashierName="Demo" toast={toast} onDone={onDone} />);

    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '200000' } });
    fireEvent.click(screen.getByRole('button', { name: /Simpan Saldo/ }));
    await nextTick();

    expect(getOfflineOpeningCash()).toEqual([]);
    expect(toast.showToast).not.toHaveBeenCalledWith(expect.stringContaining('tersimpan'), 'success');
    expect(onDone).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(globalToasts).toContain(DEMO_VIEW_ONLY_MESSAGE));
  });
});

describe('flushPending ordering', () => {
  it('sends an ingredient created offline before the offline sale that uses it', async () => {
    await queueOfflineSale();
    queueWrites([{ table: 'inventory', op: 'insert', data: { id: 'inv_new', store_id: STORE, name: 'Oat' } }]);
    const order: string[] = [];
    vi.mocked(createInventoryItem).mockImplementationOnce(async () => { order.push('inventory'); return {} as never; });
    vi.mocked(checkoutTransaction).mockImplementationOnce(async () => {
      order.push('sale');
      return { id: SALE_ID, store_id: STORE } as unknown as Transaction;
    });

    await useStore.getState().flushPending();

    expect(order).toEqual(['inventory', 'sale']);
    expect(await readOfflineOutbox(STORE)).toEqual([]);
    expect(getPendingWrites(STORE)).toEqual([]);
  });

  it('retries a sale whose ingredient is still waiting to be sent, instead of parking it', async () => {
    await queueOfflineSale();
    queueWrites([{ table: 'inventory', op: 'insert', data: { id: 'inv_new', store_id: STORE, name: 'Oat' } }]);
    vi.mocked(createInventoryItem).mockRejectedValueOnce(new ApiError('Server sedang sibuk.', 503));
    vi.mocked(checkoutTransaction).mockRejectedValueOnce(new ApiError('Bahan inventory tidak ditemukan untuk menu yang dijual.', 400));

    await useStore.getState().flushPending();

    const [sale] = await readOfflineOutbox(STORE);
    expect(sale).toMatchObject({ operation: 'transaction.create', sync_status: 'failed' });

    // Next sync: the ingredient lands, then the sale goes through on its own.
    vi.mocked(createInventoryItem).mockResolvedValueOnce({} as never);
    vi.mocked(checkoutTransaction).mockResolvedValueOnce({ id: SALE_ID, store_id: STORE } as unknown as Transaction);
    await useStore.getState().flushPending();
    expect(await readOfflineOutbox(STORE)).toEqual([]);
  });

  it('still parks the same refusal when nothing it depends on is queued', async () => {
    await queueOfflineSale();
    vi.mocked(checkoutTransaction).mockRejectedValueOnce(new ApiError('Bahan inventory tidak ditemukan untuk menu yang dijual.', 400));

    await useStore.getState().flushPending();

    expect((await readOfflineOutbox(STORE))[0]).toMatchObject({ sync_status: 'conflicted' });
  });

  it('sends a sale made before an offline delete of its ingredient first', async () => {
    await queueOfflineSale();
    queueWrites([{ table: 'inventory', op: 'delete', id: 'inv_old', data: {} }]);
    const order: string[] = [];
    vi.mocked(checkoutTransaction).mockImplementationOnce(async () => {
      order.push('sale');
      return { id: SALE_ID, store_id: STORE } as unknown as Transaction;
    });
    vi.mocked(removeInventoryItem).mockImplementationOnce(async () => { order.push('delete'); return { success: true }; });

    await useStore.getState().flushPending();

    expect(order).toEqual(['sale', 'delete']);
  });

  it('does not send a write twice in the flush that parked it', async () => {
    queueWrites([{ table: 'cash_register', op: 'insert', data: { id: 'a', amount: 1 } }]);
    vi.mocked(createCashRegister).mockRejectedValueOnce(new ApiError('Akun kasir nonaktif.', 403));

    await useStore.getState().flushPending();

    expect(createCashRegister).toHaveBeenCalledTimes(1);
  });
});

describe('replayed delete of a row that is already gone', () => {
  it('treats a 404 on delete as done', async () => {
    queueWrites([{ table: 'inventory', op: 'delete', id: 'inv_gone', data: {} }]);
    vi.mocked(removeInventoryItem).mockRejectedValueOnce(new ApiError('Bahan baku tidak ditemukan.', 404));

    await useStore.getState().flushPending();

    expect(getPendingWrites(STORE)).toEqual([]);
    expect(await readOfflineOutbox(STORE)).toEqual([]);
    expect(useStore.getState().syncStatus).toBe('sync_success');
  });

  it('still shows a 404 on update for a check', async () => {
    queueWrites([{ table: 'inventory', op: 'update', id: 'inv_gone', data: { name: 'Oat' } }]);
    vi.mocked(updateInventoryItem).mockRejectedValueOnce(new ApiError('Bahan baku tidak ditemukan.', 404));

    await useStore.getState().flushPending();

    expect((await readOfflineOutbox(STORE))[0]).toMatchObject({ operation: 'legacy.pending_write', sync_status: 'failed' });
  });
});

describe('body over the server limit', () => {
  it('parks a 413 as "Perlu dicek" with the reason instead of retrying or dropping it', async () => {
    expect(classifySyncFailure(new ApiError(PAYLOAD_TOO_LARGE_MESSAGE, 413))).toBe('rejected');
    queueWrites([
      { table: 'inventory', op: 'insert', data: { id: 'inv_big', name: 'x'.repeat(10) } },
      { table: 'inventory', op: 'insert', data: { id: 'inv_bad', name: '' } },
    ]);
    vi.mocked(createInventoryItem)
      .mockRejectedValueOnce(new ApiError(PAYLOAD_TOO_LARGE_MESSAGE, 413))
      .mockRejectedValueOnce(new ApiError('Format data tidak terbaca. Muat ulang halaman, lalu coba lagi.', 400));

    await useStore.getState().flushPending();
    await useStore.getState().flushPending();

    expect(createInventoryItem).toHaveBeenCalledTimes(2);
    expect(getPendingWrites(STORE)).toEqual([]);
    const outbox = await readOfflineOutbox(STORE);
    expect(outbox.map((item) => item.sync_status)).toEqual(['conflicted', 'conflicted']);
    expect(outbox.map((item) => item.last_error)).toEqual(expect.arrayContaining([
      PAYLOAD_TOO_LARGE_MESSAGE,
      'Format data tidak terbaca. Muat ulang halaman, lalu coba lagi.',
    ]));
  });
});
