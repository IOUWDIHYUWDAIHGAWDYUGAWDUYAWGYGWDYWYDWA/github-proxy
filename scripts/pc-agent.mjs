import express from 'express';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, timingSafeEqual } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);

const digest = value => createHash('sha256').update(String(value || '')).digest();
const equal = (a, b) => timingSafeEqual(digest(a), digest(b));

async function getSunshineStatus() {
  const [svcRes, procRes] = await Promise.allSettled([
    execFileAsync('sc.exe', ['query', 'SunshineService'], { timeout: 3000, windowsHide: true }),
    execFileAsync('tasklist.exe', ['/FI', 'IMAGENAME eq sunshine.exe', '/NH'], { timeout: 3000, windowsHide: true })
  ]);

  const svcRunning = svcRes.status === 'fulfilled' && /STATE\s*:\s*4\b/i.test(svcRes.value.stdout || '');
  const procRunning = procRes.status === 'fulfilled' && /sunshine\.exe/i.test(procRes.value.stdout || '');

  if (svcRunning || procRunning) return 'Running';
  if (svcRes.status === 'rejected' && procRes.status === 'rejected') {
    const svcMissing = /1060|does not exist/i.test(svcRes.reason?.stdout || svcRes.reason?.message || '');
    if (!svcMissing) return 'Unknown';
  }
  return 'Stopped';
}

export function createPcAgentServer({ pcPassword = process.env.PC_PASSWORD || 'therealvynex@hmet355' } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '4kb' }));

  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-PC-Password');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  app.get('/healthz', (req, res) => {
    res.json({ status: 'ok', service: 'pc-agent' });
  });

  function requirePcAuth(req, res, next) {
    const headerPass = Array.isArray(req.headers['x-pc-password'])
      ? req.headers['x-pc-password'][0]
      : req.headers['x-pc-password'];
    const pass = headerPass || req.body?.password;
    if (!pass || !equal(pass, pcPassword)) {
      return res.status(401).json({ error: 'Bilgisayar kontrol şifresi hatalı.' });
    }
    next();
  }

  app.post('/pc/status', requirePcAuth, async (req, res) => {
    try {
      const sunshineStatus = await getSunshineStatus();
      res.json({
        ok: true,
        hostname: 'vynex',
        tailscaleIp: '100.66.11.80',
        tailscaleDomain: 'vynex.tailda5ac2.ts.net',
        sunshineStatus,
        sunshineWebUi: 'https://100.66.11.80:47990'
      });
    } catch (err) {
      res.status(500).json({ error: `Durum alınamadı: ${err.message}` });
    }
  });

  app.post('/pc/start-sunshine', requirePcAuth, async (req, res) => {
    try {
      if ((await getSunshineStatus()) === 'Running') {
        return res.json({ ok: true, message: 'Sunshine zaten çalışıyor.' });
      }
      try {
        await execFileAsync('sc.exe', ['start', 'SunshineService'], { timeout: 8000, windowsHide: true });
        return res.json({ ok: true, message: 'Sunshine servisi başlatıldı.' });
      } catch (svcErr) {
        if (/1056|already running/i.test(svcErr.stdout || svcErr.stderr || svcErr.message || '')) {
          return res.json({ ok: true, message: 'Sunshine servisi zaten çalışıyor.' });
        }
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-Command', "Start-Process -FilePath 'C:\\Program Files\\Sunshine\\sunshine.exe' -WindowStyle Hidden"],
          { timeout: 8000, windowsHide: true }
        );
        return res.json({ ok: true, message: 'Sunshine uygulaması başlatıldı.' });
      }
    } catch (err) {
      res.status(500).json({ error: `Sunshine başlatılamadı: ${err.message}` });
    }
  });

  app.post('/pc/shutdown', requirePcAuth, (req, res) => {
    res.json({ ok: true, message: 'Bilgisayar 5 saniye içinde kapatılıyor...' });
    const timer = setTimeout(() => {
      execFile(
        'shutdown.exe',
        ['/s', '/t', '5', '/c', 'GitHub Proxy üzerinden uzaktan kapatma'],
        { timeout: 5000, windowsHide: true },
        err => {
          if (err) console.error('Kapatma komutu hatası:', err.message);
        }
      );
    }, 300);
    timer.unref?.();
  });

  app.use((req, res) => res.status(404).json({ error: 'Bulunamadı.' }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    res.status(err.status || 400).json({
      error: err.type === 'entity.parse.failed' ? 'Geçersiz JSON isteği.' : 'İstek işlenemedi.'
    });
  });

  const server = createServer(app);
  const sockets = new Set();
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

  server.keepAliveTimeout = 75_000;
  server.headersTimeout = 76_000;
  server.requestTimeout = 30_000;

  let shutdownPromise = null;
  server.shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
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
    console.error('PC Ajanı beklenmeyen hata:', err?.stack || err);
  });
  process.on('unhandledRejection', err => {
    console.error('PC Ajanı Promise hatası:', err?.stack || err);
  });

  const PORT = Number(process.env.PC_AGENT_PORT || 10000);
  const server = createPcAgentServer();
  server.on('error', err => {
    console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} kullanımda.` : `PC Ajanı başlatılamadı: ${err.message}`);
    process.exitCode = 1;
  });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`PC Kontrol Ajanı hazır: http://127.0.0.1:${PORT} (Tailscale: https://vynex.tailda5ac2.ts.net:${PORT})`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, async () => {
      await server.shutdown();
      process.exit(0);
    });
  }
}
