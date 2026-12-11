// src/store/sync.ts — offline queue engine + connectivity listeners.
// These helpers drive store state via the composed `useStore` singleton. The
// import of `useStore` from './index' is circular, but every reference happens
// inside a function body (call-time), never at module-evaluation time, so the
// binding is always initialised before it is read.
import { useStore } from './index';
import {
  ApiError,
  checkoutTransaction,
  createCashFlow,
  createCashRegister,
  createExpense,
  createInventoryItem,
  createMenuItem,
  createStockUnitConversion,
  deleteStockUnitConversion,
  getMyChallengeProgress,
  addLoyaltyStamp,
  redeemLoyaltyReward,
  removeExpense,
  removeInventoryItem,
  removeMenuItem,
  updateCashRegisterEntry,
  updateInventoryItem,
  updateKitchenItemStatus,
  updateKitchenOrderStatus,
  updateMenuItem,
  updateStockUnitConversion,
  updateStore,
} from '@/lib/backendApi';
import {
  deriveConnectivityMode,
  getOfflineOutboxSummary,
  isConflictError,
  OFFLINE_OUTBOX_EVENT,
  parkOfflineOperation,
  processOfflineOutbox,
  readOfflineOutbox,
  removeOfflineOutboxItem,
  type OfflineOperationType,
  type OfflineOutboxItem,
} from '@/lib/offlineQueue';
import { assertDemoWriteAllowed, isDemoViewOnlyError } from '@/lib/demoAccount';
import { getPendingWritesKey } from '@/utils/sessionIsolation';
import { makeClientUuid, persistCache, saveChallengesToLS, saveKitchenToLS, saveSettingsToLS } from './cache';
import { mergeKitchenOrder } from './merge';
import { markInserted } from './dedupe';
import type { KitchenOrder, KitchenOrderStatus, StoreSettings, Transaction } from '@/types';

// ── Offline queue (persisted ke localStorage agar survive app restart) ──
interface PendingWrite { table: string; op: 'insert'|'update'|'delete'; data: Record<string, unknown>; id?: string }

const activeFlushStores = new Set<string>();

// Only failures that can succeed later belong in the offline queue: no connection
// (status 0 or a non-ApiError), an expired session, rate limits and server errors.
// Other 4xx answers (validation, permission, not found) will fail the same way on
// every retry, so they must be shown to the user instead of queued.
export function isRetryableSyncError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  const { status } = error;
  return status === 0 || status === 401 || status === 408 || status === 429 || status >= 500;
}

/**
 * What to do with a queued write the server did not accept:
 * - retry: no connection, expired session, rate limit or server error. Keep it queued.
 * - attention: a refusal that can clear by itself (cashier inactive or not linked to an
 *   outlet, CORS, not found yet). Keep it, show it in the sync center, retry next sync.
 * - rejected: the data itself was refused (validation, duplicate, plan limit, demo).
 *   Keep it in the sync center as "Perlu dicek" until the user retries or dismisses it.
 * Nothing the user recorded is deleted without them seeing it first.
 */
export type SyncFailureKind = 'retry' | 'attention' | 'rejected';

export function classifySyncFailure(error: unknown): SyncFailureKind {
  if (isDemoViewOnlyError(error)) return 'rejected';
  if (isRetryableSyncError(error)) return 'retry';
  if (isConflictError(error)) return 'rejected';
  return 'attention';
}

const STOCK_SETUP_TABLES = new Set(['inventory', 'inventory_unit_conversions']);
const MISSING_STOCK_SETUP = /Bahan inventory tidak ditemukan|Konversi satuan/i;

/**
 * A sale refused because its ingredient or unit conversion is not on the server yet,
 * while that item is still waiting in this device's queue: retry it on the next sync
 * (marked failed, not "Perlu dicek"), since it succeeds once the item is sent.
 */
export function retryWhileStockSetupPending(error: unknown, queuedWrites: PendingWrite[]): unknown {
  if (!(error instanceof ApiError) || error.status !== 400 || !MISSING_STOCK_SETUP.test(error.message)) return error;
  const setupPending = queuedWrites.some((pw) => STOCK_SETUP_TABLES.has(pw.table) && pw.op !== 'delete');
  return setupPending ? new Error(error.message) : error;
}

