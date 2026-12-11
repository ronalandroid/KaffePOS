/**
 * The local-storage import writes store settings straight into public.stores, so it has to
 * apply the same logo rule as PATCH /api/stores/:storeId.
 */
import type { Request, RequestHandler, Response } from 'express';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const client = { query: vi.fn(), release: vi.fn() };

vi.mock('../../core', async () => {
  const actual = await vi.importActual<typeof import('../../core')>('../../core');
  return {
    ...actual,
    pool: { query: vi.fn() },
    withTransaction: vi.fn(async (callback: (c: typeof client) => unknown) => callback(client)),
  };
});

import importRouter from '../importLocalStorage';

const OWNER = '22222222-2222-4222-8222-222222222222';
const STORE = '11111111-1111-4111-8111-111111111111';
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

async function runImport(body: Record<string, unknown>) {
  const layer = (importRouter as unknown as { stack: Array<{ route?: { path: string; stack: Array<{ handle: RequestHandler }> } }> })
    .stack.find((entry) => entry.route?.path === '/api/import/local-storage');
  if (!layer?.route) throw new Error('route not found');
  const req = {
    method: 'POST',
    originalUrl: '/api/import/local-storage',
    body,
    params: {},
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

function storeUpdate() {
  return client.query.mock.calls.find(([sql]) => String(sql).includes('update public.stores'));
}

describe('POST /api/import/local-storage store logo', () => {
  beforeEach(() => {
    client.query.mockReset();
    client.query.mockImplementation(async (sql: string) => {
      if (String(sql).includes('from public.stores s')) return { rows: [{ id: STORE, owner_id: OWNER }] };
      return { rows: [{ count: 0 }] };
    });
  });

  it('leaves out a javascript: or markup logo and still imports the other settings', async () => {
    const { res, error } = await runImport({
      store_id: STORE,
      store_settings: {
        store_name: 'Kedai Senja',
        logo_url: 'javascript:alert(1)',
        logo_base64: '"><img src=x onerror=alert(1)>',
      },
    });
    expect(error).toBeUndefined();
    expect(res.statusCode).toBe(201);
    const update = storeUpdate();
    expect(String(update?.[0])).not.toContain('logo_url');
    expect(String(update?.[0])).not.toContain('logo_base64');
    expect(update?.[1]).toEqual(['Kedai Senja', STORE]);
    expect((res.body as { skipped: string[] }).skipped).toEqual(
      expect.arrayContaining(['store_settings.logo_url (invalid)', 'store_settings.logo_base64 (invalid)']),
    );
  });

  it('imports a valid https link and an uploaded image', async () => {
    const { error } = await runImport({
      store_id: STORE,
      store_settings: { logo_url: ' https://cdn.kedai.id/logo.png ', logo_base64: PNG },
    });
    expect(error).toBeUndefined();
    const update = storeUpdate();
    expect(String(update?.[0])).toContain('logo_url');
    expect(update?.[1]).toEqual(['https://cdn.kedai.id/logo.png', PNG, STORE]);
  });
});
