import net from 'node:net';
import { resolveSrv } from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { WebSocketServer } from 'ws';
import {
  createSafeResolver,
  stripBrackets,
  validatePublicHost,
  fetchWithTimeout,
  pipeUpstreamBody
} from './network.mjs';

const MC_UPSTREAM = 'https://s.mcraft.fun';
const MAX_REDIRECTS = 5;
const MAX_ACTIVE_CONNS = 100;
const WS_TCP_HIGH_WATER = 1024 * 1024;
const WS_TCP_LOW_WATER = 256 * 1024;

const MC_FETCH_INTERCEPTOR = `<script>
(function () {
  var origFetch = window.fetch;
  var proxyPattern = /(\\.zip(\\?|$)|mc-packs\\.net|resourcepack|pack\\.zip|[?&]dl=1)/i;

  window.fetch = async function (input, init) {
    var urlStr = typeof input === 'string' ? input : (input && input.url ? input.url : String(input));
    try {
      var u = new URL(urlStr, location.href);
      if (u.origin !== location.origin && (u.protocol === 'http:' || u.protocol === 'https:')) {
        var needsDirectProxy = u.protocol === 'http:' || proxyPattern.test(u.href);
        if (needsDirectProxy) {
          return await fetchViaBridge(u.href, input, init);
        }
        try {
          var res = await origFetch.apply(this, arguments);
          if (!res.ok && res.status === 0) throw new Error('Opaque response');
          return res;
        } catch (err) {
          return await fetchViaBridge(u.href, input, init);
        }
      }
    } catch (e) {}
    return origFetch.apply(this, arguments);
  };

  async function fetchViaBridge(targetHref, input, init) {
    var bridgeUrl = '/api/mc-fetch?url=' + encodeURIComponent(targetHref);
    var opts = Object.assign({}, init || {});
    if (input instanceof Request) {
      if (!opts.method) opts.method = input.method;
      if (!opts.headers) opts.headers = input.headers;
      if (!opts.body && input.method !== 'GET' && input.method !== 'HEAD') {
        try { opts.body = await input.clone().arrayBuffer(); } catch (e) {}
      }
    }
    return origFetch.call(window, bridgeUrl, opts);
  }
})();
</script>`;

function resolveSrvWithTimeout(hostname, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('SRV timeout')), timeoutMs);
    timer.unref?.();
    resolveSrv(hostname).then(
      records => { clearTimeout(timer); resolve(records); },
      err => { clearTimeout(timer); reject(err); }
    );
  });
}

function safeWsSend(ws, data, cb) {
  if (ws.readyState !== 1) return false;
  try {
    ws.send(data, cb || (() => {}));
    return true;
  } catch {
    return false;
  }
}

/**
 * Attaches mwc-proxy compatible WebSocket-to-TCP bridge (/api/vm/net/*),
 * CORS-free Resource Pack bridge (/api/mc-fetch),
 * and same-origin reverse proxy for Minecraft Web Client (/mc-play/*).
 */
