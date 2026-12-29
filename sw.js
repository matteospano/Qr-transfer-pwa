const CACHE_NAME = 'qr-transfer-v2';
const APP_ASSETS = ['./', './index.html', './styles.css', './app.js', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png'];
const CDN_ASSETS = [
  'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js',
  'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_ASSETS);
    // Best-effort precache of QR libraries. They are static app dependencies, not a
    // transfer service. Once cached, QR creation and scanning work without a network.
    await Promise.allSettled(CDN_ASSETS.map(async (url) => {
      const response = await fetch(url, { mode: 'cors', cache: 'reload' });
      if (response.ok) await cache.put(url, response);
    }));
    self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin === self.location.origin || CDN_ASSETS.includes(request.url)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(request);
      if (cached) return cached;
      try {
        const fresh = await fetch(request);
        if (fresh.ok) cache.put(request, fresh.clone());
        return fresh;
      } catch (error) {
        if (url.pathname.endsWith('/') || url.pathname.endsWith('.html')) {
          return (await cache.match('./index.html')) || Response.error();
        }
        return Response.error();
      }
    })());
  }
});
