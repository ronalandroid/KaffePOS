/**
 * Sign-up data belongs to the verification flow that chose it.
 *
 * Runs register, resend and confirm against a small in-memory stand-in for the tables they use,
 * so the attacks are played end to end: a second sign-up for the same email must not change the
 * password the first person confirms, and someone who only knows the email must not be able to
 * reissue or cancel the code of someone else's sign-up.
 */
import { createHash } from 'node:crypto';
import type { Request, RequestHandler, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Credential = { user_id: string; email: string; password_hash: string | null; email_verified_at: string | null };
type Profile = { id: string; display_name: string; role: string; email: string | null; username?: string };
type Store = { id: string; owner_id: string; store_name: string };
type Referral = { referred_user_id: string; referral_code: string; first_payment_at: string | null };
type Code = { id: number; email: string; purpose: string; code: string; expires_at: string; flow_token_hash: string; consumed_at: string | null };
type Flow = {
  flow_token_hash: string; email: string; purpose: string; password_hash: string | null; display_name: string | null;
  referral_code: string | null; created_at: string; expires_at: string;
};
type Trial = { user_id: string; started_at: string };

const db = {
  credentials: [] as Credential[],
  profiles: [] as Profile[],
  codes: [] as Code[],
  flows: [] as Flow[],
  stores: [] as Store[],
  trials: [] as Trial[],
  referrals: [] as Referral[],
};

/** Moves the fake clock used for created_at, so trial starts of different sign-ups differ. */
let clock = Date.now() - 30 * 60_000;
const tick = () => new Date((clock += 60_000)).toISOString();

const now = () => new Date().toISOString();

async function fakeQuery(sql: string, params: unknown[] = []) {
  const p = params as never[];
  if (sql.includes('from public.app_auth_credentials c')) {
    const credential = db.credentials.find((row) => row.email === p[0]);
    if (!credential) return { rows: [] };
    const profile = db.profiles.find((row) => row.id === credential.user_id);
    return { rows: [{ ...credential, role: profile?.role ?? null, display_name: profile?.display_name ?? null, username: null }] };
  }
  if (sql.includes('insert into public.profiles')) {
    db.profiles.push({ id: p[0], username: p[1], display_name: p[2], email: p[3], role: 'owner_admin' });
    return { rows: [] };
  }
  if (sql.includes('update public.profiles') && sql.includes('username = $2')) {
    const profile = db.profiles.find((row) => row.id === p[0]);
    if (profile && !sql.includes('coalesce')) {
      profile.username = p[1];
      profile.display_name = p[2];
    }
    return { rows: [] };
  }
  if (sql.includes('from public.profiles where') && sql.includes('username')) {
    const taken = db.profiles.some((row) => row.username?.toLowerCase() === String(p[0]).toLowerCase()
      && (!sql.includes('id <> $2') || row.id !== p[1]));
    return { rows: taken ? [{ '?column?': 1 }] : [] };
  }
  if (sql.includes('insert into public.stores')) {
    db.stores.push({ id: `store-${p[0]}`, owner_id: p[0], store_name: p[1] });
    return { rows: [{ id: `store-${p[0]}` }] };
  }
  if (sql.includes('update public.stores')) {
    const rows = db.stores.filter((row) => row.owner_id === p[0]);
    for (const row of rows) row.store_name = p[1];
    return { rows: rows.map((row) => ({ id: row.id })) };
  }
  if (sql.includes('delete from public.referral_registrations')) {
    db.referrals = db.referrals.filter((row) => row.referred_user_id !== p[0] || row.first_payment_at);
    return { rows: [] };
  }
  if (sql.includes('insert into public.app_auth_credentials')) {
    db.credentials.push({
      user_id: p[0],
      email: p[1],
      password_hash: p[2],
      email_verified_at: sql.includes('now(), now()') ? now() : null,
    });
    return { rows: [] };
  }
  if (sql.includes('delete from public.app_auth_credentials')) {
    db.credentials = db.credentials.filter((row) => row.user_id !== p[0]);
    return { rows: [] };
  }
  if (sql.includes('insert into public.email_verification_codes')) {
    db.codes.push({ id: db.codes.length + 1, email: p[0], purpose: p[1], code: p[2], expires_at: p[3], flow_token_hash: p[4], consumed_at: null });
    return { rows: [] };
  }
  if (sql.includes('insert into public.email_verification_flows')) {
    db.flows.push({
      flow_token_hash: p[0], email: p[1], purpose: p[2], password_hash: p[3], display_name: p[4],
      referral_code: p[5], created_at: tick(), expires_at: p[6],
    });
    return { rows: [] };
  }
  if (sql.includes('delete from public.email_verification_flows') && sql.includes('expires_at <= now()')) {
    const scoped = sql.includes('email = $1');
    db.flows = db.flows.filter((row) => row.expires_at > now() || (scoped && row.email !== p[0]));
    return { rows: [] };
  }
  if (sql.includes('delete from public.email_verification_flows')) {
    db.flows = db.flows.filter((row) => row.email !== p[0]);
    return { rows: [] };
  }
  if (sql.includes('count(*)') && sql.includes('from public.email_verification_flows')) {
    const windowStart = Date.now() - Number(p[1]) * 60_000;
    const count = db.flows.filter((row) => row.email === p[0] && row.purpose === 'signup' && !row.password_hash
      && row.expires_at > now() && Date.parse(row.created_at) > windowStart).length;
    return { rows: [{ count }] };
  }
  if (sql.includes('from public.email_verification_flows')) {
    const flow = db.flows.find((row) => row.flow_token_hash === p[0] && row.email === p[1] && row.expires_at > now());
    return { rows: flow ? [{ ...flow }] : [] };
  }
  if (sql.includes('update public.email_verification_codes')) {
    for (const row of db.codes) {
      if (row.email !== p[0] || row.consumed_at) continue;
      const matches = sql.includes('flow_token_hash = $2')
        ? row.flow_token_hash === p[1]
        : (p[1] as unknown as string[]).includes(row.purpose);
      if (matches) row.consumed_at = now();
    }
    return { rows: [] };
  }
  if (sql.includes('from public.email_verification_codes')) {
    const [email, code, purposes, hash] = p as unknown as [string, string, string[], string];
    const row = db.codes
      .filter((entry) => entry.email === email && entry.code === code && purposes.includes(entry.purpose)
        && entry.flow_token_hash === hash && !entry.consumed_at && entry.expires_at > now())
      .at(-1);
    return { rows: row ? [{ id: row.id, purpose: row.purpose }] : [] };
  }
  if (sql.includes('update public.app_auth_credentials') && sql.includes('email_verified_at = now()')) {
    const credential = db.credentials.find((row) => row.email === p[0]);
    if (!credential) return { rows: [] };
    credential.email_verified_at = now();
    credential.password_hash = (p[1] as string | null) ?? credential.password_hash;
    return { rows: [{ user_id: credential.user_id }] };
  }
  if (sql.includes('select display_name, role')) {
    const profile = db.profiles.find((row) => row.id === p[0]);
    return { rows: profile ? [profile] : [] };
  }
  if (sql.includes('select display_name from public.profiles')) {
    const profile = db.profiles.find((row) => row.id === p[0]);
    return { rows: profile ? [profile] : [] };
  }
  if (sql.includes('update public.cashier_outlet_assignments')) return { rows: [] };
  return { rows: [] };
}

const client = { query: vi.fn(fakeQuery), release: vi.fn() };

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
  return {
    ...actual,
    activateSecangkirTrial: vi.fn(async (_client: unknown, payload: { userId: string }) => {
      db.trials.push({ user_id: payload.userId, started_at: tick() });
    }),
    restartSecangkirTrial: vi.fn(async (_client: unknown, payload: { userId: string; startedAt: string }) => {
      db.trials = db.trials.filter((row) => row.user_id !== payload.userId);
      db.trials.push({ user_id: payload.userId, started_at: payload.startedAt });
    }),
  };
});
vi.mock('../../core/session', () => ({ createSession: vi.fn(), revokeUserSessions: vi.fn(async () => undefined) }));
vi.mock('../../core/email', async () => {
  const actual = await vi.importActual<typeof import('../../core/email')>('../../core/email');
  return {
    ...actual,
    sendSignupOtpEmail: vi.fn(async () => undefined),
    sendOwnerClaimOtpEmail: vi.fn(async () => undefined),
    sendPasswordResetEmail: vi.fn(async () => undefined),
    sendWelcomeEmail: vi.fn(async () => undefined),
  };
});
vi.mock('bcryptjs', () => ({ default: { hash: vi.fn(async (p: string) => `hashed_${p}`), compare: vi.fn() } }));
vi.mock('../../lib/affiliateWebhookHelper', () => ({
  handleReferralRegistration: vi.fn(async (_pool: unknown, userId: string, referralCode?: string) => {
    // Like the real one: a user keeps the first referral recorded for it.
    if (referralCode && !db.referrals.some((row) => row.referred_user_id === userId)) {
      db.referrals.push({ referred_user_id: userId, referral_code: referralCode, first_payment_at: null });
    }
  }),
}));

