// Kodspot Housekeeping — Service Worker
// Enables PWA install on desktop & mobile, provides offline fallback

const CACHE_NAME = 'kodspot-v91';
const OFFLINE_URL = '/offline.html';

// Pre-cache essential assets on install
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll([
        OFFLINE_URL,
        '/css/design-system.css?v=17',
        '/js/modules.js?v=1',
        '/js/app.js?v=23',
        '/js/report-signatories.js?v=1',
        '/js/qr-card.js?v=19',
        '/site.webmanifest',
        '/favicon-32x32.png',
        '/android-chrome-192x192.png',
        '/android-chrome-maskable-192x192.png'
      ])
    )
  );
  self.skipWaiting();
});

// Clean this worker's own old caches on activate; the module workers (/{org}/{mod}/sw.js) keep
// theirs (U3: each worker deleted every cache but its own, so neither kept the offline page)
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => /^kodspot-v\d+$/.test(k) && k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Network-first strategy: try network, fallback to cache for navigations
self.addEventListener('fetch', (event) => {
  // Only handle same-origin GET requests
  if (event.request.method !== 'GET') return;
  if (!event.request.url.startsWith(self.location.origin)) return;

  // Skip API calls — always go to network
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/')) return;

  // For navigation requests (HTML pages), try network first, fallback to offline page
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).catch(() => caches.match(OFFLINE_URL))
    );
    return;
  }

  // For static assets (CSS/JS/images), network-first with cache fallback
  if (url.pathname.match(/\.(css|js|png|ico|woff2?)$/)) {
    event.respondWith(
      fetch(event.request).then((response) => {
        if (response.ok) {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return response;
      }).catch(() => caches.match(event.request))
    );
    return;
  }
});
