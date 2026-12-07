import http from 'node:http';
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import readline from 'node:readline';
import { execSync } from 'node:child_process';
import WebSocket from 'ws';
import { createSocks5Server, startTunManager } from './socks-tun.mjs';

// wisp-client.mjs yüklenmeden ÖNCE globalThis.WebSocket'i optimize edilmiş AuthWebSocket ile değiştiriyoruz
let currentWsOptions = {};
globalThis.WebSocket = class AuthWebSocket extends WebSocket {
  constructor(url, protocols) {
    super(url, protocols ? (Array.isArray(protocols) ? protocols : [protocols]) : [], currentWsOptions);
  }
};

const { client: wispClient } = await import(
  new URL('../node_modules/@mercuryworkshop/wisp-js/dist/wisp-client.mjs', import.meta.url).href
);

const STATUS_URL = process.env.STATUS_URL || 'https://iouwdihyuwdaihgawdyugawduyawgygwdywydwa.github.io/github-proxy/status.json';
const RAW_README_URL = process.env.RAW_README_URL || 'https://raw.githubusercontent.com/IOUWDIHYUWDAIHGAWDYUGAWDUYAWGYGWDYWYDWA/github-proxy/main/README.md';
const CACHE_FILE = process.env.CACHE_FILE ? pathToFileURL(process.env.CACHE_FILE) : new URL('./last-tunnel.txt', import.meta.url);

const IS_WINDOWS = process.platform === 'win32';
const REG_PATH = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

const LOCAL_PORT = (() => {
  const n = Number(process.env.VPN_PORT || 10808);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 10808;
})();
const SOCKS_PORT = (() => {
  const n = Number(process.env.SOCKS_PORT || (LOCAL_PORT < 65535 ? LOCAL_PORT + 1 : 10809));
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 10809;
})();
const TUN_MODE = process.env.TUN_MODE === '1' || process.argv.includes('--tun');
const AUTO_SYS_PROXY = process.env.NO_SYS_PROXY !== '1' && !TUN_MODE;
const POOL_SIZE = (() => {
  const n = Number(process.env.WISP_POOL_SIZE || 4); // Paralel çoklu Wisp tünel havuzu (Head-of-line blocking önler)
  return Number.isInteger(n) ? Math.min(12, Math.max(1, n)) : 4;
})();

const MAX_WISP_FRAME_BYTES = 65_536;
const STREAM_HIGH_WATER_CHUNKS = 64;
const STREAM_LOW_WATER_CHUNKS = 16;
const WS_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const WS_LOW_WATER_BYTES = 1 * 1024 * 1024;
const SOCKET_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const SOCKET_MAX_WATER_BYTES = 64 * 1024 * 1024;

const HOP_BY_HOP_REQ_HEADERS = new Set([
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
  'content-length',
  'expect'
]);

const HOP_BY_HOP_RES_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'content-encoding',
  'upgrade'
]);

let proxyUser = process.env.PROXY_USER || 'proxy';
let proxyPass = process.env.PROXY_PASSWORD || '@hmet355';

let totalBytesDown = 0;
let totalBytesUp = 0;
let activeStreams = 0;
let totalConnections = 0;
let lastTarget = '';
let statsDirty = false;
let statsLineActive = false;
let lastRenderedLine = '';
let lastStatsTickTime = Date.now();
let lastStatsBytesDown = 0;
let lastStatsBytesUp = 0;
let lastNonTtyReportAt = 0;

let proxyModified = false;
let proxyRestored = false;
let prevProxyState = null;

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatRate(bytesPerSec) {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 B/s';
  if (bytesPerSec < 1024) return `${Math.round(bytesPerSec)} B/s`;
  if (bytesPerSec < 1024 * 1024) return `${(bytesPerSec / 1024).toFixed(1)} KB/s`;
  return `${(bytesPerSec / (1024 * 1024)).toFixed(2)} MB/s`;
}

