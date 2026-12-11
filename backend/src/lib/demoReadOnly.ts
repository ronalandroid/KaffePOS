/**
 * The public demo accounts are shared by every visitor, so they are view-only. Any write
 * (creating cashiers or stores, changing settings, emails or passwords, sending email,
 * starting payments) would change what the next visitor sees or act under KaffePOS's name.
 */
import type { Request } from 'express';
import { ApiError } from '../core/errors';
import { DEMO_CASHIER_ID, DEMO_OWNER_ID } from '../services/DemoAccountService';

export const DEMO_READ_ONLY_MESSAGE = 'Akun demo hanya untuk dilihat. Daftar akun gratis untuk mencoba fitur ini.';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// POST endpoints that change nothing other visitors can see.
const DEMO_ALLOWED_WRITE_PATHS = new Set([
  '/api/auth/logout',
  '/api/ops/events',
  '/api/subscriptions/upgrade-prompts/log',
  '/api/subscriptions/payments/quote',
]);

export function isDemoUserId(userId: string | null | undefined) {
  return userId === DEMO_OWNER_ID || userId === DEMO_CASHIER_ID;
}

function normalizeApiPath(req: Pick<Request, 'originalUrl' | 'url'>) {
  const path = (req.originalUrl || req.url || '').split('?')[0].replace(/\/+$/, '');
  return path.startsWith('/api/v1/') ? `/api/${path.slice('/api/v1/'.length)}` : path;
}

export function isDemoWriteBlocked(userId: string | null | undefined, req: Pick<Request, 'method' | 'originalUrl' | 'url'>) {
  if (!isDemoUserId(userId)) return false;
  if (READ_METHODS.has(req.method.toUpperCase())) return false;
  return !DEMO_ALLOWED_WRITE_PATHS.has(normalizeApiPath(req));
}

/** Throws 403 when a demo session tries to change data. Called from authenticate. */
export function assertDemoWriteAllowed(req: Request) {
  if (isDemoWriteBlocked(req.authUser?.id, req)) {
    throw new ApiError(403, DEMO_READ_ONLY_MESSAGE);
  }
}
