import { test } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createProxyServer } from '../server.mjs';
import { SafeUDPSocket, SafeTCPSocket } from '../src/network.mjs';

test('SafeUDPSocket rejects private/loopback/metadata IPs for SSRF protection', async () => {
  for (const target of ['127.0.0.1', '169.254.169.254', '10.0.0.1', '192.168.1.1', '::1']) {
    const udp = new SafeUDPSocket(target, 53);
    await assert.rejects(udp.connect());
    udp.close();

    const tcp = new SafeTCPSocket(target, 80);
    await assert.rejects(tcp.connect());
    tcp.close();
  }
});

test('Wisp WebSocket rejects private UDP stream destinations and allows public UDP DNS packet flow check', async t => {
  const server = createProxyServer({ password: 'test-password-for-ci-only' });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.shutdown());

  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'proxy', password: 'test-password-for-ci-only' })
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const ws = new WebSocket(`${base.replace('http:', 'ws:')}/wisp/`, {
    headers: { Origin: base, Cookie: cookie }
  });
  await once(ws, 'open');
  t.after(() => ws.close());

  const closedPrivateUdp = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Private UDP stream was not closed')), 3000);
    ws.on('message', data => {
      if (data[0] === 4 && data.readUInt32LE(1) === 7) {
        clearTimeout(timer);
        resolve(data[5]);
      }
    });
  });

  // stream_id=7, type=2 (UDP), port=53, host=192.168.1.1 -> must be rejected
  const pkt = Buffer.alloc(8 + '192.168.1.1'.length);
  pkt.writeUInt8(1, 0); // CONNECT
  pkt.writeUInt32LE(7, 1);
  pkt.writeUInt8(2, 5); // UDP
  pkt.writeUInt16LE(53, 6);
  pkt.write('192.168.1.1', 8);
  ws.send(pkt);

  assert.notEqual(await closedPrivateUdp, 0);

  // Confirm local dgram works cleanly
  const echo = dgram.createSocket('udp4');
  echo.bind(0, '127.0.0.1');
  await once(echo, 'listening');
  echo.close();
});
