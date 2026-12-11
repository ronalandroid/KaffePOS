import type { Request, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../core/db', () => ({ pool: { query: vi.fn() } }));

import { pool } from '../core/db';
import { authenticate } from '../core/middleware';
import { DEMO_CASHIER_ID, DEMO_OWNER_ID } from '../services/DemoAccountService';
import { DEMO_READ_ONLY_MESSAGE, isDemoWriteBlocked } from './demoReadOnly';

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
  beforeEach(() => query.mockReset());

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
