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
import { classifySyncFailure, getPendingWrites, mergePendingWrites } from '@/store/sync';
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
  adoptOpeningCashEntry,
  dismissOpeningCashEntry,
  enqueueOfflineOpeningCash,
  getOpeningCashNeedingReview,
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
  const USER = 'user_rina';
  const SCOPE = { storeId: STORE, userId: USER };

  it('keeps the entry until the server confirms it', async () => {
    enqueueOfflineOpeningCash({ amount: 200000, note: 'Saldo awal buka toko', opened_by: 'Rina', date: '2026-12-11T01:00:00.000Z' }, SCOPE);
    const [queued] = getOfflineOpeningCash();
    expect(queued.id).toMatch(/^[0-9a-f-]{36}$/);
    let seenWhileSaving: unknown[] = [];
    vi.mocked(createCashRegister).mockImplementationOnce(async (payload) => {
      seenWhileSaving = getOfflineOpeningCash();
      return payload as unknown as CashRegister;
    });

    await flushOfflineOpeningCash(STORE, USER, save);

    expect(seenWhileSaving).toHaveLength(1);
    expect(createCashRegister).toHaveBeenCalledWith(expect.objectContaining({ id: queued.id, amount: 200000, date: '2026-12-11T01:00:00.000Z' }));
    expect(getOfflineOpeningCash()).toEqual([]);
  });

  it('parks a refused entry in the sync center instead of losing it', async () => {
    enqueueOfflineOpeningCash({ amount: 200000, note: 'Saldo awal buka toko', opened_by: 'Rina', date: '2026-12-11T01:00:00.000Z' }, SCOPE);
    vi.mocked(createCashRegister).mockRejectedValueOnce(new ApiError('Akun kasir nonaktif. Hubungi owner.', 403));

    const refused = await flushOfflineOpeningCash(STORE, USER, save);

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
    enqueueOfflineOpeningCash({ amount: 200000, note: 'Saldo awal buka toko', opened_by: 'Rina', date: '2026-12-11T01:00:00.000Z' }, SCOPE);
    const flaky = vi.fn().mockRejectedValueOnce(new ApiError('Tidak bisa terhubung ke server.', 0));

    await flushOfflineOpeningCash(STORE, USER, flaky);

    expect(getOfflineOpeningCash()).toHaveLength(1);
    expect(await readOfflineOutbox(STORE)).toEqual([]);
  });

  it('keeps entries from older versions, which have no store, on the device without sending them', async () => {
    localStorage.setItem(OPENING_CASH_OFFLINE_KEY, JSON.stringify([
      { amount: 100000, note: 'Saldo awal buka toko', opened_by: 'Rina', date: '2026-12-10T01:00:00.000Z' },
    ]));
    const send = vi.fn().mockResolvedValue(undefined);

    await flushOfflineOpeningCash(STORE, USER, send);
    await flushOfflineOpeningCash(STORE, USER, send);

    expect(send).not.toHaveBeenCalled();
    const [kept] = getOfflineOpeningCash();
    expect(kept.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(getOfflineOpeningCash()[0].id).toBe(kept.id);
  });

  it('sends only the active store and account entries, and keeps the others for later', async () => {
    enqueueOfflineOpeningCash({ amount: 100000, note: 'Toko A', opened_by: 'Rina', date: '2026-12-10T01:00:00.000Z' }, SCOPE);
    enqueueOfflineOpeningCash({ amount: 200000, note: 'Toko B', opened_by: 'Rina', date: '2026-12-10T01:00:00.000Z' }, { storeId: 'store_other', userId: USER });
    enqueueOfflineOpeningCash({ amount: 300000, note: 'Akun lain', opened_by: 'Budi', date: '2026-12-10T01:00:00.000Z' }, { storeId: STORE, userId: 'user_budi' });
    const send = vi.fn().mockResolvedValue(undefined);

    await flushOfflineOpeningCash(STORE, USER, send);

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ amount: 100000, note: 'Toko A' });
    expect(send.mock.calls[0][0]).not.toHaveProperty('storeId');
    expect(getOfflineOpeningCash().map((entry) => entry.note)).toEqual(['Toko B', 'Akun lain']);
    expect(getOfflineOpeningCash(SCOPE)).toEqual([]);

    // The other store's entry goes out only once its account opens that store again.
    await flushOfflineOpeningCash('store_other', USER, send);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toMatchObject({ amount: 200000, note: 'Toko B' });
    expect(getOfflineOpeningCash().map((entry) => entry.note)).toEqual(['Akun lain']);
  });

  it('lists entries without a store, and entries of an unreachable store or account, for review', () => {
    localStorage.setItem(OPENING_CASH_OFFLINE_KEY, JSON.stringify([
      { amount: 100000, note: 'Versi lama', opened_by: 'Rina', date: '2026-12-09T01:00:00.000Z' },
    ]));
    enqueueOfflineOpeningCash({ amount: 200000, note: 'Toko ini', opened_by: 'Rina', date: '2026-12-10T01:00:00.000Z' }, SCOPE);
    enqueueOfflineOpeningCash({ amount: 300000, note: 'Toko lama Rina', opened_by: 'Rina', date: '2026-12-10T01:00:00.000Z' }, { storeId: 'store_old', userId: USER });
    enqueueOfflineOpeningCash({ amount: 400000, note: 'Budi masih di sini', opened_by: 'Budi', date: '2026-12-10T01:00:00.000Z' }, { storeId: 'store_budi', userId: 'user_budi' });
    enqueueOfflineOpeningCash({ amount: 500000, note: 'Akun hilang', opened_by: 'Sari', date: '2026-12-10T01:00:00.000Z' }, { storeId: 'store_sari', userId: 'user_sari' });
    // Budi still uses his store on this device, so his entry waits for him and is not listed.
    localStorage.setItem('kpos_store_id_user_budi', 'store_budi');

    const review = getOpeningCashNeedingReview(SCOPE);
    // Rina's entry for her other store is not offered here: it waits until she opens that store,
    // so one tap cannot post another store's opening cash into this one.
    expect(review.map((entry) => [entry.note, entry.reason])).toEqual([
      ['Versi lama', 'no_scope'],
      ['Akun hilang', 'other_scope'],
    ]);
    expect(review[0]).toMatchObject({ amount: 100000, date: '2026-12-09T01:00:00.000Z' });
    // The old entry got a stable id so it can be addressed.
    expect(getOpeningCashNeedingReview(SCOPE)[0].id).toBe(review[0].id);
  });

  it('sends a reviewed entry to the active store, or deletes it', async () => {
    localStorage.setItem(OPENING_CASH_OFFLINE_KEY, JSON.stringify([
      { amount: 100000, note: 'Versi lama', opened_by: 'Rina', date: '2026-12-09T01:00:00.000Z' },
      { amount: 250000, note: 'Dihapus', opened_by: 'Rina', date: '2026-12-08T01:00:00.000Z' },
    ]));
    const [keep, drop] = getOpeningCashNeedingReview(SCOPE);
    const send = vi.fn().mockResolvedValue(undefined);

    expect(adoptOpeningCashEntry(keep.id, SCOPE)).toBe(true);
    await flushOfflineOpeningCash(STORE, USER, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ id: keep.id, amount: 100000, note: 'Versi lama' });

    dismissOpeningCashEntry(drop.id);
    expect(getOfflineOpeningCash()).toEqual([]);
    expect(getOpeningCashNeedingReview(SCOPE)).toEqual([]);
    expect(adoptOpeningCashEntry('tidak-ada', SCOPE)).toBe(false);
  });

  it('stores the store and account with an entry saved offline from the dialog', async () => {
    useStore.setState({ isOnline: false });
    const toast = { showToast: vi.fn() };
    render(<DailyOpeningModal cashierName="Rina" userId={USER} toast={toast} onDone={vi.fn()} />);

    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '150000' } });
    fireEvent.click(screen.getByRole('button', { name: /Simpan Saldo/ }));
    await nextTick();

    expect(getOfflineOpeningCash()).toEqual([expect.objectContaining({ amount: 150000, storeId: STORE, userId: USER })]);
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

  it('cancels a create still queued on the device when its delete finds no row', async () => {
    queueWrites([
      { table: 'inventory', op: 'insert', data: { id: 'inv_tmp', store_id: STORE, name: 'Oat' } },
      { table: 'inventory', op: 'delete', id: 'inv_tmp', data: {} },
    ]);
    vi.mocked(createInventoryItem).mockRejectedValueOnce(new ApiError('Server sedang sibuk.', 503));
    vi.mocked(removeInventoryItem).mockRejectedValueOnce(new ApiError('Bahan baku tidak ditemukan.', 404));

    await useStore.getState().flushPending();
    await useStore.getState().flushPending();

    expect(createInventoryItem).toHaveBeenCalledTimes(1);
    expect(getPendingWrites(STORE)).toEqual([]);
    expect(await readOfflineOutbox(STORE)).toEqual([]);
  });

  it('cancels a create parked in the sync center when its delete finds no row', async () => {
    queueWrites([{ table: 'inventory', op: 'insert', data: { id: 'inv_tmp', store_id: STORE, name: '' } }]);
    vi.mocked(createInventoryItem).mockRejectedValueOnce(new ApiError('Nama bahan wajib diisi.', 400));
    await useStore.getState().flushPending();
    expect((await readOfflineOutbox(STORE))[0]).toMatchObject({ operation: 'legacy.pending_write', sync_status: 'conflicted' });

    queueWrites([{ table: 'inventory', op: 'delete', id: 'inv_tmp', data: {} }]);
    vi.mocked(removeInventoryItem).mockRejectedValueOnce(new ApiError('Bahan baku tidak ditemukan.', 404));
    await useStore.getState().flushPending();

    expect(getPendingWrites(STORE)).toEqual([]);
    expect(await readOfflineOutbox(STORE)).toEqual([]);
    expect(createInventoryItem).toHaveBeenCalledTimes(1);
  });

  it('keeps writes for other rows when a delete finds no row', async () => {
    queueWrites([
      { table: 'inventory', op: 'update', id: 'inv_keep', data: { name: 'Gula' } },
      { table: 'inventory', op: 'delete', id: 'inv_gone', data: {} },
    ]);
    vi.mocked(updateInventoryItem).mockRejectedValueOnce(new ApiError('Server sedang sibuk.', 503));
    vi.mocked(removeInventoryItem).mockRejectedValueOnce(new ApiError('Bahan baku tidak ditemukan.', 404));

    await useStore.getState().flushPending();

    expect(getPendingWrites(STORE)).toEqual([{ table: 'inventory', op: 'update', id: 'inv_keep', data: { name: 'Gula' } }]);
  });

  it('still shows a 404 on update for a check', async () => {
    queueWrites([{ table: 'inventory', op: 'update', id: 'inv_gone', data: { name: 'Oat' } }]);
    vi.mocked(updateInventoryItem).mockRejectedValueOnce(new ApiError('Bahan baku tidak ditemukan.', 404));

    await useStore.getState().flushPending();

    expect((await readOfflineOutbox(STORE))[0]).toMatchObject({ operation: 'legacy.pending_write', sync_status: 'failed' });
  });
});

