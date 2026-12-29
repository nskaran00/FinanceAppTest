/*
 * OpenMoneybook Service Worker (v1.38) — True Offline-First + Auto-Update
 * -------------------------------------------------------------------------
 * Uses resilient per-asset pre-caching (Promise.allSettled) so a single
 * transient network hiccup NEVER prevents offline startup in remote areas.
 * GitHub Actions stamps __BUILD_SHA__ on every push to `main`.
 */
const APP_VERSION = '1.38';
const BUILD_STAMP = '__BUILD_SHA__';
const CACHE_NAME = 'openmoneybook-shell-' + APP_VERSION + '-' + BUILD_STAMP;
const CDN_CACHE_NAME = 'openmoneybook-cdn-v1';

const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './pwa-config.js',
  './sheets-api.js',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

const CDN_ASSETS = [
  'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js',
  'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const shellCache = await caches.open(CACHE_NAME);
      await Promise.allSettled(
        CORE_ASSETS.map((url) =>
          fetch(url, { cache: 'reload' })
            .then((res) => { if (res && res.ok) return shellCache.put(url, res); })
            .catch(() => {})
        )
      );
      const cdnCache = await caches.open(CDN_CACHE_NAME);
      await Promise.allSettled(
        CDN_ASSETS.map(async (url) => {
          const hit = await cdnCache.match(url);
          if (hit) return;
          try {
            const res = await fetch(url, { mode: 'cors' });
            if (res && (res.ok || res.type === 'opaque')) await cdnCache.put(url, res);
          } catch (e) {}
        })
      );
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k.startsWith('openmoneybook-shell-') && k !== CACHE_NAME)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch (e) { return; }

  // Never intercept Google OAuth, Sheets API, Drive API, or Apps Script API traffic
  if (
    url.hostname.endsWith('googleapis.com') ||
    url.hostname.endsWith('google.com') ||
    url.hostname.endsWith('gstatic.com') ||
    url.hostname.endsWith('googleusercontent.com')
  ) {
    return;
  }

  // Navigation requests (opening installed PWA offline or refreshing):
  // Network-First with immediate fallback to cached ./index.html
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put('./index.html', copy)).catch(() => {});
          }
          return res;
        })
        .catch(async () => {
          const cache = await caches.open(CACHE_NAME);
          return (await cache.match('./index.html')) || (await cache.match('./')) || (await caches.match('./index.html'));
        })
    );
    return;
  }

  // Same-origin static assets: Network-First with instant cache fallback
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req).then((hit) => hit || caches.match('./index.html')))
    );
    return;
  }

  // Third-party SRI-pinned CDN assets & Fonts: Cache-First with background refresh
  event.respondWith(
    caches.match(req).then((cached) => {
      const netFetch = fetch(req)
        .then((res) => {
          if (res && (res.status === 200 || res.type === 'opaque')) {
            const copy = res.clone();
            caches.open(CDN_CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => cached);
      return cached || netFetch;
    })
  );
});
