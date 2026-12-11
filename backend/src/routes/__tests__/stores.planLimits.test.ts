import type { Request, RequestHandler, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const client = { query: vi.fn(), release: vi.fn() };

vi.mock('../../core/helpers', async () => {
  const actual = await vi.importActual<typeof import('../../core/helpers')>('../../core/helpers');
  return { ...actual, syncProfileSubscriptionState: vi.fn(async () => undefined) };
});

vi.mock('../../core', async () => {
  const actual = await vi.importActual<typeof import('../../core')>('../../core');
  return {
    ...actual,
    pool: { query: vi.fn() },
    withTransaction: vi.fn(async (callback: (c: typeof client) => unknown) => callback(client)),
  };
});

vi.mock('bcryptjs', () => ({ default: { hash: vi.fn(async () => 'hashed') } }));

import storesRouter, { CASHIER_EMAIL_TAKEN_MESSAGE, CASHIER_LOGIN_MISSING_MESSAGE } from '../stores';
import { STORE_LOGO_INVALID_MESSAGE } from '../../lib/storeLogo';

const OWNER = '22222222-2222-4222-8222-222222222222';
const STORE = '11111111-1111-4111-8111-111111111111';
const FUTURE = new Date(Date.now() + 10 * 86_400_000).toISOString();

const PLANS = {
  free: { tier: 'free', is_pro: false, pro_plan: null, pro_expires_at: null },
  kopiSusu: { tier: 'pro', is_pro: true, pro_plan: 'kopi_susu', pro_expires_at: FUTURE },
  trial: { tier: 'pro', is_pro: true, pro_plan: 'secangkir', pro_expires_at: FUTURE },
  signature: { tier: 'pro', is_pro: true, pro_plan: 'signature', pro_expires_at: FUTURE },
};

function mockDb(plan: Record<string, unknown>, existingStores: number) {
  client.query.mockImplementation(async (input: unknown) => {
    const sql = typeof input === 'string' ? input : String((input as { text?: string } | undefined)?.text ?? '');
    if (sql.includes('select tier, is_pro, pro_plan')) return { rows: [plan] };
    if (sql.includes('count(*)::int as total from public.stores')) return { rows: [{ total: existingStores }] };
    if (sql.includes('insert into public.stores')) return { rows: [{ id: 'new-store', owner_id: OWNER, store_name: 'Kedai Baru' }] };
    if (sql.includes('from public.stores s')) return { rows: [{ id: STORE }] }; // assertStoreOwned
    if (sql.includes('select user_id from public.app_auth_credentials where user_id = $1')) return { rows: [{ user_id: 'cashier-1' }] };
    if (sql.includes('from public.cashier_outlet_assignments a')) {
      return { rows: [{ id: 'cashier-1', email: 'kasir@kedai.id', role: 'cashier', account_status: 'active', store_id: STORE }] };
    }
    return { rows: [] };
  });
}

async function run(method: 'post' | 'patch', path: string, body: Record<string, unknown>, params: Record<string, string> = {}) {
  const layer = (storesRouter as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: RequestHandler }> } }> })
    .stack.find((entry) => entry.route?.path === path && entry.route.methods[method]);
  if (!layer?.route) throw new Error(`route ${path} not found`);
  const req = {
    method: method.toUpperCase(),
    originalUrl: path,
    body,
    params,
    query: {},
    authUser: { id: OWNER, email: 'owner@kedai.id', role: 'owner_admin', permissions: [] },
  } as unknown as Request;
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  let error: unknown;
  for (const { handle } of layer.route.stack) {
    let advanced = false;
    await handle(req, res as unknown as Response, (err?: unknown) => { advanced = true; error = err; });
    if (error || !advanced) break;
  }
  return { res, error };
}

const cashierBody = { storeId: STORE, displayName: 'Rina', email: 'kasir@kedai.id', password: 'password-kasir-1', status: 'active' };

