import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TUN_DIR = join(__dirname, 'tun');
const TUN2SOCKS_EXE = join(TUN_DIR, 'tun2socks-windows-amd64.exe');
const WINTUN_DLL = join(TUN_DIR, 'wintun.dll');

function formatIpv6Bytes(buf) {
  const parts = [];
  for (let i = 0; i < 16; i += 2) {
    parts.push(buf.readUInt16BE(i).toString(16));
  }
  return parts.join(':');
}

export function parseSocksAddress(buf, offset) {
  if (offset >= buf.length) return null;
  const atyp = buf[offset];
  let pos = offset + 1;
  let host;

  if (atyp === 0x01) {
    if (pos + 4 + 2 > buf.length) return null;
    host = `${buf[pos]}.${buf[pos + 1]}.${buf[pos + 2]}.${buf[pos + 3]}`;
    pos += 4;
  } else if (atyp === 0x03) {
    if (pos + 1 > buf.length) return null;
    const len = buf[pos++];
    if (pos + len + 2 > buf.length) return null;
    host = buf.subarray(pos, pos + len).toString('utf8');
    pos += len;
  } else if (atyp === 0x04) {
    if (pos + 16 + 2 > buf.length) return null;
    host = formatIpv6Bytes(buf.subarray(pos, pos + 16));
    pos += 16;
  } else {
    return { unsupported: true };
  }

  const port = buf.readUInt16BE(pos);
  pos += 2;
  return { atyp, host, port, nextOffset: pos };
}

export function encodeSocksUdpPacket(host, port, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const ipKind = net.isIP(host);
  let header;

  if (ipKind === 4) {
    header = Buffer.allocUnsafe(10);
    header[0] = 0; header[1] = 0; header[2] = 0; header[3] = 0x01;
    const octets = host.split('.');
    for (let i = 0; i < 4; i++) header[4 + i] = Number(octets[i]) & 0xff;
    header.writeUInt16BE(port, 8);
  } else {
    const domainBuf = Buffer.from(host, 'utf8');
    header = Buffer.allocUnsafe(7 + domainBuf.length);
    header[0] = 0; header[1] = 0; header[2] = 0; header[3] = 0x03;
    header[4] = domainBuf.length;
    domainBuf.copy(header, 5);
    header.writeUInt16BE(port, 5 + domainBuf.length);
  }
  return Buffer.concat([header, data]);
}

function readExactOrMore(socket) {
  return new Promise((resolve, reject) => {
    const onData = chunk => {
      cleanup();
      resolve(chunk);
    };
    const onEnd = () => { cleanup(); resolve(null); };
    const onErr = err => { cleanup(); reject(err); };
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onErr);
    };
    socket.once('data', onData);
    socket.once('end', onEnd);
    socket.once('error', onErr);
  });
}

