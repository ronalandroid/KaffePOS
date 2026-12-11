/**
 * An owner can type any email as a cashier login. Those logins are unverified, and the real
 * inbox owner must still be able to sign up as an owner, but only by confirming the code sent
 * to that inbox.
 */
import type { Request, RequestHandler, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const client = { query: vi.fn(), release: vi.fn() };

vi.mock('../../core', async () => {
  const actual = await vi.importActual<typeof import('../../core')>('../../core');
  return {
    ...actual,
    pool: { query: vi.fn(async () => ({ rows: [] })) },
    withTransaction: vi.fn(async (callback: (c: typeof client) => unknown) => callback(client)),
  };
});
vi.mock('../../core/billing', async () => {
  const actual = await vi.importActual<typeof import('../../core/billing')>('../../core/billing');
  return { ...actual, activateSecangkirTrial: vi.fn(async () => undefined) };
});
vi.mock('../../core/session', () => ({ createSession: vi.fn(), revokeUserSessions: vi.fn(async () => undefined) }));
vi.mock('../../core/email', () => ({
  createEmailCode: vi.fn(async (_client: unknown, _email: string, purpose: string) => ({ code: purpose === 'owner_claim' ? '654321' : '123456' })),
  sendSignupOtpEmail: vi.fn(async () => undefined),
  sendPasswordResetEmail: vi.fn(async () => undefined),
  sendWelcomeEmail: vi.fn(async () => undefined),
  getResetLink: vi.fn(() => 'http://localhost/reset'),
}));
vi.mock('bcryptjs', () => ({ default: { hash: vi.fn(async (p: string) => `hashed_${p}`), compare: vi.fn() } }));
vi.mock('../../lib/affiliateWebhookHelper', () => ({ handleReferralRegistration: vi.fn() }));

import { createEmailCode, sendSignupOtpEmail, sendWelcomeEmail } from '../../core/email';
import { EMAIL_ALREADY_VERIFIED_MESSAGE } from '../../lib/ownerEmailClaim';
import authRouter from '../auth';

const EMAIL = 'pemilik@kedai.id';
const CASHIER_ID = '33333333-3333-4333-8333-333333333333';

async function run(path: string, body: Record<string, unknown>) {
  const layer = (authRouter as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: RequestHandler }> } }> })
    .stack.find((entry) => entry.route?.path === path && entry.route.methods.post);
  if (!layer?.route) throw new Error(`route ${path} not found`);
  const req = {
    method: 'POST', originalUrl: path, body, params: {}, query: {}, cookies: {}, headers: {},
    ip: '203.0.113.9', socket: { remoteAddress: '203.0.113.9' }, header: () => undefined, get: () => undefined,
  } as unknown as Request;
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
    setHeader() {},
  };
  let error: unknown;
  for (const { handle } of layer.route.stack) {
    let advanced = false;
    await handle(req, res as unknown as Response, (err?: unknown) => { advanced = true; error = err; });
    if (error || !advanced) break;
  }
  return { res, error };
}

const sqlCalls = () => client.query.mock.calls.map(([sql]) => String(sql));

