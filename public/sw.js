const FILES = ['/', '/app.js', '/style.css', '/manifest.json', '/icon-192.png'];
self.addEventListener('install', e => e.waitUntil(caches.open('v2').then(c => c.addAll(FILES))));
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.pathname.startsWith('/api/')) return;
  e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
});
