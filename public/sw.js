// Minglevocs service worker: network-first with an offline fallback, so
// updates reach users immediately while the app shell still opens offline.
const CACHE = 'minglevocs-v2';
const SHELL = [
  './', 'index.html', 'host.html', 'join.html', 'css/app.css',
  'js/config.js', 'js/ice.js', 'js/crypto.js', 'js/signal.js', 'js/util.js', 'js/mixer.js',
  'js/host.js', 'js/join.js', 'js/home.js', 'vendor/vendor.js',
  'icons/icon.svg', 'icons/icon-192.png', 'manifest.webmanifest',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('index.html'))),
  );
});
