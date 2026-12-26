// Keeps Up Next working offline. Change VERSION whenever any app file changes.
const VERSION = 'v1';
const SHELL = 'upnext-shell-' + VERSION;
const POSTERS = 'upnext-posters';
const MAX_POSTERS = 400;
const FILES = [
  './', 'styles.css', 'logic.js', 'app.js', 'manifest.webmanifest',
  'fonts/limelight.woff2', 'fonts/barlow-400.woff2', 'fonts/barlow-600.woff2', 'fonts/barlow-condensed-600.woff2',
  'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(SHELL)
      .then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k.startsWith('upnext-shell-') && k !== SHELL).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function poster(req) {
  const cache = await caches.open(POSTERS);
  const hit = await cache.match(req.url);
  if (hit) return hit;
  try {
    // A CORS response has a known size; opaque ones eat megabytes of quota each.
    const res = await fetch(req.url, { mode: 'cors', credentials: 'omit' });
    if (res.ok) {
      await cache.put(req.url, res.clone());
      const keys = await cache.keys();
      if (keys.length > MAX_POSTERS) await cache.delete(keys[0]);
    }
    return res;
  } catch {
    return fetch(req).catch(() => Response.error());
  }
}

self.addEventListener('fetch', (e) => {
  const { request } = e;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.hostname === 'image.tmdb.org') { e.respondWith(poster(request)); return; }
  if (url.origin !== location.origin) return;
  if (request.mode === 'navigate') {
    e.respondWith(caches.open(SHELL).then((c) => c.match('./')).then((r) => r || fetch(request)));
    return;
  }
  e.respondWith(caches.open(SHELL).then((c) => c.match(request, { ignoreSearch: true })).then((r) => r || fetch(request)));
});
