const CACHE_VERSION = 'luminacam-v14';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './capture-engine.js',
  './aligner.js',
  './webgl-processor.js',
  './portrait-segmenter.js',
  './manifest.json',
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

  // Never serve sw.js itself from cache
  if (url.origin === self.location.origin && url.pathname.endsWith('/sw.js')) {
    return;
  }

  // HTML navigation: network-first with instant offline cache fallback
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

  // Same-origin JS/CSS/manifest/icons: network-first when online so deployments update immediately,
  // with full offline cache fallback when offline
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
    return;
  }

  // Runtime cache for MediaPipe selfie segmentation model/wasm assets
  if (url.hostname === 'cdn.jsdelivr.net' && url.pathname.includes('selfie_segmentation')) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((res) => {
            if (res && res.ok) {
              const copy = res.clone();
              caches.open(CACHE_VERSION).then((cache) => cache.put(request, copy));
            }
            return res;
          })
      )
    );
  }
});
