/**
 * An owner can type any email as a cashier login. The cashier logs in and works right away, but
 * the login stays unverified, and the real inbox owner must still be able to sign up as an owner,
 * only by confirming the code sent to that inbox, on the sign-up screen that asked for it.
 */
import { createHash } from 'node:crypto';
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
vi.mock('../../core/email', async () => {
  const { createHash: hash } = await import('node:crypto');
  return {
  createEmailCode: vi.fn(async (_client: unknown, _email: string, purpose: string) => (
    purpose === 'owner_claim'
      ? { code: '654321', flowToken: 'flow-token-owner-claim-000000' }
      : { code: '123456', flowToken: 'flow-token-login-code-0000000' }
  )),
  hashEmailCodeFlowToken: (token: string) => hash('sha256').update(token).digest('hex'),
  sendSignupOtpEmail: vi.fn(async () => undefined),
  sendOwnerClaimOtpEmail: vi.fn(async () => undefined),
  sendPasswordResetEmail: vi.fn(async () => undefined),
  sendWelcomeEmail: vi.fn(async () => undefined),
  getResetLink: vi.fn(() => 'http://localhost/reset'),
  };
});
vi.mock('bcryptjs', () => ({ default: { hash: vi.fn(async (p: string) => `hashed_${p}`), compare: vi.fn() } }));
vi.mock('../../lib/affiliateWebhookHelper', () => ({ handleReferralRegistration: vi.fn() }));
vi.mock('../../lib/loginLockout', () => ({
  assertLoginNotLocked: vi.fn(async () => undefined),
  clearFailedLogin: vi.fn(async () => undefined),
  recordFailedLogin: vi.fn(async () => undefined),
}));

import { createEmailCode, sendOwnerClaimOtpEmail, sendSignupOtpEmail, sendWelcomeEmail } from '../../core/email';
import { revokeUserSessions } from '../../core/session';
import { EMAIL_ALREADY_VERIFIED_MESSAGE } from '../../lib/ownerEmailClaim';
import authRouter from '../auth';

