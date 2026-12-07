import net from 'node:net';
import dgram from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import ipaddr from 'ipaddr.js';
import { WebSocketServer } from 'ws';
import { server as wisp, packet as wispPacket } from '@mercuryworkshop/wisp-js/server';

const BLOCKED_HOSTNAMES = [/^localhost\.?$/i, /\.(?:localhost|local|internal)\.?$/i];

export function stripBrackets(hostname) {
  const host = String(hostname || '').trim();
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

export function isPublicAddress(value) {
  if (typeof value !== 'string') return false;
  const cleaned = stripBrackets(value);
  if (!cleaned) return false;
  try {
    let address = ipaddr.parse(cleaned);
    if (address.kind() === 'ipv6' && address.isIPv4MappedAddress()) address = address.toIPv4Address();
    return address.range() === 'unicast';
  } catch {
    return false;
  }
}

function isAllowedAddress(ip, { allowLoopback = false, allowPrivate = false } = {}) {
  const cleaned = stripBrackets(ip);
  if (!cleaned) return false;
  try {
    let address = ipaddr.parse(cleaned);
    if (address.kind() === 'ipv6' && address.isIPv4MappedAddress()) address = address.toIPv4Address();
    const range = address.range();
    if (range === 'unicast') return true;
    if (allowLoopback && (range === 'loopback' || range === 'unspecified')) return true;
    if (allowPrivate && ['broadcast', 'linkLocal', 'carrierGradeNat', 'private', 'reserved'].includes(range)) return true;
    return false;
  } catch {
    return false;
  }
}

function withTimeout(promise, timeoutMs, message) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    timer.unref?.();
    Promise.resolve(promise).then(
      val => { clearTimeout(timer); resolve(val); },
      err => { clearTimeout(timer); reject(err); }
    );
  });
}

export function createSafeResolver(resolve = lookup, { ttlMs = 300_000, maxEntries = 1024, now = Date.now, timeoutMs = 10_000 } = {}) {
  if (!Number.isFinite(ttlMs) || ttlMs < 0 || !Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new Error('Invalid DNS cache settings');
  }
  const cache = new Map();
  const pending = new Map();

  return async hostname => {
    const key = stripBrackets(hostname).replace(/\.+$/, '').toLowerCase();
    if (!key) {
      const err = new Error('Geçersiz alan adı.');
      err.statusCode = 400;
      throw err;
    }

    if (net.isIP(key) !== 0) {
      if (!isPublicAddress(key)) {
        const err = new Error('Hedef genel internette değil.');
        err.statusCode = 403;
        throw err;
      }
      return key;
    }

    const current = now();
    const entry = cache.get(key);
    if (entry) {
      if (entry.expires > current) {
        // Refresh LRU position on hit
        cache.delete(key);
        cache.set(key, entry);
        return entry.address;
      }
      cache.delete(key);
    }

    if (pending.has(key)) return pending.get(key);
    if (pending.size >= maxEntries) throw new Error('DNS çözümleme sınırına ulaşıldı.');

    const query = (async () => {
      const raw = await withTimeout(resolve(key, { all: true, verbatim: true }), timeoutMs, 'DNS çözümleme zaman aşımına uğradı.');
      const records = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : []);
      if (!records.length || records.some(record => !record?.address || !isPublicAddress(record.address))) {
        const err = new Error('Hedef genel internette değil.');
        err.statusCode = 403;
        throw err;
      }
      const preferred = records.find(record => record.family === 4 || net.isIPv4(stripBrackets(record.address))) || records[0];
      const address = stripBrackets(preferred.address);

      if (ttlMs > 0) {
        const insertNow = now();
        if (cache.size >= maxEntries) {
          for (const [name, item] of cache) {
            if (item.expires <= insertNow) cache.delete(name);
          }
          if (cache.size >= maxEntries) {
            cache.delete(cache.keys().next().value);
          }
        }
        cache.set(key, { address, expires: insertNow + ttlMs });
      }
      return address;
    })();

    pending.set(key, query);
    try {
      return await query;
    } finally {
      pending.delete(key);
    }
  };
}

