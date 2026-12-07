import express from 'express';
import { createServer } from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { scramjetPath } from '@mercuryworkshop/scramjet/path';
import { baremuxPath } from '@mercuryworkshop/bare-mux/node';
import { epoxyPath } from '@mercuryworkshop/epoxy-transport';
import { server as wisp, logging } from '@mercuryworkshop/wisp-js/server';
import {
  configureNetwork,
  createSafeResolver,
  createWispUpgradeHandler,
  validatePublicHost,
  fetchWithTimeout,
  pipeUpstreamBody
} from './src/network.mjs';
import { attachMinecraftProxy } from './src/mc-proxy.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const digest = value => createHash('sha256').update(String(value || '')).digest();
const equal = (a, b) => timingSafeEqual(digest(a), digest(b));
const cookieName = 'gp_session';

const HOP_BY_HOP_REQ = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length'
]);

const HOP_BY_HOP_RES = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'x-frame-options',
  'set-cookie'
]);

const DEFAULT_CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_TIMEOUT_MS = 2_147_483_647;

export function createProxyServer({ password = process.env.PROXY_PASSWORD || '@hmet355', username = process.env.PROXY_USER || 'proxy', publicOrigin = process.env.PUBLIC_ORIGIN, sessionMs = 8 * 60 * 60 * 1000, network = {} } = {}) {
  if (!password || password.length < 6) throw new Error('PROXY_PASSWORD en az 6 karakter olmalı.');
  if (publicOrigin && !/^https:\/\//.test(publicOrigin)) throw new Error('PUBLIC_ORIGIN https:// ile başlamalı.');

  const sharedResolver = network.resolver || createSafeResolver();
  configureNetwork({ ...network, resolver: sharedResolver });
  logging.set_level(logging.NONE);

  const sessions = new Map();
  const attempts = new Map();
  const sockets = new Set();
  const app = express();
  app.disable('x-powered-by');
  const server = createServer(app);
  const publicOriginNormalized = publicOrigin ? new URL(publicOrigin).origin : null;
  const originFor = req => publicOriginNormalized || (req.headers.host ? `http://${req.headers.host}` : '');
  const tokenFor = req => (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  const sessionFor = req => {
    const token = tokenFor(req);
    const session = sessions.get(token);
    if (session && session.expires > Date.now()) return session;
    if (session) { for (const socket of session.sockets) socket.destroy(); sessions.delete(token); }
    return null;
  };

  // GitHub Pages ve cross-origin iframe embedding desteği için cookie yapılandırması
  const cookie = (value, maxAge) => `${cookieName}=${value}; Path=/; HttpOnly; ${publicOrigin ? 'SameSite=None; Secure; Partitioned;' : 'SameSite=Strict;'} Max-Age=${maxAge}`;

  app.use((req, res, next) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // GitHub Pages üzerinden doğrudan gömülü erişime izin ver
    res.setHeader('Content-Security-Policy', "frame-ancestors 'self' https://*.github.io https://*.trycloudflare.com");
    if (!req.path.startsWith('/scramjet') && !req.path.startsWith('/baremux') && !req.path.startsWith('/epoxy') && !req.path.match(/\.(?:js|mjs|wasm|css|svg|png|ico|woff2?)$/)) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });

  app.get('/healthz', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.json({ status: 'ok', mode: publicOrigin?.includes('.ts.net') ? 'tailscale' : 'tunnel' });
  });

  // Doğrudan API tünelleme köprüsü (/api/fetch)
  app.use('/api/fetch', express.raw({ type: '*/*', limit: '50mb' }));
  app.all('/api/fetch', async (req, res) => {
    const rawTarget = Array.isArray(req.headers['x-target-url']) ? req.headers['x-target-url'][0] : req.headers['x-target-url'];
    const targetUrl = String(rawTarget || '').trim();
    let parsedUrl;
    try {
      parsedUrl = new URL(targetUrl);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return res.status(400).send('Hedef URL (x-target-url header) gecersiz veya eksik.');
      }
    } catch {
      return res.status(400).send('Hedef URL (x-target-url header) gecersiz veya eksik.');
    }

    let fetched = null;
    try {
      await validatePublicHost(parsedUrl.hostname, sharedResolver, {
        allowLoopback: Boolean(wisp.options.allow_loopback_ips)
      });
      if (res.destroyed || res.writableEnded) return;

      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (!lower.startsWith('x-target') && !HOP_BY_HOP_REQ.has(lower) && v !== undefined) {
          headers[lower] = Array.isArray(v) ? v.join(', ') : String(v);
        }
      }

      // Orijinal Chrome kimliği sağla
      if (!headers['user-agent'] || /node|undici/i.test(headers['user-agent'])) {
        headers['user-agent'] = DEFAULT_CHROME_UA;
      }
      headers['sec-ch-ua'] ||= '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"';
      headers['sec-ch-ua-mobile'] ||= '?0';
      headers['sec-ch-ua-platform'] ||= '"Windows"';
      headers['accept-language'] ||= 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7';
      headers['accept'] ||= 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7';

      const fetchOptions = {
        method: req.method,
        headers,
        redirect: 'manual'
      };

      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && Buffer.isBuffer(req.body) && req.body.length > 0) {
        fetchOptions.body = req.body;
      }

      fetched = await fetchWithTimeout(parsedUrl.href, fetchOptions, { res, timeoutMs: 25_000 });
      const { upstreamRes, ac, detach } = fetched;

      res.status(upstreamRes.status);
      const hasEncoding = upstreamRes.headers.has('content-encoding');

      upstreamRes.headers.forEach((val, key) => {
        const lowerKey = key.toLowerCase();
        if (HOP_BY_HOP_RES.has(lowerKey)) return;
        if (lowerKey === 'content-length' && hasEncoding) return;
        if (lowerKey === 'content-security-policy') {
          const cleaned = val.replace(/frame-ancestors[^;]+;?/gi, '').trim();
          if (cleaned) res.setHeader(key, cleaned);
        } else {
          res.setHeader(key, val);
        }
      });

      const setCookies = typeof upstreamRes.headers.getSetCookie === 'function'
        ? upstreamRes.headers.getSetCookie()
        : (upstreamRes.headers.has('set-cookie') ? [upstreamRes.headers.get('set-cookie')] : []);
      if (setCookies.length > 0) {
        res.setHeader('set-cookie', setCookies);
      }

      await pipeUpstreamBody(upstreamRes, res, { ac, detach, headOnly: req.method === 'HEAD' });
    } catch (err) {
      fetched?.detach?.();
      try { await fetched?.upstreamRes?.body?.cancel?.(); } catch {}
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) {
        const status = err.isTimeout ? 504 : (err.statusCode || 502);
        res.status(status).send(`Upstream Fetch Hatasi: ${err.message}`);
      } else {
        res.destroy();
      }
    }
  });

  // Minecraft WebSocket-to-TCP Ağ Köprüsü (/api/vm/net) - GitHub Actions IP üzerinden sunucu erişimi
  const handleMinecraftUpgrade = attachMinecraftProxy(app, sharedResolver);
  const handleWispUpgrade = createWispUpgradeHandler();

  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && req.headers.origin !== originFor(req)) return res.status(403).json({ error: 'İstek kaynağı kabul edilmedi.' });
    next();
  });
  app.use('/api', express.json({ limit: '4kb' }));

  // Ev Bilgisayarı (Tailscale PC Agent) köprüsü — Sunshine & Uzaktan Kapatma
  const PC_AGENT_URL = (process.env.PC_AGENT_URL || 'https://vynex.tailda5ac2.ts.net:10000').replace(/\/+$/, '');
  app.post('/api/pc/:action', async (req, res) => {
    if (!sessionFor(req)) return res.status(401).json({ error: 'Önce proxy oturumuna giriş yapmalısın.' });
    const action = req.params.action;
    if (!['status', 'start-sunshine', 'shutdown'].includes(action)) {
      return res.status(400).json({ error: 'Geçersiz işlem.' });
    }
    const pcPassword = String(req.body?.password || '');
    if (!pcPassword) {
      return res.status(400).json({ error: 'Bilgisayar kontrol şifresi gerekli.' });
    }

    const timeoutMs = action === 'start-sunshine' ? 12_000 : 8_000;
    let fetched = null;
    try {
      fetched = await fetchWithTimeout(
        `${PC_AGENT_URL}/pc/${action}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-PC-Password': pcPassword
          },
          body: JSON.stringify({ password: pcPassword })
        },
        { res, timeoutMs }
      );
      const { upstreamRes, detach } = fetched;
      const contentType = upstreamRes.headers.get('content-type') || '';

      let data;
      if (contentType.includes('application/json')) {
        data = await upstreamRes.json().catch(() => ({ error: 'PC ajanından geçersiz JSON yanıtı alındı.' }));
      } else {
        await upstreamRes.text().catch(() => '');
        if (upstreamRes.status >= 502 && upstreamRes.status <= 504) {
          data = { error: 'Ev bilgisayarı çevrimdışı veya PC kontrol ajanı çalışmıyor.' };
        } else {
          data = { error: `PC ajanı beklenmeyen yanıt döndürdü (HTTP ${upstreamRes.status}).` };
        }
      }
      detach();
      if (res.destroyed || res.writableEnded) return;
      res.status(upstreamRes.status).json(data);
    } catch (err) {
      fetched?.detach?.();
      try { await fetched?.upstreamRes?.body?.cancel?.(); } catch {}
      if (res.destroyed || res.writableEnded) return;

      const code = err.cause?.code || err.code;
      if (err.isTimeout || err.name === 'AbortError' || code === 'ETIMEDOUT') {
        return res.status(504).json({ error: 'Ev bilgisayarı zaman aşımına uğradı (kapalı, uykuda veya Tailscale bağlı değil).' });
      }
      if (code === 'ECONNREFUSED') {
        return res.status(502).json({ error: 'Ev bilgisayarına ulaşıldı ancak PC kontrol ajanı (port 10000) çalışmıyor.' });
      }
      if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
        return res.status(502).json({ error: 'Ev bilgisayarı Tailscale adresi çözümlenemedi.' });
      }
      res.status(502).json({ error: `Ev bilgisayarına ulaşılamadı: ${err.cause?.message || err.message}` });
    }
  });

  app.get('/api/session', (req, res) => {
    const session = sessionFor(req);
    res.json({ authenticated: Boolean(session), expires: session?.expires || null });
  });

  app.post('/api/login', (req, res) => {
    const ip = req.socket.remoteAddress;
    const now = Date.now();
    for (const [key, entry] of attempts) if (entry.until <= now) attempts.delete(key);
    const entry = attempts.get(ip) || { count: 0, until: now + 60_000 };
    if (entry.count >= 10 || attempts.size >= 10_000) return res.status(429).json({ error: 'Çok fazla deneme. Bir dakika sonra tekrar dene.' });
    entry.count++;
    attempts.set(ip, entry);
    if (!equal(req.body?.username, username) || !equal(req.body?.password, password)) return res.status(401).json({ error: 'Kullanıcı adı veya şifre hatalı.' });
    const oldToken = tokenFor(req);
    const old = sessions.get(oldToken);
    if (old) { for (const socket of old.sockets) socket.destroy(); sessions.delete(oldToken); }
    for (const [key, session] of sessions) if (session.expires <= now) { for (const socket of session.sockets) socket.destroy(); sessions.delete(key); }
    if (sessions.size >= 100) return res.status(429).json({ error: 'Oturum sınırına ulaşıldı.' });
    const token = randomBytes(32).toString('hex');
    sessions.set(token, { expires: now + sessionMs, sockets: new Set() });
    res.setHeader('Set-Cookie', cookie(token, Math.floor(sessionMs / 1000)));
    res.json({ authenticated: true });
  });

  app.post('/api/logout', (req, res) => {
    const session = sessionFor(req);
    if (session) for (const socket of session.sockets) socket.destroy();
    sessions.delete(tokenFor(req));
    res.setHeader('Set-Cookie', cookie('', 0));
    res.json({ authenticated: false });
  });

  const staticCache = {
    dotfiles: 'deny',
    index: false,
    maxAge: '1d',
    setHeaders: res => res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800')
  };
  app.use('/scramjet', express.static(scramjetPath, staticCache));
  app.use('/baremux', express.static(baremuxPath, staticCache));
  app.use('/epoxy', express.static(epoxyPath, staticCache));
  app.use(express.static(join(root, 'public'), {
    dotfiles: 'deny',
    maxAge: '1h',
    setHeaders: (res, path) => {
      if (path.endsWith('.html') || /[\\/](?:sw\.js|proxy-storage\.js|app\.mjs)$/.test(path)) res.setHeader('Cache-Control', 'no-cache');
      else res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
    }
  }));

  app.use((req, res) => res.status(404).send('Sayfa bulunamadı.'));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    res.status(err.status || 500).json({ error: err.type === 'entity.parse.failed' ? 'Geçersiz JSON isteği.' : 'İstek işlenemedi.' });
  });

  server.on('clientError', (err, socket) => {
    if (err?.code !== 'ECONNRESET' && socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    }
    if (!socket.destroyed) socket.destroy();
  });

  server.on('connection', socket => {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15_000);
    socket.on('error', () => { if (!socket.destroyed) socket.destroy(); });
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => { if (!socket.destroyed) socket.destroy(); });
    if (handleMinecraftUpgrade(req, socket, head)) return;
    const reject = code => socket.end(`HTTP/1.1 ${code}\r\nConnection: close\r\n\r\n`);
    if (req.url !== '/wisp/') return reject('404 Not Found');
    if (req.headers.origin !== originFor(req)) return reject('403 Forbidden');
    const session = sessionFor(req);
    if (!session) return reject('401 Unauthorized');
    if (session.sockets.size >= 16) return reject('429 Too Many Requests');
    session.sockets.add(socket);
    const delayMs = Math.max(1, Math.min(session.expires - Date.now(), MAX_TIMEOUT_MS));
    const timer = setTimeout(() => { if (!socket.destroyed) socket.destroy(); }, delayMs);
    timer.unref();
    socket.on('close', () => { clearTimeout(timer); session.sockets.delete(socket); });
    handleWispUpgrade(req, socket, head);
  });

  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 76_000;
  server.requestTimeout = 120_000;
  server.maxRequestsPerSocket = 0;

  let shutdownPromise = null;
  server.shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      handleWispUpgrade.closeAll();
      handleMinecraftUpgrade.closeAll();
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    })();
    return shutdownPromise;
  };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.on('uncaughtException', err => {
    console.error('Yakalanmayan sunucu hatası:', err?.stack || err);
  });
  process.on('unhandledRejection', err => {
    console.error('Yakalanmayan Promise hatası:', err?.stack || err);
  });
  try {
    const port = Number(process.env.PORT || 8787);
    const host = process.env.HOST || '127.0.0.1';
    const server = createProxyServer();
    server.on('error', err => { console.error(err.code === 'EADDRINUSE' ? `Port ${port} kullanımda. .env içindeki PORT değerini değiştir.` : `Sunucu başlatılamadı: ${err.message}`); process.exitCode = 1; });
    server.listen(port, host, () => console.log(`github proxy hazır: ${process.env.PUBLIC_ORIGIN || `http://${host}:${port}`}`));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { await server.shutdown(); process.exit(0); });
  } catch (err) { console.error(err.message); process.exitCode = 1; }
}