export function createSocks5Server({ pool, pipeStreamToSocket, safeCloseStream, recordTraffic }) {
  const activeUdpRelays = new Set();

  const server = net.createServer(async clientSocket => {
    clientSocket.setNoDelay(true);
    clientSocket.on('error', () => {});

    try {
      let buf = await readExactOrMore(clientSocket);
      if (!buf || buf.length < 2 || buf[0] !== 0x05) {
        clientSocket.destroy();
        return;
      }

      const nMethods = buf[1];
      while (buf.length < 2 + nMethods) {
        const more = await readExactOrMore(clientSocket);
        if (!more) { clientSocket.destroy(); return; }
        buf = Buffer.concat([buf, more]);
      }

      // 0x00 = No Authentication Required
      clientSocket.write(Buffer.from([0x05, 0x00]));
      let reqBuf = buf.subarray(2 + nMethods);

      while (reqBuf.length < 7) {
        const more = await readExactOrMore(clientSocket);
        if (!more) { clientSocket.destroy(); return; }
        reqBuf = Buffer.concat([reqBuf, more]);
      }

      let parsed = parseSocksAddress(reqBuf, 3);
      while (!parsed) {
        const more = await readExactOrMore(clientSocket);
        if (!more) { clientSocket.destroy(); return; }
        reqBuf = Buffer.concat([reqBuf, more]);
        parsed = parseSocksAddress(reqBuf, 3);
      }

      if (reqBuf[0] !== 0x05 || parsed.unsupported) {
        clientSocket.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        return;
      }

      const cmd = reqBuf[1];
      const leftover = reqBuf.subarray(parsed.nextOffset);

      if (cmd === 0x01) {
        // TCP CONNECT
        let closedBeforeConnect = false;
        const markClosed = () => { closedBeforeConnect = true; };
        clientSocket.once('close', markClosed);
        clientSocket.pause();

        try {
          recordTraffic?.({ totalDelta: 1 });
          const { stream, channel } = await pool.openTcpStream(parsed.host, parsed.port);
          clientSocket.off('close', markClosed);

          if (closedBeforeConnect || clientSocket.destroyed) {
            safeCloseStream(stream, 0x02);
            return;
          }

          clientSocket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          pipeStreamToSocket(stream, clientSocket, channel, `${parsed.host}:${parsed.port}`, leftover);
          if (!clientSocket.destroyed) clientSocket.resume();
        } catch {
          clientSocket.off('close', markClosed);
          if (!clientSocket.destroyed) {
            clientSocket.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          }
        }
        return;
      }

      if (cmd === 0x03) {
        // UDP ASSOCIATE (RFC 1928) -> Roblox Player & Oyun/DNS UDP trafiği!
        const udpSock = dgram.createSocket('udp4');
        const udpStreams = new Map();
        const pendingOpens = new Map();
        let clientEndpoint = null;
        let relayClosed = false;

        const closeAllUdp = () => {
          if (relayClosed) return;
          relayClosed = true;
          activeUdpRelays.delete(closeAllUdp);
          for (const entry of udpStreams.values()) {
            clearTimeout(entry.idleTimer);
            safeCloseStream(entry.stream, 0x02);
          }
          udpStreams.clear();
          pendingOpens.clear();
          try { udpSock.close(); } catch {}
          if (!clientSocket.destroyed) clientSocket.destroy();
        };

        activeUdpRelays.add(closeAllUdp);
        clientSocket.on('close', closeAllUdp);
        clientSocket.on('error', closeAllUdp);
        udpSock.on('error', () => {});

        await new Promise((resolve, reject) => {
          udpSock.once('error', reject);
          udpSock.bind(0, '127.0.0.1', resolve);
        });

        if (relayClosed) {
          closeAllUdp();
          return;
        }

        const relayAddr = udpSock.address();
        const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, (relayAddr.port >> 8) & 0xff, relayAddr.port & 0xff]);
        clientSocket.write(reply);

        const getOrOpenUdpStream = async (dstHost, dstPort) => {
          const key = `${dstHost}:${dstPort}`;
          const existing = udpStreams.get(key);
          if (existing && existing.stream.open) {
            clearTimeout(existing.idleTimer);
            existing.idleTimer = setTimeout(() => {
              udpStreams.delete(key);
              safeCloseStream(existing.stream, 0x02);
              recordTraffic?.({ activeDelta: -1 });
            }, 60_000);
            existing.idleTimer.unref();
            return existing;
          }

          if (pendingOpens.has(key)) {
            return await pendingOpens.get(key);
          }

          const openJob = (async () => {
            recordTraffic?.({ totalDelta: 1 });
            const { stream } = await pool.openUdpStream(dstHost, dstPort);
            if (relayClosed) {
              safeCloseStream(stream, 0x02);
              return null;
            }

            const entry = { stream, idleTimer: null };
            recordTraffic?.({ activeDelta: 1, target: `${key} [UDP]` });

            const resetTimer = () => {
              clearTimeout(entry.idleTimer);
              entry.idleTimer = setTimeout(() => {
                if (udpStreams.get(key) === entry) {
                  udpStreams.delete(key);
                  safeCloseStream(stream, 0x02);
                  recordTraffic?.({ activeDelta: -1 });
                }
              }, 60_000);
              entry.idleTimer.unref();
            };

            resetTimer();

            stream.onmessage = data => {
              if (relayClosed || !clientEndpoint) return;
              resetTimer();
              const byteLen = data.byteLength || data.length || 0;
              recordTraffic?.({ down: byteLen });
              const pkt = encodeSocksUdpPacket(dstHost, dstPort, data);
              try {
                udpSock.send(pkt, clientEndpoint.port, clientEndpoint.address);
              } catch {}
            };

            stream.onclose = () => {
              clearTimeout(entry.idleTimer);
              if (udpStreams.get(key) === entry) {
                udpStreams.delete(key);
                recordTraffic?.({ activeDelta: -1 });
              }
            };

            udpStreams.set(key, entry);
            return entry;
          })();

          pendingOpens.set(key, openJob);
          try {
            return await openJob;
          } finally {
            if (pendingOpens.get(key) === openJob) {
              pendingOpens.delete(key);
            }
          }
        };

        udpSock.on('message', async (msg, rinfo) => {
          if (relayClosed || msg.length < 8) return;
          if (msg[0] !== 0x00 || msg[1] !== 0x00 || msg[2] !== 0x00) return; // FRAG != 0 atlanır

          const addr = parseSocksAddress(msg, 3);
          if (!addr || addr.unsupported) return;

          clientEndpoint = { address: rinfo.address, port: rinfo.port };
          const payload = msg.subarray(addr.nextOffset);
          if (payload.length === 0) return;

          recordTraffic?.({ up: payload.length, target: `${addr.host}:${addr.port} [UDP]` });

          try {
            const entry = await getOrOpenUdpStream(addr.host, addr.port);
            if (entry && entry.stream.open && !relayClosed) {
              entry.stream.send(new Uint8Array(payload));
            }
          } catch {}
        });

        return;
      }

      // Desteklenmeyen komut (BIND vs.)
      clientSocket.end(Buffer.from([0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
    } catch {
      if (!clientSocket.destroyed) clientSocket.destroy();
    }
  });

  server.closeAllRelays = () => {
    for (const closeFn of [...activeUdpRelays]) {
      closeFn();
    }
  };

  return server;
}

function getDefaultGatewayWindows() {
  const out = execSync('route print 0.0.0.0', { encoding: 'utf8' });
  for (const line of out.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 4 && parts[0] === '0.0.0.0' && parts[1] === '0.0.0.0' && net.isIPv4(parts[2])) {
      return parts[2];
    }
  }
  throw new Error('Fiziksel ağ geçidi (default gateway) bulunamadı.');
}