export async function validatePublicHost(hostname, safeResolve, { allowLoopback = false } = {}) {
  const host = stripBrackets(hostname);
  if (!host) {
    const err = new Error('Geçersiz hedef alan adı.');
    err.statusCode = 400;
    throw err;
  }

  if (net.isIP(host) !== 0) {
    if (!isAllowedAddress(host, { allowLoopback })) {
      const err = new Error('Yerel veya özel ağ adreslerine izin verilmiyor.');
      err.statusCode = 403;
      throw err;
    }
    return host;
  }

  if (!allowLoopback && BLOCKED_HOSTNAMES.some(pattern => pattern.test(host))) {
    const err = new Error('Yerel veya özel ağ adreslerine izin verilmiyor.');
    err.statusCode = 403;
    throw err;
  }

  try {
    const resolved = stripBrackets(await safeResolve(host));
    if (!isAllowedAddress(resolved, { allowLoopback })) {
      const err = new Error('Hedef genel internette değil.');
      err.statusCode = 403;
      throw err;
    }
    return resolved;
  } catch (err) {
    if (!err.statusCode) {
      err.statusCode = /genel internette değil|izin verilmiyor|sınırına/i.test(err.message) ? 403 : 502;
    }
    throw err;
  }
}

export function configureNetwork({ resolver = createSafeResolver(), ports = null, allowUdp = true, allowDirectIp = true } = {}) {
  Object.assign(wisp.options, {
    allow_direct_ip: allowDirectIp,
    allow_private_ips: false,
    allow_loopback_ips: false,
    allow_udp_streams: allowUdp,
    allow_tcp_streams: true,
    port_whitelist: ports, // null means all TCP ports (1-65535) are allowed
    stream_limit_total: 512,
    // wisp-js 0.5.0 iterates an object incorrectly when this limit is enabled.
    stream_limit_per_host: -1,
    dns_method: resolver,
    // wisp-js measures this value in milliseconds, despite its documentation.
    // Cache validated public addresses in createSafeResolver instead.
    dns_ttl: 0,
    parse_real_ip: false,
    hostname_blacklist: BLOCKED_HOSTNAMES
  });
  return resolver;
}

const HIGH_QUEUE_CHUNKS = 32;
const LOW_QUEUE_CHUNKS = 8;

/**
 * Hardened Wisp TCPSocket replacement with event-driven backpressure,
 * connect timeout, keep-alive, tail-preserving EOF, and null-safe teardown.
 */
export class SafeTCPSocket {
  constructor(hostname, port) {
    this.hostname = stripBrackets(hostname);
    this.port = port;
    this.socket = null;
    this.paused = false;
    this.connected = false;
    this.closed = false;
    this.eof = false;
    this.chunks = [];
    this.recvWaiter = null;
    this.drainWaiters = new Set();
  }

  _wakeRecv(chunk) {
    if (this.recvWaiter) {
      const resolve = this.recvWaiter;
      this.recvWaiter = null;
      resolve(chunk);
      return true;
    }
    return false;
  }

  _wakeDrain() {
    if (this.drainWaiters.size === 0) return;
    for (const resolve of this.drainWaiters) resolve();
    this.drainWaiters.clear();
  }

  async connect() {
    if (this.closed) throw new Error('Bağlantı kapatıldı.');
    if (!this.hostname || !Number.isInteger(this.port) || this.port < 1 || this.port > 65535) {
      throw new Error('Geçersiz hedef adres veya port.');
    }

    const allowLoopback = Boolean(wisp.options.allow_loopback_ips);
    const allowPrivate = Boolean(wisp.options.allow_private_ips);

    let ip;
    if (net.isIP(this.hostname) !== 0) {
      if (!wisp.options.allow_direct_ip) throw new Error('Doğrudan IP engellendi.');
      ip = this.hostname;
    } else if (typeof wisp.options.dns_method === 'function') {
      ip = stripBrackets(await wisp.options.dns_method(this.hostname));
    } else {
      ip = stripBrackets((await lookup(this.hostname)).address);
    }

    if (!isAllowedAddress(ip, { allowLoopback, allowPrivate })) {
      throw new Error('Hedef genel internette değil.');
    }
    if (this.closed) throw new Error('Bağlantı kapatıldı.');

    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = err => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      const socket = new net.Socket({ allowHalfOpen: false });
      this.socket = socket;
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 15_000);
      socket.setTimeout(12_000);