import { sendOwnerClaimOtpEmail, sendSignupOtpEmail } from '../../core/email';
import authRouter from '../auth';

const EMAIL = 'pemilik@kedai.id';
const OTHER_EMAIL = 'tidak-ada@kedai.id';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

async function run(path: string, body: Record<string, unknown>, query: Record<string, string> = {}) {
  const layer = (authRouter as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: RequestHandler }> } }> })
    .stack.find((entry) => entry.route?.path === path && entry.route.methods.post);
  if (!layer?.route) throw new Error(`route ${path} not found`);
  const req = {
    method: 'POST', originalUrl: path, body, params: {}, query, cookies: {}, headers: {},
    ip: '203.0.113.9', socket: { remoteAddress: '203.0.113.9' }, header: () => undefined, get: () => undefined,
  } as unknown as Request;
  const res = {
    statusCode: 200,
    body: undefined as unknown as Record<string, unknown>,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: Record<string, unknown>) { this.body = payload; return this; },
    setHeader() {},
  };
  // Only the route handler: these tests call the routes more often than the rate limiters allow.
  let error: unknown;
  const handler = layer.route.stack.at(-1)?.handle as RequestHandler;
  await handler(req, res as unknown as Response, (err?: unknown) => { error = err; });
  return { res, error };
}

