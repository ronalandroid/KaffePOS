/**
 * After a deploy, a tab that is still open references hashed chunks that no longer exist.
 * Vite fires `vite:preloadError` when such a lazy screen fails to load. Reload once so the tab
 * picks up the new index.html and its new chunk names. The cooldown stops a reload loop when
 * the failure has another cause (for example the device is offline).
 */
export const CHUNK_RELOAD_STORAGE_KEY = 'kpos_chunk_reload_at';
export const CHUNK_RELOAD_COOLDOWN_MS = 60_000;

type ChunkReloadDeps = {
  storage: Pick<Storage, 'getItem' | 'setItem'>;
  reload: () => void;
  now: () => number;
  isOnline: () => boolean;
};

export function shouldReloadForChunkError(deps: Pick<ChunkReloadDeps, 'storage' | 'now' | 'isOnline'>) {
  if (!deps.isOnline()) return false;
  try {
    const lastReloadAt = Number(deps.storage.getItem(CHUNK_RELOAD_STORAGE_KEY) || 0);
    return !Number.isFinite(lastReloadAt) || deps.now() - lastReloadAt > CHUNK_RELOAD_COOLDOWN_MS;
  } catch {
    return false;
  }
}

export function handleChunkLoadError(deps: ChunkReloadDeps) {
  if (!shouldReloadForChunkError(deps)) return false;
  try {
    deps.storage.setItem(CHUNK_RELOAD_STORAGE_KEY, String(deps.now()));
  } catch {
    return false;
  }
  deps.reload();
  return true;
}

export function installChunkReloadHandler(target: Window = window) {
  const listener = () => {
    handleChunkLoadError({
      storage: target.sessionStorage,
      reload: () => target.location.reload(),
      now: () => Date.now(),
      isOnline: () => target.navigator.onLine !== false,
    });
  };
  target.addEventListener('vite:preloadError', listener);
  return () => target.removeEventListener('vite:preloadError', listener);
}
