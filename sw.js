const CACHE_VERSION = 'luminacam-sprint01-v3';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './src/app.js',
  './src/core/lumina-core.js',
  './src/core/pipeline.js',
  './src/core/backend-client.js',
  './src/engines/l-truecolor.js',
  './src/engines/l-tonemap.js',
  './src/engines/l-cleardetail.js',
  './src/renderer/lumina-renderer.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  if (url.origin === self.location.origin && url.pathname.endsWith('/sw.js')) {
    return;
  }

  const isHtmlNav =
    request.mode === 'navigate' &&
    (url.pathname === '/' || url.pathname.endsWith('/') || url.pathname.endsWith('.html'));

  if (isHtmlNav) {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put('./index.html', copy));
          }
          return res;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
          }
          return res;
        })
        .catch(() => caches.match(request, { ignoreSearch: true }))
    );
  }
});