/** The last code emailed (sign-up or owner sign-up wording). */
function lastEmailedCode() {
  const calls = [...vi.mocked(sendSignupOtpEmail).mock.calls, ...vi.mocked(sendOwnerClaimOtpEmail).mock.calls];
  const sent = db.codes.at(-1);
  expect(calls.length).toBeGreaterThan(0);
  return sent?.code as string;
}

async function register(password: string, username = 'Kedai Pemilik', ref?: string) {
  const { res, error } = await run('/api/auth/register', { email: EMAIL, password, username }, ref ? { ref } : {});
  expect(error).toBeUndefined();
  return { token: res.body.verificationToken as string, code: lastEmailedCode(), body: res.body };
}

async function confirm(token: string, code: string, intent: 'register' | 'login' = 'register') {
  return run('/api/auth/verification/confirm', { email: EMAIL, code, flowToken: token, intent });
}

const credential = () => db.credentials.find((row) => row.email === EMAIL);

describe('a second sign-up for the same email', () => {
  beforeEach(() => {
    db.credentials = [];
    db.profiles = [];
    db.codes = [];
    db.flows = [];
    db.stores = [];
    db.trials = [];
    db.referrals = [];
    client.query.mockClear();
    vi.mocked(sendSignupOtpEmail).mockClear();
    vi.mocked(sendOwnerClaimOtpEmail).mockClear();
  });

  it('cannot replace the password the real owner confirms', async () => {
    const owner = await register('password-pemilik');
    const attacker = await register('password-penyerang', 'penyerang');
    expect(attacker.token).not.toBe(owner.token);

    // The second sign-up leaves the stored login and the first flow's code alone.
    expect(credential()?.password_hash).toBe('hashed_password-pemilik');

    const { error } = await confirm(owner.token, owner.code);
    expect(error).toBeUndefined();
    expect(credential()?.email_verified_at).toBeTruthy();
    expect(credential()?.password_hash).toBe('hashed_password-pemilik');

    // Once confirmed, the other flow can no longer change the login.
    const late = await confirm(attacker.token, attacker.code);
    expect(late.error).toMatchObject({ status: 400 });
    expect(credential()?.password_hash).toBe('hashed_password-pemilik');
    expect(db.flows).toHaveLength(0);
  });

  it('when the other person signed up first, the owner still confirms with the owner password', async () => {
    await register('password-penyerang', 'penyerang');
    expect(credential()?.password_hash).toBe('hashed_password-penyerang');

    const owner = await register('password-pemilik');
    const { error } = await confirm(owner.token, owner.code);
    expect(error).toBeUndefined();
    expect(credential()?.password_hash).toBe('hashed_password-pemilik');
  });

  it('a resent code keeps the password of its own flow', async () => {
    const owner = await register('password-pemilik');
    await register('password-penyerang', 'penyerang');

    const resend = await run('/api/auth/verification/resend', { email: EMAIL, intent: 'register', flowToken: owner.token });
    expect(resend.error).toBeUndefined();
    expect(resend.res.body.verificationToken).toBe(owner.token);
    const newCode = lastEmailedCode();

    // The earlier code of this flow is replaced; the new one confirms with this flow's password.
    expect((await confirm(owner.token, owner.code)).error).toMatchObject({ status: 400 });
    expect((await confirm(owner.token, newCode)).error).toBeUndefined();
    expect(credential()?.password_hash).toBe('hashed_password-pemilik');
  });

  it('an owner sign-up for a cashier email takes the password of the confirmed flow', async () => {
    db.profiles.push({ id: 'cashier-1', display_name: 'Rina', role: 'cashier', email: EMAIL });
    db.credentials.push({ user_id: 'cashier-1', email: EMAIL, password_hash: 'hashed_kasir', email_verified_at: null });

    const owner = await register('password-pemilik');
    const attacker = await register('password-penyerang', 'penyerang');
    expect(sendOwnerClaimOtpEmail).toHaveBeenCalledTimes(2);
    expect(attacker.token).not.toBe(owner.token);

    const { error } = await confirm(owner.token, owner.code);
    expect(error).toBeUndefined();
    const ownerLogin = credential();
    expect(ownerLogin?.user_id).not.toBe('cashier-1');
    expect(ownerLogin?.password_hash).toBe('hashed_password-pemilik');
    const ownerProfile = db.profiles.find((row) => row.id === ownerLogin?.user_id);
    expect(ownerProfile?.display_name).toBe('Kedai Pemilik');
  });
});

