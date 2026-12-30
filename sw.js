const CACHE_NAME = 'qr-transfer-v3-dual-stream';
const APP_ASSETS = [
  './', './index.html', './styles.css', './app.js', './decoder-worker.js',
  './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png'
];
const LIBRARIES = [
  'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js',
  'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_ASSETS);
    // Installation succeeds only when the offline QR engines have also been cached.
    for (const url of LIBRARIES) {
      const response = await fetch(url, { mode: 'cors', cache: 'reload' });
      if (!response.ok) throw new Error(`Could not cache required library: ${url}`);
      await cache.put(url, response);
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key.startsWith('qr-transfer-') && key !== CACHE_NAME).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  const isAppAsset = url.origin === self.location.origin;
  const isLibrary = LIBRARIES.includes(request.url);
  if (!isAppAsset && !isLibrary) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (cached) return cached;
    try {
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    } catch {
      if (isAppAsset && (url.pathname.endsWith('/') || url.pathname.endsWith('.html'))) {
        return (await cache.match('./index.html')) || Response.error();
      }
      return Response.error();
    }
  })());
});
