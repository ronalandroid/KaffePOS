import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createEmailCode, hashEmailCodeFlowToken } from './email';

describe('email codes bound to the requesting flow', () => {
  it('returns a random flow token and stores only its hash', async () => {
    const client = { query: vi.fn(async () => ({ rows: [] })) };
    const first = await createEmailCode(client as never, 'kasir@kedai.id', 'owner_claim');
    const second = await createEmailCode(client as never, 'kasir@kedai.id', 'owner_claim');

    expect(first.code).toMatch(/^\d{6}$/);
    expect(first.flowToken.length).toBeGreaterThanOrEqual(40);
    expect(first.flowToken).not.toBe(second.flowToken);

    const [sql, params] = client.query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('flow_token_hash');
    expect(params).toContain(createHash('sha256').update(first.flowToken).digest('hex'));
    expect(params).not.toContain(first.flowToken);
    expect(hashEmailCodeFlowToken(first.flowToken)).toBe(params[4]);
  });

  it('adds the column with an idempotent migration', () => {
    const sql = readFileSync(resolve(process.cwd(), 'backend/migrations/20261213_0302_email_code_flow_binding.sql'), 'utf8');
    expect(sql).toContain('add column if not exists flow_token_hash text');
    expect(sql).toContain('create index if not exists');
    expect(sql).not.toMatch(/\b(drop|delete from|truncate)\b/i);
  });

  it('sends a new code for the same flow when given its token', async () => {
    const client = { query: vi.fn(async () => ({ rows: [] })) };
    const first = await createEmailCode(client as never, 'kasir@kedai.id', 'signup');
    const again = await createEmailCode(client as never, 'kasir@kedai.id', 'signup', first.flowToken);
    expect(again.flowToken).toBe(first.flowToken);
    const [, params] = client.query.mock.calls[1] as unknown as [string, unknown[]];
    expect(params[4]).toBe(hashEmailCodeFlowToken(first.flowToken));
  });

  it('keeps sign-up data per flow with an idempotent migration', () => {
    const sql = readFileSync(resolve(process.cwd(), 'backend/migrations/20261214_0101_email_verification_flows.sql'), 'utf8');
    expect(sql).toContain('create table if not exists public.email_verification_flows');
    expect(sql).toContain('flow_token_hash text primary key');
    expect(sql).toContain('password_hash text');
    expect(sql.match(/create index if not exists/g)?.length).toBe(2);
    expect(sql).not.toMatch(/\b(drop|delete from|truncate)\b/i);
  });
});