describe('resending a code needs the flow token', () => {
  beforeEach(() => {
    db.credentials = [];
    db.profiles = [];
    db.codes = [];
    db.flows = [];
    db.stores = [];
    db.trials = [];
    db.referrals = [];
    client.query.mockClear();
    vi.mocked(sendSignupOtpEmail).mockClear();
    vi.mocked(sendOwnerClaimOtpEmail).mockClear();
  });

  it('without the token of the sign-up, no code is reissued or cancelled', async () => {
    db.profiles.push({ id: 'cashier-1', display_name: 'Rina', role: 'cashier', email: EMAIL });
    db.credentials.push({ user_id: 'cashier-1', email: EMAIL, password_hash: 'hashed_kasir', email_verified_at: null });
    const owner = await register('password-pemilik');
    const codesBefore = JSON.stringify(db.codes);
    vi.mocked(sendOwnerClaimOtpEmail).mockClear();

    const noToken = await run('/api/auth/verification/resend', { email: EMAIL, intent: 'register' });
    const wrongToken = await run('/api/auth/verification/resend', {
      email: EMAIL, intent: 'register', flowToken: 'token-yang-tidak-pernah-dibuat-0000',
    });
    const unknownEmail = await run('/api/auth/verification/resend', { email: OTHER_EMAIL, intent: 'register' });

    for (const attempt of [noToken, wrongToken, unknownEmail]) {
      expect(attempt.error).toMatchObject({ status: 400 });
    }
    // The same answer for an email with a pending sign-up and one without any account.
    expect((noToken.error as Error).message).toBe((unknownEmail.error as Error).message);
    expect((noToken.error as Error).message).not.toMatch(/[!—]/);
    expect(JSON.stringify(db.codes)).toBe(codesBefore);
    expect(sendOwnerClaimOtpEmail).not.toHaveBeenCalled();
    expect(sendSignupOtpEmail).not.toHaveBeenCalled();

    // The owner's code still works.
    expect((await confirm(owner.token, owner.code)).error).toBeUndefined();
  });

  it('a token of another email does not count', async () => {
    const owner = await register('password-pemilik');
    const other = await run('/api/auth/verification/resend', { email: OTHER_EMAIL, intent: 'register', flowToken: owner.token });
    expect(other.error).toMatchObject({ status: 400 });
    expect(db.codes.filter((row) => row.flow_token_hash === sha(owner.token) && !row.consumed_at)).toHaveLength(1);
  });

  it('a code requested from the login screen leaves pending sign-up codes alone', async () => {
    const owner = await register('password-pemilik');

    const login = await run('/api/auth/verification/resend', { email: EMAIL, intent: 'login' });
    expect(login.error).toBeUndefined();
    expect(login.res.body.verificationToken).toBeTruthy();
    expect(login.res.body.verificationToken).not.toBe(owner.token);

    expect((await confirm(owner.token, owner.code)).error).toBeUndefined();
    expect(credential()?.password_hash).toBe('hashed_password-pemilik');
  });

  it('from the login screen the answer does not tell whether the email has an account', async () => {
    await register('password-pemilik');
    vi.mocked(sendSignupOtpEmail).mockClear();

    const existing = await run('/api/auth/verification/resend', { email: EMAIL, intent: 'login' });
    const missing = await run('/api/auth/verification/resend', { email: OTHER_EMAIL, intent: 'login' });
    expect(missing.error).toBeUndefined();
    expect(missing.res.statusCode).toBe(existing.res.statusCode);
    expect(Object.keys(missing.res.body).sort()).toEqual(Object.keys(existing.res.body).sort());
    expect(missing.res.body.message).toBe(existing.res.body.message);
    expect(typeof missing.res.body.verificationToken).toBe('string');
    // Only the existing unverified login got an email.
    expect(sendSignupOtpEmail).toHaveBeenCalledTimes(1);
  });
});

