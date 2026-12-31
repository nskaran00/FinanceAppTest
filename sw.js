/*
 * OpenMoneybook Service Worker (v1.46) — True Offline-First + Fast Auto-Update
 * -------------------------------------------------------------------------
 * Uses resilient per-asset pre-caching (Promise.allSettled), skipWaiting()
 * for user-approved updates, and a 2.5s network timeout fallback so opening
 * the app offline or on flaky rural networks NEVER hangs.
 */
const APP_VERSION = '1.46';
const BUILD_STAMP = '__BUILD_SHA__';
const CACHE_NAME = 'openmoneybook-shell-' + APP_VERSION + '-' + BUILD_STAMP;
const CDN_CACHE_NAME = 'openmoneybook-cdn-v2';

const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './pwa-config.js',
  './sheets-api.js',
  './oauth-callback.html',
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
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/webfonts/fa-solid-900.woff2',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/webfonts/fa-regular-400.woff2',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/webfonts/fa-brands-400.woff2'
];

const NEVER_INTERCEPT_HOSTS = new Set([
  'sheets.googleapis.com',
  'www.googleapis.com',
  'oauth2.googleapis.com',
  'accounts.google.com',
  'script.google.com',
  'script.googleusercontent.com'
]);

function fetchWithTimeout(req, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SW_NET_TIMEOUT')), ms);
    fetch(req)
      .then((res) => { clearTimeout(timer); resolve(res); })
      .catch((err) => { clearTimeout(timer); reject(err); });
  });
}

self.addEventListener('install', (event) => {
  if (!self.registration.active) self.skipWaiting();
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
          .filter((k) => (k.startsWith('openmoneybook-shell-') && k !== CACHE_NAME) || (k.startsWith('openmoneybook-cdn-') && k !== CDN_CACHE_NAME))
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

  if (url.hostname === 'api.github.com' || NEVER_INTERCEPT_HOSTS.has(url.hostname)) {
    return;
  }

  // Navigation requests: Network-First with 2.5s timeout + instant cached ./index.html fallback
  if (req.mode === 'navigate') {
    const isOAuthCallback = /\/oauth-callback\.html$/i.test(url.pathname);
    if (isOAuthCallback) {
      // F26: Never cache oauth-callback.html under ./index.html!
      event.respondWith(fetch(req).catch(() => caches.match('./oauth-callback.html')));
      return;
    }
    const isAppShellPath = url.pathname === '/' || /\/(?:index\.html)?$/i.test(url.pathname);
    event.respondWith(
      fetchWithTimeout(req, 2500)
        .then((res) => {
          if (res && res.status === 200 && isAppShellPath) {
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

  // Same-origin static assets: Network-First with 2.5s timeout + instant cache fallback
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetchWithTimeout(req, 2500)
        .then((res) => {
          if (res && res.status === 200) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() =>
          caches.match(req).then((hit) => hit || new Response('Offline asset unavailable', { status: 503, statusText: 'Service Unavailable' }))
        )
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
        .catch(() => cached || new Response('Offline CDN asset unavailable', { status: 503, statusText: 'Service Unavailable' }));
      return cached || netFetch;
    })
  );
});