function getInterfaceIndexWindows(alias) {
  try {
    const out = execSync('netsh interface ipv4 show interfaces', { encoding: 'utf8' });
    const target = alias.toLowerCase();
    for (const line of out.split(/\r?\n/)) {
      if (line.toLowerCase().includes(target)) {
        const match = line.trim().match(/^(\d+)\s+/);
        if (match) return Number(match[1]);
      }
    }
  } catch {}
  return null;
}

export async function startTunManager({ tunnelUrl, socksPort, extraBypassIps = [] }) {
  if (process.platform !== 'win32') {
    throw new Error('Tam TUN VPN modu yalnızca Windows üzerinde desteklenir.');
  }
  if (!fs.existsSync(TUN2SOCKS_EXE) || !fs.existsSync(WINTUN_DLL)) {
    throw new Error(`TUN bileşenleri bulunamadı (${TUN_DIR}).`);
  }

  try {
    execSync('net session', { stdio: 'ignore' });
  } catch {
    throw new Error('Tam Oyun/Roblox VPN modu için Yönetici (Administrator) izni gereklidir.');
  }

  console.log('   [1/4] Ağ geçidi ve tünel IP kontrol ediliyor...');
  const ifaceName = 'GitHubVPN';
  const gateway = getDefaultGatewayWindows();
  const tunnelHost = new URL(tunnelUrl).hostname;

  const bypassIps = new Set(extraBypassIps.filter(ip => net.isIPv4(ip)));
  try {
    const resolved = await Promise.race([
      dns.resolve4(tunnelHost),
      new Promise((_, rej) => setTimeout(() => rej(new Error('DNS timeout')), 3000))
    ]);
    for (const ip of resolved) bypassIps.add(ip);
  } catch {}
  if (net.isIPv4(tunnelHost)) bypassIps.add(tunnelHost);

  const addedRoutes = [];
  let tunProc = null;
  let cleanedUp = false;

  const stop = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    for (const delCmd of addedRoutes.reverse()) {
      try { execSync(delCmd, { stdio: 'ignore' }); } catch {}
    }
    if (tunProc && !tunProc.killed) {
      try { tunProc.kill('SIGTERM'); } catch {}
      try { execSync(`taskkill /PID ${tunProc.pid} /T /F`, { stdio: 'ignore' }); } catch {}
    }
  };

  try {
    try { execSync('taskkill /IM tun2socks-windows-amd64.exe /F', { stdio: 'ignore' }); } catch {}

    console.log(`   [2/4] Tünel bypass rotaları ekleniyor (${[...bypassIps].join(', ') || 'yok'} -> ${gateway})...`);
    // Cloudflare tünel IP'lerini fiziksel ağ geçidine sabitle (döngü önleme)
    for (const ip of bypassIps) {
      try { execSync(`route delete ${ip} mask 255.255.255.255`, { stdio: 'ignore' }); } catch {}
      execSync(`route add ${ip} mask 255.255.255.255 ${gateway} metric 5`, { stdio: 'ignore' });
      addedRoutes.push(`route delete ${ip} mask 255.255.255.255`);
    }

    console.log('   [3/4] Wintun + tun2socks başlatılıyor...');
    tunProc = spawn(
      TUN2SOCKS_EXE,
      [
        '--device', `tun://${ifaceName}`,
        '--proxy', `socks5://127.0.0.1:${socksPort}`,
        '--tcp-auto-tuning',
        '--udp-timeout', '60s',
        '--loglevel', 'info'
      ],
      {
        cwd: TUN_DIR,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      }
    );

    let stderrBuf = '';
    tunProc.stdout?.on('data', chunk => { stderrBuf += chunk.toString(); });
    tunProc.stderr?.on('data', chunk => { stderrBuf += chunk.toString(); });

    // GitHubVPN Wintun arayüzünün oluşmasını bekle (netsh ~15ms, en fazla 10 sn)
    let ifIndex = null;
    for (let i = 0; i < 40; i++) {
      if (tunProc.exitCode !== null) {
        throw new Error(`tun2socks başlatılamadı (${tunProc.exitCode}): ${stderrBuf.trim()}`);
      }
      ifIndex = getInterfaceIndexWindows(ifaceName);
      if (ifIndex) break;
      await new Promise(r => setTimeout(r, 250));
    }

    if (!ifIndex) {
      throw new Error(`GitHubVPN sanal ağ bağdaştırıcısı oluşturulamadı. Çıktı: ${stderrBuf.trim()}`);
    }

    console.log(`   [4/4] GitHubVPN (Idx=${ifIndex}) IP ve DNS atanıyor...`);
    await new Promise(r => setTimeout(r, 200));
    execSync(`netsh interface ipv4 set address name="${ifaceName}" static 198.18.0.1 255.255.255.0`, { stdio: 'ignore' });
    execSync(`netsh interface ipv4 set dnsservers name="${ifaceName}" static 1.1.1.1 validate=no`, { stdio: 'ignore' });
    try { execSync('route delete 0.0.0.0 mask 128.0.0.0 198.18.0.2', { stdio: 'ignore' }); } catch {}
    try { execSync('route delete 128.0.0.0 mask 128.0.0.0 198.18.0.2', { stdio: 'ignore' }); } catch {}
    execSync(`route add 0.0.0.0 mask 128.0.0.0 198.18.0.2 metric 5 if ${ifIndex}`, { stdio: 'ignore' });
    addedRoutes.push('route delete 0.0.0.0 mask 128.0.0.0 198.18.0.2');
    execSync(`route add 128.0.0.0 mask 128.0.0.0 198.18.0.2 metric 5 if ${ifIndex}`, { stdio: 'ignore' });
    addedRoutes.push('route delete 128.0.0.0 mask 128.0.0.0 198.18.0.2');

    return { stop, ifaceName, bypassIps: [...bypassIps], gateway };
  } catch (err) {
    stop();
    throw err;
  }
}
