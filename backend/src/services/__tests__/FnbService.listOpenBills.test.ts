import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../core', async () => {
  const actual = await vi.importActual<typeof import('../../core')>('../../core');
  return {
    ...actual,
    pool: { query: vi.fn() },
  };
});

import { pool } from '../../core';
import { cache } from '../../lib/cache';
import { FnbService } from '../FnbService';

const STORE_A = '11111111-1111-4111-8111-111111111111';
const OWNER_A = '22222222-2222-4222-8222-222222222222';
const OUTSIDER = '33333333-3333-4333-8333-333333333333';

describe('FnbService.listOpenBills', () => {
  beforeEach(() => {
    vi.mocked(pool.query).mockReset();
    cache.clear();
  });

  it('checks store access even when the open bills are already cached', async () => {
    const query = vi.mocked(pool.query) as unknown as ReturnType<typeof vi.fn>;
    query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('from public.stores')) {
        return { rows: params[1] === OWNER_A ? [{ id: STORE_A }] : [] };
      }
      return { rows: [{ id: 'bill-1', store_id: STORE_A, status: 'open', items: [] }] };
    });

    const ownerBills = await FnbService.listOpenBills(STORE_A, OWNER_A);
    expect(ownerBills).toHaveLength(1);

    await expect(FnbService.listOpenBills(STORE_A, OUTSIDER)).rejects.toMatchObject({ status: 404 });

    // The owner still gets the cached list without a second bill query.
    await FnbService.listOpenBills(STORE_A, OWNER_A);
    const billQueries = query.mock.calls.filter(([sql]) => String(sql).includes('from public.open_bills'));
    expect(billQueries).toHaveLength(1);
  });
});
