// src/store/openingCashQueue.ts — opening cash entered while offline (DailyOpeningModal).
//
// Each entry stays on the device until the server confirms it. A refusal (cashier
// inactive, validation) moves it to the outbox as a pending cash_register write, so it
// shows in the sync center instead of disappearing behind a toast.
//
// The queue is device-wide and survives logout, so each entry carries the store and the
// account that recorded it. Only entries of the active store and account are sent; the
// rest wait on the device until that account opens that store again.
//
// Entries that cannot be sent on their own show in the sync center as "Perlu dicek"
// (getOpeningCashNeedingReview): entries from older versions without a store or account,
// and entries of a store or account that is no longer active on this device. The user then
// sends them to the active store (adoptOpeningCashEntry) or deletes them.
import { parkOfflineOperation } from '@/lib/offlineQueue';
import { getStoreCacheKey } from '@/utils/sessionIsolation';
import { makeClientUuid } from './cache';
import { isRetryableSyncError } from './sync';

export const OPENING_CASH_OFFLINE_KEY = 'kpos_opening_offline_queue';
/** Fired on window whenever the queue changes, so the sync center can refresh. */
export const OPENING_CASH_QUEUE_EVENT = 'kpos:opening-cash-queue-changed';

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
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(OPENING_CASH_QUEUE_EVENT));
}

/** Entries saved by older versions have no id: give them one so they can be addressed. */
function readQueueWithIds() {
  const queue = readQueue();
  if (!queue.some((entry) => !entry.id)) return queue as Array<OfflineOpeningCash & { id: string }>;
  const withIds = queue.map((entry) => (entry.id ? entry : { ...entry, id: makeClientUuid() }));
  writeQueue(withIds);
  return withIds as Array<OfflineOpeningCash & { id: string }>;
}

export type OpeningCashReviewEntry = OfflineOpeningCash & {
  id: string;
  /** 'no_scope': saved by an older version without store or account. 'other_scope': another store or account. */
  reason: 'no_scope' | 'other_scope';
};

/** The store this account last used on this device, or null. */
function lastStoreOfAccount(userId: string) {
  try {
    return localStorage.getItem(getStoreCacheKey(userId));
  } catch {
    return null;
  }
}

/**
 * Entries the active account cannot get sent automatically: entries without a store or
 * account and entries of another account whose
 * store is no longer the one that account uses on this device. Entries of another account
 * that still uses its store here are left out; they are sent when that account opens it.
 */
export function getOpeningCashNeedingReview(scope: OpeningCashScope): OpeningCashReviewEntry[] {
  const review: OpeningCashReviewEntry[] = [];
  for (const entry of readQueueWithIds()) {
    if (inScope(entry, scope)) continue;
    if (!entry.storeId || !entry.userId) {
      review.push({ ...entry, reason: 'no_scope' });
    } else if (entry.userId !== scope.userId && lastStoreOfAccount(entry.userId) !== entry.storeId) {
      // The active account's entries for its other stores wait: they are sent when that store is
      // opened again. Offering them here let one tap post another store's cash into this one.
      review.push({ ...entry, reason: 'other_scope' });
    }
  }
  return review;
}

/** Moves one entry to the active store and account, so the next flush sends it there. */
export function adoptOpeningCashEntry(id: string, scope: OpeningCashScope) {
  const queue = readQueueWithIds();
  if (!queue.some((entry) => entry.id === id)) return false;
  writeQueue(queue.map((entry) => (entry.id === id ? { ...entry, storeId: scope.storeId, userId: scope.userId } : entry)));
  return true;
}

/** Deletes one entry from the device without sending it. */
export function dismissOpeningCashEntry(id: string) {
  writeQueue(readQueue().filter((entry) => entry.id !== id));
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
  for (const queued of readQueueWithIds()) {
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