export function getPendingWrites(storeId: string | null): PendingWrite[] {
  if (!storeId) return [];
  try { return JSON.parse(localStorage.getItem(getPendingWritesKey(storeId)) || '[]'); } catch { return []; }
}
function savePendingWrites(storeId: string | null, writes: PendingWrite[]) {
  if (!storeId) return;
  try {
    localStorage.setItem(getPendingWritesKey(storeId), JSON.stringify(writes));
  } catch (e) {
    // localStorage full / quota exceeded (common on Android WebView with large datasets).
    // Surfacing this matters: a swallowed failure means offline writes the cashier believes
    // were saved are silently dropped on the next app restart.
    console.error('[KaffePOS] pending_writes.persist_failed', { storeId, count: writes.length, error: e });
  }
}
/**
 * Three-way merge for a flush that saves its own result: `base` is what the flush owned
 * when it last read or saved, `ours` is what it wants to keep of that, `current` is what is stored now.
 * Writes added since `base` (an offline save during the flush) are kept, and writes
 * removed since `base` (a create cancelled by its delete) stay removed.
 */
export function mergePendingWrites(base: PendingWrite[], ours: PendingWrite[], current: PendingWrite[]): PendingWrite[] {
  const key = (pw: PendingWrite) => JSON.stringify(pw);
  const baseLeft = new Map<string, number>();
  for (const pw of base) baseLeft.set(key(pw), (baseLeft.get(key(pw)) ?? 0) + 1);
  const added: PendingWrite[] = [];
  for (const pw of current) {
    const left = baseLeft.get(key(pw)) ?? 0;
    if (left > 0) baseLeft.set(key(pw), left - 1);
    else added.push(pw);
  }
  // Whatever of `base` is not in `current` any more was removed by someone else.
  const removed = baseLeft;
  const kept = ours.filter((pw) => {
    const count = removed.get(key(pw)) ?? 0;
    if (count === 0) return true;
    removed.set(key(pw), count - 1);
    return false;
  });
  return [...kept, ...added];
}

export function addPendingWrite(storeId: string | null, pw: PendingWrite) {
  const writes = getPendingWrites(storeId);
  writes.push(pw);
  savePendingWrites(storeId, writes);
  if (storeId) void updateSyncIndicators(storeId);
}

export async function updateSyncIndicators(storeId: string | null, options: { syncing?: boolean; lastSyncSucceeded?: boolean } = {}) {
  if (!storeId) return;
  const outbox = await getOfflineOutboxSummary(storeId);
  const legacyCount = getPendingWrites(storeId).length;
  const summary = {
    total: outbox.total + legacyCount,
    pending: outbox.pending + legacyCount,
    syncing: outbox.syncing,
    failed: outbox.failed,
    conflicted: outbox.conflicted,
    resolved: outbox.resolved,
  };
  const state = useStore.getState();
  const isSyncing = options.syncing ?? state.syncing;
  const modeInput = {
    isOnline: state.isOnline,
    isSyncing,
    summary,
    ...(options.lastSyncSucceeded === undefined ? {} : { lastSyncSucceeded: options.lastSyncSucceeded }),
  };
  useStore.setState({
    pendingSyncCount: summary.total,
    failedSyncCount: summary.failed + summary.conflicted,
    syncStatus: deriveConnectivityMode(modeInput),
  });
}

type OutboxHandlers = Partial<Record<OfflineOperationType, (item: OfflineOutboxItem) => Promise<void>>>;

/**
 * A demo session never reaches the server: each queued item fails with the view-only
 * error, which parks it as "Perlu dicek" instead of retrying it on every sync.
 */
function refuseDemoWrites(handlers: OutboxHandlers): OutboxHandlers {
  return Object.fromEntries(Object.entries(handlers).map(([operation, handler]) => [
    operation,
    async (item: OfflineOutboxItem) => {
      assertDemoWriteAllowed();
      await handler!(item);
    },
  ])) as OutboxHandlers;
}

function pendingWriteRowId(pw: PendingWrite): string | undefined {
  if (pw.id) return pw.id;
  const dataId = pw.data?.id;
  return dataId === undefined || dataId === null ? undefined : String(dataId);
}

/**
 * The row a replayed delete targets is not on the server. If its create or an update is
 * still waiting on this device (queued, or parked in the sync center), sending it later
 * would bring the deleted row back: cancel it with the delete, so create-then-delete
 * offline ends with nothing.
 */
