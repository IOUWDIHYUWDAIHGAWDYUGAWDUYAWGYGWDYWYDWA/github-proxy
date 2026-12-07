import http from 'node:http';
import fs from 'node:fs/promises';
import readline from 'node:readline';
import { execSync } from 'node:child_process';
import WebSocket from 'ws';

// wisp-client.mjs yüklenmeden ÖNCE globalThis.WebSocket'i optimize edilmiş AuthWebSocket ile değiştiriyoruz
let currentWsOptions = {};
globalThis.WebSocket = class AuthWebSocket extends WebSocket {
  constructor(url, protocols) {
    super(url, protocols ? (Array.isArray(protocols) ? protocols : [protocols]) : [], currentWsOptions);
  }
};

const { client: wispClient } = await import(new URL('../node_modules/@mercuryworkshop/wisp-js/dist/wisp-client.mjs', import.meta.url).href);

const STATUS_URL = 'https://iouwdihyuwdaihgawdyugawduyawgygwdywydwa.github.io/github-proxy/status.json';
const RAW_README_URL = 'https://raw.githubusercontent.com/IOUWDIHYUWDAIHGAWDYUGAWDUYAWGYGWDYWYDWA/github-proxy/main/README.md';
const CACHE_FILE = new URL('./last-tunnel.txt', import.meta.url);

const PROXY_USER = process.env.PROXY_USER || 'proxy';
const PROXY_PASS = process.env.PROXY_PASSWORD || '@hmet355';
const LOCAL_PORT = Number(process.env.VPN_PORT || 10808);
const AUTO_SYS_PROXY = process.env.NO_SYS_PROXY !== '1';
const POOL_SIZE = Number(process.env.WISP_POOL_SIZE || 4); // Paralel çoklu Wisp tünel havuzu (Head-of-line blocking önler)

let totalBytesDown = 0;
let totalBytesUp = 0;
let activeStreams = 0;
let totalConnections = 0;
let lastTarget = '';
let statsDirty = false;

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function renderStats(force = false) {
  if (!force && !statsDirty && activeStreams === 0) return;
  statsDirty = false;
  const time = new Date().toLocaleTimeString('tr-TR');
  const suffix = lastTarget ? ` | Son: ${lastTarget}` : '';
  process.stdout.write(`\r📊 [${time}] Aktif: ${activeStreams} | Toplam: ${totalConnections} | 📥 İndirilen: ${formatBytes(totalBytesDown)} | 📤 Gönderilen: ${formatBytes(totalBytesUp)}${suffix}        `);
}

function setWindowsProxy(enable) {
  if (!AUTO_SYS_PROXY) return;
  try {
    const regPath = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
    if (enable) {
      execSync(`reg add "${regPath}" /v ProxyEnable /t REG_DWORD /d 1 /f`, { stdio: 'ignore' });
      execSync(`reg add "${regPath}" /v ProxyServer /t REG_SZ /d 127.0.0.1:${LOCAL_PORT} /f`, { stdio: 'ignore' });
      execSync(`reg add "${regPath}" /v ProxyOverride /t REG_SZ /d "localhost;127.*;10.*;192.168.*;*.local;<local>" /f`, { stdio: 'ignore' });
    } else {
      execSync(`reg add "${regPath}" /v ProxyEnable /t REG_DWORD /d 0 /f`, { stdio: 'ignore' });
    }
  } catch (err) {
    console.error('Sistem proxy ayarı güncellenemedi:', err.message);
  }
}

