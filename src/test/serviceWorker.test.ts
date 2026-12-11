import { describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

describe('offline shell service worker', () => {
  const swPath = resolve(process.cwd(), 'public/sw.js');
  const offlinePath = resolve(process.cwd(), 'public/offline.html');

  it('ships a navigation fallback shell without caching API data blindly', () => {
    expect(existsSync(swPath)).toBe(true);
    expect(existsSync(offlinePath)).toBe(true);

    const source = readFileSync(swPath, 'utf8');
    expect(source).toContain("OFFLINE_FALLBACK_URL = '/offline.html'");
    expect(source).toContain("request.mode === 'navigate'");
    expect(source).toContain('shouldBypassRequest');
    expect(source).toContain('/api/');
    expect(source).toContain('event.respondWith(handleNavigationRequest');
  });
});

type Listener = (event: { request: Request; respondWith: (value: Promise<Response>) => void; waitUntil: (value: Promise<unknown>) => void }) => void;

function loadServiceWorker(fetchImpl: (request: Request) => Promise<Response>) {
  const listeners = new Map<string, Listener>();
  const stores = new Map<string, Map<string, Response>>();
  const caches = {
    open: async (name: string) => {
      const store = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, store);
      return {
        match: async (request: Request) => store.get(request.url)?.clone(),
        put: async (request: Request, response: Response) => {
          store.set(request.url, response);
        },
        delete: async (request: Request) => store.delete(request.url),
        keys: async () => [...store.keys()].map((url) => new Request(url)),
        addAll: async () => undefined,
      };
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };
  const self = {
    location: { origin: 'https://kaffepos.test' },
    addEventListener: (type: string, listener: Listener) => listeners.set(type, listener),
    skipWaiting: async () => undefined,
    clients: { claim: async () => undefined },
  };
  const source = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8');
  new Function('self', 'caches', 'fetch', 'Response', 'URL', source)(self, caches, fetchImpl, Response, URL);

  async function dispatchFetch(url: string, destination: RequestDestination) {
    const request = new Request(url);
    Object.defineProperty(request, 'destination', { value: destination });
    let responded: Promise<Response> | undefined;
    listeners.get('fetch')!({ request, respondWith: (value) => { responded = value; }, waitUntil: () => undefined });
    return responded;
  }

  return { dispatchFetch, stores, listeners };
}

describe('offline shell service worker after a deploy', () => {
  const chunkUrl = 'https://kaffepos.test/assets/ReportsPage-old123.js';

  it('does not serve or cache the SPA fallback HTML for a missing chunk', async () => {
    const fetchImpl = vi.fn(async () => new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    const sw = loadServiceWorker(fetchImpl);

    const response = await sw.dispatchFetch(chunkUrl, 'script');
    expect(response?.status).toBe(404);
    const cached = [...sw.stores.values()].some((store) => store.has(chunkUrl));
    expect(cached).toBe(false);
  });

  it('drops HTML that an older worker already cached under a chunk URL', async () => {
    const fetchImpl = vi.fn(async () => new Response('export default 1', { status: 200, headers: { 'content-type': 'text/javascript' } }));
    const sw = loadServiceWorker(fetchImpl);
    const staticStore = new Map([[chunkUrl, new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } })]]);
    sw.stores.set('kaffepos-offline-shell-v2:static', staticStore);

    const response = await sw.dispatchFetch(chunkUrl, 'script');
    expect(await response?.text()).toBe('export default 1');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('still caches real scripts cache-first', async () => {
    const fetchImpl = vi.fn(async () => new Response('export default 2', { status: 200, headers: { 'content-type': 'text/javascript' } }));
    const sw = loadServiceWorker(fetchImpl);

    await sw.dispatchFetch(chunkUrl, 'script');
    const second = await sw.dispatchFetch(chunkUrl, 'script');
    expect(await second?.text()).toBe('export default 2');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('uses a new cache version so activate removes the v1 caches', () => {
    const source = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8');
    expect(source).toContain("CACHE_VERSION = 'kaffepos-offline-shell-v2'");
  });
});
