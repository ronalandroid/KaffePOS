import { beforeEach, describe, expect, it, vi } from 'vitest';

const importLocalStoragePayload = vi.fn();
vi.mock('@/lib/backendApi', () => ({ importLocalStoragePayload: (...args: unknown[]) => importLocalStoragePayload(...args) }));

import { ApiError } from '@/lib/api/client';
import { MIGRATION_TOO_LARGE_MESSAGE, migrateFromLocalStorage } from './migrateLocalStorage';

describe('migrateFromLocalStorage', () => {
  beforeEach(() => {
    localStorage.clear();
    importLocalStoragePayload.mockReset();
    localStorage.setItem('kaffe_menu', JSON.stringify([{ name: 'Kopi Susu', price: 18000 }]));
  });

  it('explains a 413 instead of a raw fatal error and does not mark the migration done', async () => {
    importLocalStoragePayload.mockRejectedValue(new ApiError('Data yang kamu kirim terlalu besar.', 413));
    const result = await migrateFromLocalStorage('store-1');
    expect(result.success).toBe(false);
    expect(result.errors).toEqual([MIGRATION_TOO_LARGE_MESSAGE]);
    expect(localStorage.getItem('kaffepos_migrated_v2')).toBeNull();
  });

  it('keeps reporting other failures as before', async () => {
    importLocalStoragePayload.mockRejectedValue(new ApiError('Data tidak ditemukan.', 404));
    const result = await migrateFromLocalStorage('store-1');
    expect(result.errors).toEqual(['Fatal: Data tidak ditemukan.']);
  });
});