function askQuestion(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => {
    rl.question(prompt, answer => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function normalizeUrl(input) {
  if (!input) return null;
  let val = input.trim();
  if (!val) return null;
  if (!/^https?:\/\//i.test(val)) val = `https://${val}`;
  const u = new URL(val);
  return u.origin;
}

async function fetchWithTimeout(url, timeoutMs = 4500) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { cache: 'no-store', signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function discoverTunnelAuto() {
  // 1. Hızlı paralel arama: hem GitHub Pages status.json hem raw.githubusercontent.com README.md
  const tryStatusJson = async () => {
    const res = await fetchWithTimeout(`${STATUS_URL}?t=${Date.now()}`);
    if (!res.ok) throw new Error('status.json err');
    const data = await res.json();
    if (data?.active && data?.url) return data.url;
    throw new Error('inactive');
  };

  const tryRawReadme = async () => {
    const res = await fetchWithTimeout(`${RAW_README_URL}?t=${Date.now()}`);
    if (!res.ok) throw new Error('readme err');
    const text = await res.text();
    const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match) return match[0];
    throw new Error('no url in readme');
  };

  try {
    return await Promise.any([tryStatusJson(), tryRawReadme()]);
  } catch {
    return null;
  }
}

async function verifyAndLogin(baseUrl) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 7000);
  try {
    const res = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Origin': baseUrl },
      body: JSON.stringify({ username: PROXY_USER, password: PROXY_PASS }),
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error(`Giriş başarısız (${res.status})`);
    const setCookie = res.headers.get('set-cookie');
    if (!setCookie) throw new Error('Oturum çerezi alınamadı.');
    return setCookie.split(';')[0];
  } finally {
    clearTimeout(t);
  }
}

async function resolveTunnelUrl() {
  // Komut satırından veya ortam değişkeninden verilmişse direkt onu kullan
  const cliArg = process.argv[2] || process.env.TUNNEL_URL;
  if (cliArg) {
    return normalizeUrl(cliArg);
  }

  let cached = '';
  try { cached = (await fs.readFile(CACHE_FILE, 'utf8')).trim(); } catch {}

  if (process.env.NO_PROMPT === '1') {
    const found = await discoverTunnelAuto();
    return found || cached;
  }

  console.log('🔍 Aktif GitHub tüneli otomatik aranıyor...');
  const autoUrl = await discoverTunnelAuto();

  if (autoUrl) {
    console.log(`✅ Otomatik bulundu   : ${autoUrl}`);
    const custom = await askQuestion('👉 Enter ile devam et (veya farklı bir proxy URL yaz): ');
    return custom ? normalizeUrl(custom) : autoUrl;
  }

  console.log('⚠️  GitHub Pages / Raw engelli olabilir (okul/kurum ağı).');
  if (cached) console.log(`💾 Son kullanılan adres: ${cached}`);
  while (true) {
    const promptMsg = cached
      ? `🔗 Proxy URL girin (örn: https://....trycloudflare.com) [Enter = Son adresi dene]: `
      : `🔗 Proxy URL girin (örn: https://....trycloudflare.com): `;
    const answer = await askQuestion(promptMsg);
    const chosen = answer || cached;
    try {
      const normalized = normalizeUrl(chosen);
      if (normalized) return normalized;
    } catch {
      console.log('❌ Geçersiz adres formatı, tekrar deneyin.');
    }
  }
}

class WispChannel {
  constructor(pool, id) {
    this.pool = pool;
    this.id = id;
    this.conn = null;
    this.connecting = null;
    this.keepAliveTimer = null;
  }

  async ensureConnected(forceRefresh = false) {
    if (!forceRefresh && this.conn && this.conn.connected && this.conn.ws?.readyState === 1) {
      return this.conn;
    }
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      if (forceRefresh) {
        await this.pool.refreshCredentials();
      }
      return await new Promise((resolve, reject) => {
        currentWsOptions = {
          perMessageDeflate: false, // Sıfır sıkıştırma gecikmesi
          handshakeTimeout: 8000,
          headers: {
            Origin: this.pool.baseUrl,
            Cookie: this.pool.cookie
          }
        };

        const conn = new wispClient.ClientConnection(this.pool.wispUrl, { wisp_version: 1 });
        // Alt sokette Nagle kapalı (TCP_NODELAY)
        conn.ws?.on?.('open', () => {
          conn.ws?._socket?.setNoDelay?.(true);
        });

        conn.onopen = () => {
          this.conn = conn;
          this.connecting = null;
          if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
          this.keepAliveTimer = setInterval(() => {
            if (conn.ws?.readyState === 1) {
              try { conn.ws.ping(); } catch {}
            }
          }, 20_000);
          this.keepAliveTimer.unref();
          resolve(conn);
        };
        conn.onclose = () => {
          if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
          if (this.conn === conn) this.conn = null;
          if (this.connecting) {
            this.connecting = null;
            reject(new Error('Wisp bağlantısı kapandı.'));
          }
        };
        conn.onerror = err => {
          this.connecting = null;
          reject(err instanceof Error ? err : new Error(err?.message || 'Wisp bağlantı hatası'));
        };
      });
    })();

    return this.connecting;
  }
}

class WispPool {
  constructor(baseUrl, cookie) {
    this.baseUrl = baseUrl;
    this.cookie = cookie;
    this.wispUrl = baseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') + '/wisp/';
    this.channels = Array.from({ length: POOL_SIZE }, (_, i) => new WispChannel(this, i));
    this.cursor = 0;
    this.refreshPromise = null;
  }

  async warmup() {
    // İlk kanalı bekle, diğer kanalları arka planda ısıt
    await this.channels[0].ensureConnected(false);
    for (let i = 1; i < this.channels.length; i++) {
      this.channels[i].ensureConnected(false).catch(() => {});
    }
  }

  async refreshCredentials() {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = (async () => {
      const auto = await discoverTunnelAuto();
      if (auto) {
        this.baseUrl = auto;
        await fs.writeFile(CACHE_FILE, auto).catch(() => {});
      }
      this.cookie = await verifyAndLogin(this.baseUrl);
      this.wispUrl = this.baseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') + '/wisp/';
    })();
    try { await this.refreshPromise; } finally { this.refreshPromise = null; }
  }

