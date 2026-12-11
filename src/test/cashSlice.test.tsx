import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useStore } from '@/hooks/useStore';
import {
  ApiError,
  createCashFlow,
  createCashRegister,
  createExpense,
  updateCashRegisterEntry,
} from '@/lib/backendApi';
import { classifySyncFailure, getPendingWrites, isRetryableSyncError } from '@/store/sync';
import { clearOfflineOutbox, readOfflineOutbox, resetOfflineQueueRuntimeForTests } from '@/lib/offlineQueue';
import { buildSyncCenterItems } from '@/lib/syncCenter';
import { DEMO_VIEW_ONLY_MESSAGE, isDemoAccountEmail, setDemoSession } from '@/lib/demoAccount';
import PosShiftModal from '@/components/pos/PosShiftModal';
import type { CashRegister } from '@/types';

vi.mock('@/lib/backendApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/backendApi')>();
  return {
    ...actual,
    createCashFlow: vi.fn(),
    createCashRegister: vi.fn(),
    createExpense: vi.fn(),
    updateCashRegisterEntry: vi.fn(),
    getShiftClosings: vi.fn().mockResolvedValue({ items: [] }),
  };
});

const STORE = 'store_cash';

const globalToasts: string[] = [];
const collectToast = (event: Event) => globalToasts.push((event as CustomEvent<{ message: string }>).detail.message);
window.addEventListener('kaffepos-toast', collectToast);

const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0));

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
    expenses: [],
    cashFlow: [],
    cashRegister: [],
    transactions: [],
    pendingSyncCount: 0,
    failedSyncCount: 0,
    syncStatus: 'online',
  });
});

describe('isRetryableSyncError', () => {
  it('queues only failures that can succeed later', () => {
    expect(isRetryableSyncError(new TypeError('Failed to fetch'))).toBe(true);
    expect(isRetryableSyncError(new ApiError('offline', 0))).toBe(true);
    expect(isRetryableSyncError(new ApiError('sesi', 401))).toBe(true);
    expect(isRetryableSyncError(new ApiError('server', 503))).toBe(true);
    expect(isRetryableSyncError(new ApiError('limit', 429))).toBe(true);
    expect(isRetryableSyncError(new ApiError('invalid', 400))).toBe(false);
    expect(isRetryableSyncError(new ApiError('forbidden', 403))).toBe(false);
    expect(isRetryableSyncError(new ApiError('missing', 404))).toBe(false);
  });
});

describe('cash slice offline fallback', () => {
  it('leaves the error message to the caller, so a refused write shows one toast', async () => {
    vi.mocked(createCashFlow).mockRejectedValueOnce(new ApiError('Akses tidak diizinkan untuk role akun ini.', 403));
    vi.mocked(createExpense).mockRejectedValueOnce(new ApiError('Jumlah tidak valid.', 400));

    await expect(useStore.getState().saveCashFlow({ type: 'out', amount: 1000 })).rejects.toThrow();
    await expect(useStore.getState().saveExpense({ amount: 1000, description: 'Es' })).rejects.toThrow();
    await nextTick();

    expect(globalToasts).toEqual([]);
  });

  it('shows a 403 on kas keluar instead of saving it offline', async () => {
    vi.mocked(createCashFlow).mockRejectedValueOnce(new ApiError('Akses tidak diizinkan untuk role akun ini.', 403));

    await expect(
      useStore.getState().saveCashFlow({ type: 'out', amount: 100000, description: 'Beli es' }),
    ).rejects.toThrow('Akses tidak diizinkan');

    expect(useStore.getState().cashFlow).toEqual([]);
    expect(getPendingWrites(STORE)).toEqual([]);
  });

  it('still queues kas keluar when the device has no connection', async () => {
    vi.mocked(createCashFlow).mockRejectedValueOnce(new ApiError('Tidak bisa terhubung ke server.', 0));

    await useStore.getState().saveCashFlow({ type: 'out', amount: 100000, description: 'Beli es' });

    expect(useStore.getState().cashFlow).toHaveLength(1);
    expect(getPendingWrites(STORE)).toEqual([expect.objectContaining({ table: 'cash_flow', op: 'insert' })]);
  });

  it('rolls back a rejected expense and opening cash', async () => {
    vi.mocked(createExpense).mockRejectedValueOnce(new ApiError('Jumlah tidak valid.', 400));
    vi.mocked(createCashRegister).mockRejectedValueOnce(new ApiError('Payload tidak valid.', 400));

    await expect(useStore.getState().saveExpense({ amount: 5000, description: 'Es' })).rejects.toThrow();
    await expect(useStore.getState().saveCashRegister({ amount: 500000, opened_by: 'Rina' })).rejects.toThrow();

    expect(useStore.getState().expenses).toEqual([]);
    expect(useStore.getState().cashRegister).toEqual([]);
    expect(getPendingWrites(STORE)).toEqual([]);
  });

  it('restores the previous opening cash when the server refuses the edit', async () => {
    const entry = { id: 'cr_1', store_id: STORE, date: new Date().toISOString(), amount: 200000, opened_by: 'Rina' } as CashRegister;
    useStore.setState({ cashRegister: [entry] });
    vi.mocked(updateCashRegisterEntry).mockRejectedValueOnce(new ApiError('Register kasir tidak ditemukan.', 404));

    await expect(useStore.getState().updateCashRegister('cr_1', { amount: 999 })).rejects.toThrow('Register kasir');

    expect(useStore.getState().cashRegister).toEqual([entry]);
    expect(getPendingWrites(STORE)).toEqual([]);
  });
});