describe('POST /api/stores plan limit', () => {
  beforeEach(() => client.query.mockReset());

  it('lets every plan create its first outlet', async () => {
    mockDb(PLANS.free, 0);
    const { res, error } = await run('post', '/api/stores', { store_name: 'Kedai Pertama' });
    expect(error).toBeUndefined();
    expect(res.statusCode).toBe(201);
  });

  it('blocks a second outlet below Signature', async () => {
    for (const plan of [PLANS.free, PLANS.kopiSusu]) {
      mockDb(plan, 1);
      const { error } = await run('post', '/api/stores', { store_name: 'Kedai Kedua' });
      expect(error).toMatchObject({ status: 403 });
      expect(String((error as Error).message)).toContain('Upgrade paket');
      expect(client.query.mock.calls.some(([sql]) => String(sql).includes('insert into public.stores'))).toBe(false);
    }
  });

  it('allows a second outlet on Signature or an active trial', async () => {
    for (const plan of [PLANS.signature, PLANS.trial]) {
      mockDb(plan, 1);
      const { res, error } = await run('post', '/api/stores', { store_name: 'Kedai Kedua' });
      expect(error).toBeUndefined();
      expect(res.statusCode).toBe(201);
    }
  });
});

describe('POST /api/cashiers plan limit', () => {
  beforeEach(() => client.query.mockReset());

  it('blocks cashier accounts below Signature', async () => {
    for (const plan of [PLANS.free, PLANS.kopiSusu]) {
      mockDb(plan, 1);
      const { error } = await run('post', '/api/cashiers', cashierBody);
      expect(error).toMatchObject({ status: 403 });
      expect(client.query.mock.calls.some(([sql]) => String(sql).includes('insert into public.app_auth_credentials'))).toBe(false);
    }
  });

  it('creates a cashier on Signature', async () => {
    mockDb(PLANS.signature, 1);
    const { res, error } = await run('post', '/api/cashiers', cashierBody);
    expect(error).toBeUndefined();
    expect(res.statusCode).toBe(201);
  });

  it('refuses to create a cashier login for an admin email', async () => {
    mockDb(PLANS.signature, 1);
    const { error } = await run('post', '/api/cashiers', { ...cashierBody, email: 'kaffeposapp@gmail.com' });
    expect(error).toMatchObject({ status: 409 });
    expect(client.query.mock.calls.some(([sql]) => String(sql).includes('insert into public.app_auth_credentials'))).toBe(false);
  });
});

describe('POST /api/cashiers email ownership', () => {
  beforeEach(() => client.query.mockReset());

  it('creates the cashier login unverified and asks for no email code before the first login', async () => {
    mockDb(PLANS.signature, 1);
    const { res, error } = await run('post', '/api/cashiers', cashierBody);
    expect(error).toBeUndefined();
    expect(res.body).not.toHaveProperty('needsEmailVerification');
    const insert = client.query.mock.calls.find(([sql]) => String(sql).includes('insert into public.app_auth_credentials'));
    expect(String(insert?.[0])).toMatch(/values \(\$1, \$2, \$3, null, now\(\)\)/);
    expect(String(insert?.[0])).not.toMatch(/\$3, now\(\)/);
  });

  it('refuses an email that already belongs to another KaffePOS account', async () => {
    mockDb(PLANS.signature, 1);
    const base = client.query.getMockImplementation()!;
    client.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (String(sql).includes('select user_id from public.app_auth_credentials where email = $1')) {
        return { rows: [{ user_id: 'someone-else' }] };
      }
      return base(sql, params);
    });
    const { error } = await run('post', '/api/cashiers', cashierBody);
    expect(error).toMatchObject({ status: 409, message: CASHIER_EMAIL_TAKEN_MESSAGE });
    expect(client.query.mock.calls.some(([sql]) => String(sql).includes('insert into public.app_auth_credentials'))).toBe(false);
  });

  it('keeps a changed cashier email unverified, so its inbox owner can still take it over', async () => {
    const CASHIER = '33333333-3333-4333-8333-333333333333';
    mockDb(PLANS.signature, 1);
    const { error } = await run('patch', '/api/cashiers/:cashierId', { email: 'kasir-baru@kedai.id' }, { cashierId: CASHIER });
    expect(error).toBeUndefined();
    const update = client.query.mock.calls.find(([sql]) => String(sql).includes('update public.app_auth_credentials'));
    expect(String(update?.[0])).toContain('email_verified_at = $2');
    expect(update?.[1]).toEqual(['kasir-baru@kedai.id', null, expect.any(String), CASHIER]);
  });
});

