// 市集點單離線快取：同網域的 /market/ 檔案先抓網路（3 秒逾時就用快取），沒網路時照樣能開
const CACHE = 'market-shell-v1';
const SHELL = ['./booth.html', './studio.html', './index.html', './market.css', './config.js', './vendor/opentype.min.js',
  './js/booth.js', './js/studio.js', './js/catalog.js', './js/render.js', './js/api.js', './js/fonts.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('market-shell-') && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || !url.pathname.startsWith('/market/')) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const key = url.origin + url.pathname; // 忽略 ?v=
    try {
      const res = await Promise.race([fetch(e.request), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000))]);
      if (res.ok) cache.put(key, res.clone());
      return res;
    } catch {
      const hit = await cache.match(key) || await cache.match(e.request, { ignoreSearch: true });
      return hit || new Response('離線中，且這個檔案沒有快取', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  })());
});
