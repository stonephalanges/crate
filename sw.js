// Crate service worker: keeps the app itself available offline.
// Google APIs, sign-in, the built-in default library (default-library/), and the
// MusicBrainz / state / default-plays Worker (/crate-api/) always go to the network;
// audio for offline use is stored separately in IndexedDB by the app.
//
// App files are fetched network-first, so an update shows up on the next
// refresh. The saved copy is only used when the network is slow or offline.
const CACHE = 'crate-shell-v118';
const SHELL = [
  './', 'index.html', 'css/app.css', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-512.png',
  'js/main.js', 'js/config.js', 'js/util.js', 'js/db.js', 'js/local.js', 'js/auth.js', 'js/drive.js', 'js/tags.js', 'js/historyimport.js', 'js/library.js',
  'js/state.js', 'js/extras.js', 'js/pins.js', 'js/sharedindex.js', 'js/account.js', 'js/m3u.js', 'js/version.js', 'js/tools.js', 'js/accent.js', 'js/heat.js', 'js/rounds.js', 'js/releases.js', 'js/worker.js', 'js/player.js', 'js/ui.js', 'js/views.js', 'js/playerui.js',
];

self.addEventListener('install', (e) => {
  // cache: 'reload' skips the browser's HTTP cache so the saved copy is really the new version.
  e.waitUntil(caches.open(CACHE)
    .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('crate-') && k !== CACHE && k !== 'crate-fonts').map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Fonts: cache first.
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    e.respondWith(caches.open('crate-fonts').then(async (c) => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') c.put(req, res.clone());
      return res;
    }));
    return;
  }
  if (url.origin !== location.origin || url.pathname.startsWith('/crate-api/') || url.pathname.includes('/default-library/')) return; // Drive, sign-in, Worker, built-in default library: network only
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const nav = req.mode === 'navigate';
    const key = nav ? 'index.html' : req;
    const net = fetch(nav ? 'index.html' : req.url, { cache: 'no-cache', credentials: 'same-origin' })
      .then((res) => { if (res.ok) c.put(key, res.clone()); return res; });
    const slow = new Promise((r) => setTimeout(() => r(null), 4000));
    try {
      const res = await Promise.race([net, slow]);
      if (res && res.ok) return res;
    } catch { /* offline: fall back to the saved copy */ }
    const hit = await c.match(key, { ignoreSearch: true });
    if (hit) { e.waitUntil(net.catch(() => {})); return hit; }
    try { return await net; } catch { return new Response('Crate is offline and has no saved copy yet.', { status: 503 }); }
  })());
});
