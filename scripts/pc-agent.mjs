import express from 'express';
import { exec } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';

const PORT = Number(process.env.PC_AGENT_PORT || 10000);
const PC_PASSWORD = process.env.PC_PASSWORD || 'therealvynex@hmet355';

const digest = value => createHash('sha256').update(String(value || '')).digest();
const equal = (a, b) => timingSafeEqual(digest(a), digest(b));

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
  const pass = req.headers['x-pc-password'] || req.body?.password;
  if (!pass || !equal(pass, PC_PASSWORD)) {
    return res.status(401).json({ error: 'Bilgisayar kontrol şifresi hatalı.' });
  }
  next();
}

app.post('/pc/status', requirePcAuth, (req, res) => {
  exec('powershell -NoProfile -Command "if ((Get-Service -Name SunshineService -ErrorAction SilentlyContinue).Status -eq \'Running\' -or (Get-Process -Name sunshine -ErrorAction SilentlyContinue)) { \'Running\' } else { \'Stopped\' }"', (err, stdout) => {
    const sunshineStatus = (stdout || '').trim() || 'Unknown';
    res.json({
      ok: true,
      hostname: 'vynex',
      tailscaleIp: '100.66.11.80',
      tailscaleDomain: 'vynex.tailda5ac2.ts.net',
      sunshineStatus,
      sunshineWebUi: 'https://100.66.11.80:47990'
    });
  });
});

app.post('/pc/start-sunshine', requirePcAuth, (req, res) => {
  exec('powershell -NoProfile -Command "Start-Service -Name SunshineService -ErrorAction Stop"', err => {
    if (!err) return res.json({ ok: true, message: 'Sunshine servisi başlatıldı.' });
    exec('powershell -NoProfile -Command "Start-Process -FilePath \'C:\\Program Files\\Sunshine\\sunshine.exe\' -WindowStyle Hidden"', err2 => {
      if (err2) return res.status(500).json({ error: 'Sunshine başlatılamadı: ' + err2.message });
      res.json({ ok: true, message: 'Sunshine uygulaması başlatıldı.' });
    });
  });
});

app.post('/pc/shutdown', requirePcAuth, (req, res) => {
  res.json({ ok: true, message: 'Bilgisayar 5 saniye içinde kapatılıyor...' });
  setTimeout(() => {
    exec('shutdown /s /t 5 /c "GitHub Proxy üzerinden uzaktan kapatma"');
  }, 300);
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`PC Kontrol Ajanı hazır: http://127.0.0.1:${PORT} (Tailscale: https://vynex.tailda5ac2.ts.net:${PORT})`);
});
