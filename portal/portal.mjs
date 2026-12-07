const byId = id => document.getElementById(id);
let session = null;
let tsSessionCache = null;
let ghSessionCache = null;
let ghStatusError = '';
let preferredMode = 'auto';
let refreshSeq = 0;
let lastCheckedAt = 0;
let noticeTimer = null;

const TAILSCALE_URL = 'https://vynex.tailda5ac2.ts.net:10000';
const workflowUrl = 'https://github.com/IOUWDIHYUWDAIHGAWDYUGAWDUYAWGYGWDYWYDWA/github-proxy/actions/workflows/preview.yml';
const repoUrl = 'https://github.com/IOUWDIHYUWDAIHGAWDYUGAWDUYAWGYGWDYWYDWA/github-proxy';

if (byId('workflow')) byId('workflow').href = workflowUrl;
if (byId('btn-recreate')) byId('btn-recreate').href = workflowUrl;
if (byId('source')) byId('source').href = repoUrl;

const liveContainer = byId('live-container');
const offlineContainer = byId('offline-container');
const proxyFrame = byId('proxy-frame');
const noticeEl = byId('live-notice');

function showNotice(message) {
  if (!noticeEl) return;
  clearTimeout(noticeTimer);
  if (!message) {
    noticeEl.hidden = true;
    noticeEl.textContent = '';
    return;
  }
  noticeEl.textContent = message;
  noticeEl.hidden = false;
  noticeTimer = setTimeout(() => {
    noticeEl.hidden = true;
    noticeEl.textContent = '';
  }, 5000);
}

function isValidSession(candidate) {
  if (!candidate || candidate.active !== true) return false;
  let validUrl = false;
  try {
    const url = new URL(candidate.url);
    validUrl = url.protocol === 'https:' && (url.hostname.endsWith('.trycloudflare.com') || url.hostname.endsWith('.ts.net')) && !url.username && !url.password;
  } catch {}
  const remaining = Date.parse(candidate.expiresAt) - Date.now();
  return validUrl && Number.isFinite(remaining) && remaining > 0;
}

async function fetchJsonSafe(url, { timeoutMs = 6000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
    const raw = await res.text().catch(() => '');
    let data = null;
    if (raw) {
      try { data = JSON.parse(raw); } catch { data = null; }
    }
    return { ok: res.ok, status: res.status, data, raw };
  } finally {
    clearTimeout(timer);
  }
}

async function checkTailscale() {
  try {
    const res = await fetchJsonSafe(`${TAILSCALE_URL}/healthz?t=${Date.now()}`, { timeoutMs: 1500 });
    if (res.ok && res.data?.status === 'ok' && res.data?.mode === 'tailscale') {
      return {
        active: true,
        url: TAILSCALE_URL,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        mode: 'tailscale'
      };
    }
  } catch {}
  return null;
}

async function fetchCloudStatus() {
  try {
    const res = await fetchJsonSafe(`status.json?t=${Date.now()}`, { timeoutMs: 6000 });
    if (!res.ok) {
      return { session: null, error: `Durum bilgisi alınamadı (HTTP ${res.status}).` };
    }
    if (!res.data || typeof res.data !== 'object') {
      return { session: null, error: 'Durum dosyası okunamadı (JSON yerine HTML/geçersiz yanıt döndü).' };
    }
    return { session: res.data, error: '' };
  } catch (err) {
    const msg = err?.name === 'AbortError'
      ? 'Durum kontrolü zaman aşımına uğradı.'
      : 'Durum bilgisi alınamadı. İnternet bağlantını kontrol et.';
    return { session: null, error: msg };
  }
}

function updateModeButtons() {
  const tsBtn = byId('btn-mode-tailscale');
  const cloudBtn = byId('btn-mode-cloud');
  const isTailscale = session?.mode === 'tailscale' && isValidSession(session);
  const isCloud = session?.mode !== 'tailscale' && isValidSession(session);
  if (tsBtn) {
    tsBtn.classList.toggle('active', isTailscale);
    tsBtn.classList.toggle('is-online', isValidSession(tsSessionCache));
    tsBtn.setAttribute('aria-pressed', String(isTailscale));
  }
  if (cloudBtn) {
    cloudBtn.classList.toggle('active', isCloud);
    cloudBtn.classList.toggle('is-online', isValidSession(ghSessionCache));
    cloudBtn.setAttribute('aria-pressed', String(isCloud));
  }
}