      socket.on('timeout', () => {
        if (!this.connected) {
          finish(new Error(`TCP bağlantı zaman aşımı (${this.hostname}:${this.port})`));
          if (!socket.destroyed) socket.destroy();
        }
      });

      socket.on('connect', () => {
        if (this.closed) {
          if (!socket.destroyed) socket.destroy();
          finish(new Error('Bağlantı kapatıldı.'));
          return;
        }
        this.connected = true;
        socket.setTimeout(0);
        finish();
      });

      socket.on('data', chunk => {
        if (this.closed) return;
        if (this._wakeRecv(chunk)) return;
        this.chunks.push(chunk);
        if (this.chunks.length >= HIGH_QUEUE_CHUNKS && !this.paused && !socket.destroyed) {
          socket.pause();
          this.paused = true;
        }
      });

      socket.on('drain', () => this._wakeDrain());

      socket.on('end', () => {
        this.eof = true;
        if (this.chunks.length === 0) this._wakeRecv(null);
      });

      socket.on('error', err => {
        if (!this.connected) finish(err);
        this.eof = true;
        this._wakeDrain();
        if (this.chunks.length === 0) this._wakeRecv(null);
      });

      socket.on('close', hadError => {
        this.eof = true;
        this.socket = null;
        this._wakeDrain();
        if (!this.connected) {
          finish(new Error(hadError ? 'TCP bağlantısı kurulamadı.' : 'TCP bağlantısı kapandı.'));
        }
        if (this.chunks.length === 0) this._wakeRecv(null);
      });

      socket.connect({ host: ip, port: this.port });
    });
  }

  async recv() {
    if (this.closed) return null;
    if (this.chunks.length > 0) {
      const chunk = this.chunks.shift();
      if (this.paused && this.chunks.length <= LOW_QUEUE_CHUNKS && this.socket && !this.socket.destroyed) {
        this.paused = false;
        this.socket.resume();
      }
      return chunk;
    }
    if (this.eof) return null;
    return await new Promise(resolve => {
      this.recvWaiter = resolve;
    });
  }

  async send(data) {
    const socket = this.socket;
    if (this.closed || !socket || socket.destroyed || !socket.writable) return;
    let canWrite;
    try {
      canWrite = socket.write(data);
    } catch {
      return;
    }
    if (canWrite) return;
    await new Promise(resolve => {
      if (this.closed || !this.socket || this.socket.destroyed || !this.socket.writable) {
        resolve();
        return;
      }
      const done = () => {
        this.drainWaiters.delete(done);
        resolve();
      };
      this.drainWaiters.add(done);
    });
  }

  pause() {
    // Backpressure is enforced continuously via HIGH_QUEUE_CHUNKS / LOW_QUEUE_CHUNKS.
  }

  resume() {
    if (this.paused && this.chunks.length <= LOW_QUEUE_CHUNKS && this.socket && !this.socket.destroyed) {
      this.paused = false;
      this.socket.resume();
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.eof = true;
    this.chunks.length = 0;
    this._wakeRecv(null);
    this._wakeDrain();
    const socket = this.socket;
    this.socket = null;
    if (socket && !socket.destroyed) {
      if (socket.writable) {
        socket.end();
        const timer = setTimeout(() => {
          if (!socket.destroyed) socket.destroy();
        }, 2000);
        timer.unref?.();
        socket.once('close', () => clearTimeout(timer));
      } else {
        socket.destroy();
      }
    }
  }
}

const UDP_IDLE_MS = 65_000;
const UDP_HIGH_QUEUE = 128;

/**
 * Hardened Wisp UDPSocket with SSRF protection (public unicast IPs only),
 * bounded datagram queue, inactivity timeout, and safe teardown.
 */
export class SafeUDPSocket {
  constructor(hostname, port) {
    this.hostname = stripBrackets(hostname);
    this.port = port;
    this.socket = null;
    this.connected = false;
    this.closed = false;
    this.chunks = [];
    this.recvWaiter = null;
    this.idleTimer = null;
  }

