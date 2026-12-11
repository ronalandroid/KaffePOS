import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../core/db', () => ({ pool: { query: vi.fn() } }));

import { pool } from '../core/db';
import { authenticate } from '../core/middleware';
import { DEMO_CASHIER_ID, DEMO_OWNER_ID, DEMO_STORE_ID } from '../services/DemoAccountService';
import storesRouter from '../routes/stores';
import {
  DEMO_READ_ONLY_MESSAGE,
  assertDemoStoreWriteAllowed,
  clearDemoMemberCache,
  demoStoreWriteGuard,
  isDemoWriteBlocked,
} from './demoReadOnly';

const query = pool.query as unknown as ReturnType<typeof vi.fn>;
const req = (method: string, originalUrl: string) => ({ method, originalUrl, url: originalUrl });

describe('demo account is view-only', () => {
  it('blocks every write the demo owner or cashier tries', () => {
    for (const userId of [DEMO_OWNER_ID, DEMO_CASHIER_ID]) {
      expect(isDemoWriteBlocked(userId, req('POST', '/api/cashiers'))).toBe(true);
      expect(isDemoWriteBlocked(userId, req('PATCH', '/api/cashiers/abc'))).toBe(true);
      expect(isDemoWriteBlocked(userId, req('POST', '/api/stores'))).toBe(true);
      expect(isDemoWriteBlocked(userId, req('PATCH', '/api/stores/abc'))).toBe(true);
      expect(isDemoWriteBlocked(userId, req('PATCH', '/api/profile/me'))).toBe(true);
      expect(isDemoWriteBlocked(userId, req('POST', '/api/subscriptions/payments/create'))).toBe(true);
      expect(isDemoWriteBlocked(userId, req('POST', '/api/payments/start'))).toBe(true);
      expect(isDemoWriteBlocked(userId, req('POST', '/api/transactions/checkout'))).toBe(true);
      expect(isDemoWriteBlocked(userId, req('POST', '/api/v1/cashiers'))).toBe(true);
      expect(isDemoWriteBlocked(userId, req('DELETE', '/api/menu-items/abc'))).toBe(true);
      expect(isDemoWriteBlocked(userId, req('POST', '/api/referrals/generate'))).toBe(true);
    }
  });

  it('lets the demo read data, log out and send harmless telemetry', () => {
    expect(isDemoWriteBlocked(DEMO_OWNER_ID, req('GET', '/api/cashiers'))).toBe(false);
    expect(isDemoWriteBlocked(DEMO_OWNER_ID, req('GET', '/api/menu-items?storeId=x'))).toBe(false);
    expect(isDemoWriteBlocked(DEMO_OWNER_ID, req('POST', '/api/auth/logout'))).toBe(false);
    expect(isDemoWriteBlocked(DEMO_OWNER_ID, req('POST', '/api/ops/events'))).toBe(false);
    expect(isDemoWriteBlocked(DEMO_OWNER_ID, req('POST', '/api/subscriptions/payments/quote'))).toBe(false);
  });

  it('does not affect real accounts', () => {
    expect(isDemoWriteBlocked('11111111-1111-4111-8111-111111111111', req('POST', '/api/cashiers'))).toBe(false);
  });
});

describe('authenticate enforces the demo read-only rule', () => {
  beforeEach(() => {
    query.mockReset();
    clearDemoMemberCache();
  });

  function sessionRow(userId: string, role: string) {
    return {
      rows: [{
        session_id: 'session-1',
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        user_id: userId,
        email: 'demo@kaffepos.my.id',
        email_verified_at: new Date().toISOString(),
        role,
        account_status: 'active',
        has_active_assignment: true,
      }],
    };
  }

  async function run(method: string, url: string, userId: string, role = 'owner_admin') {
    query.mockResolvedValueOnce(sessionRow(userId, role)).mockResolvedValue({ rows: [] });
    const request = { method, originalUrl: url, url, headers: { authorization: 'Bearer token' } } as unknown as Request;
    const next = vi.fn();
    await authenticate(request, {} as Response, next);
    return next.mock.calls[0]?.[0];
  }

  it('rejects a demo owner creating a cashier with a clear message', async () => {
    const error = await run('POST', '/api/cashiers', DEMO_OWNER_ID);
    expect(error).toMatchObject({ status: 403, message: DEMO_READ_ONLY_MESSAGE });
  });

  it('lets the demo owner read', async () => {
    expect(await run('GET', '/api/cashiers', DEMO_OWNER_ID)).toBeUndefined();
  });
});

describe('demo store membership guard', () => {
  const VISITOR_CASHIER = '44444444-4444-4444-8444-444444444444';
  const REAL_OWNER = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    query.mockReset();
    clearDemoMemberCache();
  });

  function asUser(userId: string, method: string, url: string) {
    return { method, originalUrl: url, url, authUser: { id: userId, role: 'cashier', permissions: [] } } as unknown as Request;
  }

  it('blocks writes by any user assigned to the demo store, not only the two demo accounts', async () => {
    query.mockImplementation(async (_sql: string, params: unknown[]) => ({ rows: [{ member: params[0] === VISITOR_CASHIER }] }));

    await expect(assertDemoStoreWriteAllowed(asUser(VISITOR_CASHIER, 'POST', '/api/transactions/checkout')))
      .rejects.toMatchObject({ status: 403, message: DEMO_READ_ONLY_MESSAGE });
    const [sql, params] = query.mock.calls[0];
    expect(String(sql)).toContain('a.store_id = $2 or a.owner_id = $3');
    expect(params).toEqual([VISITOR_CASHIER, DEMO_STORE_ID, DEMO_OWNER_ID]);

    await expect(assertDemoStoreWriteAllowed(asUser(REAL_OWNER, 'POST', '/api/transactions/checkout'))).resolves.toBeUndefined();
  });

  it('lets demo members read and does not query for reads', async () => {
    await expect(assertDemoStoreWriteAllowed(asUser(VISITOR_CASHIER, 'GET', '/api/menu-items'))).resolves.toBeUndefined();
    expect(query).not.toHaveBeenCalled();
  });

  it('caches the membership answer per user', async () => {
    query.mockResolvedValue({ rows: [{ member: false }] });
    await assertDemoStoreWriteAllowed(asUser(REAL_OWNER, 'POST', '/api/open-bills'));
    await assertDemoStoreWriteAllowed(asUser(REAL_OWNER, 'PATCH', '/api/open-bills/x'));
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('runs before every route of the first router mounted after authenticate', () => {
    const first = (storesRouter as unknown as { stack: Array<{ route?: unknown; handle: unknown }> }).stack[0];
    expect(first.route).toBeUndefined();
    expect(first.handle).toBe(demoStoreWriteGuard);
  });

  it('authenticate refuses a visitor-created demo cashier writing', async () => {
    query
      .mockResolvedValueOnce({
        rows: [{
          session_id: 'session-1',
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
          user_id: VISITOR_CASHIER,
          email: 'tamu@contoh.id',
          email_verified_at: new Date().toISOString(),
          role: 'cashier',
          account_status: 'active',
          has_active_assignment: true,
        }],
      })
      .mockResolvedValueOnce({ rows: [{ member: true }] })
      .mockResolvedValue({ rows: [] });
    const request = { method: 'POST', originalUrl: '/api/transactions/checkout', url: '/api/transactions/checkout', headers: { authorization: 'Bearer token' } } as unknown as Request;
    const next = vi.fn();
    await authenticate(request, {} as Response, next);
    expect(next.mock.calls[0]?.[0]).toMatchObject({ status: 403, message: DEMO_READ_ONLY_MESSAGE });
  });
});