async function cancelWritesForDeletedRow(storeId: string, pw: PendingWrite) {
  const rowId = pendingWriteRowId(pw);
  if (!rowId) return;
  const matches = (other: PendingWrite | undefined) => !!other
    && other.table === pw.table
    && other.op !== 'delete'
    && pendingWriteRowId(other) === rowId;
  const writes = getPendingWrites(storeId);
  const kept = writes.filter((other) => !matches(other));
  if (kept.length !== writes.length) savePendingWrites(storeId, kept);
  for (const item of await readOfflineOutbox(storeId)) {
    if (item.operation !== 'legacy.pending_write' || item.sync_status === 'resolved' || item.sync_status === 'synced') continue;
    if (matches(item.payload as unknown as PendingWrite)) await removeOfflineOutboxItem(storeId, item.id);
  }
}

/**
 * Replays one queued write. A delete the server answers with 404 already reached the
 * state the user asked for (someone removed the row first, or it was created offline and
 * never sent), so it counts as done, and any create or update for that row still waiting
 * on this device is cancelled with it. A 404 on a create or update is still shown in the
 * sync center.
 */
export async function replayPendingWrite(pw: PendingWrite, storeId?: string | null) {
  try {
    await sendPendingWrite(pw);
  } catch (error) {
    if (pw.op === 'delete' && error instanceof ApiError && error.status === 404) {
      if (storeId) await cancelWritesForDeletedRow(storeId, pw);
      return;
    }
    throw error;
  }
}

async function sendPendingWrite(pw: PendingWrite) {
  if (pw.table === 'menu_items') {
    if (pw.op === 'insert') await createMenuItem(pw.data);
    if (pw.op === 'update' && pw.id) await updateMenuItem(pw.id, pw.data);
    if (pw.op === 'delete' && pw.id) await removeMenuItem(pw.id);
  } else if (pw.table === 'inventory') {
    if (pw.op === 'insert') await createInventoryItem(pw.data);
    if (pw.op === 'update' && pw.id) await updateInventoryItem(pw.id, pw.data);
    if (pw.op === 'delete' && pw.id) await removeInventoryItem(pw.id);
  } else if (pw.table === 'inventory_unit_conversions') {
    if (pw.op === 'insert') await createStockUnitConversion(pw.data);
    if (pw.op === 'update' && pw.id) await updateStockUnitConversion(pw.id, pw.data);
    if (pw.op === 'delete' && pw.id) await deleteStockUnitConversion(pw.id);
  } else if (pw.table === 'expenses') {
    if (pw.op === 'insert') await createExpense(pw.data);
    if (pw.op === 'delete' && pw.id) await removeExpense(pw.id);
  } else if (pw.table === 'cash_flow') {
    if (pw.op === 'insert') await createCashFlow(pw.data);
  } else if (pw.table === 'cash_register') {
    if (pw.op === 'insert') await createCashRegister(pw.data);
    if (pw.op === 'update' && pw.id) await updateCashRegisterEntry(pw.id, pw.data);
  } else if (pw.table === 'stores') {
    if (pw.op === 'update' && pw.id) await updateStore(pw.id, pw.data);
  }
}