const EMAIL = 'pemilik@kedai.id';
const CASHIER_ID = '33333333-3333-4333-8333-333333333333';
const OUTLET_OWNER = '44444444-4444-4444-8444-444444444444';
const CLAIM_TOKEN = 'flow-token-owner-claim-000000';
const LOGIN_TOKEN = 'flow-token-login-code-0000000';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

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
    vi.mocked(sendOwnerClaimOtpEmail).mockClear();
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
    expect(res.body).toMatchObject({ verificationToken: CLAIM_TOKEN });
    const flowInsert = client.query.mock.calls.find(([sql]) => String(sql).includes('insert into public.email_verification_flows'));
    // The password chosen on this sign-up is stored on its own flow (keyed by the token hash).
    expect(flowInsert?.[1]?.slice(0, 5)).toEqual([sha(CLAIM_TOKEN), EMAIL, 'owner_claim', 'hashed_password-pemilik', 'Kedai Pemilik']);
    // Other sign-ups for this email keep their codes.
    expect(sqlCalls().some((sql) => sql.includes('update public.email_verification_codes'))).toBe(false);
    // The cashier's login and profile are not touched before the code is confirmed.
    expect(sqlCalls().some((sql) => sql.includes('insert into public.app_auth_credentials'))).toBe(false);
    expect(sqlCalls().some((sql) => sql.includes('update public.profiles'))).toBe(false);
    expect(vi.mocked(createEmailCode).mock.calls[0]?.[2]).toBe('owner_claim');
    // The owner sign-up code uses its own email, not the login code email.
    expect(sendOwnerClaimOtpEmail).toHaveBeenCalledWith(EMAIL, '654321', 'Kedai Pemilik');
    expect(sendSignupOtpEmail).not.toHaveBeenCalled();
  });

  it('confirming the owner sign-up code moves the email to a new verified owner account', async () => {
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('from public.email_verification_codes')) return { rows: [{ id: 'code-1', purpose: 'owner_claim' }] };
      if (sql.includes('select email, purpose, password_hash')) {
        return { rows: [{ email: EMAIL, purpose: 'owner_claim', password_hash: 'hashed_password-pemilik', display_name: 'Kedai Pemilik', expires_at: new Date(Date.now() + 60_000) }] };
      }
      if (sql.includes('from public.app_auth_credentials c')) {
        return { rows: [{ user_id: CASHIER_ID, email_verified_at: null, role: 'cashier', display_name: 'Rina' }] };
      }
      if (sql.includes('update public.cashier_outlet_assignments')) return { rows: [{ owner_id: OUTLET_OWNER, store_id: 'store-1' }] };
      if (sql.includes('insert into public.stores')) return { rows: [{ id: 'store-new' }] };
      return { rows: [] };
    });

    const { error } = await run('/api/auth/verification/confirm', { email: EMAIL, code: '654321', flowToken: CLAIM_TOKEN, intent: 'register' });
    expect(error).toBeUndefined();

    const codeLookup = client.query.mock.calls.find(([sql]) => String(sql).includes('from public.email_verification_codes'));
    expect(String(codeLookup?.[0])).toContain('flow_token_hash = $4');
    expect(codeLookup?.[1]).toEqual([EMAIL, '654321', ['signup', 'owner_claim'], sha(CLAIM_TOKEN)]);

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
    expect(revokeUserSessions).toHaveBeenCalledWith(client, CASHIER_ID);

    // The outlet owner is told the cashier lost the login and what to do next.
    const notification = calls.find(([sql]) => String(sql).includes('insert into public.notifications'));
    expect(notification?.[1]?.[0]).toBe(OUTLET_OWNER);
    expect(notification?.[1]?.[1]).toBe('store-1');
    expect(notification?.[1]?.[2]).toBe('Email kasir dipakai pemiliknya');
    expect(String(notification?.[1]?.[3])).toContain('kasir Rina');
    expect(String(notification?.[1]?.[3])).toContain('Pengaturan, Kasir');
    expect(String(notification?.[1]?.[3])).not.toMatch(/[!\u2014]/);
  });

  it('refuses the owner sign-up once the cashier has verified the email', async () => {
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('from public.email_verification_codes')) return { rows: [{ id: 'code-1', purpose: 'owner_claim' }] };
      if (sql.includes('select email, purpose, password_hash')) {
        return { rows: [{ email: EMAIL, purpose: 'owner_claim', password_hash: 'hashed_x', display_name: 'Kedai Pemilik', expires_at: new Date(Date.now() + 60_000) }] };
      }
      if (sql.includes('from public.app_auth_credentials c')) {
        return { rows: [{ user_id: CASHIER_ID, email_verified_at: new Date().toISOString(), role: 'cashier' }] };
      }
      return { rows: [] };
    });

    const { error } = await run('/api/auth/verification/confirm', { email: EMAIL, code: '654321', flowToken: CLAIM_TOKEN, intent: 'register' });
    expect(error).toMatchObject({ status: 409, message: EMAIL_ALREADY_VERIFIED_MESSAGE });
    expect(sqlCalls().some((sql) => sql.includes('delete from public.app_auth_credentials'))).toBe(false);
  });

  it('a cashier confirming the login code verifies the cashier login and gets no owner welcome email', async () => {
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('from public.email_verification_codes')) return { rows: [{ id: 'code-1', purpose: 'signup' }] };
      if (sql.includes('select email, purpose, password_hash')) {
        return { rows: [{ email: EMAIL, purpose: 'signup', password_hash: null, display_name: null, expires_at: new Date(Date.now() + 60_000) }] };
      }
      if (sql.includes('update public.app_auth_credentials')) return { rows: [{ user_id: CASHIER_ID }] };
      if (sql.includes('select display_name, role')) return { rows: [{ display_name: 'Rina', role: 'cashier' }] };
      return { rows: [] };
    });

    const { error } = await run('/api/auth/verification/confirm', { email: EMAIL, code: '123456', flowToken: LOGIN_TOKEN, intent: 'login' });
    expect(error).toBeUndefined();
    // Other open flows for this email (a pending owner sign-up) are closed.
    expect(sqlCalls().some((sql) => sql.includes('delete from public.email_verification_flows'))).toBe(true);
    // A flow started from the login screen carries no password, so the cashier password stays.
    const verify = client.query.mock.calls.find(([sql]) => String(sql).includes('update public.app_auth_credentials'));
    expect(String(verify?.[0])).toContain('coalesce($2, password_hash)');
    expect(verify?.[1]).toEqual([EMAIL, null]);
    expect(sendWelcomeEmail).not.toHaveBeenCalled();
  });

  it('resend after a sign-up sends a new owner sign-up code, and from login the login code', async () => {
    client.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('select email, purpose, password_hash')) {
        return {
          rows: params?.[0] === sha(CLAIM_TOKEN)
            ? [{ email: EMAIL, purpose: 'owner_claim', password_hash: 'hashed_x', display_name: 'Kedai Pemilik', expires_at: new Date(Date.now() + 60_000) }]
            : [],
        };
      }
      if (sql.includes('from public.app_auth_credentials c')) return { rows: [{ user_id: CASHIER_ID, email_verified_at: null, display_name: 'Rina' }] };
      return { rows: [] };
    });

    const claim = await run('/api/auth/verification/resend', { email: EMAIL, intent: 'register', flowToken: CLAIM_TOKEN });
    expect(vi.mocked(createEmailCode).mock.calls.at(-1)?.[2]).toBe('owner_claim');
    // The same flow gets the new code.
    expect(vi.mocked(createEmailCode).mock.calls.at(-1)?.[3]).toBe(CLAIM_TOKEN);
    expect(sendOwnerClaimOtpEmail).toHaveBeenCalledWith(EMAIL, expect.any(String), 'Kedai Pemilik');
    expect(claim.res.body).toMatchObject({ verificationToken: CLAIM_TOKEN });
    expect(sendOwnerClaimOtpEmail).toHaveBeenCalledTimes(1);

    const login = await run('/api/auth/verification/resend', { email: EMAIL, intent: 'login' });
    expect(vi.mocked(createEmailCode).mock.calls.at(-1)?.[2]).toBe('signup');
    expect(login.res.body).toMatchObject({ verificationToken: LOGIN_TOKEN });
    expect(sendSignupOtpEmail).toHaveBeenCalledTimes(1);
  });

  it('the login code screen never accepts an owner sign-up code, even with a token', async () => {
    client.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      // Only an owner_claim code exists; it is returned only if the query allows that purpose.
      if (sql.includes('from public.email_verification_codes')) {
        const purposes = params?.[2] as string[];
        return { rows: purposes.includes('owner_claim') ? [{ id: 'code-1', purpose: 'owner_claim' }] : [] };
      }
      return { rows: [] };
    });

    const { error } = await run('/api/auth/verification/confirm', { email: EMAIL, code: '654321', flowToken: CLAIM_TOKEN, intent: 'login' });
    expect(error).toMatchObject({ status: 400 });
    expect(String((error as Error).message)).toContain('Tekan Kirim Ulang, lalu');
    const codeLookup = client.query.mock.calls.find(([sql]) => String(sql).includes('from public.email_verification_codes'));
    expect(codeLookup?.[1]?.[2]).toEqual(['signup']);
    expect(sqlCalls().some((sql) => sql.includes('delete from public.app_auth_credentials'))).toBe(false);
  });

  it('a code only counts with the token of the screen that requested it', async () => {
    client.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('from public.email_verification_codes')) {
        return { rows: params?.[3] === sha(CLAIM_TOKEN) ? [{ id: 'code-1', purpose: 'owner_claim' }] : [] };
      }
      return { rows: [] };
    });

    // A cashier typing a code that someone else's sign-up requested: their own screen's token
    // does not match, so nothing moves.
    const { error } = await run('/api/auth/verification/confirm', { email: EMAIL, code: '654321', flowToken: LOGIN_TOKEN, intent: 'register' });
    expect(error).toMatchObject({ status: 400 });
    expect(sqlCalls().some((sql) => sql.includes('from public.email_verification_flows'))).toBe(false);

    // Without a token the request is refused before any code is looked up.
    client.query.mockClear();
    const missingToken = await run('/api/auth/verification/confirm', { email: EMAIL, code: '654321' });
    expect(missingToken.error).toBeTruthy();
    expect(client.query).not.toHaveBeenCalled();
  });
});

