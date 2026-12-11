import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDatabaseSslConfig, pool, withTransaction } from './db';

describe('database SSL config', () => {
  it('keeps SSL disabled unless DB_SSL is explicitly true', () => {
    expect(buildDatabaseSslConfig({
      DB_SSL: 'false',
      DB_SSL_REJECT_UNAUTHORIZED: 'true',
      DB_SSL_CA: undefined,
    })).toBe(false);
  });

  it('verifies database certificates by default when SSL is enabled', () => {
    expect(buildDatabaseSslConfig({
      DB_SSL: 'true',
      DB_SSL_REJECT_UNAUTHORIZED: 'true',
      DB_SSL_CA: undefined,
    })).toMatchObject({ rejectUnauthorized: true });
  });

  it('supports CA material from env strings with escaped newlines', () => {
    expect(buildDatabaseSslConfig({
      DB_SSL: 'true',
      DB_SSL_REJECT_UNAUTHORIZED: 'true',
      DB_SSL_CA: '-----BEGIN CERT-----\\nabc\\n-----END CERT-----',
    })).toMatchObject({
      rejectUnauthorized: true,
      ca: '-----BEGIN CERT-----\nabc\n-----END CERT-----',
    });
  });

  it('keeps the insecure SSL bypass explicit for temporary provider migrations', () => {
    expect(buildDatabaseSslConfig({
      DB_SSL: 'true',
      DB_SSL_REJECT_UNAUTHORIZED: 'false',
      DB_SSL_CA: undefined,
    })).toMatchObject({ rejectUnauthorized: false });
  });

  it('auto-enables verified TLS when the connection string asks for sslmode=require', () => {
    expect(buildDatabaseSslConfig({
      DB_SSL: 'false',
      DB_SSL_REJECT_UNAUTHORIZED: 'true',
      DB_SSL_CA: undefined,
      DATABASE_URL: 'postgresql://postgres:secret@db.example.com:5432/kaffepos?sslmode=require',
    })).toMatchObject({ rejectUnauthorized: true });
  });
});

describe('withTransaction', () => {
  afterEach(() => vi.restoreAllMocks());

  function mockConnection(commitCommand: string) {
    const client = {
      query: vi.fn(async (sql: string) => ({ command: sql === 'commit' ? commitCommand : sql.toUpperCase(), rows: [] })),
      release: vi.fn(),
    };
    vi.spyOn(pool, 'connect').mockResolvedValue(client as never);
    return client;
  }

  it('returns the runner result when COMMIT commits', async () => {
    const client = mockConnection('COMMIT');
    await expect(withTransaction(async () => 'saved')).resolves.toBe('saved');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('fails instead of reporting success when Postgres turns COMMIT into ROLLBACK', async () => {
    // Happens when a statement failed inside the transaction and its error was swallowed.
    const client = mockConnection('ROLLBACK');
    await expect(withTransaction(async () => 'saved')).rejects.toThrow(/rolled back at commit/);
    expect(client.query).toHaveBeenLastCalledWith('rollback');
    expect(client.release).toHaveBeenCalledTimes(1);
  });
});
