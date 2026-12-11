import { beforeEach, describe, expect, it } from 'vitest';
import { clearAppLocalStorage, isUnsentWorkKey } from '@/utils/sessionIsolation';

describe('clearAppLocalStorage on logout', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('keeps unsent pending writes and offline opening cash, removes other app data', () => {
    localStorage.setItem('kpos_pending_writes_store-1', '[{"table":"expenses"}]');
    localStorage.setItem('kpos_opening_offline_queue', '[{"id":"a"}]');
    localStorage.setItem('kpos_store_id_user-1', 'store-1');
    localStorage.setItem('kpos_app_theme', 'classic');

    clearAppLocalStorage(['kpos_app_theme']);

    expect(localStorage.getItem('kpos_pending_writes_store-1')).not.toBeNull();
    expect(localStorage.getItem('kpos_opening_offline_queue')).not.toBeNull();
    expect(localStorage.getItem('kpos_app_theme')).toBe('classic');
    expect(localStorage.getItem('kpos_store_id_user-1')).toBeNull();
  });

  it('only treats the queue keys as unsent work', () => {
    expect(isUnsentWorkKey('kpos_pending_writes_abc')).toBe(true);
    expect(isUnsentWorkKey('kpos_opening_offline_queue')).toBe(true);
    expect(isUnsentWorkKey('kpos_store_id_user-1')).toBe(false);
    expect(isUnsentWorkKey('kaffepos_store_settings_x')).toBe(false);
  });
});
