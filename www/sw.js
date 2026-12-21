/* Doxaiz SW: оболочка и данные кэшируются (stale-while-revalidate),
   тяжёлые ассеты (/res/, /glb/, /api/) идут через HTTP-кэш браузера. */
const VERSION = 'doxaiz-v2';
const SHELL = [
  './', './index.html', './css/style.css',
  './js/app.js', './js/viewer.js', './js/anim.js', './js/springs.js',
  './lib/three.module.js',
  './lib/jsm/loaders/GLTFLoader.js',
  './lib/jsm/controls/OrbitControls.js',
  './lib/jsm/utils/BufferGeometryUtils.js',
  './lib/jsm/environments/RoomEnvironment.js',
  './data/characters.json', './data/weapons.json', './data/cubs.json',
  './data/monsters.json', './data/actors.json',
  './manifest.webmanifest', './robots.txt',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => Promise.allSettled(SHELL.map((u) => c.add(u))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  const p = url.pathname;
  if (p.startsWith('/res/') || p.startsWith('/glb/') || p.startsWith('/api/')) return;

  // Навигация: сеть → фолбэк на кэшированную оболочку (офлайн-режим).
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request)
        .then((r) => {
          const copy = r.clone();
          caches.open(VERSION).then((c) => c.put('./index.html', copy));
          return r;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  // Остальное (css/js/lib/data): мгновенно из кэша + фоновое обновление.
  e.respondWith(
    caches.match(e.request).then((hit) => {
      const net = fetch(e.request)
        .then((r) => {
          if (r.ok) {
            const copy = r.clone();
            caches.open(VERSION).then((c) => c.put(e.request, copy));
          }
          return r;
        })
        .catch(() => hit);
      return hit || net;
    })
  );
});
