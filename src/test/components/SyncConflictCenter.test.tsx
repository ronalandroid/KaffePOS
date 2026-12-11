import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SyncConflictCenter from '@/components/sync/SyncConflictCenter';
import {
  getOfflineOutboxSummary,
  readOfflineOutbox,
  retryOfflineOutboxItem,
} from '@/lib/offlineQueue';
import type { OfflineOutboxItem } from '@/lib/offlineQueue';
import { OPENING_CASH_OFFLINE_KEY } from '@/store/openingCashQueue';

vi.mock('@/lib/offlineQueue', () => ({
  OFFLINE_OUTBOX_EVENT: 'kaffepos-offline-outbox-change',
  getOfflineOutboxSummary: vi.fn(),
  readOfflineOutbox: vi.fn(),
  resolveOfflineOutboxItem: vi.fn(),
  retryOfflineOutboxItem: vi.fn(),
  parkOfflineOperation: vi.fn(),
}));

const failedItem: OfflineOutboxItem = {
  id: 'outbox_1',
  store_id: 'store_123',
  operation: 'transaction.create',
  payload: { id: 'tx_failed' },
  idempotency_key: 'transaction:tx_failed',
  created_at: '2026-04-28T01:00:00.000Z',
  updated_at: '2026-04-28T01:01:00.000Z',
  retry_count: 1,
  sync_status: 'failed',
  last_error: 'Network down',
};

describe('SyncConflictCenter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readOfflineOutbox).mockResolvedValue([failedItem]);
    vi.mocked(getOfflineOutboxSummary).mockResolvedValue({
      total: 1,
      pending: 0,
      syncing: 0,
      failed: 1,
      conflicted: 0,
      resolved: 0,
    });
    vi.mocked(retryOfflineOutboxItem).mockResolvedValue({ ...failedItem, sync_status: 'pending', last_error: null });
  });

  it('shows failed sync items and lets the user retry from the center', async () => {
    const retryAll = vi.fn().mockResolvedValue(undefined);
    render(
      <SyncConflictCenter
        open
        onClose={vi.fn()}
        storeId="store_123"
        role="cashier"
        onRetryAll={retryAll}
      />,
    );

    expect(await screen.findByText('Sebagian data belum tersinkron')).toBeInTheDocument();
    expect(screen.getByText('Gagal sinkron')).toBeInTheDocument();
    expect(screen.getByText('Network down')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Ulangi' }));

    await waitFor(() => {
      expect(retryOfflineOutboxItem).toHaveBeenCalledWith('store_123', 'outbox_1');
      expect(retryAll).toHaveBeenCalledTimes(1);
    });
  });
});

describe('SyncConflictCenter opening cash that needs a check', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.mocked(readOfflineOutbox).mockResolvedValue([]);
    vi.mocked(getOfflineOutboxSummary).mockResolvedValue({
      total: 0, pending: 0, syncing: 0, failed: 0, conflicted: 0, resolved: 0,
    });
    localStorage.setItem(OPENING_CASH_OFFLINE_KEY, JSON.stringify([
      { id: 'lama-1', amount: 150000, note: 'Saldo awal buka toko', opened_by: 'Rina', date: '2026-12-09T01:00:00.000Z' },
    ]));
  });

  const renderCenter = (onSendOpeningCash = vi.fn().mockResolvedValue(undefined)) => {
    render(
      <SyncConflictCenter
        open
        onClose={vi.fn()}
        storeId="store_123"
        userId="user_rina"
        role="cashier"
        onRetryAll={vi.fn().mockResolvedValue(undefined)}
        onSendOpeningCash={onSendOpeningCash}
      />,
    );
    return onSendOpeningCash;
  };

  it('shows an old entry with its amount and date as Perlu dicek', async () => {
    renderCenter();
    expect(await screen.findByText('Saldo awal offline')).toBeInTheDocument();
    expect(screen.getByText('Perlu dicek')).toBeInTheDocument();
    expect(screen.getByText(/Rp\s?150\.000/)).toBeInTheDocument();
    expect(screen.getByText(/Dicatat .*2026.* oleh Rina/)).toBeInTheDocument();
    expect(screen.getByText('Ada data yang perlu dicek')).toBeInTheDocument();
    expect(screen.queryByText('Tidak ada data bermasalah')).not.toBeInTheDocument();
    for (const text of [screen.getByTestId('opening-cash-review').textContent ?? '']) {
      expect(text).not.toMatch(/[!\u2014]/);
    }
  });

  it('sends the entry to the active store', async () => {
    const send = renderCenter();
    fireEvent.click(await screen.findByRole('button', { name: 'Kirim ke toko ini' }));
    await waitFor(() => expect(send).toHaveBeenCalledWith('lama-1'));
  });

  it('deletes the entry only after a second confirmation', async () => {
    renderCenter();
    fireEvent.click(await screen.findByRole('button', { name: 'Hapus' }));
    expect(localStorage.getItem(OPENING_CASH_OFFLINE_KEY)).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Ya, hapus' }));
    expect(localStorage.getItem(OPENING_CASH_OFFLINE_KEY)).toBeNull();
    await waitFor(() => expect(screen.queryByText('Saldo awal offline')).not.toBeInTheDocument());
  });
});
