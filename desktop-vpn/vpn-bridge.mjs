import http from 'node:http';
import { execSync } from 'node:child_process';
import WebSocket from 'ws';

// wisp-client.mjs yüklenmeden ÖNCE globalThis.WebSocket'i Origin/Cookie destekli ws ile değiştiriyoruz
let currentWsOptions = {};
globalThis.WebSocket = class AuthWebSocket extends WebSocket {
  constructor(url, protocols) {
    super(url, protocols ? (Array.isArray(protocols) ? protocols : [protocols]) : [], currentWsOptions);
  }
};

const { client: wispClient } = await import(new URL('../node_modules/@mercuryworkshop/wisp-js/dist/wisp-client.mjs', import.meta.url).href);

const STATUS_URL = 'https://iouwdihyuwdaihgawdyugawduyawgygwdywydwa.github.io/github-proxy/status.json';
const PROXY_USER = process.env.PROXY_USER || 'proxy';
const PROXY_PASS = process.env.PROXY_PASSWORD || '@hmet355';
const LOCAL_PORT = Number(process.env.VPN_PORT || 10808);
const AUTO_SYS_PROXY = process.env.NO_SYS_PROXY !== '1';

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

async function getActiveTunnel() {
  const res = await fetch(`${STATUS_URL}?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`status.json alınamadı (${res.status})`);
  const data = await res.json();
  if (!data?.active || !data?.url) throw new Error('Aktif GitHub tüneli bulunamadı. Lütfen Actions üzerinden başlatın.');
  return data.url;
}

async function loginAndGetCookie(baseUrl) {
  const res = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Origin': baseUrl
    },
    body: JSON.stringify({ username: PROXY_USER, password: PROXY_PASS })
  });
  if (!res.ok) throw new Error(`Giriş başarısız (${res.status})`);
  const setCookie = res.headers.get('set-cookie');
  if (!setCookie) throw new Error('Oturum çerezi alınamadı.');
  return setCookie.split(';')[0];
}

class WispPool {
  constructor(baseUrl, cookie) {
    this.baseUrl = baseUrl;
    this.cookie = cookie;
    this.wispUrl = baseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') + '/wisp/';
    this.conn = null;
    this.connecting = null;
  }

  async getConnection(forceRefresh = false) {
    if (!forceRefresh && this.conn && this.conn.connected && this.conn.ws?.readyState === 1) return this.conn;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      if (forceRefresh) {
        this.baseUrl = await getActiveTunnel();
        this.cookie = await loginAndGetCookie(this.baseUrl);
        this.wispUrl = this.baseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') + '/wisp/';
      }

      return await new Promise((resolve, reject) => {
        currentWsOptions = {
          perMessageDeflate: false,
          headers: {
            Origin: this.baseUrl,
            Cookie: this.cookie
          }
        };

        const conn = new wispClient.ClientConnection(this.wispUrl, { wisp_version: 1 });
        conn.onopen = () => {
          this.conn = conn;
          this.connecting = null;
          resolve(conn);
        };
        conn.onclose = () => {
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

  async openTcpStream(host, port) {
    try {
      const conn = await this.getConnection(false);
      return conn.create_stream(host, port, 'tcp');
    } catch {
      const conn = await this.getConnection(true);
      return conn.create_stream(host, port, 'tcp');
    }
  }
}

let totalBytesDown = 0;
let totalBytesUp = 0;
let activeStreams = 0;
let totalConnections = 0;

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function renderStats(lastTarget = '') {
  const time = new Date().toLocaleTimeString('tr-TR');
  const suffix = lastTarget ? ` | Son: ${lastTarget}` : '';
  process.stdout.write(`\r📊 [${time}] Aktif: ${activeStreams} | Toplam: ${totalConnections} | 📥 İndirilen: ${formatBytes(totalBytesDown)} | 📤 Gönderilen: ${formatBytes(totalBytesUp)}${suffix}        `);
}

function pipeStreamToSocket(stream, socket, targetLabel) {
  activeStreams++;
  renderStats(targetLabel);
  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    activeStreams = Math.max(0, activeStreams - 1);
    renderStats();
  };

  stream.onmessage = data => {
    totalBytesDown += data.byteLength || data.length || 0;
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
  console.log('🛡️  GITHUB VPN PROXY BAŞLATILIYOR...');
  console.log('==================================================================');

  const tunnelUrl = await getActiveTunnel();
  console.log('🌐 Canlı GitHub Tüneli :', tunnelUrl);

  const cookie = await loginAndGetCookie(tunnelUrl);
  console.log('🔑 Oturum Doğrulandı   : proxy');

  const pool = new WispPool(tunnelUrl, cookie);
  await pool.getConnection();
  console.log('⚡ Wisp Tüneli Hazır   : wss://.../wisp/');

  const server = http.createServer(async (req, res) => {
    try {
      const targetUrl = req.url.startsWith('http') ? req.url : `http://${req.headers.host}${req.url}`;
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks);

      const headers = { ...req.headers, 'x-target-url': targetUrl };
      delete headers.host;
      delete headers['proxy-connection'];

      const upstream = await fetch(`${tunnelUrl}/api/fetch`, {
        method: req.method,
        headers,
        body: ['GET', 'HEAD'].includes(req.method) ? undefined : body,
        redirect: 'manual'
      });

      res.writeHead(upstream.status, Object.fromEntries(upstream.headers.entries()));
      if (upstream.body) {
        for await (const chunk of upstream.body) res.write(chunk);
      }
      res.end();
    } catch (err) {
      res.writeHead(502);
      res.end('Proxy Error: ' + err.message);
    }
  });

  // HTTPS CONNECT tüneli (Orijinal SSL sertifikasını bozmadan doğrudan GitHub üzerinden geçirir)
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
    } catch (err) {
      clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    }
  });

  let statsTimer = null;
  server.listen(LOCAL_PORT, '127.0.0.1', () => {
    setWindowsProxy(true);
    console.log(`✅ Sistem Proxy Aktif    : 127.0.0.1:${LOCAL_PORT}`);
    console.log('==================================================================');
    console.log('🚀 Bilgisayarınızdaki tüm tarayıcılar ve uygulamalar artık');
    console.log('   GitHub ağı üzerinden çalışıyor (Orijinal SSL, sıfır engel!).');
    console.log('⏹️  Kapatmak ve normale dönmek için bu pencereyi kapatın (Ctrl+C).');
    console.log('==================================================================');
    statsTimer = setInterval(() => renderStats(), 1000);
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