function render() {
  const active = isValidSession(session);
  const remaining = active ? Date.parse(session.expiresAt) - Date.now() : 0;

  byId('status')?.classList.toggle('ready', active);
  if (byId('status')) byId('status').textContent = active ? 'Önizleme aktif' : 'Önizleme kapalı';
  updateModeButtons();

  if (active) {
    liveContainer.hidden = false;
    offlineContainer.hidden = true;

    if (proxyFrame.getAttribute('data-loaded-url') !== session.url) {
      proxyFrame.src = session.url;
      proxyFrame.setAttribute('data-loaded-url', session.url);
    }

    try {
      const urlObj = new URL(session.url);
      byId('live-domain-badge').textContent = urlObj.hostname;
    } catch {
      byId('live-domain-badge').textContent = session.url;
    }

    byId('btn-external').href = session.url;

    if (session.mode === 'tailscale') {
      byId('live-countdown').textContent = '· 🏠 Ev PC Aktif';
    } else {
      const remMinutes = Math.max(1, Math.ceil(remaining / 60000));
      const hours = Math.floor(remMinutes / 60);
      const mins = remMinutes % 60;
      const timeStr = hours > 0 ? `${hours} saat ${mins} dakika kaldı` : `${mins} dakika kaldı`;
      byId('live-countdown').textContent = `· ⏰ ${timeStr}`;
    }
  } else {
    liveContainer.hidden = true;
    offlineContainer.hidden = false;
    proxyFrame.removeAttribute('data-loaded-url');
    if (proxyFrame.getAttribute('src') && proxyFrame.getAttribute('src') !== 'about:blank') {
      proxyFrame.src = 'about:blank';
    }
    showNotice('');

    if (ghStatusError) {
      byId('session-title').textContent = 'Bağlantı durumu okunamadı.';
      byId('session-description').textContent = ghStatusError;
      byId('expiry').textContent = 'Birkaç saniye sonra tekrar deneyebilir veya GitHub Actions sayfasını kontrol edebilirsiniz.';
    } else if (preferredMode === 'tailscale' && !isValidSession(tsSessionCache)) {
      byId('session-title').textContent = 'Ev Bilgisayarı çevrimdışı.';
      byId('session-description').textContent = 'Tailscale bağlantısı kurulamadı ve aktif GitHub Bulut tüneli bulunamadı. Aşağıdan yeni oturum oluşturabilirsin.';
      byId('expiry').textContent = 'Ev bilgisayarın açıldığında veya Actions oturumu başladığında ekran otomatik açılır.';
    } else {
      byId('session-title').textContent = 'Oturum kapalı veya bekleniyor.';
      byId('session-description').textContent = 'Proxy tüneli şu anda çevrimdışı. "Yeni oturum / domain oluştur" butonuna tıklayarak Actions üzerinden oturum başlatabilirsiniz.';
      byId('expiry').textContent = 'Yeni oturum otomatik zamanlayıcı veya manuel tetikleme bekliyor.';
    }
  }
}

function selectBestSession() {
  const tsOk = isValidSession(tsSessionCache);
  const ghOk = isValidSession(ghSessionCache);
  if (preferredMode === 'cloud') {
    if (ghOk) return ghSessionCache;
    if (tsOk) {
      showNotice('GitHub Bulut oturumu kapalı — Ev PC (Tailscale) kullanılıyor.');
      return tsSessionCache;
    }
    return null;
  }
  if (preferredMode === 'tailscale') {
    if (tsOk) return tsSessionCache;
    if (ghOk) {
      showNotice('Ev PC (Tailscale) çevrimdışı — GitHub Bulut kullanılıyor.');
      return ghSessionCache;
    }
    return null;
  }
  if (tsOk) return tsSessionCache;
  if (ghOk) return ghSessionCache;
  return null;
}

