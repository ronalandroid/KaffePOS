/**
 * The public demo accounts are shared by every visitor, so they are view-only. Any write
 * (creating cashiers or stores, changing settings, emails or passwords, sending email,
 * starting payments) would change what the next visitor sees or act under KaffePOS's name.
 */
import type { NextFunction, Request, Response } from 'express';
import { pool } from '../core/db';
import { ApiError } from '../core/errors';
import { DEMO_CASHIER_ID, DEMO_OWNER_ID, DEMO_STORE_ID } from '../services/DemoAccountService';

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

/** True for requests that would change data, apart from the few harmless POSTs above. */
export function isWriteRequest(req: Pick<Request, 'method' | 'originalUrl' | 'url'>) {
  if (READ_METHODS.has(req.method.toUpperCase())) return false;
  return !DEMO_ALLOWED_WRITE_PATHS.has(normalizeApiPath(req));
}

export function isDemoWriteBlocked(userId: string | null | undefined, req: Pick<Request, 'method' | 'originalUrl' | 'url'>) {
  if (!isDemoUserId(userId)) return false;
  return isWriteRequest(req);
}

/** Throws 403 when a demo session tries to change data. Called from authenticate. */
export function assertDemoWriteAllowed(req: Request) {
  if (isDemoWriteBlocked(req.authUser?.id, req)) {
    throw new ApiError(403, DEMO_READ_ONLY_MESSAGE);
  }
}

const DEMO_MEMBER_CACHE_TTL_MS = 60_000;
const DEMO_MEMBER_CACHE_MAX = 5_000;
const demoMemberCache = new Map<string, { member: boolean; expiresAt: number }>();

export function clearDemoMemberCache() {
  demoMemberCache.clear();
}

/**
 * Whether the user belongs to the shared demo: the two demo accounts, and anyone assigned to the
 * demo store or created under the demo owner (for example cashiers that visitors added before
 * the demo became view-only). Cached for a minute per user.
 */
export async function isDemoStoreMember(userId: string) {
  if (isDemoUserId(userId)) return true;
  const now = Date.now();
  const cached = demoMemberCache.get(userId);
  if (cached && cached.expiresAt > now) return cached.member;

  const result = await pool.query(
    `
      select exists (
        select 1
        from public.cashier_outlet_assignments a
        where a.cashier_id = $1
          and (a.store_id = $2 or a.owner_id = $3)
      ) or exists (
        select 1 from public.stores s where s.id = $2 and s.owner_id = $1
      ) as member
    `,
    [userId, DEMO_STORE_ID, DEMO_OWNER_ID],
  );
  const member = Boolean(result.rows[0]?.member);
  if (demoMemberCache.size >= DEMO_MEMBER_CACHE_MAX) demoMemberCache.clear();
  demoMemberCache.set(userId, { member, expiresAt: now + DEMO_MEMBER_CACHE_TTL_MS });
  return member;
}

/** Throws 403 when anyone who belongs to the demo store tries to change data. */
export async function assertDemoStoreWriteAllowed(req: Request) {
  const userId = req.authUser?.id;
  if (!userId || !isWriteRequest(req)) return;
  if (await isDemoStoreMember(userId)) {
    throw new ApiError(403, DEMO_READ_ONLY_MESSAGE);
  }
}

/** Express middleware form of assertDemoStoreWriteAllowed, for use right after authenticate. */
export function demoStoreWriteGuard(req: Request, _res: Response, next: NextFunction) {
  assertDemoStoreWriteAllowed(req).then(() => next(), next);
}
