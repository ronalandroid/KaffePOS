// src/lib/demoAccount.ts — the public demo accounts are view-only.
//
// Every visitor shares the same demo store, so the backend refuses its writes with a 403.
// Without a check on the device, a demo sale or cash entry made offline looked saved and
// then failed on every sync. The store slices call assertDemoWriteAllowed() before they
// change anything, so the visitor sees why right away and nothing is queued.
import { ApiError } from '@/lib/api/client';

export const DEMO_ACCOUNT_EMAILS = ['demo@kaffepos.my.id', 'kasir@kaffepos.my.id'] as const;

/** Same text the backend sends, so the message reads the same online and offline. */
export const DEMO_VIEW_ONLY_MESSAGE = 'Akun demo hanya untuk dilihat. Daftar akun gratis untuk mencoba fitur ini.';

export const DEMO_VIEW_ONLY_CODE = 'DEMO_READ_ONLY';

let demoSession = false;

export function isDemoAccountEmail(email: string | null | undefined) {
  const normalized = (email || '').trim().toLowerCase();
  return (DEMO_ACCOUNT_EMAILS as readonly string[]).includes(normalized);
}

/** Called by AuthProvider whenever the signed-in user changes. */
export function setDemoSession(active: boolean) {
  demoSession = active;
}

export function isDemoSession() {
  return demoSession;
}

export function createDemoViewOnlyError() {
  return new ApiError(DEMO_VIEW_ONLY_MESSAGE, 403, DEMO_VIEW_ONLY_CODE);
}

/** Throws before a demo session changes data, so the write is never shown as saved. */
export function assertDemoWriteAllowed() {
  if (demoSession) throw createDemoViewOnlyError();
}

/** The device's own refusal, or the backend's 403 for a demo account. */
export function isDemoViewOnlyError(error: unknown) {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; status?: unknown; message?: unknown };
  if (candidate.code === DEMO_VIEW_ONLY_CODE) return true;
  return candidate.status === 403
    && typeof candidate.message === 'string'
    && candidate.message.toLowerCase().includes('akun demo hanya untuk dilihat');
}

/**
 * For actions that report their own result instead of throwing (deletes): shows the
 * view-only message and returns true when the caller must stop.
 */
export function blockDemoWrite() {
  if (!demoSession) return false;
  import('@/utils/toast').then((m) => m.showToast(DEMO_VIEW_ONLY_MESSAGE, 'warning'));
  return true;
}
