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
import { MenuService } from '../MenuService';

const STORE_A = '11111111-1111-4111-8111-111111111111';
const OWNER_A = '22222222-2222-4222-8222-222222222222';
const OUTSIDER = '33333333-3333-4333-8333-333333333333';

describe('MenuService.listMenuItems', () => {
  beforeEach(() => {
    vi.mocked(pool.query).mockReset();
    cache.clear();
  });

  it('checks store access even when the menu is already cached', async () => {
    const query = vi.mocked(pool.query) as unknown as ReturnType<typeof vi.fn>;
    query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes('from public.stores')) {
        return { rows: params[1] === OWNER_A ? [{ id: STORE_A }] : [] };
      }
      return { rows: [{ id: 'menu-1', store_id: STORE_A, name: 'Kopi Susu' }] };
    });

    const ownerItems = await MenuService.listMenuItems(STORE_A, OWNER_A);
    expect(ownerItems).toHaveLength(1);

    await expect(MenuService.listMenuItems(STORE_A, OUTSIDER)).rejects.toMatchObject({ status: 404 });

    // The owner still gets the cached menu without a second menu query.
    await MenuService.listMenuItems(STORE_A, OWNER_A);
    const menuQueries = query.mock.calls.filter(([sql]) => String(sql).includes('from public.menu_items'));
    expect(menuQueries).toHaveLength(1);
  });
});
