// Service Worker: オフラインで開けるようにする ＋ 共有シート（Muse → このアプリ）の受け口

const VERSION = 'v2';
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/db.js',
  'js/review.js',
  'js/share.js',
  'js/lib/compliance.js',
  'js/lib/platforms.js',
  'js/lib/textlen.js',
  'js/lib/theme.js',
  'vendor/anthropic-sdk.js',
  'data/seed.json',
  'icons/icon-32.png',
  'icons/icon-64.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(`shell-${VERSION}`).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('shell-') && k !== `shell-${VERSION}`).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// 共有されたデータは Cache Storage に一時保存し、アプリ側で下書きに取り込む
async function receiveShare(request) {
  const form = await request.formData();
  const files = form.getAll('images').filter((f) => f && typeof f !== 'string' && f.size > 0);
  const cache = await caches.open('share-inbox');
  for (const key of await cache.keys()) await cache.delete(key);
  await Promise.all(files.map((f, i) => cache.put(`__share/file/${i}`, new Response(f, { headers: { 'Content-Type': f.type } }))));
  const meta = {
    title: form.get('title') || '',
    text: form.get('text') || '',
    url: form.get('url') || '',
    fileCount: files.length,
    fileNames: files.map((f) => f.name),
    at: Date.now(),
  };
  await cache.put('__share/meta', new Response(JSON.stringify(meta), { headers: { 'Content-Type': 'application/json' } }));
  return Response.redirect('./?share=1', 303);
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method === 'POST' && url.pathname.endsWith('/share-target')) {
    event.respondWith(receiveShare(event.request));
    return;
  }
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  // 自分のファイルはネットワーク優先（更新をすぐ反映）、オフライン時はキャッシュ
  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(`shell-${VERSION}`).then((c) => c.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request, { ignoreSearch: true }).then((r) => r ?? caches.match('index.html'))),
  );
});