describe('cashier login without email verification', () => {
  const credentialRow = (role: string) => ({
    user_id: CASHIER_ID,
    email: EMAIL,
    password_hash: 'hashed_password-kasir',
    email_verified_at: null,
    role,
    account_status: 'active',
  });

  beforeEach(async () => {
    client.query.mockReset();
    const bcrypt = (await import('bcryptjs')).default;
    vi.mocked(bcrypt.compare).mockImplementation(async () => true as never);
  });

  it('lets an unverified cashier log in right away', async () => {
    const { createSession } = await import('../../core/session');
    vi.mocked(createSession).mockResolvedValue({ accessToken: 'token', expiresAt: 'later' } as never);
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('from public.app_auth_credentials c')) return { rows: [credentialRow('cashier')] };
      if (sql.includes('from public.profiles') && sql.includes('where id = $1')) return { rows: [credentialRow('cashier')] };
      if (sql.includes('cashier_outlet_assignments')) return { rows: [{ store_id: 'store-1', status: 'active', store_name: 'Kedai' }] };
      return { rows: [] };
    });

    const { res, error } = await run('/api/auth/login', { email: EMAIL, password: 'password-kasir' });
    expect(error).toBeUndefined();
    expect(res.body).toMatchObject({ accessToken: 'token' });
  });

  it('still asks an unverified owner to confirm the email first', async () => {
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('from public.app_auth_credentials c')) return { rows: [credentialRow('owner_admin')] };
      return { rows: [] };
    });
    const { error } = await run('/api/auth/login', { email: EMAIL, password: 'password-pemilik' });
    expect(error).toMatchObject({ status: 403, message: 'email_not_confirmed' });
  });

  it('treats a profile with no role as an owner, not as a cashier', async () => {
    client.query.mockImplementation(async (sql: string) => {
      if (sql.includes('from public.app_auth_credentials c')) return { rows: [credentialRow(null as unknown as string)] };
      return { rows: [] };
    });
    const { error } = await run('/api/auth/login', { email: EMAIL, password: 'x' });
    expect(error).toMatchObject({ status: 403, message: 'email_not_confirmed' });
  });
});
