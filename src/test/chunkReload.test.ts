import { describe, expect, it, vi } from 'vitest';
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_STORAGE_KEY,
  handleChunkLoadError,
  installChunkReloadHandler,
} from '@/lib/chunkReload';

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
  };
}

describe('stale chunk reload', () => {
  it('reloads once when a lazy screen fails to load after a deploy', () => {
    const storage = memoryStorage();
    const reload = vi.fn();
    expect(handleChunkLoadError({ storage, reload, now: () => 1_000_000, isOnline: () => true })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('1000000');
  });

  it('does not loop when the chunk still fails right after the reload', () => {
    const storage = memoryStorage({ [CHUNK_RELOAD_STORAGE_KEY]: '1000000' });
    const reload = vi.fn();
    handleChunkLoadError({ storage, reload, now: () => 1_000_000 + CHUNK_RELOAD_COOLDOWN_MS - 1, isOnline: () => true });
    expect(reload).not.toHaveBeenCalled();

    handleChunkLoadError({ storage, reload, now: () => 1_000_000 + CHUNK_RELOAD_COOLDOWN_MS + 1, isOnline: () => true });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('does not reload while offline, where a reload cannot fetch the new version', () => {
    const reload = vi.fn();
    handleChunkLoadError({ storage: memoryStorage(), reload, now: () => 1, isOnline: () => false });
    expect(reload).not.toHaveBeenCalled();
  });

  it('listens for vite:preloadError on the window', () => {
    const addEventListener = vi.spyOn(window, 'addEventListener');
    const remove = installChunkReloadHandler(window);
    expect(addEventListener).toHaveBeenCalledWith('vite:preloadError', expect.any(Function));
    remove();
    addEventListener.mockRestore();
  });
});
