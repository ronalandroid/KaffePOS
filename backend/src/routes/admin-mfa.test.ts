import { createHmac } from 'node:crypto';
import type { Request, RequestHandler, Response, Router } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const client = { query: vi.fn(), release: vi.fn() };

vi.mock('../core/db', () => ({
  pool: { query: vi.fn() },
  withTransaction: vi.fn(async (callback: (c: typeof client) => unknown) => callback(client)),
}));
vi.mock('../lib/auditLog', () => ({
  writeAuditLog: vi.fn(async () => undefined),
  getRequestAuditFields: vi.fn(() => ({})),
}));

import { pool } from '../core/db';
import {
  ADMIN_MFA_SESSION_MAX_AGE_MS,
  ADMIN_MFA_SESSION_REQUIRED_MESSAGE,
  isAdminUser,
  requireAdmin,
  type AuthenticatedUser,
} from '../core/middleware';
import { createTotpSecret } from '../middleware/mfa';
import adminMfaRouter, { adminMfaCodeRateKey, adminMfaCodeRateLimiter } from './admin-mfa';

function currentTotp(secret: string) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = secret.split('').map((char) => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((chunk) => Number.parseInt(chunk, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const digest = createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0xf;
  return ((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).toString().padStart(6, '0');
}

const query = pool.query as unknown as ReturnType<typeof vi.fn>;
const ADMIN: AuthenticatedUser = { id: 'admin-1', email: 'kaffeposapp@gmail.com', role: 'owner_admin', permissions: [] };

function makeReq(path: string, overrides: Partial<Request> = {}) {
  return {
    path,
    originalUrl: path,
    method: 'GET',
    headers: {},
    body: {},
    params: {},
    ip: '203.0.113.9',
    socket: { remoteAddress: '203.0.113.9' },
    header: () => undefined,
    get: () => undefined,
    authUser: ADMIN,
    authSession: { id: 'session-1', tokenHash: 'hash', expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
    ...overrides,
  } as unknown as Request;
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    headers: {} as Record<string, string>,
    on: vi.fn(),
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
    setHeader(name: string, value: string) { this.headers[name] = value; },
  };
  return res;
}

async function runAdminGate(req: Request) {
  const next = vi.fn();
  await requireAdmin(req, makeRes() as unknown as Response, next);
  return next.mock.calls[0]?.[0];
}

/** Runs a route's handlers after `authenticate` (index 0), as Express would. */
async function runRoute(router: Router, method: string, path: string, req: Request) {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: RequestHandler }> } }> })
    .stack.find((entry) => entry.route?.path === path && entry.route.methods[method]);
  if (!layer?.route) throw new Error(`route ${method} ${path} not found`);
  const handlers = layer.route.stack.slice(1).map((entry) => entry.handle);
  const res = makeRes();
  let error: unknown;
  for (const handler of handlers) {
    let advanced = false;
    await handler(req, res as unknown as Response, (err?: unknown) => {
      advanced = true;
      error = err;
    });
    if (error || !advanced) break;
  }
  return { res, error };
}

describe('isAdminUser', () => {
  it('never treats a cashier login as admin, even with an ADMIN_EMAILS address', () => {
    expect(isAdminUser(ADMIN)).toBe(true);
    expect(isAdminUser({ ...ADMIN, role: 'cashier' })).toBe(false);
  });
});

describe('requireAdmin MFA session binding', () => {
  beforeEach(() => {
    query.mockReset();
    client.query.mockReset();
  });

  it('rejects an admin session that has not verified an MFA code', async () => {
    query.mockResolvedValueOnce({ rows: [{ enabled_at: new Date().toISOString(), mfa_verified_at: null }] });
    const error = await runAdminGate(makeReq('/api/admin/subscriptions/overview'));
    expect(error).toMatchObject({ status: 403, message: ADMIN_MFA_SESSION_REQUIRED_MESSAGE });
    expect(query.mock.calls[0][1]).toEqual(['admin-1', 'session-1']);
  });

  it('rejects a session whose MFA check is older than the allowed age', async () => {
    const stale = new Date(Date.now() - ADMIN_MFA_SESSION_MAX_AGE_MS - 60_000).toISOString();
    query.mockResolvedValueOnce({ rows: [{ enabled_at: stale, mfa_verified_at: stale }] });
    const error = await runAdminGate(makeReq('/api/admin/subscriptions/overview'));
    expect(error).toMatchObject({ status: 403 });
  });

  it('lets a session through after it verified an MFA code', async () => {
    query.mockResolvedValueOnce({ rows: [{ enabled_at: new Date().toISOString(), mfa_verified_at: new Date().toISOString() }] });
    const error = await runAdminGate(makeReq('/api/admin/subscriptions/overview'));
    expect(error).toBeUndefined();
  });

  it('still requires MFA enrollment first', async () => {
    query.mockResolvedValueOnce({ rows: [] });
    const error = await runAdminGate(makeReq('/api/admin/subscriptions/overview'));
    expect(error).toMatchObject({ status: 403, message: 'Admin MFA wajib diaktifkan.' });
  });
});

describe('admin MFA routes', () => {
  beforeEach(() => {
    query.mockReset();
    client.query.mockReset();
  });

  it('refuses to replace the secret when MFA is already enabled', async () => {
    query.mockImplementation(async (sql: string) => {
      if (sql.includes('insert into public.admin_mfa_settings')) {
        expect(sql).toContain('where public.admin_mfa_settings.enabled_at is null');
        return { rows: [] };
      }
      return { rows: [] };
    });
    const { error } = await runRoute(adminMfaRouter, 'post', '/api/admin/mfa/setup/start', makeReq('/api/admin/mfa/setup/start', { method: 'POST' }));
    expect(error).toMatchObject({ status: 409 });
  });

  it('marks the current session as MFA-verified after a correct code', async () => {
    query.mockResolvedValue({ rows: [] });
    const secret = createTotpSecret();
    const code = currentTotp(secret);
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('select secret, enabled_at, backup_code_hashes')) {
        return { rows: [{ secret, enabled_at: new Date().toISOString(), backup_code_hashes: [] }] };
      }
      return { rows: [] };
    });

    const req = makeReq('/api/admin/mfa/verify', { method: 'POST', body: { token: code } });
    const { error, res } = await runRoute(adminMfaRouter, 'post', '/api/admin/mfa/verify', req);
    expect(error).toBeUndefined();
    expect(res.body).toMatchObject({ verified: true });
    const stamp = client.query.mock.calls.find(([sql]) => String(sql).includes('set mfa_verified_at = now()'));
    expect(stamp?.[1]).toEqual(['session-1', 'admin-1']);
  });
});

describe('admin MFA code limiter', () => {
  function tryCode(ip: string) {
    const req = makeReq('/api/admin/mfa/verify', { method: 'POST', ip, socket: { remoteAddress: ip } } as Partial<Request>);
    const next = vi.fn();
    adminMfaCodeRateLimiter(req, makeRes() as unknown as Response, next);
    return next.mock.calls[0]?.[0];
  }

  it('keys attempts by admin and client IP', () => {
    expect(adminMfaCodeRateKey(makeReq('/x', { ip: '198.51.100.7' } as Partial<Request>))).toBe('admin-1|198.51.100.7');
  });

  it('locks only the source that used up the tries, not the admin everywhere', () => {
    const attacker = '198.51.100.20';
    for (let i = 0; i < 10; i += 1) expect(tryCode(attacker)).toBeUndefined();
    expect(tryCode(attacker)).toMatchObject({ status: 429 });
    expect(tryCode('192.0.2.44')).toBeUndefined();
  });
});