describe('classifySyncFailure', () => {
  it('keeps temporary refusals for another try and parks refused data for the user', () => {
    expect(classifySyncFailure(new ApiError('Tidak bisa terhubung ke server.', 0))).toBe('retry');
    expect(classifySyncFailure(new ApiError('Sesi berakhir.', 401))).toBe('retry');
    expect(classifySyncFailure(new ApiError('Akun kasir nonaktif.', 403))).toBe('attention');
    expect(classifySyncFailure(new ApiError('Origin tidak diizinkan.', 403))).toBe('attention');
    expect(classifySyncFailure(new ApiError('Data tidak ditemukan.', 404))).toBe('attention');
    expect(classifySyncFailure(new ApiError('Jumlah tidak valid.', 400))).toBe('rejected');
    expect(classifySyncFailure(new ApiError('Data sudah ada.', 409))).toBe('rejected');
    expect(classifySyncFailure(new ApiError(DEMO_VIEW_ONLY_MESSAGE, 403))).toBe('rejected');
  });
});

describe('flushPending', () => {
  it('keeps writes the server refuses on the device and in the sync center', async () => {
    localStorage.setItem(`kpos_pending_writes_${STORE}`, JSON.stringify([
      { table: 'cash_register', op: 'insert', data: { id: 'a', date: '2026-12-11', amount: 1 } },
      { table: 'cash_flow', op: 'insert', data: { id: 'b', amount: 1 } },
      { table: 'expenses', op: 'insert', data: { id: 'c', amount: -1 } },
    ]));
    vi.mocked(createCashRegister).mockRejectedValueOnce(new ApiError('Akun kasir nonaktif. Hubungi owner.', 403));
    vi.mocked(createCashFlow).mockRejectedValueOnce(new ApiError('Tidak bisa terhubung ke server.', 0));
    vi.mocked(createExpense).mockRejectedValueOnce(new ApiError('Jumlah harus lebih dari 0.', 400));

    await useStore.getState().flushPending();

    // The network failure stays queued as before.
    expect(getPendingWrites(STORE)).toEqual([expect.objectContaining({ table: 'cash_flow' })]);
    const outbox = await readOfflineOutbox(STORE);
    const register = outbox.find((item) => (item.payload as { table?: string }).table === 'cash_register');
    const expense = outbox.find((item) => (item.payload as { table?: string }).table === 'expenses');
    // An inactive cashier can be reactivated: kept and retried on the next sync.
    expect(register).toMatchObject({ operation: 'legacy.pending_write', sync_status: 'failed', last_error: expect.stringContaining('nonaktif') });
    // Refused data waits for the user instead of being deleted.
    expect(expense).toMatchObject({ operation: 'legacy.pending_write', sync_status: 'conflicted' });
    expect(useStore.getState().syncStatus).toBe('sync_failed');
    expect(globalToasts.join(' ')).toContain('Pusat Sinkronisasi');

    const views = buildSyncCenterItems(outbox, 'owner');
    expect(views.map((view) => view.operationLabel)).toEqual(expect.arrayContaining(['Modal kas', 'Pengeluaran']));
  });

  it('sends a parked write again when it is retried and the cashier is active again', async () => {
    localStorage.setItem(`kpos_pending_writes_${STORE}`, JSON.stringify([
      { table: 'cash_register', op: 'insert', data: { id: 'a', amount: 1 } },
    ]));
    vi.mocked(createCashRegister).mockRejectedValueOnce(new ApiError('Akun kasir nonaktif.', 403));
    await useStore.getState().flushPending();

    vi.mocked(createCashRegister).mockResolvedValueOnce({ id: 'a' } as unknown as CashRegister);
    await useStore.getState().flushPending();

    expect(createCashRegister).toHaveBeenCalledTimes(2);
    expect(vi.mocked(createCashRegister).mock.calls[1][0]).toMatchObject({ id: 'a' });
    expect((await readOfflineOutbox(STORE)).filter((item) => item.sync_status !== 'resolved')).toEqual([]);
  });
});

