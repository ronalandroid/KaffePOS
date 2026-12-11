import { describe, expect, it, vi } from 'vitest';
import { isUniqueViolation, resolveReplayedInsert, storedValueMatches } from './idempotentInsert';

describe('storedValueMatches', () => {
  it('treats pg numeric strings, Date timestamps and jsonb as the values the client sent', () => {
    expect(storedValueMatches('15000', 15000)).toBe(true);
    expect(storedValueMatches('1.5000', 1.5)).toBe(true);
    expect(storedValueMatches(new Date('2026-12-11T03:00:00.000Z'), '2026-12-11T10:00:00+07:00')).toBe(true);
    expect(storedValueMatches([{ name: 'Gula' }], [{ name: 'Gula' }])).toBe(true);
    expect(storedValueMatches(null, null)).toBe(true);
    expect(storedValueMatches('anything', undefined)).toBe(true);
  });

  it('spots a real difference', () => {
    expect(storedValueMatches('15000', 16000)).toBe(false);
    expect(storedValueMatches(new Date('2026-12-11T03:00:00.000Z'), '2026-12-12T03:00:00.000Z')).toBe(false);
    expect(storedValueMatches('Susu', 'Gula')).toBe(false);
    expect(storedValueMatches(null, 'Gula')).toBe(false);
  });
});

describe('isUniqueViolation', () => {
  it('matches only the Postgres unique_violation code', () => {
    expect(isUniqueViolation({ code: '23505' })).toBe(true);
    expect(isUniqueViolation({ code: '23503' })).toBe(false);
    expect(isUniqueViolation(new Error('boom'))).toBe(false);
  });
});

describe('resolveReplayedInsert', () => {
  const client = (row: Record<string, unknown> | undefined) => ({ query: vi.fn().mockResolvedValue({ rows: row ? [row] : [] }) });

  it('returns the stored row for a replay of the same menu item', async () => {
    const db = client({ id: 'm1', store_id: 's1', name: 'Kopi Susu', category: 'Coffee' });
    const row = await resolveReplayedInsert(db as never, {
      table: 'menu_items', columns: '*', id: 'm1', storeId: 's1', expected: { name: 'Kopi Susu', category: 'Coffee' },
    });
    expect(row.id).toBe('m1');
  });

  it('refuses with 409 when the row is gone, belongs to another store or differs', async () => {
    const input = { table: 'inventory' as const, columns: '*', id: 'i1', storeId: 's1', expected: { name: 'Susu', unit: 'ml' } };
    await expect(resolveReplayedInsert(client(undefined) as never, input)).rejects.toMatchObject({ status: 409 });
    await expect(resolveReplayedInsert(client({ id: 'i1', store_id: 's2', name: 'Susu', unit: 'ml' }) as never, input)).rejects.toMatchObject({ status: 409 });
    await expect(resolveReplayedInsert(client({ id: 'i1', store_id: 's1', name: 'Gula', unit: 'ml' }) as never, input)).rejects.toMatchObject({ status: 409 });
  });
});