  _touchIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.closed) return;
    this.idleTimer = setTimeout(() => this.close(), UDP_IDLE_MS);
    this.idleTimer.unref?.();
  }

  _wakeRecv(chunk) {
    if (this.recvWaiter) {
      const resolve = this.recvWaiter;
      this.recvWaiter = null;
      resolve(chunk);
      return true;
    }
    return false;
  }

  async connect() {
    if (this.closed) throw new Error('UDP bağlantısı kapatıldı.');
    if (!this.hostname || !Number.isInteger(this.port) || this.port < 1 || this.port > 65535) {
      throw new Error('Geçersiz hedef adres veya UDP port.');
    }

    const allowLoopback = Boolean(wisp.options.allow_loopback_ips);
    const allowPrivate = Boolean(wisp.options.allow_private_ips);

    let ip;
    if (net.isIP(this.hostname) !== 0) {
      if (!wisp.options.allow_direct_ip) throw new Error('Doğrudan IP engellendi.');
      ip = this.hostname;
    } else if (typeof wisp.options.dns_method === 'function') {
      ip = stripBrackets(await wisp.options.dns_method(this.hostname));
    } else {
      ip = stripBrackets((await lookup(this.hostname)).address);
    }

    if (!isAllowedAddress(ip, { allowLoopback, allowPrivate })) {
      throw new Error('Hedef genel internette değil.');
    }
    if (this.closed) throw new Error('UDP bağlantısı kapatıldı.');

    const family = net.isIPv6(ip) ? 'udp6' : 'udp4';
    await new Promise((resolve, reject) => {
      let settled = false;
      const finish = err => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      const socket = dgram.createSocket(family);
      this.socket = socket;

      socket.on('connect', () => {
        if (this.closed) {
          try { socket.close(); } catch {}
          finish(new Error('UDP bağlantısı kapatıldı.'));
          return;
        }
        this.connected = true;
        this._touchIdle();
        finish();
      });

      socket.on('message', data => {
        if (this.closed) return;
        this._touchIdle();
        if (this._wakeRecv(data)) return;
        if (this.chunks.length >= UDP_HIGH_QUEUE) this.chunks.shift();
        this.chunks.push(data);
      });

      socket.on('error', err => {
        if (!this.connected) finish(err);
        this.close();
      });

      socket.on('close', () => {
        this.socket = null;
        if (!this.closed) this.close();
      });

      try {
        socket.connect(this.port, ip);
      } catch (err) {
        finish(err);
      }
    });
  }

  async recv() {
    if (this.closed && this.chunks.length === 0) return null;
    if (this.chunks.length > 0) return this.chunks.shift();
    if (this.closed) return null;
    return await new Promise(resolve => {
      this.recvWaiter = resolve;
    });
  }

  async send(data) {
    const socket = this.socket;
    if (this.closed || !socket || !this.connected) return;
    this._touchIdle();
    try {
      socket.send(data);
    } catch {}
  }

  pause() {}
  resume() {}

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this._wakeRecv(null);
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try { socket.close(); } catch {}
    }
  }
}

const WS_HIGH_WATER = 4 * 1024 * 1024;
const WS_LOW_WATER = 1 * 1024 * 1024;