function formatClock() {
  const d = new Date();
  const h = String(d.getHours()).padStart(2, '0');
  const m = String(d.getMinutes()).padStart(2, '0');
  const s = String(d.getSeconds()).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function clearStatsLine() {
  if (statsLineActive && process.stdout.isTTY) {
    process.stdout.write('\r\x1b[K');
    statsLineActive = false;
    lastRenderedLine = '';
  }
}

function logInfo(...args) {
  clearStatsLine();
  console.log(...args);
}

function logError(...args) {
  clearStatsLine();
  console.error(...args);
}

function truncateLine(str, maxCols) {
  if (str.length <= maxCols) return str;
  if (maxCols <= 3) return str.slice(0, maxCols);
  return `${str.slice(0, maxCols - 3)}...`;
}

function renderStats(force = false) {
  const now = Date.now();
  const elapsedSec = Math.max(0.1, (now - lastStatsTickTime) / 1000);
  const deltaDown = Math.max(0, totalBytesDown - lastStatsBytesDown);
  const deltaUp = Math.max(0, totalBytesUp - lastStatsBytesUp);

  if (!force && !statsDirty && activeStreams === 0 && deltaDown === 0 && deltaUp === 0) {
    return;
  }

  lastStatsTickTime = now;
  lastStatsBytesDown = totalBytesDown;
  lastStatsBytesUp = totalBytesUp;
  statsDirty = false;

  const downRate = deltaDown / elapsedSec;
  const upRate = deltaUp / elapsedSec;
  const speedPart = (downRate > 512 || upRate > 512)
    ? ` (${formatRate(downRate)}↓/${formatRate(upRate)}↑)`
    : '';
  const suffix = lastTarget ? ` | Son: ${lastTarget}` : '';
  const rawLine = `📊 [${formatClock()}] Aktif: ${activeStreams} | Toplam: ${totalConnections} | 📥 ${formatBytes(totalBytesDown)} | 📤 ${formatBytes(totalBytesUp)}${speedPart}${suffix}`;

  if (process.stdout.isTTY) {
    // Emojiler terminalde 2 hücre kaplayabildiği için wrap/titreşimi önlemek adına güvenli üst sınır bırakıyoruz
    const maxCols = Math.max(50, (process.stdout.columns || 110) - 10);
    const line = truncateLine(rawLine, maxCols);
    if (!force && line === lastRenderedLine) return;
    lastRenderedLine = line;
    statsLineActive = true;
    process.stdout.write(`\r${line}\x1b[K`);
    return;
  }

  if (force || (now - lastNonTtyReportAt >= 5000 && (deltaDown > 0 || deltaUp > 0))) {
    lastNonTtyReportAt = now;
    if (rawLine !== lastRenderedLine || force) {
      lastRenderedLine = rawLine;
      process.stdout.write(`${rawLine}\n`);
    }
  }
}

function queryRegistryValue(name) {
  try {
    const out = execSync(`reg query "${REG_PATH}" /v ${name}`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const match = out.match(new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.*)$`, 'mi'));
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

function readWindowsProxyState() {
  if (!IS_WINDOWS) return null;
  const enableRaw = queryRegistryValue('ProxyEnable');
  const server = queryRegistryValue('ProxyServer');
  const override = queryRegistryValue('ProxyOverride');
  const enable = enableRaw ? Number(enableRaw) : 0;
  const ownServer = `127.0.0.1:${LOCAL_PORT}`;
  // Önceki bir çalışmadan yarım kalmış kendi proxy kaydımızı orijinal kullanıcı ayarı sanmıyoruz
  if (enable === 1 && server === ownServer) {
    return { enable: 0, server: null, override: null };
  }
  return {
    enable: enable === 1 ? 1 : 0,
    server: server || null,
    override: override || null
  };
}

function notifyWindowsProxyChanged() {
  if (!IS_WINDOWS) return;
  try {
    const ps = 'Add-Type -TypeDefinition \'using System.Runtime.InteropServices; public class WinInet { [DllImport("wininet.dll")] public static extern bool InternetSetOption(int h, int o, int b, int l); }\'; [WinInet]::InternetSetOption(0, 39, 0, 0) | Out-Null; [WinInet]::InternetSetOption(0, 37, 0, 0) | Out-Null';
    execSync(`powershell -NoProfile -NonInteractive -WindowStyle Hidden -Command "${ps}"`, { stdio: 'ignore', timeout: 3000 });
  } catch {
    // Sessizce yoksay
  }
}

function restoreWindowsProxySync() {
  if (!IS_WINDOWS || !AUTO_SYS_PROXY || !proxyModified || proxyRestored) return;
  proxyRestored = true;
  try {
    const prev = prevProxyState;
    if (prev && prev.enable === 1 && prev.server) {
      execSync(`reg add "${REG_PATH}" /v ProxyServer /t REG_SZ /d "${prev.server.replace(/"/g, '')}" /f`, { stdio: 'ignore' });
      if (prev.override) {
        execSync(`reg add "${REG_PATH}" /v ProxyOverride /t REG_SZ /d "${prev.override.replace(/"/g, '')}" /f`, { stdio: 'ignore' });
      }
      execSync(`reg add "${REG_PATH}" /v ProxyEnable /t REG_DWORD /d 1 /f`, { stdio: 'ignore' });
    } else {
      execSync(`reg add "${REG_PATH}" /v ProxyEnable /t REG_DWORD /d 0 /f`, { stdio: 'ignore' });
    }
    notifyWindowsProxyChanged();
  } catch (err) {
    logError('Sistem proxy ayarı geri yüklenemedi:', err.message);
  }
}

function setWindowsProxy(enable, port = LOCAL_PORT) {
  if (!IS_WINDOWS || !AUTO_SYS_PROXY) return;
  if (!enable) {
    restoreWindowsProxySync();
    return;
  }
  try {
    if (!prevProxyState) {
      prevProxyState = readWindowsProxyState();
    }
    execSync(`reg add "${REG_PATH}" /v ProxyServer /t REG_SZ /d 127.0.0.1:${port} /f`, { stdio: 'ignore' });
    execSync(`reg add "${REG_PATH}" /v ProxyOverride /t REG_SZ /d "localhost;127.*;10.*;192.168.*;*.local;<local>" /f`, { stdio: 'ignore' });
    execSync(`reg add "${REG_PATH}" /v ProxyEnable /t REG_DWORD /d 1 /f`, { stdio: 'ignore' });
    notifyWindowsProxyChanged();
    proxyModified = true;
    proxyRestored = false;
  } catch (err) {
    logError('Sistem proxy ayarı güncellenemedi:', err.message);
  }
}

let activeRl = null;
let rlClosed = false;
let inputEnded = false;
let pendingResolver = null;

function ensureReadline() {
  if (activeRl && !rlClosed) return activeRl;
  rlClosed = false;
  activeRl = readline.createInterface({ input: process.stdin, output: process.stdout });
  activeRl.on('SIGINT', () => {
    closePrompt();
    process.emit('SIGINT');
  });
  activeRl.on('close', () => {
    rlClosed = true;
    inputEnded = true;
    activeRl = null;
    if (pendingResolver) {
      const resolve = pendingResolver;
      pendingResolver = null;
      resolve(null);
    }
  });
  return activeRl;
}

function closePrompt() {
  if (activeRl && !rlClosed) {
    rlClosed = true;
    const rl = activeRl;
    activeRl = null;
    rl.close();
  }
}

function askQuestion(prompt) {
  if (inputEnded) return Promise.resolve(null);
  const rl = ensureReadline();
  return new Promise(resolve => {
    pendingResolver = resolve;
    rl.question(prompt, answer => {
      if (pendingResolver === resolve) pendingResolver = null;
      resolve(answer.trim());
    });
  });
}

