/**
 * Companion 手机端 · service worker
 *
 * 只做两件事：把外壳（html/css/js/图标）缓存起来，断网时还能看到界面；接口一律走网络，
 * 聊天数据绝不落缓存。页面本身用「网络优先、失败回缓存」，避免改完代码手机上还是旧的。
 *
 * 注意：浏览器只在 https 或 localhost 下才允许注册 SW，所以局域网 http 访问时这里不会生效，
 * 也不影响使用（只是不能离线打开）。
 */
const CACHE = 'companion-mobile-v2';
const SHELL = [
  './',
  './style.css',
  './app.js',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png',
  './favicon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  // 接口和后端生成的媒体不缓存
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/uploads/') || url.pathname.startsWith('/voice/')) return;

  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok && (url.pathname.startsWith('/m/') || url.pathname === '/m/')) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('./'))),
  );
});
