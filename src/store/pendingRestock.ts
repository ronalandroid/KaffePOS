// src/store/pendingRestock.ts — remembers a restock the server may already have applied.
//
// The server ignores a repeated restock_id, but only if the device sends the same id
// again. When the response to a restock is lost (network drop after the server commits),
// the slice rolls back its local stock and the user taps Simpan again. Reusing the id
// kept here makes that second tap a no-op on the server instead of a second restock.
import { makeClientUuid } from './cache';

type PendingRestock = { key: string; restockId: string; createdAt: number };

// After a day the user is restocking again, not retrying the lost one.
const PENDING_RESTOCK_TTL_MS = 24 * 60 * 60 * 1000;

function storageKey(storeId: string) {
  return `kpos_pending_restocks_${storeId}`;
}

function restockKey(itemId: string, qty: number, totalCost: number) {
  return `${itemId}|${qty}|${totalCost}`;
}

function read(storeId: string): PendingRestock[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(storageKey(storeId)) || '[]') as PendingRestock[];
    if (!Array.isArray(parsed)) return [];
    const now = Date.now();
    return parsed.filter((entry) => entry && typeof entry.restockId === 'string' && now - entry.createdAt < PENDING_RESTOCK_TTL_MS);
  } catch {
    return [];
  }
}

function write(storeId: string, entries: PendingRestock[]) {
  try {
    if (entries.length === 0) localStorage.removeItem(storageKey(storeId));
    else localStorage.setItem(storageKey(storeId), JSON.stringify(entries));
  } catch {
    /* storage full: the restock still works, only the retry protection is lost */
  }
}

/**
 * The unconfirmed restock with the same item, qty and cost, or a new one. createdAt is
 * the time of the first attempt: the restock expense uses it as its date, and the
 * restockId as its id, so every retry of one restock sends the same expense.
 */
export function getPendingRestock(storeId: string, itemId: string, qty: number, totalCost: number) {
  const key = restockKey(itemId, qty, totalCost);
  const entries = read(storeId);
  const existing = entries.find((entry) => entry.key === key);
  if (existing) return { restockId: existing.restockId, createdAt: existing.createdAt };
  const entry = { key, restockId: makeClientUuid(), createdAt: Date.now() };
  write(storeId, [...entries, entry]);
  return { restockId: entry.restockId, createdAt: entry.createdAt };
}

/** The server answered (applied or refused), so the id must not be reused. */
export function clearRestockId(storeId: string, restockId: string) {
  write(storeId, read(storeId).filter((entry) => entry.restockId !== restockId));
}
