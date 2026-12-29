/*
 * Social Drive Panel - offline app-shell service worker.
 *
 * Security contract:
 *   - Only same-origin GET requests for the static app shell are cached.
 *   - Cross-origin requests (Google Identity, Drive API, GitHub API, fonts, etc.)
 *     are never intercepted, so API responses and OAuth tokens are never cached.
 *   - Requests carrying an Authorization header are never intercepted.
 */

const CACHE_PREFIX = 'social-drive-panel-shell-';
const CACHE_NAME = `${CACHE_PREFIX}v9`;

// Every file the app needs to boot without a network connection.
// Keep this list in sync with the files that actually exist in the repository.
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './offline.html',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './js/app.js',
  './js/auth.js',
  './js/compose.js',
  './js/drive.js',
  './js/github.js',
  './js/queue.js',
  './js/storage.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // addAll is atomic: a missing shell file fails the install instead of
      // leaving a half-cached app behind.
      await cache.addAll(APP_SHELL.map((path) => new Request(path, { cache: 'reload' })));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const request = event.request;

  // Never touch anything except same-origin GETs.
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (request.headers.has('authorization')) return;
  if (request.headers.has('range')) return;

  // Client-side navigation: try the network, fall back to the cached shell.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          if (fresh && fresh.ok) {
            const cache = await caches.open(CACHE_NAME);
            cache.put('./index.html', fresh.clone()).catch(() => {});
          }
          return fresh;
        } catch {
          const cache = await caches.open(CACHE_NAME);
          return (
            (await cache.match(request, { ignoreSearch: true })) ||
            (await cache.match('./index.html')) ||
            (await cache.match('./offline.html')) ||
            new Response('You are offline. Reconnect and reload to use Social Drive Panel.', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' },
            })
          );
        }
      })(),
    );
    return;
  }

  // Static shell assets: cache-first, then refresh in the background.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request, { ignoreSearch: true });

      const network = fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === 'basic') {
            cache.put(request, response.clone()).catch(() => {});
          }
          return response;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(network.then(() => undefined));
        return cached;
      }

      const fresh = await network;
      if (fresh) return fresh;
      return new Response('Offline', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    })(),
  );
});
