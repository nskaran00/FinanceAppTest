/*
 * OpenMoneybook Service Worker (v1.51.1) — True Offline-First + Fast Auto-Update
 * -------------------------------------------------------------------------
 * Install an entire verified release before activation. Optional libraries
 * are independent of the offline ledger shell.
 */
const APP_VERSION = '1.51.1';
const BUILD_STAMP = '__BUILD_SHA__';
const CACHE_NAME = 'openmoneybook-shell-' + APP_VERSION + '-' + BUILD_STAMP;
const CDN_CACHE_NAME = 'openmoneybook-cdn-v2';

const CORE_HASHES = {}; // injected by build_web.js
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
      await Promise.all(CORE_ASSETS.map(async url=>{
        const res=await fetch(url,{cache:'reload'});
        if(!res?.ok) throw Error('Offline shell incomplete: '+url);
        const digest=CORE_HASHES[url];
        if(digest) {
          const bytes=await crypto.subtle.digest('SHA-256',await res.clone().arrayBuffer());
          const found=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
          if(found!==digest) throw Error('Different build returned for '+url);
        }
        await shellCache.put(url,res);
      }));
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
  if (url.origin===self.location.origin) {
    const isAppShellPath=req.mode === 'navigate' && /\/(?:index\.html)?$/i.test(url.pathname);
    const isOAuthCallback=/\/oauth-callback\.html$/i.test(url.pathname);
    if (isOAuthCallback) return;
    event.respondWith((async()=>{
      const cache=await caches.open(CACHE_NAME);
      const hit=await cache.match(isAppShellPath?'./index.html':req,{ignoreSearch:true});
      if(hit) return hit;
      const asset=isAppShellPath?'./index.html':Object.keys(CORE_HASHES).find(k=>new URL(k,self.location.href).pathname===url.pathname);
      if(asset||/\/(?:sheets-api|pwa-config)\.js$/i.test(url.pathname)){
        try{
          const res=await fetch(new URL(asset,self.location.href),{cache:'no-store',redirect:'error'});
          if(!res.ok||!CORE_HASHES[asset])throw Error();
          const bytes=await crypto.subtle.digest('SHA-256',await res.clone().arrayBuffer());
          if(Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('')!==CORE_HASHES[asset])throw Error();
          await cache.put(asset,res.clone()).catch(()=>{});
          return res;
        }catch(e){
          self.registration.update().catch(()=>{});
          return new Response('Connect and reopen to repair this version. Keep site data intact.',{status:503});
        }
      }
      return fetchWithTimeout(req,2500).catch(()=>new Response('Offline',{status: 503}));
    })());
    return;
  }
  if(!CDN_ASSETS.includes(url.href)) return;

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