describe('the confirmed sign-up decides the account data', () => {
  beforeEach(() => {
    db.credentials = [];
    db.profiles = [];
    db.codes = [];
    db.flows = [];
    db.stores = [];
    db.trials = [];
    db.referrals = [];
    client.query.mockClear();
  });

  const account = () => {
    const login = credential();
    return {
      profile: db.profiles.find((row) => row.id === login?.user_id),
      stores: db.stores.filter((row) => row.owner_id === login?.user_id),
      trials: db.trials.filter((row) => row.user_id === login?.user_id),
      referrals: db.referrals.filter((row) => row.referred_user_id === login?.user_id),
    };
  };

  it('when the other person signed up first, nothing of that sign-up survives the owner confirming', async () => {
    const attacker = await register('password-penyerang', 'penyerang', 'REF-PENYERANG');
    expect(account().profile?.display_name).toBe('penyerang');
    expect(account().referrals[0]?.referral_code).toBe('REF-PENYERANG');

    const owner = await register('password-pemilik', 'Kopi Senja', 'REF-PEMILIK');
    const ownerFlow = db.flows.find((row) => row.flow_token_hash === sha(owner.token));

    const { error } = await confirm(owner.token, owner.code);
    expect(error).toBeUndefined();

    const { profile, stores, trials, referrals } = account();
    expect(credential()?.password_hash).toBe('hashed_password-pemilik');
    expect(profile?.display_name).toBe('Kopi Senja');
    expect(profile?.username).toBe('kopi_senja');
    expect(stores.map((row) => row.store_name)).toEqual(['Kedai Kopi Senja']);
    expect(trials).toHaveLength(1);
    expect(trials[0].started_at).toBe(ownerFlow?.created_at);
    expect(referrals.map((row) => row.referral_code)).toEqual(['REF-PEMILIK']);

    // The other flow is closed and cannot bring its data back.
    expect((await confirm(attacker.token, attacker.code)).error).toMatchObject({ status: 400 });
    expect(account().profile?.display_name).toBe('Kopi Senja');
  });

  it('when the owner signed up first, a later sign-up changes nothing on the confirmed account', async () => {
    const owner = await register('password-pemilik', 'Kopi Senja');
    const ownerFlow = db.flows.find((row) => row.flow_token_hash === sha(owner.token));
    await register('password-penyerang', 'penyerang', 'REF-PENYERANG');

    const { error } = await confirm(owner.token, owner.code);
    expect(error).toBeUndefined();

    const { profile, stores, trials, referrals } = account();
    expect(credential()?.password_hash).toBe('hashed_password-pemilik');
    expect(profile?.display_name).toBe('Kopi Senja');
    expect(profile?.username).toBe('kopi_senja');
    expect(stores.map((row) => row.store_name)).toEqual(['Kedai Kopi Senja']);
    expect(trials).toHaveLength(1);
    expect(trials[0].started_at).toBe(ownerFlow?.created_at);
    // The owner's sign-up had no referral, so the other sign-up's referral is not kept either.
    expect(referrals).toHaveLength(0);
  });

  it('a code confirmed from the login screen keeps the account data as it is', async () => {
    await register('password-pemilik', 'Kopi Senja', 'REF-PEMILIK');
    const before = JSON.stringify(account());

    const login = await run('/api/auth/verification/resend', { email: EMAIL, intent: 'login' });
    const { error } = await confirm(login.res.body.verificationToken as string, lastEmailedCode(), 'login');
    expect(error).toBeUndefined();
    expect(credential()?.email_verified_at).toBeTruthy();
    expect(JSON.stringify(account())).toBe(before);
  });
});