  async openTcpStream(host, port) {
    const ch = this.channels[this.cursor++ % this.channels.length];
    try {
      const conn = await ch.ensureConnected(false);
      return conn.create_stream(host, port, 'tcp');
    } catch {
      const conn = await ch.ensureConnected(true);
      return conn.create_stream(host, port, 'tcp');
    }
  }
}

function pipeStreamToSocket(stream, socket, targetLabel) {
  socket.setNoDelay(true); // Anında TLS paketi teslimatı
  activeStreams++;
  lastTarget = targetLabel;
  statsDirty = true;

  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    activeStreams = Math.max(0, activeStreams - 1);
    statsDirty = true;
  };

  stream.onmessage = data => {
    totalBytesDown += data.byteLength || data.length || 0;
    statsDirty = true;
    if (!socket.destroyed) {
      socket.write(Buffer.from(data));
    }
  };
  stream.onclose = () => {
    finish();
    if (!socket.destroyed) socket.destroy();
  };
  socket.on('data', chunk => {
    totalBytesUp += chunk.length;
    statsDirty = true;
    try {
      stream.send(new Uint8Array(chunk));
    } catch {
      finish();
      if (!socket.destroyed) socket.destroy();
    }
  });
  socket.on('close', () => {
    finish();
    try { stream.close(0x02); } catch {}
  });
  socket.on('error', () => {
    finish();
    try { stream.close(0x02); } catch {}
  });
}

async function start() {
  console.log('==================================================================');
  console.log('🛡️  GITHUB VPN PROXY (TURBO ÇOKLU-HAT MODU) BAŞLATILIYOR...');
  console.log('==================================================================');

  let tunnelUrl = await resolveTunnelUrl();
  let cookie;

  while (true) {
    try {
      cookie = await verifyAndLogin(tunnelUrl);
      await fs.writeFile(CACHE_FILE, tunnelUrl).catch(() => {});
      break;
    } catch (err) {
      console.log(`❌ Bağlanılamadı (${tunnelUrl}): ${err.message}`);
      if (process.env.NO_PROMPT === '1') throw err;
      const retryUrl = await askQuestion('🔗 Yeni Proxy URL girin (örn: https://....trycloudflare.com): ');
      tunnelUrl = normalizeUrl(retryUrl);
    }
  }

  console.log('🌐 Aktif Proxy Adresi  :', tunnelUrl);
  console.log('🔑 Oturum Doğrulandı   : proxy');

  const pool = new WispPool(tunnelUrl, cookie);
  await pool.warmup();
  console.log(`⚡ ${POOL_SIZE}x Paralel Wisp Hat : Hazır (TCP_NODELAY + KeepAlive)`);

  const server = http.createServer(async (req, res) => {
    try {
      const targetUrl = req.url.startsWith('http') ? req.url : `http://${req.headers.host}${req.url}`;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);
      totalBytesUp += body.length;

      const headers = { ...req.headers, 'x-target-url': targetUrl };
      delete headers.host;
      delete headers['proxy-connection'];

      const upstream = await fetch(`${pool.baseUrl}/api/fetch`, {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
        redirect: 'manual'
      });

      res.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));
      if (upstream.body) {
        for await (const chunk of upstream.body) {
          totalBytesDown += chunk.length;
          statsDirty = true;
          res.write(chunk);
        }
      }
      res.end();
    } catch (err) {
      res.writeHead(502);
      res.end('Proxy Error: ' + err.message);
    }
  });

  server.on('connect', async (req, clientSocket, head) => {
    const [host, portStr] = req.url.split(':');
    const port = Number(portStr) || 443;

    try {
      totalConnections++;
      const stream = await pool.openTcpStream(host, port);
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) {
        totalBytesUp += head.length;
        stream.send(new Uint8Array(head));
      }
      pipeStreamToSocket(stream, clientSocket, `${host}:${port}`);
    } catch {
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    }
  });

  let statsTimer = null;
  server.listen(LOCAL_PORT, '127.0.0.1', () => {
    setWindowsProxy(true);
    console.log(`✅ Sistem Proxy Aktif    : 127.0.0.1:${LOCAL_PORT}`);
    console.log('==================================================================');
    console.log('🚀 Bilgisayarınızdaki tüm trafik GitHub ağı üzerinden akıyor!');
    console.log('⏹️  Kapatmak için bu pencereyi kapatın (Ctrl+C).');
    console.log('==================================================================');
    renderStats(true);
    statsTimer = setInterval(() => renderStats(false), 300);
    statsTimer.unref();
  });

  const shutdown = () => {
    if (statsTimer) clearInterval(statsTimer);
    console.log('\n🛑 Sistem proxy kapatılıyor ve normal internete dönülüyor...');
    setWindowsProxy(false);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);
}

start().catch(err => {
  console.error('❌ Hata:', err.message);
  setWindowsProxy(false);
  process.exit(1);
});