export async function flushPending() {
  const storeId = useStore.getState().storeId;
  if (!storeId) return;
  if (activeFlushStores.has(storeId)) return;
  activeFlushStores.add(storeId);
  try {
  const writes = getPendingWrites(storeId);
  const outboxSummary = await getOfflineOutboxSummary(storeId);
  if (writes.length === 0 && outboxSummary.total === 0) {
    await updateSyncIndicators(storeId);
    return;
  }
  useStore.setState({ syncing: true, syncStatus: 'syncing' });
  await updateSyncIndicators(storeId, { syncing: true });

  // Each save merges with what is stored now, so a write queued while this flush runs
  // (e.g. opening cash after a dropped connection) is never overwritten.
  let savedBase = writes;
  const saveMerged = (ours: PendingWrite[]) => {
    const merged = mergePendingWrites(savedBase, ours, getPendingWrites(storeId));
    savePendingWrites(storeId, merged);
    // Only what this flush owns is the base: writes added by others stay "added" next time.
    savedBase = ours;
    return merged;
  };

  const parked: string[] = [];
  // Written to the outbox during this flush; the outbox pass below must not send them again.
  const parkedIds = new Set<string>();
  const replayLegacy = async (batch: PendingWrite[]) => {
    const kept: PendingWrite[] = [];
    for (const pw of batch) {
      try {
        assertDemoWriteAllowed();
        await replayPendingWrite(pw, storeId);
      } catch (e) {
        // Log which offline write failed so a failing item leaves a diagnostic trail.
        console.error('[KaffePOS] pending_write.flush_failed', { table: pw.table, op: pw.op, id: pw.id, error: e });
        if (classifySyncFailure(e) === 'retry') {
          kept.push(pw);
          continue;
        }
        // The server refused it. Move it to the outbox, where it stays on the device and
        // shows in the sync center (failed: retried next sync; "Perlu dicek": waits for the
        // user), instead of deleting what the user recorded.
        try {
          const parkedItem = await parkOfflineOperation(storeId, {
            operation: 'legacy.pending_write',
            payload: pw as unknown as Record<string, unknown>,
            idempotencyKey: `legacy:${pw.table}:${pw.op}:${pw.id ?? String(pw.data.id ?? '')}:${makeClientUuid()}`,
          }, e);
          if (parkedItem) parkedIds.add(parkedItem.id);
          parked.push(e instanceof Error ? e.message : String(e));
        } catch (parkError) {
          console.error('[KaffePOS] pending_write.park_failed', { table: pw.table, op: pw.op, error: parkError });
          kept.push(pw);
        }
      }
    }
    return kept;
  };

  // Creates and updates go before the outbox: an offline sale whose recipe uses an
  // ingredient or unit conversion created offline is refused until that row exists on
  // the server. Deletes go after it, so a sale made before an offline delete still finds
  // its ingredient.
  const remaining: PendingWrite[] = await replayLegacy(writes.filter((pw) => pw.op !== 'delete'));
  saveMerged([...remaining, ...writes.filter((pw) => pw.op === 'delete')]);
  const queuedSetup: PendingWrite[] = [
    ...remaining,
    ...(await readOfflineOutbox(storeId))
      .filter((item) => item.operation === 'legacy.pending_write' && item.sync_status !== 'resolved' && item.sync_status !== 'synced')
      .map((item) => item.payload as unknown as PendingWrite),
  ];

  await processOfflineOutbox(storeId, refuseDemoWrites({
    'transaction.create': async (item) => {
      // offline_replay tells the server the sale already happened on the device, so stock
      // that ran out meanwhile is recorded as a shortfall instead of rejecting the sale.
      let data: unknown;
      try {
        data = await checkoutTransaction({ ...item.payload, offline_replay: true });
      } catch (error) {
        throw retryWhileStockSetupPending(error, queuedSetup);
      }
      const savedTx = data as Transaction;
      markInserted(savedTx.id);
      useStore.setState((state) => ({
        transactions: state.transactions.some(t => t.id === savedTx.id)
          ? state.transactions.map(t => t.id === savedTx.id ? savedTx : t)
          : [savedTx, ...state.transactions.filter(t => t.id !== item.payload.id)],
      }));
      if (savedTx.kitchen_order) {
        useStore.setState((state) => {
          const nextOrders = mergeKitchenOrder(state.kitchenOrders, savedTx.kitchen_order as KitchenOrder);
          saveKitchenToLS(storeId, nextOrders);
          return { kitchenOrders: nextOrders };
        });
      }
      persistCache(storeId, useStore.getState().menu, useStore.getState().inventory, useStore.getState().transactions, useStore.getState().expenses, useStore.getState().cashFlow, useStore.getState().cashRegister);
      try {
        const progressResponse = await getMyChallengeProgress(storeId);
        useStore.setState({
          activeChallenges: progressResponse.challenges || [],
          challengeProgress: progressResponse.items || [],
        });
        saveChallengesToLS(storeId, progressResponse.challenges || [], progressResponse.items || []);
      } catch { /* challenge progress will refresh on next load */ }
    },
    'loyalty.stamp.create': async (item) => {
      await addLoyaltyStamp(item.payload as {
        store_id: string;
        passport_id?: string;
        customer_name?: string | null;
        customer_phone?: string;
        transaction_id?: string | null;
        transaction_amount: number;
        note?: string | null;
        idempotency_key?: string | null;
      });
    },
    'loyalty.redemption.create': async (item) => {
      await redeemLoyaltyReward(item.payload as {
        store_id: string;
        passport_id: string;
        reward_id: string;
        transaction_id?: string | null;
        transaction_amount: number;
        idempotency_key?: string | null;
      });
    },
    'kitchen.order.update': async (item) => {
      const data = await updateKitchenOrderStatus(String(item.payload.id), {
        store_id: storeId,
        status: item.payload.status as KitchenOrderStatus,
        reason: typeof item.payload.reason === 'string' ? item.payload.reason : null,
      });
      const order = data as KitchenOrder;
      useStore.setState((state) => {
        const nextOrders = mergeKitchenOrder(state.kitchenOrders, order);
        saveKitchenToLS(storeId, nextOrders);
        return { kitchenOrders: nextOrders };
      });
    },
    'kitchen.item.update': async (item) => {
      const data = await updateKitchenItemStatus(String(item.payload.id), {
        store_id: storeId,
        status: item.payload.status as KitchenOrderStatus,
      });
      const order = data as KitchenOrder;
      useStore.setState((state) => {
        const nextOrders = mergeKitchenOrder(state.kitchenOrders, order);
        saveKitchenToLS(storeId, nextOrders);
        return { kitchenOrders: nextOrders };
      });
    },
    'store.settings.update': async (item) => {
      const updated = await updateStore(storeId, item.payload);
      saveSettingsToLS(storeId, updated as StoreSettings);
      useStore.setState({ storeSettings: updated as StoreSettings });
    },
    // A refused legacy write parked in the outbox; Ulangi in the sync center lands here.
    'legacy.pending_write': async (item) => {
      await replayPendingWrite(item.payload as unknown as PendingWrite, storeId);
    },
  }), { skipIds: parkedIds });

  remaining.push(...await replayLegacy(writes.filter((pw) => pw.op === 'delete')));
  const stillQueued = saveMerged(remaining);

  if (parked.length > 0) {
    const reason = parked[0].replace(/[.\s]+$/, '');
    const message = `${parked.length} catatan offline belum diterima server: ${reason}. Datanya masih ada di perangkat, cek di Pusat Sinkronisasi.`;
    import('@/utils/toast').then(m => m.showToast(message, 'error'));
  }
  const finalOutbox = await getOfflineOutboxSummary(storeId);
  const hasFailures = stillQueued.length > 0 || parked.length > 0 || finalOutbox.failed > 0 || finalOutbox.conflicted > 0;
  useStore.setState({
    syncing: false,
    pendingSyncCount: finalOutbox.total + stillQueued.length,
    failedSyncCount: finalOutbox.failed + finalOutbox.conflicted,
    syncStatus: hasFailures ? 'sync_failed' : 'sync_success',
  });
  if (!hasFailures) {
    setTimeout(() => {
      const current = useStore.getState();
      if (current.storeId === storeId && current.syncStatus === 'sync_success') {
        useStore.setState({ syncStatus: current.isOnline ? 'online' : 'offline' });
      }
    }, 3000);
  }
  } finally {
    activeFlushStores.delete(storeId);
  }
}