describe('demo account', () => {
  it('recognises both demo logins', () => {
    expect(isDemoAccountEmail('demo@kaffepos.my.id')).toBe(true);
    expect(isDemoAccountEmail(' Kasir@KaffePOS.my.id ')).toBe(true);
    expect(isDemoAccountEmail('owner@kafe.id')).toBe(false);
  });

  it('refuses cash, expense and sale writes up front instead of saving them offline', async () => {
    setDemoSession(true);
    useStore.setState({ isOnline: false });

    await expect(useStore.getState().saveCashFlow({ type: 'in', amount: 5000 })).rejects.toThrow(DEMO_VIEW_ONLY_MESSAGE);
    await expect(useStore.getState().saveExpense({ amount: 5000, description: 'Es' })).rejects.toThrow(DEMO_VIEW_ONLY_MESSAGE);
    await expect(useStore.getState().saveTransaction({
      id: '0d9c8b7a-6f5e-4d3c-8b2a-19f8e7d6c5b4',
      items: [], subtotal: 0, discount: 0, tax: 0, cogs: 0, paid: 0, change: 0,
      method: 'Tunai', is_void: false, total: 0, date: new Date().toISOString(),
    } as never)).rejects.toThrow(DEMO_VIEW_ONLY_MESSAGE);

    expect(createCashFlow).not.toHaveBeenCalled();
    expect(useStore.getState().cashFlow).toEqual([]);
    expect(useStore.getState().transactions).toEqual([]);
    expect(getPendingWrites(STORE)).toEqual([]);
    expect(await readOfflineOutbox(STORE)).toEqual([]);
  });

  it('parks writes queued before the demo check instead of retrying them forever', async () => {
    localStorage.setItem(`kpos_pending_writes_${STORE}`, JSON.stringify([
      { table: 'cash_flow', op: 'insert', data: { id: 'b', amount: 1 } },
    ]));
    setDemoSession(true);

    await useStore.getState().flushPending();
    await useStore.getState().flushPending();

    expect(createCashFlow).not.toHaveBeenCalled();
    expect(getPendingWrites(STORE)).toEqual([]);
    const outbox = await readOfflineOutbox(STORE);
    expect(outbox).toHaveLength(1);
    expect(outbox[0]).toMatchObject({ sync_status: 'conflicted', last_error: DEMO_VIEW_ONLY_MESSAGE });
  });

  it('parks a queued demo write the server refuses even before the device knows it is a demo', async () => {
    localStorage.setItem(`kpos_pending_writes_${STORE}`, JSON.stringify([
      { table: 'cash_flow', op: 'insert', data: { id: 'b', amount: 1 } },
    ]));
    vi.mocked(createCashFlow).mockRejectedValueOnce(new ApiError(DEMO_VIEW_ONLY_MESSAGE, 403));

    await useStore.getState().flushPending();
    await useStore.getState().flushPending();

    expect(createCashFlow).toHaveBeenCalledTimes(1);
    expect((await readOfflineOutbox(STORE))[0]).toMatchObject({ sync_status: 'conflicted' });
  });
});

describe('PosShiftModal opening cash', () => {
  const toast = { showToast: vi.fn() };

  it('sends a full timestamp, which the API accepts', async () => {
    vi.mocked(createCashRegister).mockImplementationOnce(async (payload) => payload as unknown as CashRegister);
    render(<PosShiftModal open onClose={vi.fn()} profile={null} toast={toast} />);

    fireEvent.change(screen.getByLabelText(/modal awal/i, { selector: 'input' }), { target: { value: '500000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buka Shift' }));

    await waitFor(() => expect(createCashRegister).toHaveBeenCalledTimes(1));
    const sent = vi.mocked(createCashRegister).mock.calls[0][0] as { date: string };
    expect(sent.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(toast.showToast).toHaveBeenCalledWith(expect.stringContaining('tersimpan'), 'success');
  });

  it('shows the real reason when the server refuses the opening cash', async () => {
    vi.mocked(createCashRegister).mockRejectedValueOnce(new ApiError('Akses tidak diizinkan untuk role akun ini.', 403));
    render(<PosShiftModal open onClose={vi.fn()} profile={null} toast={toast} />);

    fireEvent.change(screen.getByLabelText(/modal awal/i, { selector: 'input' }), { target: { value: '500000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Buka Shift' }));

    await waitFor(() => expect(toast.showToast).toHaveBeenCalledWith(
      'Modal awal belum tersimpan. Akses tidak diizinkan untuk role akun ini.',
      'error',
    ));
    expect(getPendingWrites(STORE)).toEqual([]);
    // One message only: the store does not show its own toast on top of the modal's.
    await nextTick();
    expect(toast.showToast).toHaveBeenCalledTimes(1);
    expect(globalToasts).toEqual([]);
  });
});
