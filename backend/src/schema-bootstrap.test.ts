import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  NOTIFICATION_TYPES,
  SCHEMA_BOOTSTRAP_LOCK_TIMEOUT,
  bootstrapAllSchemas,
  bootstrapAuthSchema,
  ensureNotificationTypeConstraint,
  schemaBootstrapChecksum,
} from './schema-bootstrap';

const bootstrapSource = readFileSync(join(process.cwd(), 'backend/src/schema-bootstrap.ts'), 'utf8');
const loyaltyHelpersSource = readFileSync(join(process.cwd(), 'backend/src/routes/loyalty.helpers.ts'), 'utf8');
const migrationSource = readFileSync(
  join(process.cwd(), 'backend/migrations/20261211_0901_notifications_loyalty_type.sql'),
  'utf8',
);

function fakePool(
  options: {
    storedChecksum?: string;
    failWith?: Array<{ code: string }>;
    constraint?: { tableExists: boolean; definition: string | null; convalidated?: boolean | null };
    /** Lock-timeout every ALTER on public.notifications whose SQL contains this text. */
    notificationsLockOn?: string;
  } = {},
) {
  const queries: string[] = [];
  const failures = [...(options.failWith ?? [])];
  const client = {
    query: vi.fn(async (sql: string) => {
      queries.push(sql);
      if (sql.includes('select checksum from public.schema_bootstrap_state')) {
        return { rows: options.storedChecksum ? [{ checksum: options.storedChecksum }] : [] };
      }
      if (sql.includes('pg_get_constraintdef') && options.constraint) {
        return {
          rows: [
            {
              table_exists: options.constraint.tableExists,
              definition: options.constraint.definition,
              convalidated: options.constraint.convalidated ?? null,
            },
          ],
        };
      }
      if (
        options.notificationsLockOn &&
        sql.includes('alter table public.notifications') &&
        sql.includes(options.notificationsLockOn)
      ) {
        throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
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
    // The only drop lives in ensureNotificationTypeConstraint, which runs it solely when the
    // stored definition is missing a type (covered by the self-healing tests below).
    expect(bootstrapAuthSchema.toString()).not.toContain('drop constraint if exists notifications_type_check');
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

const FULL_DEFINITION = `CHECK ((type = ANY (ARRAY[${NOTIFICATION_TYPES.map((t) => `'${t}'::text`).join(', ')}])))`;
const PRE_LOYALTY_DEFINITION = FULL_DEFINITION.replace(", 'loyalty'::text", '');

describe('notifications type constraint self-healing', () => {
  it('repairs a constraint without loyalty even when the checksum matches (rollback then roll forward)', async () => {
    const { pool, queries } = fakePool({
      storedChecksum: schemaBootstrapChecksum(),
      constraint: { tableExists: true, definition: PRE_LOYALTY_DEFINITION },
    });
    await expect(bootstrapAllSchemas(pool, async () => undefined)).resolves.toEqual({ skipped: true });
    const repair = queries.find((sql) => sql.includes('add constraint notifications_type_check'));
    expect(repair).toContain("'loyalty'");
    expect(repair).toContain('not valid');
    expect(queries.some((sql) => sql.includes('validate constraint notifications_type_check'))).toBe(true);
    // Only the notifications constraint is touched; the rest of the bootstrap stays skipped.
    expect(queries.filter((sql) => /alter table/i.test(sql))).toHaveLength(2);
  });

  it('does no DDL when the constraint already allows every type', async () => {
    const { pool, queries } = fakePool({
      storedChecksum: schemaBootstrapChecksum(),
      constraint: { tableExists: true, definition: FULL_DEFINITION },
    });
    await bootstrapAllSchemas(pool, async () => undefined);
    expect(queries.some((sql) => /alter table/i.test(sql))).toBe(false);
  });

  it('adds the constraint when it is missing and leaves a missing table alone', async () => {
    const missing = fakePool({ constraint: { tableExists: true, definition: null } });
    await expect(ensureNotificationTypeConstraint(missing.client)).resolves.toEqual({ repaired: true, validated: true });

    const noTable = fakePool({ constraint: { tableExists: false, definition: null } });
    await expect(ensureNotificationTypeConstraint(noTable.client)).resolves.toEqual({ repaired: false, validated: false });
    expect(noTable.queries.some((sql) => /alter table/i.test(sql))).toBe(false);
  });

  it('names the real loyalty migration file in comments', () => {
    expect(bootstrapSource).not.toContain('20261211_0001');
    expect(bootstrapSource).toContain('20261211_0901');
  });
});

describe('notifications type constraint failures do not block startup', () => {
  it('logs and starts when the repair still hits a lock timeout after every retry (checksum skip path)', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sleep = vi.fn(async () => undefined);
    const { pool, queries, client } = fakePool({
      storedChecksum: schemaBootstrapChecksum(),
      constraint: { tableExists: true, definition: PRE_LOYALTY_DEFINITION },
      notificationsLockOn: 'drop constraint if exists notifications_type_check',
    });
    await expect(bootstrapAllSchemas(pool, sleep)).resolves.toEqual({ skipped: true });
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(queries.filter((sql) => sql.includes('drop constraint if exists notifications_type_check'))).toHaveLength(3);
    expect(client.release).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls.flat().join(' ')).toContain('schema_bootstrap.notifications_type_check_repair_failed');
    errorLog.mockRestore();
  });

  it('still records the checksum after a full bootstrap when only the repair fails', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { pool, queries } = fakePool({
      constraint: { tableExists: true, definition: PRE_LOYALTY_DEFINITION },
      notificationsLockOn: 'drop constraint if exists notifications_type_check',
    });
    await expect(bootstrapAllSchemas(pool, async () => undefined)).resolves.toEqual({ skipped: false });
    expect(queries.some((sql) => sql.includes('insert into public.schema_bootstrap_state'))).toBe(true);
    errorLog.mockRestore();
  });

  it('validates a complete constraint that an earlier boot left NOT VALID', async () => {
    const { pool, queries } = fakePool({
      storedChecksum: schemaBootstrapChecksum(),
      constraint: { tableExists: true, definition: FULL_DEFINITION, convalidated: false },
    });
    await expect(bootstrapAllSchemas(pool, async () => undefined)).resolves.toEqual({ skipped: true });
    const ddl = queries.filter((sql) => /alter table/i.test(sql));
    expect(ddl).toEqual(['alter table public.notifications validate constraint notifications_type_check']);
  });

  it('reports the validation from ensureNotificationTypeConstraint and skips a validated constraint', async () => {
    const pending = fakePool({ constraint: { tableExists: true, definition: FULL_DEFINITION, convalidated: false } });
    await expect(ensureNotificationTypeConstraint(pending.client)).resolves.toEqual({ repaired: false, validated: true });

    const done = fakePool({ constraint: { tableExists: true, definition: FULL_DEFINITION, convalidated: true } });
    await expect(ensureNotificationTypeConstraint(done.client)).resolves.toEqual({ repaired: false, validated: false });
    expect(done.queries.some((sql) => /alter table/i.test(sql))).toBe(false);
  });
});