// ── Connectivity + visibility listeners ───────────────────────────
// Previously attached at module import time; now invoked explicitly once from
// src/main.tsx via initStoreListeners() to remove import-time side effects.
let listenersInitialised = false;

export function initStoreListeners() {
  if (typeof window === 'undefined') return;
  if (listenersInitialised) return;
  listenersInitialised = true;

  window.addEventListener('online', () => {
    useStore.setState({ isOnline: true, syncStatus: 'reconnecting' });
    flushPending();
  });
  window.addEventListener('offline', () => {
    useStore.setState({ isOnline: false, syncStatus: 'offline' });
  });
  window.addEventListener(OFFLINE_OUTBOX_EVENT, (event) => {
    const currentStoreId = useStore.getState().storeId;
    const detail = (event as CustomEvent<{ storeId?: string }>).detail;
    if (!currentStoreId || (detail?.storeId && detail.storeId !== currentStoreId)) return;
    void updateSyncIndicators(currentStoreId);
  });
  let visibilityDebounce: ReturnType<typeof setTimeout> | null = null;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (visibilityDebounce) clearTimeout(visibilityDebounce);
      visibilityDebounce = setTimeout(() => {
        // LS_MENU and LS_INV are intentionally not used here as loadCache handles it
        const state = useStore.getState();
        const storeId = state.storeId;
        const loadAll = state.loadAll;
        if (storeId) {
          flushPending().then(() => loadAll(storeId));
        }
        visibilityDebounce = null;
      }, 2000);
    }
  });
}
