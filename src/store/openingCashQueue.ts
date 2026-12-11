// src/store/openingCashQueue.ts — opening cash entered while offline (DailyOpeningModal).
//
// Each entry stays on the device until the server confirms it. A refusal (cashier
// inactive, validation) moves it to the outbox as a pending cash_register write, so it
// shows in the sync center instead of disappearing behind a toast.
//
// The queue is device-wide and survives logout, so each entry carries the store and the
// account that recorded it. Only entries of the active store and account are sent; the
// rest wait on the device until that account opens that store again.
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
  /** Store and account that recorded it. Entries from older versions have neither. */
  storeId?: string;
  userId?: string;
};

type OpeningCashScope = { storeId: string; userId: string };

function inScope(entry: OfflineOpeningCash, scope: OpeningCashScope) {
  return entry.storeId === scope.storeId && entry.userId === scope.userId;
}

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
export function enqueueOfflineOpeningCash(
  entry: Omit<OfflineOpeningCash, 'id' | 'storeId' | 'userId'>,
  scope: OpeningCashScope,
) {
  writeQueue([...readQueue(), { ...entry, id: makeClientUuid(), storeId: scope.storeId, userId: scope.userId }]);
}

/** All entries on the device, or only those of one store and account. */
export function getOfflineOpeningCash(scope?: OpeningCashScope) {
  const queue = readQueue();
  return scope ? queue.filter((entry) => inScope(entry, scope)) : queue;
}

function removeEntry(id: string) {
  writeQueue(readQueue().filter((entry) => entry.id !== id));
}

/**
 * Sends each queued entry of this store and account with `save` (the store's
 * saveCashRegister). An entry leaves this queue only once it is saved, handed to the
 * pending-write queue by `save`, or parked in the outbox after a refusal. Entries of
 * another store or account, and older entries without a store, are left on the device
 * and never sent under this store. Returns the refusal messages, for one toast.
 */
export async function flushOfflineOpeningCash(
  storeId: string,
  userId: string,
  save: (entry: OfflineOpeningCash & { id: string }) => Promise<void>,
): Promise<string[]> {
  const scope = { storeId, userId };
  const refused: string[] = [];
  // Entries saved by older versions have no id: give them one before the first send.
  const queue = readQueue();
  if (queue.some((entry) => !entry.id)) {
    writeQueue(queue.map((entry) => (entry.id ? entry : { ...entry, id: makeClientUuid() })));
  }
  for (const queued of readQueue()) {
    if (!inScope(queued, scope)) continue;
    // Only the cash fields go to the server; the scope stays on the device.
    const entry = {
      id: queued.id as string,
      amount: queued.amount,
      note: queued.note,
      opened_by: queued.opened_by,
      date: queued.date,
    };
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