describe('writes queued while a flush runs', () => {
  it('keeps opening cash saved offline during the flush', async () => {
    queueWrites([{ table: 'inventory', op: 'insert', data: { id: 'inv_new', store_id: STORE, name: 'Oat' } }]);
    vi.mocked(createCashRegister).mockRejectedValueOnce(new ApiError('Tidak bisa terhubung ke server.', 0));
    vi.mocked(createInventoryItem).mockImplementationOnce(async () => {
      await useStore.getState().saveCashRegister({ id: 'cash_mid', amount: 50000, note: 'Saldo awal buka toko' });
      return {} as never;
    });

    await useStore.getState().flushPending();

    expect(getPendingWrites(STORE)).toEqual([
      expect.objectContaining({ table: 'cash_register', op: 'insert', data: expect.objectContaining({ id: 'cash_mid', amount: 50000 }) }),
    ]);
    expect(useStore.getState().pendingSyncCount).toBe(1);
  });

  it('keeps a write added while deletes are being sent', async () => {
    queueWrites([{ table: 'inventory', op: 'delete', id: 'inv_old', data: {} }]);
    vi.mocked(removeInventoryItem).mockImplementationOnce(async () => {
      const current = getPendingWrites(STORE);
      localStorage.setItem(`kpos_pending_writes_${STORE}`, JSON.stringify([...current, { table: 'expenses', op: 'insert', data: { id: 'exp_mid' } }]));
      return { success: true };
    });

    await useStore.getState().flushPending();

    expect(getPendingWrites(STORE)).toEqual([{ table: 'expenses', op: 'insert', data: { id: 'exp_mid' } }]);
  });

  it('merges by keeping additions and honoring removals since the last save', () => {
    const a = { table: 'inventory', op: 'insert' as const, data: { id: 'a' } };
    const b = { table: 'inventory', op: 'insert' as const, data: { id: 'b' } };
    const c = { table: 'expenses', op: 'insert' as const, data: { id: 'c' } };
    // The flush wants to keep a and b; meanwhile b was cancelled and c was added.
    expect(mergePendingWrites([a, b], [a, b], [a, c])).toEqual([a, c]);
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
