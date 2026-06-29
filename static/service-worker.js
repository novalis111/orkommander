// orkommander Service-Worker (W0.4) — minimaler App-Shell-Cache.
// Zweck: Installierbarkeit (PWA standalone) + schneller Shell-Start. BEWUSST KEIN
// aggressives Offline-Caching: API-Calls (/api/*) und Datei-Inhalte gehen IMMER ans
// Netz (das Tool braucht das Backend). Nur die statische Shell wird gecached.
const CACHE = 'orko-shell-v1';
const SHELL = [
  'static/app.css',
  'static/commander.js',
  'static/vendor/marked.min.js',
  'static/vendor/easymde.min.js',
  'static/vendor/easymde.min.css',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).catch(() => {}));
  self.skipWaiting();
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
  // Statische Shell: cache-first, sonst Netz (und nachladen).
  if (SHELL.some((s) => url.pathname.endsWith(s.replace('static/', '')))) {
    e.respondWith(
      caches.match(e.request).then((hit) => hit || fetch(e.request).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy)).catch(() => {});
        return res;
      }).catch(() => hit)));
  }
});
