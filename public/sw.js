importScripts('/proxy-storage.js', '/scramjet/scramjet.all.js');
const { ScramjetServiceWorker } = $scramjetLoadWorker();
let configuration = Promise.resolve();
// Upstream's message handler assigns proxy.config without initializing its
// shared codecs/Wasm. Serialize a full disk reload before any proxy fetch.
// Register before the engine's own message listener.
self.addEventListener('message', event => {
  if (event.data?.scramjet$type !== 'loadConfig') return;
  event.stopImmediatePropagation();
  configuration = configuration.catch(() => {}).then(async () => {
    proxy.config = undefined;
    await proxy.loadConfig();
  });
  event.waitUntil(configuration);
});
const proxy = new ScramjetServiceWorker();

function ensureConfigLoaded() {
  if (proxy.config) return configuration;
  configuration = configuration.catch(() => {}).then(() => proxy.loadConfig());
  return configuration;
}

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    await self.clients.claim();
    await ensureConfigLoaded().catch(() => {});
  })());
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  const isProxyPath = url.pathname.startsWith('/proxy/');
  const isWasmScript = url.pathname === '/scramjet/scramjet.wasm.wasm' && ['script', 'worker', 'sharedworker'].includes(event.request.destination);
  if (!isProxyPath && !isWasmScript) return;

  event.respondWith((async () => {
    try {
      await ensureConfigLoaded();
      if (proxy.config && proxy.route(event)) {
        return await proxy.fetch(event);
      }
      if (isProxyPath) {
        return new Response('Proxy yapılandırması henüz hazır değil. Ana sayfaya dönüp oturumunu yenile.', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
        });
      }
    } catch (error) {
      if (isProxyPath && ['document', 'iframe'].includes(event.request.destination)) {
        const msg = String(error?.message || error || 'Bilinmeyen hata').replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
        return new Response(
          `<!doctype html><html lang="tr"><head><meta charset="utf-8"><title>Proxy Hatası</title></head><body style="font-family:system-ui;background:#0d1118;color:#e9eef8;padding:32px"><h2>Sayfa yüklenemedi</h2><p style="color:#ffb0a7">${msg}</p></body></html>`,
          { status: 502, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
        );
      }
      if (isProxyPath) {
        return new Response('Proxy isteği başarısız oldu.', {
          status: 502,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
        });
      }
    }
    return fetch(event.request);
  })());
});
