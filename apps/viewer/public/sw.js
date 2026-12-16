/*
 * Office Document Viewer — offline-first Service Worker.
 *
 * Deliberately conservative and dependency-free:
 *  - Every path is derived from `self.registration.scope`, so the same file works at `/` (dev/preview)
 *    and at `/office-document-viewer/` (GitHub Pages) without edits.
 *  - Only same-origin GET requests are handled. Third-party origins are never intercepted or cached.
 *  - HTML navigations: network-first, falling back to the cached app shell when offline.
 *  - Hashed `assets/*` (JS, CSS, fonts, WASM): cache-first. Their file names change on every build,
 *    so a cached copy can never go stale.
 *  - Icons and the manifest: stale-while-revalidate.
 *  - On `activate`, caches from older `CACHE_VERSION`s are deleted.
 */

const CACHE_VERSION = 'v1';
const PREFIX = 'odv-';
const SHELL_CACHE = `${PREFIX}shell-${CACHE_VERSION}`;
const ASSET_CACHE = `${PREFIX}assets-${CACHE_VERSION}`;
const STATIC_CACHE = `${PREFIX}static-${CACHE_VERSION}`;
const CURRENT_CACHES = new Set([SHELL_CACHE, ASSET_CACHE, STATIC_CACHE]);

// Scope-relative files that are cached on install so the app opens offline after a first visit.
const SHELL_FILES = ['./', './index.html'];
// Scope-relative static files served stale-while-revalidate.
const STATIC_FILES = ['favicon.svg', 'favicon.ico', 'apple-touch-icon.png', 'manifest.webmanifest'];
const ASSET_EXTENSIONS = /\.(?:js|mjs|css|woff2|wasm)$/i;

const scopeUrl = () => new URL(self.registration.scope);

/** Returns the request path relative to the scope (e.g. `assets/index-abc.js`), or null if outside it. */
function scopeRelativePath(url) {
  const scope = scopeUrl();
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return null;
  return url.pathname.slice(scope.pathname.length);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // Best effort: a failed precache must not stop the worker from installing.
      await Promise.allSettled(
        SHELL_FILES.map(async (file) => {
          const response = await fetch(new URL(file, self.registration.scope), { cache: 'reload' });
          if (response.ok) await cache.put(new URL(file, self.registration.scope), response);
        }),
      );
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(PREFIX) && !CURRENT_CACHES.has(key))
          .map((key) => caches.delete(key)),
      );
    })(),
  );
});

async function networkFirstNavigation(request) {
  const cache = await caches.open(SHELL_CACHE);
  try {
    const response = await fetch(request);
    if (response.ok && response.type === 'basic') {
      // Keep the shell fresh for the next offline visit. Query strings are dropped so `?file=` links
      // still resolve to the same cached document.
      cache.put(new URL('./index.html', self.registration.scope), response.clone()).catch(() => {});
    }
    return response;
  } catch {
    const cached =
      (await cache.match(request, { ignoreSearch: true })) ||
      (await cache.match(new URL('./index.html', self.registration.scope)));
    if (cached) return cached;
    return new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok && response.type === 'basic') {
    await cache.put(request, response.clone());
  }
  return response;
}

async function staleWhileRevalidate(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then((response) => {
      if (response.ok && response.type === 'basic') {
        cache.put(request, response.clone()).catch(() => {});
      }
      return response;
    })
    .catch(() => undefined);
  if (cached) return cached;
  const fresh = await network;
  return fresh ?? new Response('Offline', { status: 503, headers: { 'Content-Type': 'text/plain' } });
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  const relative = scopeRelativePath(url);
  // Third-party origins and out-of-scope paths are left entirely to the network.
  if (relative === null) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  if (relative.startsWith('assets/') && ASSET_EXTENSIONS.test(relative)) {
    event.respondWith(cacheFirst(request, ASSET_CACHE));
    return;
  }

  if (STATIC_FILES.includes(relative)) {
    event.respondWith(staleWhileRevalidate(request, STATIC_CACHE));
  }
});
