// アプリ本体をキャッシュして、電波がなくても即起動。更新時は VERSION を上げる。
// 版ごとに全ファイルをまとめて取り直す(ブラウザのキャッシュは使わない)。新旧のファイルが混ざると起動できなくなるため、
// 使用中に1ファイルずつ差し替えることはしない。新しい版は次に開いたときに切り替わる。
const VERSION = '1.15.0';
const FILES = ['./', 'index.html', 'style.css', 'app.js', 'store.js', 'paypay.js', 'ic.js', 'changelog.js', 'config.js', 'vendor/supabase-2.120.0.js', 'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// キャッシュにあればそれを返す。無ければネットから
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(VERSION).then(async c => (await c.match(e.request, { ignoreSearch: true })) || fetch(e.request)));
});
