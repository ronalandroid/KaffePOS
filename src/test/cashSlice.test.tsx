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
import { getPendingWrites, isRetryableSyncError } from '@/store/sync';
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

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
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

describe('flushPending', () => {
  it('drops writes the server refuses and keeps the ones that failed on the network', async () => {
    localStorage.setItem(`kpos_pending_writes_${STORE}`, JSON.stringify([
      { table: 'cash_register', op: 'insert', data: { id: 'a', date: '2026-12-11', amount: 1 } },
      { table: 'cash_flow', op: 'insert', data: { id: 'b', amount: 1 } },
    ]));
    vi.mocked(createCashRegister).mockRejectedValueOnce(new ApiError('Akses tidak diizinkan.', 403));
    vi.mocked(createCashFlow).mockRejectedValueOnce(new ApiError('Tidak bisa terhubung ke server.', 0));

    await useStore.getState().flushPending();

    expect(getPendingWrites(STORE)).toEqual([expect.objectContaining({ table: 'cash_flow' })]);
    expect(useStore.getState().syncStatus).toBe('sync_failed');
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
  });
});