export function normalizeUrl(input) {
  if (!input || typeof input !== 'string') return null;
  let val = input.trim().replace(/^[<>"']+|[<>"']+$/g, '').trim();
  if (!val) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(val) && !/^https?:\/\//i.test(val)) {
    throw new Error('Yalnızca http:// veya https:// adresleri desteklenir.');
  }
  if (/^(?:javascript|data|file|vbscript|mailto):/i.test(val)) {
    throw new Error('Yalnızca http:// veya https:// adresleri desteklenir.');
  }
  if (!/^https?:\/\//i.test(val)) val = `https://${val}`;
  let u;
  try {
    u = new URL(val);
  } catch {
    throw new Error('Geçersiz URL formatı.');
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) {
    throw new Error('Yalnızca http:// veya https:// adresleri desteklenir.');
  }
  return u.origin;
}

function isLoopbackOrigin(origin) {
  try {
    const { hostname } = new URL(origin);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

export function parseConnectTarget(target) {
  if (!target || typeof target !== 'string') return null;
  const trimmed = target.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    if (endBracket === -1) return null;
    const host = trimmed.slice(1, endBracket).trim();
    const rest = trimmed.slice(endBracket + 1);
    if (rest && !rest.startsWith(':')) return null;
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : 443;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }

  const firstColon = trimmed.indexOf(':');
  const lastColon = trimmed.lastIndexOf(':');
  if (firstColon !== lastColon) {
    // Köşeli parantez olmadan birden fazla ':' varsa çıplak IPv6 adresidir (varsayılan port 443)
    return { host: trimmed, port: 443 };
  }
  if (lastColon === -1) {
    return { host: trimmed, port: 443 };
  }
  const host = trimmed.slice(0, lastColon).trim();
  const portStr = trimmed.slice(lastColon + 1).trim();
  const port = portStr ? Number(portStr) : 443;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

async function readCachedTunnel() {
  try {
    const raw = (await fs.readFile(CACHE_FILE, 'utf8')).trim();
    return raw ? normalizeUrl(raw) : null;
  } catch {
    return null;
  }
}

async function writeCachedTunnel(url) {
  if (!url || isLoopbackOrigin(url)) return;
  try {
    await fs.writeFile(CACHE_FILE, `${url}\n`, 'utf8');
  } catch {}
}

async function fetchWithTimeout(url, timeoutMs = 4500, fetchImpl = fetch) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  t.unref?.();
  try {
    return await fetchImpl(url, { cache: 'no-store', signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

export async function discoverTunnelAuto({
  statusUrl = STATUS_URL,
  rawReadmeUrl = RAW_README_URL,
  timeoutMs = 4500,
  fetchImpl = fetch
} = {}) {
  // 1. Hızlı paralel arama: hem GitHub Pages status.json hem raw.githubusercontent.com README.md
  const tryStatusJson = async () => {
    const sep = statusUrl.includes('?') ? '&' : '?';
    const res = await fetchWithTimeout(`${statusUrl}${sep}t=${Date.now()}`, timeoutMs, fetchImpl);
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`status.json HTTP ${res.status}`);
    }
    const data = await res.json();
    if (data?.active && data?.url) {
      return normalizeUrl(data.url);
    }
    throw new Error('inactive');
  };

  const tryRawReadme = async () => {
    const sep = rawReadmeUrl.includes('?') ? '&' : '?';
    const res = await fetchWithTimeout(`${rawReadmeUrl}${sep}t=${Date.now()}`, timeoutMs, fetchImpl);
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`readme HTTP ${res.status}`);
    }
    const text = await res.text();
    const markerMatch = text.match(/LIVE_PREVIEW_STATUS:START([\s\S]*?)LIVE_PREVIEW_STATUS:END/);
    const searchRegion = markerMatch ? markerMatch[1] : text;
    const match =
      searchRegion.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i) ||
      searchRegion.match(/https:\/\/[a-z0-9.-]+\.ts\.net/i) ||
      text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match) return normalizeUrl(match[0]);
    throw new Error('no url in readme');
  };

  try {
    return await Promise.any([tryStatusJson(), tryRawReadme()]);
  } catch {
    return null;
  }
}

async function verifyAndLogin(baseUrl, user = proxyUser, pass = proxyPass) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(new Error('Giriş isteği zaman aşımına uğradı.')), 7000);
  t.unref?.();
  try {
    const res = await fetch(`${baseUrl}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ username: user, password: pass }),
      signal: ctrl.signal
    });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      const err = new Error(
        res.status === 401
          ? 'Kullanıcı adı veya şifre hatalı (401).'
          : res.status === 429
            ? 'Çok fazla giriş denemesi (429).'
            : `Giriş başarısız (${res.status}).`
      );
      err.status = res.status;
      err.code = res.status === 401 ? 'AUTH_FAILED' : res.status === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR';
      throw err;
    }
    const setCookie = res.headers.get('set-cookie');
    await res.body?.cancel?.().catch(() => {});
    if (!setCookie) throw new Error('Oturum çerezi alınamadı.');
    return setCookie.split(';')[0];
  } finally {
    clearTimeout(t);
  }
}

async function promptForValidUrl(promptMsg, defaultValue = null) {
  while (true) {
    const answer = await askQuestion(promptMsg);
    if (answer === null) {
      throw new Error('Giriş akışı kapandı.');
    }
    const chosen = answer || defaultValue;
    if (!chosen) {
      logInfo('❌ Boş adres girilemez, lütfen geçerli bir URL yazın.');
      continue;
    }
    try {
      const normalized = normalizeUrl(chosen);
      if (normalized) return normalized;
    } catch {
      logInfo('❌ Geçersiz adres formatı, tekrar deneyin (örn: https://....trycloudflare.com).');
    }
  }
}

async function resolveAndAuthenticate() {
  const cliArg = process.argv.slice(2).find(arg => arg && !arg.startsWith('-')) || process.env.TUNNEL_URL;
  const cached = await readCachedTunnel();
  let lockedTarget = false;
  let tunnelUrl = null;

  if (cliArg) {
    tunnelUrl = normalizeUrl(cliArg);
    lockedTarget = true;
  } else if (process.env.NO_PROMPT === '1') {
    const autoUrl = await discoverTunnelAuto();
    tunnelUrl = autoUrl || cached;
    if (!tunnelUrl) {
      throw new Error('Aktif tünel bulunamadı (status.json / README.md / last-tunnel.txt).');
    }
  } else {
    logInfo('🔍 Aktif GitHub tüneli otomatik aranıyor...');
    const autoUrl = await discoverTunnelAuto();

    if (autoUrl) {
      logInfo(`✅ Otomatik bulundu   : ${autoUrl}`);
      while (true) {
        const custom = await askQuestion('👉 Enter ile devam et (veya farklı URL / "sifre" yaz): ');
        if (custom === null) {
          tunnelUrl = autoUrl;
          break;
        }
        if (!custom) {
          tunnelUrl = autoUrl;
          break;
        }
        if (/^(sifre|şifre|pass|password)$/i.test(custom)) {
          const newPass = await askQuestion('🔑 Proxy şifresi girin: ');
          if (newPass) proxyPass = newPass;
          continue;
        }
        try {
          tunnelUrl = normalizeUrl(custom);
          lockedTarget = tunnelUrl !== autoUrl;
          break;
        } catch {
          logInfo('❌ Geçersiz adres formatı, tekrar deneyin.');
        }
      }
    } else {
      logInfo('⚠️  GitHub Pages / Raw engelli olabilir (okul/kurum ağı).');
      if (cached) logInfo(`💾 Son kullanılan adres: ${cached}`);
      const promptMsg = cached
        ? '🔗 Proxy URL girin (örn: https://....trycloudflare.com) [Enter = Son adresi dene]: '
        : '🔗 Proxy URL girin (örn: https://....trycloudflare.com): ';
      tunnelUrl = await promptForValidUrl(promptMsg, cached);
      lockedTarget = true;
    }
  }

  let triedCachedFallback = false;

  while (true) {
    try {
      const cookie = await verifyAndLogin(tunnelUrl, proxyUser, proxyPass);
      await writeCachedTunnel(tunnelUrl);
      closePrompt();
      return { tunnelUrl, cookie, lockedTarget };
    } catch (err) {
      logInfo(`❌ Bağlanılamadı (${tunnelUrl}): ${err.message}`);

      if (process.env.NO_PROMPT === '1') {
        if (!lockedTarget && err.code !== 'AUTH_FAILED' && cached && cached !== tunnelUrl && !triedCachedFallback) {
          triedCachedFallback = true;
          logInfo(`💾 Son kayıtlı adres deneniyor: ${cached}`);
          tunnelUrl = cached;
          continue;
        }
        throw err;
      }

      if (err.code === 'AUTH_FAILED') {
        const answer = await askQuestion('🔑 Yeni proxy şifresi girin (Enter = tekrar dene | "url" = adres değiştir): ');
        if (answer === null) throw err;
        if (/^url$/i.test(answer)) {
          const nextUrl = await promptForValidUrl('🔗 Yeni Proxy URL girin: ', tunnelUrl);
          lockedTarget = true;
          tunnelUrl = nextUrl;
        } else if (answer) {
          proxyPass = answer;
        }
        continue;
      }

      if (err.code === 'RATE_LIMITED') {
        const answer = await askQuestion('⏳ Çok fazla deneme yapıldı. Biraz bekleyip Enter ile tekrar deneyin (veya yeni URL yazın): ');
        if (answer === null) throw err;
        if (answer) {
          try {
            tunnelUrl = normalizeUrl(answer);
            lockedTarget = true;
          } catch {
            logInfo('❌ Geçersiz adres formatı, mevcut adres korunuyor.');
          }
        }
        continue;
      }

      const cachedHint = cached && cached !== tunnelUrl ? ` | "son" = ${cached}` : '';
      const answer = await askQuestion(`🔗 Yeni Proxy URL girin (Enter = tekrar dene${cachedHint} | "auto" = GitHub ara): `);
      if (answer === null) throw err;

      if (!answer) {
        continue;
      }
      if (/^son$/i.test(answer) && cached) {
        tunnelUrl = cached;
        lockedTarget = true;
        continue;
      }
      if (/^auto$/i.test(answer)) {
        logInfo('🔍 Aktif GitHub tüneli yeniden aranıyor...');
        const rediscovered = await discoverTunnelAuto();
        if (rediscovered) {
          logInfo(`✅ Bulundu: ${rediscovered}`);
          tunnelUrl = rediscovered;
          lockedTarget = false;
        } else {
          logInfo('⚠️  Otomatik keşif başarısız oldu.');
        }
        continue;
      }

      try {
        tunnelUrl = normalizeUrl(answer);
        lockedTarget = true;
      } catch {
        logInfo('❌ Geçersiz adres formatı, tekrar deneyin.');
      }
    }
  }
}

function buildWsFailureError(httpStatus, lastWsError) {
  if (httpStatus === 401 || httpStatus === 403) {
    const err = new Error(`Wisp yetkilendirme reddedildi (${httpStatus}).`);
    err.httpStatus = httpStatus;
    err.authError = true;
    return err;
  }
  if (httpStatus) {
    const err = new Error(`Wisp sunucu hatası (HTTP ${httpStatus}).`);
    err.httpStatus = httpStatus;
    return err;
  }
  if (lastWsError instanceof Error) return lastWsError;
  return new Error(lastWsError?.message || 'Wisp bağlantısı kapandı.');
}

class WispChannel {
  constructor(pool, id) {
    this.pool = pool;
    this.id = id;
    this.conn = null;
    this.pendingConn = null;
    this.connecting = null;
    this.keepAliveTimer = null;
    this.reconnectTimer = null;
    this.pausedSockets = new Set();
    this.consecutiveFailures = 0;
  }

  isReady() {
    return Boolean(this.conn && this.conn.connected && this.conn.ws?.readyState === 1);
  }

  activeStreamCount() {
    if (!this.conn?.active_streams) return 0;
    return Object.keys(this.conn.active_streams).length;
  }

  _cleanupConn(conn) {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (!conn || this.conn === conn) {
      this.conn = null;
    }
    this.pausedSockets.clear();
    try {
      conn?.ws?._socket?.resume?.();
    } catch {}
  }

  _startKeepAlive(conn) {
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    let lastAlive = Date.now();
    const ws = conn.ws;
    ws?.on?.('pong', () => { lastAlive = Date.now(); });
    ws?.on?.('message', () => { lastAlive = Date.now(); });

    this.keepAliveTimer = setInterval(() => {
      if (this.conn !== conn || ws?.readyState !== 1) {
        clearInterval(this.keepAliveTimer);
        this.keepAliveTimer = null;
        return;
      }
      if (Date.now() - lastAlive > 45_000) {
        // Yarı açık (half-open) tünel bağlantısını proaktif sonlandırıp yeni hat aç
        try { ws.terminate(); } catch {}
        return;
      }
      try { ws.ping(); } catch {}
    }, 15_000);
    this.keepAliveTimer.unref();
  }

  async ensureConnected(forceRefresh = false) {
    if (this.pool.closed) throw new Error('Wisp havuzu kapalı.');
    if (!forceRefresh && this.isReady()) {
      return this.conn;
    }
    if (this.connecting) return this.connecting;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const attempt = (async () => {
      if (forceRefresh) {
        await this.pool.refreshCredentials();
      }

      return await new Promise((resolve, reject) => {
        let settled = false;
        let lastWsError = null;
        let rejectedHttpStatus = null;
        let conn = null;

        const connectTimeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          this._cleanupConn(conn);
          try { conn?.ws?.terminate?.(); } catch {}
          this.consecutiveFailures++;
          reject(new Error('Wisp el sıkışma zaman aşımı.'));
        }, 10_000);
        connectTimeout.unref?.();

        try {
          currentWsOptions = {
            perMessageDeflate: false, // Sıfır sıkıştırma gecikmesi
            handshakeTimeout: 8000,
            headers: {
              Origin: this.pool.baseUrl,
              Cookie: this.pool.cookie
            }
          };
          conn = new wispClient.ClientConnection(this.pool.wispUrl, { wisp_version: 1 });
          this.pendingConn = conn;
        } catch (err) {
          clearTimeout(connectTimeout);
          this.consecutiveFailures++;
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        } finally {
          currentWsOptions = {};
        }

        const ws = conn.ws;
        ws?.prependListener?.('error', err => {
          lastWsError = err;
        });
        ws?.on?.('open', () => {
          ws?._socket?.setNoDelay?.(true);
          ws?._socket?.setKeepAlive?.(true, 15_000);
        });
        ws?.on?.('unexpected-response', (_req, res) => {
          rejectedHttpStatus = res?.statusCode || null;
          res?.resume?.();
          try { ws.terminate(); } catch {}
        });

        conn.onopen = () => {
          if (settled) return;
          settled = true;
          clearTimeout(connectTimeout);
          if (this.pendingConn === conn) this.pendingConn = null;
          this.conn = conn;
          this.consecutiveFailures = 0;
          this._startKeepAlive(conn);
          resolve(conn);
        };

        conn.onclose = () => {
          clearTimeout(connectTimeout);
          if (this.pendingConn === conn) this.pendingConn = null;
          this._cleanupConn(conn);
          if (!settled) {
            settled = true;
            this.consecutiveFailures++;
            reject(buildWsFailureError(rejectedHttpStatus, lastWsError));
          } else {
            this.pool.onChannelDropped(this);
          }
        };

        conn.onerror = err => {
          if (err && !lastWsError) lastWsError = err;
          clearTimeout(connectTimeout);
          if (this.pendingConn === conn) this.pendingConn = null;
          this._cleanupConn(conn);
          if (!settled) {
            settled = true;
            this.consecutiveFailures++;
            reject(buildWsFailureError(rejectedHttpStatus, lastWsError));
          } else {
            this.pool.onChannelDropped(this);
          }
        };
      });
    })();

    this.connecting = attempt;
    try {
      return await attempt;
    } finally {
      if (this.connecting === attempt) {
        this.connecting = null;
      }
    }
  }

  close() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connecting = null;
    const conn = this.conn;
    const pending = this.pendingConn;
    this.pendingConn = null;
    this._cleanupConn(conn);
    for (const c of [conn, pending]) {
      try {
        if (c?.ws && c.ws.readyState < 2) {
          c.ws.terminate();
        }
      } catch {}
    }
  }
}

export class WispPool {
  constructor(baseUrl, cookie, { lockedTarget = false, poolSize = POOL_SIZE } = {}) {
    this.baseUrl = baseUrl;
    this.cookie = cookie;
    this.lockedTarget = lockedTarget;
    this.wispUrl = baseUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') + '/wisp/';
    this.channels = Array.from({ length: poolSize }, (_, i) => new WispChannel(this, i));
    this.cursor = 0;
    this.refreshPromise = null;
    this.closed = false;
  }

  async warmup() {
    // İlk kanalı bekle, diğer kanalları arka planda ısıt
    await this.channels[0].ensureConnected(false);
    for (let i = 1; i < this.channels.length; i++) {
      this.channels[i].ensureConnected(false).catch(() => {});
    }
  }

  onChannelDropped(ch) {
    if (this.closed || ch.reconnectTimer || ch.connecting) return;
    const delayMs = Math.min(10_000, 250 * Math.pow(2, Math.min(5, ch.consecutiveFailures)));
    ch.reconnectTimer = setTimeout(() => {
      ch.reconnectTimer = null;
      if (!this.closed && !ch.isReady()) {
        ch.ensureConnected(false).catch(() => {});
      }
    }, delayMs);
    ch.reconnectTimer.unref();
  }

  async refreshCredentials() {
    if (this.refreshPromise) return this.refreshPromise;
    const previousWispUrl = this.wispUrl;
    const previousCookie = this.cookie;
    const job = (async () => {
      let nextUrl = this.baseUrl;
      let nextCookie = null;
      try {
        nextCookie = await verifyAndLogin(nextUrl, proxyUser, proxyPass);
      } catch (err) {
        if (this.lockedTarget || err.code === 'AUTH_FAILED') {
          throw err;
        }
        const auto = await discoverTunnelAuto();
        if (!auto) throw err;
        nextUrl = auto;
        nextCookie = await verifyAndLogin(nextUrl, proxyUser, proxyPass);
        await writeCachedTunnel(nextUrl);
      }

      this.baseUrl = nextUrl;
      this.cookie = nextCookie;
      this.wispUrl = nextUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') + '/wisp/';

      if (this.wispUrl !== previousWispUrl || this.cookie !== previousCookie) {
        for (const ch of this.channels) ch.close();
      }
    })();

    this.refreshPromise = job;
    try {
      await job;
    } finally {
      if (this.refreshPromise === job) {
        this.refreshPromise = null;
      }
    }
  }

  _pickReadyChannel(excluded) {
    let best = null;
    let bestLoad = Infinity;
    const len = this.channels.length;
    const startIdx = this.cursor++ % len;

    for (let offset = 0; offset < len; offset++) {
      const ch = this.channels[(startIdx + offset) % len];
      if (excluded.has(ch) || !ch.isReady()) continue;
      const load = ch.activeStreamCount();
      if (load < bestLoad) {
        best = ch;
        bestLoad = load;
        if (load === 0) break;
      }
    }
    return best;
  }

  _tryCreateStream(ch, host, port, type = 'tcp') {
    const conn = ch.conn;
    if (!conn || !conn.connected || conn.ws?.readyState !== 1) return null;
    try {
      const stream = conn.create_stream(host, port, type);
      if (!stream || !stream.open) return null;
      return { stream, channel: ch };
    } catch {
      ch._cleanupConn(conn);
      return null;
    }
  }

  async openStream(host, port, type = 'tcp') {
    if (this.closed) throw new Error('Wisp havuzu kapalı.');
    const excluded = new Set();

    // 1. Önce hazır ve en az yüklü sağlıklı kanalları dene
    while (true) {
      const ch = this._pickReadyChannel(excluded);
      if (!ch) break;
      const opened = this._tryCreateStream(ch, host, port, type);
      if (opened) return opened;
      excluded.add(ch);
      this.onChannelDropped(ch);
    }

    // 2. Hazır kanal yoksa sıradaki kanalları bağlayarak dene
    let sawAuthError = false;
    let lastError = null;
    const len = this.channels.length;
    const startIdx = this.cursor % len;

    for (let offset = 0; offset < len; offset++) {
      const ch = this.channels[(startIdx + offset) % len];
      if (excluded.has(ch)) continue;
      excluded.add(ch);
      try {
        await ch.ensureConnected(false);
        const opened = this._tryCreateStream(ch, host, port, type);
        if (opened) return opened;
      } catch (err) {
        lastError = err;
        if (err?.authError) {
          sawAuthError = true;
          break;
        }
      }
    }

    // 3. Oturum süresi dolduysa veya tüm kanallar koptuysa kimlik yenileyip yeniden dene
    if (sawAuthError || lastError) {
      await this.refreshCredentials();
      const ch = this.channels[0];
      await ch.ensureConnected(false);
      for (let i = 1; i < this.channels.length; i++) {
        if (!this.channels[i].isReady()) {
          this.channels[i].ensureConnected(false).catch(() => {});
        }
      }
      const opened = this._tryCreateStream(ch, host, port, type);
      if (opened) return opened;
    }

    throw lastError || new Error(`Wisp ${type.toUpperCase()} akışı açılamadı.`);
  }

  async openTcpStream(host, port) {
    return this.openStream(host, port, 'tcp');
  }

  async openUdpStream(host, port) {
    return this.openStream(host, port, 'udp');
  }

  closeAll() {
    this.closed = true;
    for (const ch of this.channels) {
      ch.close();
    }
  }
}

export function safeCloseStream(stream, reason = 0x02) {
  if (!stream) return;
  if (Array.isArray(stream.send_buffer)) {
    stream.send_buffer.length = 0;
  }
  try {
    if (stream.open && stream.ws?.readyState === 1) {
      stream.close(reason);
    }
  } catch {}
  stream.open = false;
  if (stream.connection?.active_streams) {
    delete stream.connection.active_streams[stream.stream_id];
  }
}

export function pipeStreamToSocket(stream, socket, channel, targetLabel, head) {
  socket.setNoDelay(true); // Anında TLS paketi teslimatı
  activeStreams++;
  lastTarget = targetLabel;
  statsDirty = true;

  let closed = false;
  let readPaused = false;
  let wsDrainTimer = null;
  let downPauseGuard = null;
  let downPauseExhausted = false;
  const ws = channel?.conn?.ws || stream.ws;

  const releaseDownstreamPause = () => {
    if (downPauseGuard) {
      clearTimeout(downPauseGuard);
      downPauseGuard = null;
    }
    if (channel && channel.pausedSockets.has(socket)) {
      channel.pausedSockets.delete(socket);
      if (channel.pausedSockets.size === 0) {
        try { ws?._socket?.resume?.(); } catch {}
      }
    }
  };

  const cleanupTimers = () => {
    if (wsDrainTimer) {
      clearInterval(wsDrainTimer);
      wsDrainTimer = null;
    }
    if (downPauseGuard) {
      clearTimeout(downPauseGuard);
      downPauseGuard = null;
    }
  };

  const finish = ({ closeRemote = false } = {}) => {
    if (closed) return;
    closed = true;
    cleanupTimers();
    releaseDownstreamPause();
    activeStreams = Math.max(0, activeStreams - 1);
    statsDirty = true;
    if (closeRemote) {
      safeCloseStream(stream, 0x02);
    } else {
      stream.open = false;
      if (Array.isArray(stream.send_buffer)) {
        stream.send_buffer.length = 0;
      }
      if (stream.connection?.active_streams) {
        delete stream.connection.active_streams[stream.stream_id];
      }
    }
  };

  const maybeResumeUpload = () => {
    if (!readPaused || closed || socket.destroyed) return;
    const queuedChunks = stream.send_buffer?.length || 0;
    const wsBuffered = ws?.bufferedAmount || 0;
    if (queuedChunks <= STREAM_LOW_WATER_CHUNKS && wsBuffered < WS_LOW_WATER_BYTES) {
      readPaused = false;
      cleanupTimers();
      socket.resume();
    }
  };

  const ensureUploadBackpressure = () => {
    if (readPaused || closed || socket.destroyed) return;
    const queuedChunks = stream.send_buffer?.length || 0;
    const wsBuffered = ws?.bufferedAmount || 0;
    if (queuedChunks >= STREAM_HIGH_WATER_CHUNKS || wsBuffered >= WS_HIGH_WATER_BYTES) {
      readPaused = true;
      socket.pause();
      if (wsBuffered >= WS_HIGH_WATER_BYTES && !wsDrainTimer) {
        wsDrainTimer = setInterval(() => {
          if (closed || socket.destroyed || ws?.readyState !== 1) {
            cleanupTimers();
            return;
          }
          maybeResumeUpload();
        }, 15);
        wsDrainTimer.unref();
      }
    }
  };

  const safeStreamSend = buf => {
    if (closed || !stream.open || ws?.readyState !== 1) return false;
    const len = buf.length;
    if (len === 0) return true;
    try {
      if (len <= MAX_WISP_FRAME_BYTES) {
        stream.send(buf);
      } else {
        for (let offset = 0; offset < len; offset += MAX_WISP_FRAME_BYTES) {
          if (closed || !stream.open || ws?.readyState !== 1) return false;
          stream.send(buf.subarray(offset, Math.min(len, offset + MAX_WISP_FRAME_BYTES)));
        }
      }
      ensureUploadBackpressure();
      return true;
    } catch {
      return false;
    }
  };

  if (typeof stream.continue_received === 'function') {
    const origContinue = stream.continue_received.bind(stream);
    stream.continue_received = bufferRemaining => {
      if (closed || !stream.open || ws?.readyState !== 1) return;
      try {
        origContinue(bufferRemaining);
      } catch {
        finish({ closeRemote: true });
        if (!socket.destroyed) socket.destroy();
        return;
      }
      maybeResumeUpload();
    };
  }

  stream.onmessage = data => {
    if (closed) return;
    const byteLength = data.byteLength || data.length || 0;
    totalBytesDown += byteLength;
    statsDirty = true;

    if (socket.destroyed || socket.writableEnded) {
      finish({ closeRemote: true });
      return;
    }
    if (socket.writableLength > SOCKET_MAX_WATER_BYTES) {
      finish({ closeRemote: true });
      socket.destroy();
      return;
    }

    // Buffer.from(uint8Array) yerine doğrudan Uint8Array yazımı sıfır kopya ile çalışır
    const ok = socket.write(data);
    if (
      !ok &&
      !downPauseExhausted &&
      channel &&
      socket.writableLength >= SOCKET_HIGH_WATER_BYTES &&
      !channel.pausedSockets.has(socket)
    ) {
      channel.pausedSockets.add(socket);
      try { ws?._socket?.pause?.(); } catch {}
      if (!downPauseGuard) {
        downPauseGuard = setTimeout(() => {
          downPauseGuard = null;
          downPauseExhausted = true;
          // Yavaş/askıda kalmış tek bir soket aynı kanaldaki diğer akışları kilitlemesin
          releaseDownstreamPause();
        }, 3000);
        downPauseGuard.unref();
      }
    }
  };

  stream.onclose = reason => {
    finish({ closeRemote: false });
    if (!socket.destroyed) {
      if (reason === 0x02) {
        // Temiz TCP FIN (Voluntary): bekleyen TLS/HTTP baytlarının kesilmemesi için end() ile boşalt
        if (!socket.writableEnded) socket.end();
        const closeGuard = setTimeout(() => {
          if (!socket.destroyed) socket.destroy();
        }, 5000);
        closeGuard.unref();
        socket.once('close', () => clearTimeout(closeGuard));
      } else {
        socket.destroy();
      }
    }
  };

  socket.on('drain', () => {
    downPauseExhausted = false;
    releaseDownstreamPause();
  });

  socket.on('data', chunk => {
    totalBytesUp += chunk.length;
    statsDirty = true;
    if (!safeStreamSend(chunk)) {
      finish({ closeRemote: true });
      if (!socket.destroyed) socket.destroy();
    }
  });

  socket.on('close', () => {
    finish({ closeRemote: true });
  });

  socket.on('error', () => {
    finish({ closeRemote: true });
  });

  if (head && head.length > 0) {
    totalBytesUp += head.length;
    statsDirty = true;
    if (!safeStreamSend(head)) {
      finish({ closeRemote: true });
      if (!socket.destroyed) socket.destroy();
    }
  }
}

function waitForDrain(res) {
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  return new Promise(resolve => {
    const onDone = () => {
      res.off('drain', onDone);
      res.off('close', onDone);
      res.off('error', onDone);
      resolve();
    };
    res.once('drain', onDone);
    res.once('close', onDone);
    res.once('error', onDone);
  });
}

async function handlePlainHttpRequest(req, res, pool) {
  let targetUrl;
  try {
    if (req.url && /^https?:\/\//i.test(req.url)) {
      targetUrl = req.url;
    } else if (req.headers.host) {
      targetUrl = `http://${req.headers.host}${req.url || '/'}`;
    } else {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Geçersiz HTTP proxy isteği: Host eksik.');
      return;
    }

    const parsedTarget = new URL(targetUrl);
    if (
      isLoopbackOrigin(parsedTarget.origin) &&
      Number(parsedTarget.port || 80) === LOCAL_PORT
    ) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'ok', proxy: 'github-vpn', port: LOCAL_PORT }));
      return;
    }
  } catch {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Geçersiz hedef URL.');
    }
    return;
  }

  const ctrl = new AbortController();
  let clientAborted = false;
  const abortUpstream = () => {
    clientAborted = true;
    ctrl.abort();
  };
  req.on('aborted', abortUpstream);
  req.on('error', abortUpstream);
  res.on('close', () => {
    if (!res.writableEnded) abortUpstream();
  });

  totalConnections++;
  activeStreams++;
  try {
    lastTarget = new URL(targetUrl).host;
  } catch {}
  statsDirty = true;

  try {
    const hasBody = !['GET', 'HEAD'].includes(req.method);
    let body;
    if (hasBody) {
      const chunks = [];
      for await (const chunk of req) {
        if (clientAborted) return;
        chunks.push(chunk);
      }
      if (chunks.length > 0) {
        body = Buffer.concat(chunks);
        totalBytesUp += body.length;
        statsDirty = true;
      }
    } else {
      req.resume();
    }

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (!HOP_BY_HOP_REQ_HEADERS.has(lower) && v !== undefined) {
        headers[k] = Array.isArray(v) ? v.join(', ') : v;
      }
    }
    headers['x-target-url'] = targetUrl;

    const headerTimeoutMs = (() => {
      const n = Number(process.env.PLAIN_HTTP_TIMEOUT_MS || 30_000);
      return Number.isFinite(n) && n > 0 ? n : 30_000;
    })();

    const doFetch = async () => {
      const attemptCtrl = new AbortController();
      const headerTimeout = setTimeout(() => attemptCtrl.abort(new Error('HTTP yanıt zaman aşımı')), headerTimeoutMs);
      headerTimeout.unref?.();
      try {
        return await fetch(`${pool.baseUrl}/api/fetch`, {
          method: req.method,
          headers,
          body,
          redirect: 'manual',
          signal: AbortSignal.any([ctrl.signal, attemptCtrl.signal])
        });
      } finally {
        clearTimeout(headerTimeout);
      }
    };

    let upstream;
    try {
      upstream = await doFetch();
    } catch (err) {
      if (clientAborted || !['GET', 'HEAD'].includes(req.method)) throw err;
      await pool.refreshCredentials().catch(() => {});
      upstream = await doFetch();
    }

    if (clientAborted || res.destroyed) {
      await upstream.body?.cancel?.().catch(() => {});
      return;
    }

    const hadContentEncoding = upstream.headers.has('content-encoding');
    const outHeaders = {};
    upstream.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (lower === 'set-cookie' || HOP_BY_HOP_RES_HEADERS.has(lower)) return;
      if (hadContentEncoding && lower === 'content-length') return;
      outHeaders[key] = val;
    });
    const setCookies = upstream.headers.getSetCookie?.();
    if (setCookies && setCookies.length > 0) {
      outHeaders['set-cookie'] = setCookies;
    }

    res.writeHead(upstream.status, outHeaders);

    if (!upstream.body || req.method === 'HEAD') {
      await upstream.body?.cancel?.().catch(() => {});
      if (!res.destroyed && !res.writableEnded) res.end();
      return;
    }

    for await (const chunk of upstream.body) {
      if (clientAborted || res.destroyed || res.writableEnded) {
        await upstream.body?.cancel?.().catch(() => {});
        break;
      }
      totalBytesDown += chunk.length;
      statsDirty = true;
      if (!res.write(chunk)) {
        await waitForDrain(res);
      }
    }
    if (!res.destroyed && !res.writableEnded) {
      res.end();
    }
  } catch (err) {
    if (clientAborted || err?.name === 'AbortError') return;
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Proxy Error: ${err?.message || 'Bilinmeyen hata'}`);
    } else if (!res.destroyed) {
      res.destroy();
    }
  } finally {
    activeStreams = Math.max(0, activeStreams - 1);
    statsDirty = true;
  }
}

function isFatalError(err) {
  if (!err) return false;
  const code = err.code || '';
  const msg = String(err.message || '');
  if (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'ECANCELED' ||
    code === 'ECONNABORTED' ||
    code === 'ETIMEDOUT' ||
    code === 'ERR_STREAM_DESTROYED' ||
    code === 'ERR_STREAM_PREMATURE_CLOSE' ||
    code === 'ERR_HTTP_HEADERS_SENT' ||
    msg.includes('WebSocket is not open')
  ) {
    return false;
  }
  return true;
}

async function start() {
  logInfo('==================================================================');
  logInfo('🛡️  GITHUB VPN PROXY (TURBO ÇOKLU-HAT MODU) BAŞLATILIYOR...');
  logInfo('==================================================================');

  const { tunnelUrl, cookie, lockedTarget } = await resolveAndAuthenticate();

  logInfo('🌐 Aktif Proxy Adresi  :', tunnelUrl);
  logInfo(`🔑 Oturum Doğrulandı   : ${proxyUser}`);

  const pool = new WispPool(tunnelUrl, cookie, { lockedTarget });
  await pool.warmup();
  logInfo(`⚡ ${POOL_SIZE}x Paralel Wisp Hat : Hazır (TCP_NODELAY + KeepAlive + FlowControl)`);

  const server = http.createServer((req, res) => {
    handlePlainHttpRequest(req, res, pool).catch(err => {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502);
        res.end('Proxy Error: ' + (err?.message || 'Hata'));
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
  });

  server.requestTimeout = 0;
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  server.on('clientError', (err, socket) => {
    if (err?.code === 'ECONNRESET' || !socket.writable) return;
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  server.on('connect', async (req, clientSocket, head) => {
    let clientClosed = false;
    clientSocket.on('error', () => { clientClosed = true; });
    clientSocket.once('close', () => { clientClosed = true; });

    const parsed = parseConnectTarget(req.url);
    if (!parsed) {
      if (!clientSocket.destroyed) clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }

    const { host, port } = parsed;
    clientSocket.pause();

    try {
      totalConnections++;
      const { stream, channel } = await pool.openTcpStream(host, port);
      if (clientClosed || clientSocket.destroyed) {
        safeCloseStream(stream, 0x02);
        return;
      }
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      pipeStreamToSocket(stream, clientSocket, channel, `${host}:${port}`, head);
      if (!clientSocket.destroyed) clientSocket.resume();
    } catch {
      if (!clientSocket.destroyed) {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      }
    }
  });

  const recordTraffic = ({ down = 0, up = 0, target = '', activeDelta = 0, totalDelta = 0 } = {}) => {
    if (down) totalBytesDown += down;
    if (up) totalBytesUp += up;
    if (activeDelta) activeStreams = Math.max(0, activeStreams + activeDelta);
    if (totalDelta) totalConnections += totalDelta;
    if (target) lastTarget = target;
    statsDirty = true;
  };

  const socksServer = createSocks5Server({ pool, pipeStreamToSocket, safeCloseStream, recordTraffic });

  let statsTimer = null;
  let tunManager = null;
  let shuttingDown = false;

  const shutdown = (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (statsTimer) {
      clearInterval(statsTimer);
      statsTimer = null;
    }
    closePrompt();
    logInfo('\n🛑 VPN / Proxy kapatılıyor ve normal internete dönülüyor...');
    try { tunManager?.stop?.(); } catch {}
    restoreWindowsProxySync();
    try { socksServer.closeAllRelays?.(); } catch {}
    try { socksServer.close(); } catch {}
    pool.closeAll();
    try { server.closeAllConnections?.(); } catch {}
    server.close(() => process.exit(exitCode));
    const forceTimer = setTimeout(() => process.exit(exitCode), 800);
    forceTimer.unref();
  };

  const listenSafe = (srv, port) => new Promise((resolve, reject) => {
    const onErr = err => {
      if (err?.code === 'EADDRINUSE' && port !== 0) {
        srv.once('error', reject);
        srv.listen(0, '127.0.0.1', () => resolve(srv.address().port));
      } else {
        reject(err);
      }
    };
    srv.once('error', onErr);
    srv.listen(port, '127.0.0.1', () => {
      srv.off('error', onErr);
      resolve(srv.address().port);
    });
  });

  const activeSocksPort = await listenSafe(socksServer, TUN_MODE ? 0 : SOCKS_PORT);
  const activeHttpPort = await listenSafe(server, LOCAL_PORT);

  server.on('error', err => {
    logError('❌ Yerel proxy sunucusu hatası:', err?.message || err);
    shutdown(1);
  });

  if (TUN_MODE) {
    try {
      logInfo('⏳ Tam Oyun VPN (Wintun) bağdaştırıcısı hazırlanıyor...');
      const extraIps = pool.channels.map(ch => ch.conn?.ws?._socket?.remoteAddress).filter(Boolean);
      tunManager = await startTunManager({ tunnelUrl: pool.baseUrl, socksPort: activeSocksPort, extraBypassIps: extraIps });
      logInfo(`🌐 Tam Oyun VPN (TUN)   : ${tunManager.ifaceName} (TCP + UDP aktif!)`);
    } catch (err) {
      logError('❌ Tam TUN Modu başlatılamadı:', err.message);
      shutdown(1);
      return;
    }
  } else {
    setWindowsProxy(true, activeHttpPort);
    logInfo(`✅ Sistem Proxy Aktif    : 127.0.0.1:${activeHttpPort}`);
  }
  logInfo(`🧦 SOCKS5 (TCP + UDP)    : 127.0.0.1:${activeSocksPort}`);
  logInfo('==================================================================');
  logInfo('🚀 Bilgisayarınızdaki tüm trafik GitHub ağı üzerinden akıyor!');
  logInfo('⏹️  Kapatmak için bu pencereyi kapatın (Ctrl+C).');
  logInfo('==================================================================');
  renderStats(true);
  statsTimer = setInterval(() => renderStats(false), 500);
  statsTimer.unref();

  process.on('SIGINT', () => shutdown(0));
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGBREAK', () => shutdown(0));
  process.on('SIGHUP', () => shutdown(0));
}

function registerGlobalSafetyHandlers() {
  process.on('exit', () => {
    restoreWindowsProxySync();
  });

  process.on('unhandledRejection', reason => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    if (isFatalError(reason)) {
      logError('⚠️ Yakalanmayan async hata (kurtarıldı):', msg);
    }
  });

  process.on('uncaughtException', err => {
    if (!isFatalError(err)) {
      return;
    }
    logError('❌ Kritik hata:', err?.message || err);
    restoreWindowsProxySync();
    process.exit(1);
  });
}

function isDirectEntry() {
  if (!process.argv[1]) return true;
  try {
    const resolved = pathToFileURL(realpathSync(process.argv[1])).href;
    if (IS_WINDOWS) return resolved.toLowerCase() === import.meta.url.toLowerCase();
    return resolved === import.meta.url;
  } catch {
    return true;
  }
}

if (isDirectEntry()) {
  registerGlobalSafetyHandlers();
  start().catch(err => {
    closePrompt();
    logError('❌ Hata:', err?.message || err);
    restoreWindowsProxySync();
    process.exit(1);
  });
}