export function createWispUpgradeHandler() {
  const wispWss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 64 * 1024 * 1024
  });

  function attachWispConnection(ws, req) {
    ws.binaryType = 'arraybuffer';
    ws.on('error', () => {});

    const rawSocket = ws._socket;
    rawSocket?.setNoDelay?.(true);
    rawSocket?.setKeepAlive?.(true, 15_000);

    let isAlive = true;
    ws.on('pong', () => { isAlive = true; });

    const rawPing = typeof ws.ping === 'function' ? ws.ping.bind(ws) : null;
    if (rawPing) {
      ws.ping = (...args) => {
        if (ws.readyState !== 1) return;
        if (!isAlive) {
          try { ws.terminate(); } catch {}
          return;
        }
        isAlive = false;
        try { rawPing(...args); } catch {}
      };
    }

    const wispVersion = (req.headers['sec-websocket-protocol'] && wisp.options.wisp_version === 2) ? 2 : 1;
    const conn = new wisp.ServerConnection(ws, req.url, {
      TCPSocket: SafeTCPSocket,
      UDPSocket: SafeUDPSocket,
      wisp_version: wispVersion,
      ping_interval: 25
    });

    const drainWaiters = new Set();
    let drainHooked = false;
    const wakeDrain = () => {
      for (const resolve of drainWaiters) resolve();
      drainWaiters.clear();
    };
    ws.once('close', wakeDrain);
    ws.once('error', wakeDrain);

    const bufferedBytes = () => (ws.bufferedAmount || 0) + (ws._socket?.writableLength || 0);

    conn.ws.send = async data => {
      if (ws.readyState !== 1) return;
      const payload = typeof data?.serialize === 'function' ? data.serialize().bytes : data;
      try {
        ws.send(payload, { binary: true }, () => {});
      } catch {
        return;
      }
      if (bufferedBytes() <= WS_HIGH_WATER) return;
      if (!drainHooked && ws._socket) {
        drainHooked = true;
        ws._socket.on('drain', () => {
          if (bufferedBytes() <= WS_LOW_WATER) wakeDrain();
        });
      }
      while (ws.readyState === 1 && bufferedBytes() > WS_LOW_WATER) {
        await new Promise(resolve => {
          let timer;
          const done = () => {
            clearTimeout(timer);
            drainWaiters.delete(done);
            resolve();
          };
          timer = setTimeout(done, 50);
          timer.unref?.();
          drainWaiters.add(done);
        });
      }
    };

    conn.ws.close = (code, reason) => {
      try {
        if (ws.readyState === 1) ws.close(code, reason);
        else if (ws.readyState === 0) ws.terminate();
      } catch {
        try { ws.terminate(); } catch {}
      }
      conn.ws.data_queue.close();
      wakeDrain();
    };

    const origCreateStream = conn.create_stream.bind(conn);
    conn.create_stream = (streamId, type, hostname, port) => {
      if (streamId === 0 || conn.streams[streamId] != null) return;
      if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) {
        const pkt = new wispPacket.WispPacket({
          type: wispPacket.ClosePayload.type,
          stream_id: streamId,
          payload: new wispPacket.ClosePayload({ reason: wispPacket.close_reasons.HostBlocked })
        });
        void conn.ws.send(pkt);
        return;
      }
      origCreateStream(streamId, type, hostname, port);
    };

    (async () => {
      try {
        await conn.setup();
        conn.ping_task?.unref?.();
        await conn.run();
      } catch {
        try { await conn.cleanup(); } catch {}
      }
    })();
  }

  function handleUpgrade(req, socket, head) {
    wispWss.handleUpgrade(req, socket, head, ws => {
      attachWispConnection(ws, req);
    });
  }

  handleUpgrade.closeAll = () => {
    for (const client of wispWss.clients) {
      try { client.terminate(); } catch {}
    }
    try { wispWss.close(); } catch {}
  };

  return handleUpgrade;
}

export async function fetchWithTimeout(url, options = {}, { res = null, timeoutMs = 20_000 } = {}) {
  if (res?.destroyed) {
    const err = new Error('Client disconnected');
    err.name = 'AbortError';
    throw err;
  }
  const ac = new AbortController();
  let timedOut = false;
  let timer = null;
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      ac.abort(new Error('Upstream timeout'));
    }, timeoutMs);
    timer.unref?.();
  }
  const onClose = () => {
    if (res && !res.writableFinished) ac.abort(new Error('Client disconnected'));
  };
  res?.on('close', onClose);
  const detach = () => res?.off('close', onClose);

  try {
    const upstreamRes = await fetch(url, { ...options, signal: ac.signal });
    return { upstreamRes, ac, detach, isTimedOut: () => timedOut };
  } catch (err) {
    detach();
    err.isTimeout = timedOut || err.name === 'TimeoutError';
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function pipeUpstreamBody(upstreamRes, res, { ac, detach, headOnly = false } = {}) {
  try {
    if (headOnly || !upstreamRes.body) {
      try { await upstreamRes.body?.cancel?.(); } catch {}
      if (!res.writableEnded && !res.destroyed) res.end();
      return;
    }
    const nodeStream = Readable.fromWeb(upstreamRes.body);
    await pipeline(nodeStream, res, ac ? { signal: ac.signal } : undefined);
  } catch (err) {
    try { await upstreamRes.body?.cancel?.(); } catch {}
    if (res.destroyed || res.writableEnded || err?.name === 'AbortError' || err?.code === 'ERR_STREAM_PREMATURE_CLOSE') {
      if (!res.destroyed) res.destroy();
      return;
    }
    if (!res.destroyed) res.destroy();
    throw err;
  } finally {
    detach?.();
  }
}
