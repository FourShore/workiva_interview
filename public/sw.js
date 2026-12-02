// Service worker: keeps the page itself (HTML, CSS, scripts) available with no network,
// so the board still opens after a reload during an outage.
//
// Data requests under /data/ are deliberately not cached here. A cached answer would look
// like a healthy source. The app keeps its own last-known-good copy and says how old it is.
const CACHE = 'er-board-shell-v2';
const SHELL = ['./', 'index.html', 'wall.css', 'detail.html', 'detail.css',
  'admin.html', 'admin.css', 'src/admin.js', 'src/admin-edits.js',
  'src/wall.js', 'src/wall-format.js', 'src/app.js', 'src/live.js', 'src/normalize.js', 'src/ingest.js', 'src/feed.js'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((cache) => Promise.all(SHELL.map((url) => cache.add(url).catch(() => {}))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.includes('/data/')) return;
  // Network first, so a new deploy is picked up straight away. The cache is only the fallback.
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(async () => {
        const cache = await caches.open(CACHE);
        const hit = await cache.match(request, { ignoreSearch: true });
        if (hit) return hit;
        if (request.mode === 'navigate') return (await cache.match('index.html')) ?? Response.error();
        return Response.error();
      }),
  );
});
