const byId = id => document.getElementById(id);
let session, tsSessionCache = null, ghSessionCache = null, preferredMode = 'auto';
const TAILSCALE_URL = 'https://vynex.tailda5ac2.ts.net:10000';
const workflowUrl = 'https://github.com/IOUWDIHYUWDAIHGAWDYUGAWDUYAWGYGWDYWYDWA/github-proxy/actions/workflows/preview.yml';

byId('workflow').href = workflowUrl;
byId('btn-recreate').href = workflowUrl;
byId('source').href = 'https://github.com/IOUWDIHYUWDAIHGAWDYUGAWDUYAWGYGWDYWYDWA/github-proxy';

const liveContainer = byId('live-container');
const offlineContainer = byId('offline-container');
const proxyFrame = byId('proxy-frame');

// Tam ekran geçişi
byId('btn-fullscreen').addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await liveContainer.requestFullscreen();
    }
  } catch (err) {
    console.error('Tam ekran hatası:', err);
  }
});

// Mod değiştirme butonları (Ev PC Tailscale <-> GitHub Bulut)
byId('btn-mode-tailscale')?.addEventListener('click', () => {
  preferredMode = 'tailscale';
  if (tsSessionCache) { session = tsSessionCache; render(); }
  else { refresh(); }
});

byId('btn-mode-cloud')?.addEventListener('click', () => {
  preferredMode = 'cloud';
  if (ghSessionCache) { session = ghSessionCache; render(); }
  else { refresh(); }
});

// İframe yenileme
byId('btn-reload').addEventListener('click', () => {
  if (session?.url) {
    proxyFrame.src = session.url;
  }
});

function render() {
  let validUrl = false;
  try {
    const url = new URL(session?.url);
    validUrl = url.protocol === 'https:' && (url.hostname.endsWith('.trycloudflare.com') || url.hostname.endsWith('.ts.net')) && !url.username && !url.password;
  } catch {}

  const remaining = Date.parse(session?.expiresAt) - Date.now();
  const active = session?.active === true && validUrl && Number.isFinite(remaining) && remaining > 0;

  byId('status').classList.toggle('ready', active);
  byId('status').textContent = active ? 'Önizleme aktif' : 'Önizleme kapalı';

  if (active) {
    // Canlı gömülü proxy penceresini GitHub Pages üzerinde aç
    liveContainer.hidden = false;
    offlineContainer.hidden = true;

    // Sadece URL değiştiğinde veya boş olduğunda ata (sürekli yenilenmeyi önle)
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

    const remMinutes = Math.ceil(remaining / 60000);
    const hours = Math.floor(remMinutes / 60);
    const mins = remMinutes % 60;
    const timeStr = hours > 0 ? `${hours} saat ${mins} dakika kaldı` : `${mins} dakika kaldı`;
    byId('live-countdown').textContent = `· ⏰ ${timeStr}`;

  } else {
    // Oturum kapalıysa gömülü pencereyi gizle, bilgilendirme kartını göster
    liveContainer.hidden = true;
    offlineContainer.hidden = false;
    proxyFrame.removeAttribute('data-loaded-url');
    proxyFrame.src = 'about:blank';

    byId('session-title').textContent = 'Oturum kapalı veya bekleniyor.';
    byId('session-description').textContent = 'Proxy tüneli şu anda çevrimdışı. "Yeni oturum / domain oluştur" butonuna tıklayarak Actions üzerinden oturum başlatabilirsiniz.';
    byId('expiry').textContent = 'Yeni oturum otomatik zamanlayıcı veya manuel tetikleme bekliyor.';
  }
}

async function checkTailscale() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`${TAILSCALE_URL}/healthz?t=${Date.now()}`, { cache: 'no-store', signal: controller.signal });
    if (!res.ok) return null;
    const data = await res.json();
    if (data?.status === 'ok' && data?.mode === 'tailscale') {
      return {
        active: true,
        url: TAILSCALE_URL,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
        mode: 'tailscale'
      };
    }
  } catch {} finally {
    clearTimeout(timer);
  }
  return null;
}

async function refresh() {
  try {
    const [tsSession, ghRes] = await Promise.allSettled([
      checkTailscale(),
      fetch(`status.json?t=${Date.now()}`, { cache: 'no-store' }).then(r => r.ok ? r.json() : null)
    ]);

    tsSessionCache = tsSession.status === 'fulfilled' ? tsSession.value : null;
    ghSessionCache = ghRes.status === 'fulfilled' ? ghRes.value : null;

    if (preferredMode === 'cloud' && ghSessionCache) {
      session = ghSessionCache;
    } else if (tsSessionCache) {
      session = tsSessionCache;
    } else if (ghSessionCache) {
      session = ghSessionCache;
    } else {
      session = null;
    }
    render();
  } catch {
    session = null;
    render();
    byId('session-description').textContent = 'Durum bilgisi alınamadı. Biraz sonra tekrar deneyin veya GitHub Actions sayfasını kontrol edin.';
  }
}

byId('refresh').addEventListener('click', refresh);
await refresh();
setInterval(render, 1000);