describe('PATCH /api/stores logo', () => {
  beforeEach(() => client.query.mockReset());

  it('refuses a logo that is not an http(s) link before saving anything', async () => {
    mockDb(PLANS.signature, 1);
    const { error } = await run('patch', '/api/stores/:storeId', { logo_url: 'javascript:alert(1)' }, { storeId: STORE });
    expect(error).toMatchObject({ status: 400, message: STORE_LOGO_INVALID_MESSAGE });
    expect(client.query.mock.calls.some(([sql]) => String(sql).includes('update public.stores'))).toBe(false);
  });

  it('saves an https logo link', async () => {
    mockDb(PLANS.signature, 1);
    const base = client.query.getMockImplementation()!;
    client.query.mockImplementation(async (sql: string, params?: unknown[]) => (
      String(sql).includes('update public.stores')
        ? { rows: [{ id: STORE, owner_id: OWNER, store_name: 'Kedai', logo_url: params?.[0] }] }
        : base(sql, params)
    ));
    const { error } = await run('patch', '/api/stores/:storeId', { logo_url: 'https://cdn.kedai.id/logo.png' }, { storeId: STORE });
    expect(error).toBeUndefined();
    const update = client.query.mock.calls.find(([sql]) => String(sql).includes('update public.stores'));
    expect(update?.[1]?.[0]).toBe('https://cdn.kedai.id/logo.png');
  });

});

describe('PATCH /api/cashiers after an email takeover', () => {
  beforeEach(() => client.query.mockReset());

  it('gives a cashier whose email was taken over a new login only with a new email and password', async () => {
    const CASHIER = '33333333-3333-4333-8333-333333333333';
    mockDb(PLANS.signature, 1);
    const base = client.query.getMockImplementation()!;
    client.query.mockImplementation(async (sql: string, params?: unknown[]) => (
      String(sql).includes('where user_id = $1 limit 1') ? { rows: [] } : base(sql, params)
    ));

    const reactivate = await run('patch', '/api/cashiers/:cashierId', { status: 'active' }, { cashierId: CASHIER });
    expect(reactivate.error).toMatchObject({ status: 400, message: CASHIER_LOGIN_MISSING_MESSAGE });

    const emailOnly = await run('patch', '/api/cashiers/:cashierId', { email: 'kasir-baru@kedai.id' }, { cashierId: CASHIER });
    expect(emailOnly.error).toMatchObject({ status: 400, message: CASHIER_LOGIN_MISSING_MESSAGE });
    expect(client.query.mock.calls.some(([sql]) => String(sql).includes('insert into public.app_auth_credentials'))).toBe(false);

    const restored = await run(
      'patch',
      '/api/cashiers/:cashierId',
      { email: 'kasir-baru@kedai.id', password: 'password-kasir-2', status: 'active' },
      { cashierId: CASHIER },
    );
    expect(restored.error).toBeUndefined();
    const insert = client.query.mock.calls.find(([sql]) => String(sql).includes('insert into public.app_auth_credentials'));
    expect(String(insert?.[0])).toContain('null, now()');
    expect(insert?.[1]).toEqual([CASHIER, 'kasir-baru@kedai.id', 'hashed']);
  });
});