describe('verification flow rows do not pile up', () => {
  beforeEach(() => {
    db.credentials = [];
    db.profiles = [];
    db.codes = [];
    db.flows = [];
    db.stores = [];
    db.trials = [];
    db.referrals = [];
    client.query.mockClear();
    vi.mocked(sendSignupOtpEmail).mockClear();
  });

  it('starting a flow deletes expired flows of this email and of other emails', async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    db.flows.push(
      { flow_token_hash: 'lama-1', email: EMAIL, purpose: 'signup', password_hash: 'x', display_name: 'a', referral_code: null, created_at: past, expires_at: past },
      { flow_token_hash: 'lama-2', email: OTHER_EMAIL, purpose: 'signup', password_hash: null, display_name: null, referral_code: null, created_at: past, expires_at: past },
    );
    await register('password-pemilik');
    expect(db.flows.map((row) => row.flow_token_hash)).not.toContain('lama-1');
    expect(db.flows.map((row) => row.flow_token_hash)).not.toContain('lama-2');
    expect(db.flows).toHaveLength(1);
  });

  it('login screen resends without a token start only a few flows per email', async () => {
    await register('password-pemilik');
    vi.mocked(sendSignupOtpEmail).mockClear();
    const flowsBefore = db.flows.length;

    const answers = [];
    for (let i = 0; i < 6; i += 1) {
      const attempt = await run('/api/auth/verification/resend', { email: EMAIL, intent: 'login' });
      expect(attempt.error).toBeUndefined();
      answers.push(attempt.res.body);
    }

    expect(db.flows.length - flowsBefore).toBe(3);
    expect(sendSignupOtpEmail).toHaveBeenCalledTimes(3);
    // The answer looks the same once the limit is reached.
    expect(new Set(answers.map((body) => body.message)).size).toBe(1);
    expect(answers.every((body) => typeof body.verificationToken === 'string')).toBe(true);

    // A screen that holds its login flow token still gets a new code for that same flow.
    const held = answers[0].verificationToken as string;
    const again = await run('/api/auth/verification/resend', { email: EMAIL, intent: 'login', flowToken: held });
    expect(again.res.body.verificationToken).toBe(held);
    expect(db.flows.length - flowsBefore).toBe(3);
  });
});