describe('owner sign-up for an email held by an unverified cashier login', () => {
  beforeEach(() => {
    client.query.mockReset();
    vi.mocked(createEmailCode).mockClear();
    vi.mocked(sendSignupOtpEmail).mockClear();
    vi.mocked(sendWelcomeEmail).mockClear();
  });

  it('register keeps the cashier login and emails an owner sign-up code instead', async () => {
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('from public.app_auth_credentials c')) {
        return { rows: [{ user_id: CASHIER_ID, email_verified_at: null, role: 'cashier' }] };
      }
      return { rows: [] };
    });

    const { res, error } = await run('/api/auth/register', { email: EMAIL, password: 'password-pemilik', username: 'Kedai Pemilik' });
    expect(error).toBeUndefined();
    expect(res.statusCode).toBe(201);
    expect(sqlCalls().some((sql) => sql.includes('insert into public.pending_owner_email_claims'))).toBe(true);
    // The cashier's login and profile are not touched before the code is confirmed.
    expect(sqlCalls().some((sql) => sql.includes('insert into public.app_auth_credentials'))).toBe(false);
    expect(sqlCalls().some((sql) => sql.includes('update public.profiles'))).toBe(false);
    expect(vi.mocked(createEmailCode).mock.calls[0]?.[2]).toBe('owner_claim');
    expect(sendSignupOtpEmail).toHaveBeenCalledWith(EMAIL, '654321', 'Kedai Pemilik');
  });

  it('confirming the owner sign-up code moves the email to a new verified owner account', async () => {
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('from public.email_verification_codes')) return { rows: [{ id: 'code-1', purpose: 'owner_claim' }] };
      if (sql.includes('from public.pending_owner_email_claims')) {
        return { rows: [{ email: EMAIL, password_hash: 'hashed_password-pemilik', display_name: 'Kedai Pemilik' }] };
      }
      if (sql.includes('from public.app_auth_credentials c')) {
        return { rows: [{ user_id: CASHIER_ID, email_verified_at: null, role: 'cashier' }] };
      }
      if (sql.includes('insert into public.stores')) return { rows: [{ id: 'store-new' }] };
      return { rows: [] };
    });

    const { error } = await run('/api/auth/verification/confirm', { email: EMAIL, code: '654321' });
    expect(error).toBeUndefined();

    const calls = client.query.mock.calls;
    const deleted = calls.find(([sql]) => String(sql).includes('delete from public.app_auth_credentials'));
    expect(deleted?.[1]).toEqual([CASHIER_ID]);
    expect(calls.some(([sql]) => String(sql).includes("set email = null, account_status = 'inactive'"))).toBe(true);
    const ownerCredential = calls.find(([sql]) => String(sql).includes('insert into public.app_auth_credentials'));
    expect(String(ownerCredential?.[0])).toContain('now(), now()');
    expect(ownerCredential?.[1]?.[1]).toBe(EMAIL);
    expect(ownerCredential?.[1]?.[2]).toBe('hashed_password-pemilik');
    const ownerProfile = calls.find(([sql]) => String(sql).includes('insert into public.profiles'));
    expect(String(ownerProfile?.[0])).toContain("'owner_admin'");
    expect(sendWelcomeEmail).toHaveBeenCalledTimes(1);
  });

  it('refuses the owner sign-up once the cashier has verified the email', async () => {
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('from public.email_verification_codes')) return { rows: [{ id: 'code-1', purpose: 'owner_claim' }] };
      if (sql.includes('from public.pending_owner_email_claims')) {
        return { rows: [{ email: EMAIL, password_hash: 'hashed_x', display_name: 'Kedai Pemilik' }] };
      }
      if (sql.includes('from public.app_auth_credentials c')) {
        return { rows: [{ user_id: CASHIER_ID, email_verified_at: new Date().toISOString(), role: 'cashier' }] };
      }
      return { rows: [] };
    });

    const { error } = await run('/api/auth/verification/confirm', { email: EMAIL, code: '654321' });
    expect(error).toMatchObject({ status: 409, message: EMAIL_ALREADY_VERIFIED_MESSAGE });
    expect(sqlCalls().some((sql) => sql.includes('delete from public.app_auth_credentials'))).toBe(false);
  });

  it('a cashier confirming the login code verifies the cashier login and gets no owner welcome email', async () => {
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('from public.email_verification_codes')) return { rows: [{ id: 'code-1', purpose: 'signup' }] };
      if (sql.includes('update public.app_auth_credentials')) return { rows: [{ user_id: CASHIER_ID }] };
      if (sql.includes('select display_name, role')) return { rows: [{ display_name: 'Rina', role: 'cashier' }] };
      return { rows: [] };
    });

    const { error } = await run('/api/auth/verification/confirm', { email: EMAIL, code: '123456' });
    expect(error).toBeUndefined();
    expect(sqlCalls().some((sql) => sql.includes('delete from public.pending_owner_email_claims'))).toBe(true);
    expect(sendWelcomeEmail).not.toHaveBeenCalled();
  });

  it('resend after a sign-up sends a new owner sign-up code, and from login the login code', async () => {
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('from public.pending_owner_email_claims')) return { rows: [{ email: EMAIL, display_name: 'Kedai Pemilik' }] };
      if (sql.includes('from public.app_auth_credentials c')) return { rows: [{ user_id: CASHIER_ID, email_verified_at: null, display_name: 'Rina' }] };
      return { rows: [] };
    });

    await run('/api/auth/verification/resend', { email: EMAIL, intent: 'register' });
    expect(vi.mocked(createEmailCode).mock.calls.at(-1)?.[2]).toBe('owner_claim');

    await run('/api/auth/verification/resend', { email: EMAIL, intent: 'login' });
    expect(vi.mocked(createEmailCode).mock.calls.at(-1)?.[2]).toBe('signup');
  });
});
