import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  NOTIFICATION_TYPES,
  SCHEMA_BOOTSTRAP_LOCK_TIMEOUT,
  bootstrapAllSchemas,
  schemaBootstrapChecksum,
} from './schema-bootstrap';

const bootstrapSource = readFileSync(join(process.cwd(), 'backend/src/schema-bootstrap.ts'), 'utf8');
const loyaltyHelpersSource = readFileSync(join(process.cwd(), 'backend/src/routes/loyalty.helpers.ts'), 'utf8');
const migrationSource = readFileSync(
  join(process.cwd(), 'backend/migrations/20261211_0901_notifications_loyalty_type.sql'),
  'utf8',
);

function fakePool(options: { storedChecksum?: string; failWith?: Array<{ code: string }> } = {}) {
  const queries: string[] = [];
  const failures = [...(options.failWith ?? [])];
  const client = {
    query: vi.fn(async (sql: string) => {
      queries.push(sql);
      if (sql.includes('select checksum from public.schema_bootstrap_state')) {
        return { rows: options.storedChecksum ? [{ checksum: options.storedChecksum }] : [] };
      }
      if (sql.includes('alter table public.profiles') && failures.length > 0) {
        throw Object.assign(new Error('lock timeout'), failures.shift());
      }
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  return { pool: { connect: vi.fn(async () => client) }, client, queries };
}

describe('notifications type constraint', () => {
  it('allows the loyalty reward alert type', () => {
    expect(loyaltyHelpersSource).toContain("'loyalty',");
    expect(NOTIFICATION_TYPES).toContain('loyalty');
  });

  it('keeps the migration list identical to NOTIFICATION_TYPES', () => {
    const match = migrationSource.match(/check \(type in \(([^)]*)\)\)/);
    const migrationTypes = match?.[1].split(',').map((value) => value.trim().replace(/'/g, ''));
    expect(migrationTypes).toEqual([...NOTIFICATION_TYPES]);
  });

  it('no longer drops and re-adds CHECK constraints on every boot', () => {
    expect(bootstrapSource).not.toContain('drop constraint if exists notifications_type_check');
    expect(bootstrapSource).not.toContain('drop constraint if exists transaction_inventory_audit_action_check');
  });
});

describe('bootstrapAllSchemas', () => {
  it('sets a short lock_timeout before any DDL and resets it afterwards', async () => {
    const { pool, client, queries } = fakePool();
    await bootstrapAllSchemas(pool, async () => undefined);
    expect(queries[0]).toBe(`set lock_timeout = '${SCHEMA_BOOTSTRAP_LOCK_TIMEOUT}'`);
    expect(queries.at(-1)).toBe('reset lock_timeout');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('runs every step once and records the checksum on a database that has not seen it', async () => {
    const { pool, queries } = fakePool();
    const result = await bootstrapAllSchemas(pool, async () => undefined);
    expect(result).toEqual({ skipped: false });
    expect(queries.some((sql) => sql.includes('create table if not exists public.notifications'))).toBe(true);
    expect(queries.some((sql) => sql.includes('create table if not exists public.open_bills'))).toBe(true);
    const record = queries.find((sql) => sql.includes('insert into public.schema_bootstrap_state'));
    expect(record).toBeDefined();
  });

  it('skips all ALTER TABLE work when the same bootstrap already ran', async () => {
    const { pool, queries } = fakePool({ storedChecksum: schemaBootstrapChecksum() });
    const result = await bootstrapAllSchemas(pool, async () => undefined);
    expect(result).toEqual({ skipped: true });
    expect(queries.some((sql) => /alter table/i.test(sql))).toBe(false);
  });

  it('re-runs when the stored checksum is from an older bootstrap', async () => {
    const { pool } = fakePool({ storedChecksum: 'old' });
    await expect(bootstrapAllSchemas(pool, async () => undefined)).resolves.toEqual({ skipped: false });
  });

  it('retries on lock timeout and then gives up with the original error', async () => {
    const sleep = vi.fn(async () => undefined);
    const ok = fakePool({ failWith: [{ code: '55P03' }] });
    await expect(bootstrapAllSchemas(ok.pool, sleep)).resolves.toEqual({ skipped: false });
    expect(sleep).toHaveBeenCalledTimes(1);

    const failing = fakePool({ failWith: [{ code: '55P03' }, { code: '55P03' }, { code: '55P03' }] });
    await expect(bootstrapAllSchemas(failing.pool, async () => undefined)).rejects.toMatchObject({ code: '55P03' });
    expect(failing.queries.some((sql) => sql.includes('insert into public.schema_bootstrap_state'))).toBe(false);
    expect(failing.client.release).toHaveBeenCalledTimes(1);
  });
});
