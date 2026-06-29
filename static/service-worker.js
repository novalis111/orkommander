// orkommander Service-Worker (W0.4, network-first seit 2026-06) — App-Shell-Cache.
// Zweck: Installierbarkeit (PWA standalone) + Offline-Fallback. WICHTIG: App-CODE
// (JS/CSS) wird NETWORK-FIRST geladen — sonst bekommt der Nutzer nach jedem Deploy
// den ALTEN gecachten Code (cache-first-Falle). Cache ist nur Offline-Notnagel.
// API-Calls (/api/*) und Datei-Inhalte gehen IMMER ans Netz.
const CACHE = 'orko-shell-v2';
const SHELL = [
  'static/app.css',
  'static/commander.js',
  'static/app.js',
  'static/photo_geo.js',
  'static/vendor/marked.min.js',
  'static/vendor/easymde.min.js',
  'static/vendor/easymde.min.css',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();   // neue Version sofort übernehmen
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // API + nicht-GET NIE cachen — immer ans Netz (Backend ist Pflicht).
  if (e.request.method !== 'GET' || url.pathname.includes('/api/') || url.pathname.includes('/files/')) {
    return;
  }
  // App-Code (JS/CSS): NETWORK-FIRST — frischer Code gewinnt, Cache nur als Offline-Fallback.
  if (/\.(?:js|css)$/.test(url.pathname)) {
    e.respondWith(
      fetch(e.request).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
        return res;
      }).catch(() => caches.match(e.request, { ignoreSearch: true })));
  }
});
