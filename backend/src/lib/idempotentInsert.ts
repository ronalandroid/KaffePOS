/**
 * Replayed inserts from the offline queue.
 *
 * Devices create rows with their own id and replay the insert when the response was lost.
 * If the first attempt reached the database, the replay hits the primary key. That used to
 * surface as a Postgres unique violation, a 500, and a retry on every sync forever.
 *
 * Insert routes now use `on conflict (id) do nothing` and, when nothing was inserted, call
 * resolveReplayedInsert: the stored row is returned as success when it belongs to the same
 * store and matches what the client sent, and anything else is a 409.
 */
import type { PoolClient } from 'pg';
import { ApiError } from '../core/errors';

export const DUPLICATE_RECORD_MESSAGE =
  'Catatan ini sudah tersimpan dengan isi yang berbeda. Muat ulang data, lalu catat ulang bila perlu.';

/** Any other unique constraint (a name or number that must be unique, for example). */
export const UNIQUE_CONFLICT_MESSAGE =
  'Data ini sama dengan data yang sudah tersimpan. Muat ulang data, lalu periksa sebelum mencatat ulang.';

/** Tables whose create routes accept a client id. Only these names reach the SQL below. */
export type ReplayableTable =
  | 'expenses'
  | 'cash_flow'
  | 'cash_register'
  | 'menu_items'
  | 'inventory'
  | 'inventory_unit_conversions';

const REPLAYABLE_TABLES = new Set<ReplayableTable>([
  'expenses',
  'cash_flow',
  'cash_register',
  'menu_items',
  'inventory',
  'inventory_unit_conversions',
]);

/** Postgres unique_violation. */
export function isUniqueViolation(error: unknown) {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === '23505');
}

function asTime(value: unknown) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const time = Date.parse(value);
    return Number.isNaN(time) ? null : time;
  }
  return null;
}

/**
 * Compares a stored column with the value the client sent, allowing for how pg returns
 * types: numeric as strings, timestamptz as Date, jsonb as parsed objects.
 */
export function storedValueMatches(stored: unknown, expected: unknown): boolean {
  if (expected === undefined) return true;
  if (expected === null || stored === null || stored === undefined) {
    return (expected ?? null) === (stored ?? null);
  }
  const expectedTime = asTime(expected);
  const storedTime = asTime(stored);
  if (expectedTime !== null || storedTime !== null) return expectedTime === storedTime;
  if (typeof expected === 'number') return Number(stored) === expected;
  if (typeof expected === 'boolean') return stored === expected;
  if (typeof expected === 'object') return JSON.stringify(stored) === JSON.stringify(expected);
  return String(stored).trim() === String(expected).trim();
}

/**
 * Called after `insert ... on conflict (id) do nothing returning ...` returned no row.
 * Returns the stored row when the insert is a replay of the same data, otherwise 409.
 * A row in another store is reported as a plain conflict, never returned.
 */
export async function resolveReplayedInsert<T extends Record<string, unknown>>(
  client: PoolClient,
  input: {
    table: ReplayableTable;
    columns: string;
    id: string | null | undefined;
    storeId: string;
    expected: Record<string, unknown>;
  },
): Promise<T> {
  if (!REPLAYABLE_TABLES.has(input.table)) {
    throw new Error(`resolveReplayedInsert: unsupported table ${input.table}`);
  }
  if (!input.id) throw new ApiError(409, DUPLICATE_RECORD_MESSAGE);

  const result = await client.query(
    `select ${input.columns} from public.${input.table} where id = $1 limit 1`,
    [input.id],
  );
  const row = result.rows[0] as T | undefined;
  if (!row || String(row.store_id) !== input.storeId) {
    throw new ApiError(409, DUPLICATE_RECORD_MESSAGE);
  }
  const identical = Object.entries(input.expected).every(([column, value]) => storedValueMatches(row[column], value));
  if (!identical) throw new ApiError(409, DUPLICATE_RECORD_MESSAGE);
  return row;
}