export function attachMinecraftProxy(app, safeResolve = createSafeResolver()) {
  const mcSockets = new Map();
  const activeBridges = new Set();
  const mcWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 16 * 1024 * 1024
  });

  // 1. CORS-Free & Redirect-Safe Resource Pack / Asset Fetch Köprüsü (/api/mc-fetch)
  app.all('/api/mc-fetch', async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (req.method === 'OPTIONS') return res.sendStatus(204);

    const targetUrl = String(req.query.url || req.headers['x-target-url'] || '').trim();
    let currentUrl;
    try {
      currentUrl = new URL(targetUrl);
      if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
        return res.status(400).send('Yalnızca HTTP/HTTPS URL desteklenir.');
      }
    } catch {
      return res.status(400).send('Geçersiz hedef URL.');
    }

    let currentFetch = null;
    try {
      const method = req.method === 'HEAD' ? 'HEAD' : 'GET';
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        await validatePublicHost(currentUrl.hostname, safeResolve);

        currentFetch = await fetchWithTimeout(
          currentUrl.href,
          {
            method,
            headers: {
              'User-Agent': 'Minecraft Java/1.21.11',
              'Accept': '*/*'
            },
            redirect: 'manual'
          },
          { res, timeoutMs: 20_000 }
        );

        const { upstreamRes, detach } = currentFetch;
        if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
          const loc = upstreamRes.headers.get('location');
          if (loc) {
            try { await upstreamRes.body?.cancel?.(); } catch {}
            detach();
            currentFetch = null;
            if (hop === MAX_REDIRECTS) {
              return res.status(502).send('Çok fazla yönlendirme.');
            }
            const nextUrl = new URL(loc, currentUrl);
            if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
              return res.status(400).send('Geçersiz yönlendirme protokolü.');
            }
            currentUrl = nextUrl;
            continue;
          }
        }
        break;
      }

      const { upstreamRes, ac, detach } = currentFetch;
      res.status(upstreamRes.status);
      const hasEncoding = upstreamRes.headers.has('content-encoding');
      const passHeaders = ['content-type', 'content-disposition', 'etag', 'last-modified', 'cache-control', 'accept-ranges', 'content-range'];
      if (!hasEncoding) passHeaders.push('content-length');
      for (const h of passHeaders) {
        const v = upstreamRes.headers.get(h);
        if (v) res.setHeader(h, v);
      }

      await pipeUpstreamBody(upstreamRes, res, { ac, detach, headOnly: req.method === 'HEAD' });
    } catch (err) {
      currentFetch?.detach?.();
      try { await currentFetch?.upstreamRes?.body?.cancel?.(); } catch {}
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) {
        const status = err.isTimeout ? 504 : (err.statusCode || 502);
        res.status(status).send(`Resource pack indirilemedi: ${err.message}`);
      } else {
        res.destroy();
      }
    }
  });

  // 2. Same-Origin Minecraft Web Client Reverse Proxy (/mc-play/*)
  app.get('/mc-play/service-worker.js', (req, res) => {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send('self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));');
  });

  app.use('/mc-play', async (req, res) => {
    if (req.originalUrl.split('?')[0] === '/mc-play') {
      const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
      return res.redirect(302, `/mc-play/${qs}`);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return res.status(405).send('Method Not Allowed');
    }

    let fetched = null;
    try {
      const subPath = req.url === '/' ? '/' : req.url;
      const target = `${MC_UPSTREAM}${subPath}`;
      const outHeaders = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': req.headers.accept || '*/*'
      };
      for (const h of ['if-none-match', 'if-modified-since', 'range']) {
        if (req.headers[h]) outHeaders[h] = req.headers[h];
      }

      fetched = await fetchWithTimeout(
        target,
        { method: req.method, headers: outHeaders, redirect: 'follow' },
        { res, timeoutMs: 20_000 }
      );
      const { upstreamRes, ac, detach } = fetched;

      res.status(upstreamRes.status);
      const contentType = upstreamRes.headers.get('content-type') || 'application/octet-stream';
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://*.github.io https://*.trycloudflare.com");

      for (const h of ['etag', 'last-modified', 'accept-ranges', 'content-range']) {
        const v = upstreamRes.headers.get(h);
        if (v) res.setHeader(h, v);
      }

      if (upstreamRes.status === 304) {
        try { await upstreamRes.body?.cancel?.(); } catch {}
        detach();
        return res.end();
      }

      if (contentType.includes('text/html')) {
        res.setHeader('Cache-Control', 'no-store');
        let html = await upstreamRes.text();
        detach();
        if (res.destroyed || res.writableEnded) return;
        if (/<head([^>]*)>/i.test(html)) {
          html = html.replace(/<head([^>]*)>/i, (_, attrs) => `<head${attrs}>\n${MC_FETCH_INTERCEPTOR}`);
        } else {
          html = `${MC_FETCH_INTERCEPTOR}\n${html}`;
        }
        return res.send(html);
      }

      const cc = upstreamRes.headers.get('cache-control');
      res.setHeader('Cache-Control', cc || 'public, max-age=3600');
      if (!upstreamRes.headers.has('content-encoding')) {
        const cl = upstreamRes.headers.get('content-length');
        if (cl) res.setHeader('Content-Length', cl);
      }

      await pipeUpstreamBody(upstreamRes, res, { ac, detach, headOnly: req.method === 'HEAD' });
    } catch (err) {
      fetched?.detach?.();
      try { await fetched?.upstreamRes?.body?.cancel?.(); } catch {}
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) {
        const status = err.isTimeout ? 504 : 502;
        res.status(status).send(`Minecraft istemcisi yüklenemedi: ${err.message}`);
      } else {
        res.destroy();
      }
    }
  });

  // 3. WebSocket-to-TCP Köprüsü (/api/vm/net/*)
  const router = express.Router();

  // CORS desteği (mcraft.fun, github.io ve proxy originlerinden erişim için)
  router.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  router.use(express.json({ limit: '16kb' }));
  router.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    res.status(err.status || 400).json({ code: err.status || 400, error: 'Geçersiz istek gövdesi.' });
  });

  router.get('/connect', (req, res) => {
    res.json({
      version: '0.0.4',
      capabilities: {
        ping: true
      }
    });
  });

  router.post('/connect', async (req, res) => {
    const rawHost = stripBrackets(req.body?.host);
    const rawPort = Number(req.body?.port ?? 25565);

    if (!rawHost || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
      return res.status(400).json({ code: 400, error: 'Geçersiz sunucu adresi veya port.' });
    }

    if (mcSockets.size + activeBridges.size >= MAX_ACTIVE_CONNS) {
      return res.status(429).json({ code: 429, error: 'Çok fazla aktif Minecraft bağlantısı.' });
    }

    let targetHost = rawHost;
    let targetPort = rawPort;

    try {
      // Eğer varsayılan port (25565) ise Minecraft SRV kaydını kontrol et (Aternos vb. için)
      if (targetPort === 25565 && net.isIP(targetHost) === 0 && !/^localhost\.?$|\.(?:localhost|local|internal)\.?$/i.test(targetHost)) {
        try {
          const srvRecords = await resolveSrvWithTimeout(`_minecraft._tcp.${targetHost}`, 3000);
          if (Array.isArray(srvRecords) && srvRecords.length > 0) {
            srvRecords.sort((a, b) => (a.priority - b.priority) || (b.weight - a.weight));
            const best = srvRecords[0];
            const srvHost = stripBrackets(best?.name).replace(/\.$/, '');
            const srvPort = Number(best?.port);
            if (srvHost && Number.isInteger(srvPort) && srvPort >= 1 && srvPort <= 65535) {
              targetHost = srvHost;
              targetPort = srvPort;
            }
          }
        } catch {
          // SRV kaydı yoksa normal host ile devam et
        }
      }

      // SSRF koruması: Yalnızca genel internetteki sunuculara izin ver
      const resolvedIp = await validatePublicHost(targetHost, safeResolve);
      if (res.destroyed || res.writableEnded) return;

      const socket = net.connect({
        host: resolvedIp,
        port: targetPort
      });
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 15_000);
      socket.setTimeout(10_000);

      let responded = false;
      const onClientAbort = () => {
        if (!responded) {
          responded = true;
          if (!socket.destroyed) socket.destroy();
        }
      };
      res.once('close', onClientAbort);

      socket.on('timeout', () => {
        if (!responded) {
          responded = true;
          res.off('close', onClientAbort);
          if (!res.headersSent && !res.destroyed) {
            res.status(504).json({
              code: 504,
              error: `Sunucu zaman aşımına uğradı (${rawHost}:${rawPort}).`
            });
          }
          socket.destroy();
        }
      });

      socket.on('error', err => {
        if (!responded) {
          responded = true;
          res.off('close', onClientAbort);
          if (!res.headersSent && !res.destroyed) {
            res.status(502).json({
              code: 502,
              error: `Minecraft sunucusuna bağlanılamadı: ${err.message}`
            });
          }
        }
        if (!socket.destroyed) socket.destroy();
      });

      socket.on('connect', () => {
        res.off('close', onClientAbort);
        if (responded || res.headersSent || res.destroyed) {
          if (!socket.destroyed) socket.destroy();
          return;
        }
        responded = true;

        if (mcSockets.size + activeBridges.size >= MAX_ACTIVE_CONNS) {
          socket.destroy();
          return res.status(429).json({ code: 429, error: 'Çok fazla aktif Minecraft bağlantısı.' });
        }

        const token = randomBytes(24).toString('hex');
        socket.setTimeout(0);
        socket.pause();

        const connectTimer = setTimeout(() => {
          const pending = mcSockets.get(token);
          if (pending) {
            mcSockets.delete(token);
            if (!pending.socket.destroyed) pending.socket.destroy();
          }
        }, 30_000);
        connectTimer.unref();

        socket.once('close', () => {
          const pending = mcSockets.get(token);
          if (pending) {
            clearTimeout(pending.connectTimer);
            mcSockets.delete(token);
          }
        });

        mcSockets.set(token, { socket, connectTimer });

        res.json({
          token,
          remote: socket.address()
        });
      });
    } catch (err) {
      if (!res.headersSent && !res.destroyed) {
        const status = err.statusCode || 403;
        res.status(status).json({ code: status, error: err.message || 'Bağlantı reddedildi.' });
      }
    }
  });

  app.use('/api/vm/net', router);

  function handleMinecraftUpgrade(req, socket, head) {
    let pathname, searchParams;
    try {
      const parsed = new URL(req.url, 'http://localhost');
      pathname = parsed.pathname;
      searchParams = parsed.searchParams;
    } catch {
      return false;
    }

    if (pathname === '/api/vm/net/ping') {
      socket.on('error', () => { if (!socket.destroyed) socket.destroy(); });
      mcWss.handleUpgrade(req, socket, head, ws => {
        ws.on('error', () => {});
        ws._socket?.setNoDelay?.(true);
        ws.on('message', data => {
          const text = data.toString();
          if (text.startsWith('ping:')) {
            const id = text.slice(5);
            safeWsSend(ws, `pong:${id}:1`);
          }
        });
      });
      return true;
    }

    if (pathname === '/api/vm/net/socket') {
      socket.on('error', () => { if (!socket.destroyed) socket.destroy(); });
      const token = searchParams.get('token');
      const entry = token ? mcSockets.get(token) : null;
      if (!entry || entry.socket.destroyed) {
        if (entry) {
          clearTimeout(entry.connectTimer);
          mcSockets.delete(token);
        }
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return true;
      }

      clearTimeout(entry.connectTimer);
      mcSockets.delete(token);
      const tcpSocket = entry.socket;

      const onPreUpgradeClose = () => {
        if (!tcpSocket.destroyed) tcpSocket.destroy();
      };
      socket.once('close', onPreUpgradeClose);

      mcWss.handleUpgrade(req, socket, head, ws => {
        socket.off('close', onPreUpgradeClose);

        if (tcpSocket.destroyed) {
          try { ws.close(); } catch { try { ws.terminate(); } catch {} }
          return;
        }

        ws._socket?.setNoDelay?.(true);
        ws._socket?.setKeepAlive?.(true, 15_000);
        tcpSocket.setTimeout(0);
        tcpSocket.setKeepAlive(true, 15_000);

        let cleaned = false;
        let tcpPaused = false;
        let wsPaused = false;
        let isAlive = true;

        const wsBuffered = () => (ws.bufferedAmount || 0) + (ws._socket?.writableLength || 0);
        const maybeResumeTcp = () => {
          if (tcpPaused && !tcpSocket.destroyed && wsBuffered() <= WS_TCP_LOW_WATER) {
            tcpPaused = false;
            tcpSocket.resume();
          }
        };

        const cleanup = (force = false) => {
          if (cleaned) return;
          cleaned = true;
          activeBridges.delete(cleanup);
          clearInterval(heartbeat);
          if (!tcpSocket.destroyed) tcpSocket.destroy();
          if (force) {
            try { ws.terminate(); } catch {}
          } else if (ws.readyState === 0 || ws.readyState === 1) {
            try { ws.close(); } catch { try { ws.terminate(); } catch {} }
            const closeTimer = setTimeout(() => {
              if (ws.readyState !== 3) try { ws.terminate(); } catch {}
            }, 3000);
            closeTimer.unref?.();
            ws.once('close', () => clearTimeout(closeTimer));
          }
        };

        activeBridges.add(cleanup);

        const heartbeat = setInterval(() => {
          if (ws.readyState !== 1) return cleanup(true);
          if (!isAlive) return cleanup(true);
          isAlive = false;
          try { ws.ping(); } catch { cleanup(true); }
        }, 30_000);
        heartbeat.unref?.();

        ws.on('pong', () => { isAlive = true; });
        ws._socket?.on('drain', maybeResumeTcp);

        ws.on('message', (data, isBinary) => {
          if (!isBinary && data.toString().startsWith('ping:')) {
            safeWsSend(ws, `pong:${data.toString().slice(5)}`);
            return;
          }
          if (tcpSocket.destroyed || !tcpSocket.writable) return cleanup();
          try {
            const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
            const canWrite = tcpSocket.write(payload);
            if (!canWrite && !wsPaused && ws.readyState === 1) {
              wsPaused = true;
              ws.pause();
            }
          } catch {
            cleanup(true);
          }
        });

        tcpSocket.on('drain', () => {
          if (wsPaused && ws.readyState === 1) {
            wsPaused = false;
            ws.resume();
          }
        });

        tcpSocket.on('data', chunk => {
          if (ws.readyState !== 1) return;
          try {
            ws.send(chunk, { binary: true }, () => maybeResumeTcp());
            if (wsBuffered() >= WS_TCP_HIGH_WATER && !tcpPaused && !tcpSocket.destroyed) {
              tcpPaused = true;
              tcpSocket.pause();
            }
          } catch {
            cleanup(true);
          }
        });

        ws.on('close', () => cleanup(false));
        ws.on('error', () => cleanup(true));
        tcpSocket.on('end', () => cleanup(false));
        tcpSocket.on('close', () => cleanup(false));
        tcpSocket.on('error', () => cleanup(true));

        tcpSocket.resume();
      });
      return true;
    }

    return false;
  }

  handleMinecraftUpgrade.closeAll = () => {
    for (const [token, entry] of mcSockets) {
      clearTimeout(entry.connectTimer);
      if (!entry.socket.destroyed) entry.socket.destroy();
      mcSockets.delete(token);
    }
    for (const cleanup of [...activeBridges]) {
      cleanup(true);
    }
    for (const client of mcWss.clients) {
      try { client.terminate(); } catch {}
    }
    try { mcWss.close(); } catch {}
  };

  return handleMinecraftUpgrade;
}
