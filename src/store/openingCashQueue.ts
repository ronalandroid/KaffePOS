// src/store/openingCashQueue.ts — opening cash entered while offline (DailyOpeningModal).
//
// Each entry stays on the device until the server confirms it. A refusal (cashier
// inactive, validation) moves it to the outbox as a pending cash_register write, so it
// shows in the sync center instead of disappearing behind a toast.
import { parkOfflineOperation } from '@/lib/offlineQueue';
import { makeClientUuid } from './cache';
import { isRetryableSyncError } from './sync';

export const OPENING_CASH_OFFLINE_KEY = 'kpos_opening_offline_queue';

export type OfflineOpeningCash = {
  id?: string;
  amount: number;
  note: string;
  opened_by: string;
  date: string;
};

function readQueue(): OfflineOpeningCash[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(OPENING_CASH_OFFLINE_KEY) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeQueue(entries: OfflineOpeningCash[]) {
  try {
    if (entries.length === 0) localStorage.removeItem(OPENING_CASH_OFFLINE_KEY);
    else localStorage.setItem(OPENING_CASH_OFFLINE_KEY, JSON.stringify(entries));
  } catch (error) {
    console.error('[KaffePOS] opening_cash_queue.persist_failed', { count: entries.length, error });
  }
}

/** Keeps the entry on the device. The id makes a repeated send a replay on the server. */
export function enqueueOfflineOpeningCash(entry: Omit<OfflineOpeningCash, 'id'>) {
  writeQueue([...readQueue(), { ...entry, id: makeClientUuid() }]);
}

export function getOfflineOpeningCash() {
  return readQueue();
}

function removeEntry(id: string) {
  writeQueue(readQueue().filter((entry) => entry.id !== id));
}

/**
 * Sends each queued entry with `save` (the store's saveCashRegister). An entry leaves this
 * queue only once it is saved, handed to the pending-write queue by `save`, or parked in
 * the outbox after a refusal. Returns the refusal messages, for one toast.
 */
export async function flushOfflineOpeningCash(
  storeId: string,
  save: (entry: OfflineOpeningCash & { id: string }) => Promise<void>,
): Promise<string[]> {
  const refused: string[] = [];
  // Entries saved by older versions have no id: give them one before the first send.
  const queue = readQueue();
  if (queue.some((entry) => !entry.id)) {
    writeQueue(queue.map((entry) => (entry.id ? entry : { ...entry, id: makeClientUuid() })));
  }
  for (const queued of readQueue()) {
    const entry = { ...queued, id: queued.id as string };
    try {
      await save(entry);
      removeEntry(entry.id);
    } catch (error) {
      // No answer: keep it here and try again when the connection is back.
      if (isRetryableSyncError(error)) continue;
      try {
        await parkOfflineOperation(storeId, {
          operation: 'legacy.pending_write',
          payload: {
            table: 'cash_register',
            op: 'insert',
            data: { ...entry, store_id: storeId },
          },
          idempotencyKey: `legacy:cash_register:insert:${entry.id}`,
        }, error);
        removeEntry(entry.id);
        refused.push(error instanceof Error ? error.message : String(error));
      } catch (parkError) {
        console.error('[KaffePOS] opening_cash_queue.park_failed', { error: parkError });
      }
    }
  }
  return refused;
}