async function refresh() {
  const seq = ++refreshSeq;
  lastCheckedAt = Date.now();
  const refreshBtn = byId('refresh');
  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = 'Kontrol ediliyor…';
  }

  const tsPromise = checkTailscale().then(val => {
    if (seq !== refreshSeq) return val;
    tsSessionCache = val;
    updateModeButtons();
    return val;
  });

  const cloudPromise = fetchCloudStatus().then(res => {
    if (seq !== refreshSeq) return res;
    ghSessionCache = res.session;
    ghStatusError = res.error;
    updateModeButtons();
    return res;
  });

  try {
    if (preferredMode === 'cloud') {
      await cloudPromise;
      if (seq !== refreshSeq) return;
      session = selectBestSession();
      render();
      await tsPromise;
      if (seq !== refreshSeq) return;
      if (!session) {
        session = selectBestSession();
        render();
      }
      return;
    }

    if (preferredMode === 'tailscale') {
      const ts = await tsPromise;
      if (seq !== refreshSeq) return;
      if (ts) {
        session = ts;
        showNotice('');
        render();
        return;
      }
      await cloudPromise;
      if (seq !== refreshSeq) return;
      session = selectBestSession();
      render();
      return;
    }

    // Auto mode: render immediately if Tailscale responds first, or within 350ms after Cloud status arrives
    let tsDone = false;
    tsPromise.then(() => { tsDone = true; });

    await Promise.race([
      Promise.allSettled([tsPromise, cloudPromise]),
      cloudPromise.then(async res => {
        if (isValidSession(res.session) && !tsDone) {
          await new Promise(r => setTimeout(r, 350));
        } else {
          await tsPromise;
        }
      })
    ]);

    if (seq !== refreshSeq) return;
    session = selectBestSession();
    render();

    if (!tsDone) {
      await tsPromise;
      if (seq !== refreshSeq) return;
      if (!isValidSession(session)) {
        session = selectBestSession();
        render();
      }
    }
  } finally {
    if (seq === refreshSeq && refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.textContent = 'Durumu yenile ↻';
    }
  }
}

byId('btn-fullscreen')?.addEventListener('click', async () => {
  try {
    if (document.fullscreenElement === liveContainer) await document.exitFullscreen();
    else await liveContainer.requestFullscreen();
  } catch (err) {
    showNotice('Bu tarayıcı tam ekranı desteklemiyor.');
    console.error('Tam ekran hatası:', err);
  }
});

document.addEventListener('fullscreenchange', () => {
  const btn = byId('btn-fullscreen');
  if (btn) btn.textContent = document.fullscreenElement === liveContainer ? '✕ Tam Ekrandan Çık' : '⛶ Tam Ekran';
});

byId('btn-mode-tailscale')?.addEventListener('click', () => {
  const alreadyTailscale = session?.mode === 'tailscale' && isValidSession(session);
  preferredMode = 'tailscale';
  showNotice('');
  if (!alreadyTailscale && isValidSession(tsSessionCache)) {
    session = tsSessionCache;
    render();
    if (Date.now() - lastCheckedAt > 5000) refresh();
  } else {
    refresh();
  }
});

byId('btn-mode-cloud')?.addEventListener('click', () => {
  const alreadyCloud = session?.mode !== 'tailscale' && isValidSession(session);
  preferredMode = 'cloud';
  showNotice('');
  if (!alreadyCloud && isValidSession(ghSessionCache)) {
    session = ghSessionCache;
    render();
    if (Date.now() - lastCheckedAt > 5000) refresh();
  } else {
    refresh();
  }
});

byId('btn-reload')?.addEventListener('click', () => {
  if (!session?.url) return;
  const target = session.url;
  proxyFrame.src = 'about:blank';
  requestAnimationFrame(() => {
    if (session?.url === target) proxyFrame.src = target;
  });
});

byId('refresh')?.addEventListener('click', refresh);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Date.now() - lastCheckedAt > 15_000) {
    refresh();
  }
});

refresh();
setInterval(() => {
  if (isValidSession(session)) render();
  else if (Date.now() - lastCheckedAt >= 30_000) refresh();
}, 15_000);
