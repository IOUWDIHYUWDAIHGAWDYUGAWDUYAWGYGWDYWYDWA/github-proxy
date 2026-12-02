import { addressToUrl } from './address.mjs';
import { downloadName, saveDownload } from './download.mjs';
const el = id => document.getElementById(id);
let frame, controller, initialized, isAuthenticated = false;
let authRevision = 0;
const setError = (id, error) => el(id).textContent = error?.message || String(error || '');

async function api(path, body) {
  const response = await fetch(`/api/${path}`, { method: body ? 'POST' : 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Bağlantı kurulamadı.');
  return result;
}

function ensureFrame() {
  if (frame) return frame;
  frame = controller.createFrame();
  frame.frame.title = 'Proxy üzerinden açılan web sitesi';
  
  // Cloudflare Turnstile, HidenCloud ve bot korumalarını geçmek için tam izinli sandbox
  frame.frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-modals allow-top-navigation-by-user-activation allow-popups-to-escape-sandbox allow-storage-access-by-user-activation');
  frame.frame.setAttribute('allow', 'fullscreen; clipboard-read; clipboard-write; camera; microphone');
  frame.frame.setAttribute('loading', 'eager');

  const patchFrameStealth = () => {
    try {
      const win = frame.frame.contentWindow;
      if (win) {
        try {
          Object.defineProperty(win.navigator, 'webdriver', {
            get: () => undefined,
            configurable: true
          });
          delete win.navigator.__proto__.webdriver;
        } catch {}

        if (!win.chrome) {
          win.chrome = {
            runtime: {},
            loadTimes: () => {},
            csi: () => {},
            app: { isInstalled: false }
          };
        }
      }
    } catch {}
  };

  frame.frame.addEventListener('load', () => {
    patchFrameStealth();
    el('page-status').textContent = 'Sayfa yüklendi';
    try { el('address').value = frame.url.href; } catch { }
    frame.frame.contentDocument?.addEventListener('click', async event => {
      const anchor = event.target.closest?.('a[download]');
      if (!anchor) return;
      event.preventDefault(); event.stopImmediatePropagation();
      try {
        let url = anchor.href;
        if (url.startsWith(location.origin + '/proxy/')) url = controller.decodeUrl(url);
        const response = await frame.frame.contentWindow.fetch(url);
        if (!response.ok) throw new Error(`Dosya indirilemedi (${response.status}).`);
        const filename = downloadName(response.headers.get('content-disposition'), anchor.getAttribute('download') || new URL(url).pathname.split('/').pop());
        await saveDownload(response.body, filename, response.headers.get('content-type'));
      } catch (error) { setError('browser-error', error); }
    }, { capture: true });
  });
  el('viewport').append(frame.frame);
  return frame;
}

function setAuthenticated(authenticated) {
  isAuthenticated = authenticated;
  el('login-card').hidden = authenticated;
  el('browser').hidden = !authenticated;
  el('logout').hidden = !authenticated;
  const mcPanel = el('minecraft-panel');
  if (mcPanel) mcPanel.hidden = !authenticated;
  const pcPanel = el('pc-panel');
  if (pcPanel) pcPanel.hidden = !authenticated;

  el('status').textContent = authenticated ? 'Oturum açık' : 'Giriş bekleniyor';
  el('status').classList.toggle('ready', authenticated);
  if (!authenticated) {
    frame?.frame.remove();
    frame = undefined;
    document.body.classList.remove('browsing');
    el('empty-state').hidden = false;
    if (el('mc-viewport')) el('mc-viewport').hidden = true;
    if (el('mc-frame')) el('mc-frame').src = 'about:blank';
  } else {
    if (el('mc-proxy-url')) el('mc-proxy-url').textContent = location.origin;
    // Giriş yapıldığı an motoru ve frame'i anında hazırla (Instant Ready)
    initialized ||= initialize().then(() => {
      ensureFrame();
    }).catch(error => {
      initialized = undefined;
      setError('browser-error', error);
    });
  }
}

async function initialize() {
  if (!window.isSecureContext || !('serviceWorker' in navigator) || !('SharedWorker' in window)) {
    throw new Error('HTTPS veya localhost üzerinden güncel masaüstü Chrome/Edge/Firefox kullan.');
  }

  const { ScramjetController } = window.$scramjetLoadController();
  controller = new ScramjetController({
    prefix: '/proxy/',
    flags: { interceptDownloads: true },
    files: {
      wasm: '/scramjet/scramjet.wasm.wasm',
      all: '/scramjet/scramjet.all.js',
      sync: '/scramjet/scramjet.sync.js'
    }
  });

  controller.addEventListener('download', event => {
    saveDownload(event.download.body, event.download.filename || new URL(event.download.url).pathname.split('/').pop(), event.download.type).catch(error => setError('browser-error', error));
  });

  await controller.init();
  await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
  await navigator.serviceWorker.ready;

  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Proxy başlatılamadı. Sayfayı yenileyip tekrar dene.')), 10_000);
      navigator.serviceWorker.addEventListener('controllerchange', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  }

  const transport = new window.BareMux.BareMuxConnection('/baremux/worker.js');
  const endpoint = new URL('/wisp/', location.href);
  endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  await transport.setTransport('/epoxy/index.mjs', [{ wisp: endpoint.href }]);
}

// Sayfa açılır açılmaz arka planda Wasm, worker ve service worker'ı hemen ısıt
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => {});
}

async function navigate(input) {
  setError('browser-error', '');
  try {
    const url = addressToUrl(input);
    if (!isAuthenticated) {
      setAuthenticated(false);
      throw new Error('Oturumun kapandı. Tekrar giriş yap.');
    }
    el('page-status').textContent = 'Site yükleniyor…';
    initialized ||= initialize().catch(error => { initialized = undefined; throw error; });
    await initialized;

    ensureFrame();
    el('empty-state').hidden = true;
    el('address').value = url;
    document.body.classList.add('browsing');
    frame.go(url);
  } catch (error) {
    setError('browser-error', error);
    el('page-status').textContent = 'Adres açılamadı';
  }
}

// Minecraft 1.21.11 + GitHub Ağ Köprüsü Yardımcıları (Same-Origin /mc-play + CORS-Free Resource Pack)
function buildMinecraftUrl(useLocalMirror = true) {
  const ip = el('mc-ip')?.value.trim() || '';
  const user = el('mc-user')?.value.trim() || 'Oyuncu';
  const ver = el('mc-version')?.value || '';
  const mcUrl = useLocalMirror
    ? new URL('/mc-play/', location.origin)
    : new URL('https://s.mcraft.fun/');
  mcUrl.searchParams.set('proxy', location.origin);
  mcUrl.searchParams.set('username', user);
  if (ip) mcUrl.searchParams.set('ip', ip);
  if (ver) mcUrl.searchParams.set('version', ver);
  return mcUrl.toString();
}

el('mc-form')?.addEventListener('submit', event => {
  event.preventDefault();
  const mcUrl = buildMinecraftUrl(true);
  el('mc-viewport').hidden = false;
  el('mc-fullscreen').hidden = false;
  el('mc-close').hidden = false;
  el('mc-frame').src = mcUrl;
  el('mc-viewport').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

el('mc-open-proxied')?.addEventListener('click', () => {
  navigate(buildMinecraftUrl(false));
  el('browser').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

el('mc-fullscreen')?.addEventListener('click', async () => {
  try {
    const vp = el('mc-viewport');
    if (document.fullscreenElement) await document.exitFullscreen();
    else await vp.requestFullscreen();
  } catch {}
});

el('mc-close')?.addEventListener('click', () => {
  el('mc-viewport').hidden = true;
  el('mc-fullscreen').hidden = true;
  el('mc-close').hidden = true;
  el('mc-frame').src = 'about:blank';
});

el('mc-copy-proxy')?.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(location.origin);
    const btn = el('mc-copy-proxy');
    btn.textContent = 'Kopyalandı ✓';
    setTimeout(() => { btn.textContent = 'Kopyala'; }, 2000);
  } catch {}
});

// Ev Bilgisayarı (Sunshine & Uzaktan Kapatma) Kontrolü
let pcUnlockedPass = '';
el('pc-unlock-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  setError('pc-error', '');
  const pass = el('pc-password')?.value || '';
  try {
    const res = await api('pc/status', { password: pass });
    pcUnlockedPass = pass;
    el('pc-unlock-form').hidden = true;
    el('pc-controls-area').hidden = false;
    el('pc-sunshine-status').textContent = res.sunshineStatus || 'Bilinmiyor';
    el('pc-ts-ip').textContent = res.tailscaleIp || '100.66.11.80';
  } catch (error) {
    setError('pc-error', error);
  }
});

el('pc-start-sunshine')?.addEventListener('click', async () => {
  if (!pcUnlockedPass) return;
  el('pc-action-msg').textContent = 'Sunshine başlatılıyor...';
  try {
    const res = await api('pc/start-sunshine', { password: pcUnlockedPass });
    el('pc-action-msg').textContent = res.message || 'Sunshine başlatıldı.';
    el('pc-sunshine-status').textContent = 'Running';
  } catch (error) {
    el('pc-action-msg').textContent = error.message;
  }
});

el('pc-shutdown-btn')?.addEventListener('click', async () => {
  if (!pcUnlockedPass) return;
  if (!confirm('Ev bilgisayarını gerçekten kapatmak istiyor musun?')) return;
  el('pc-action-msg').textContent = 'Kapatma komutu gönderiliyor...';
  try {
    const res = await api('pc/shutdown', { password: pcUnlockedPass });
    el('pc-action-msg').textContent = res.message || 'Bilgisayar kapatılıyor...';
  } catch (error) {
    el('pc-action-msg').textContent = error.message;
  }
});

el('pc-copy-ip')?.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(el('pc-ts-ip')?.textContent || '100.66.11.80');
    const btn = el('pc-copy-ip');
    btn.textContent = 'Kopyalandı ✓';
    setTimeout(() => { btn.textContent = 'IP Kopyala'; }, 2000);
  } catch {}
});

el('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  authRevision++;
  const form = event.currentTarget;
  const button = form.querySelector('button');
  button.disabled = true; setError('login-error', '');
  try {
    const data = new FormData(form);
    await api('login', { username: data.get('username'), password: data.get('password') });
    form.elements.password.value = '';
    setAuthenticated(true);
    el('address').focus();
  } catch (error) { setError('login-error', error); }
  finally { button.disabled = false; }
});

el('logout').addEventListener('click', async () => {
  authRevision++;
  try { await api('logout', {}); setAuthenticated(false); }
  catch (error) { setError('browser-error', error); }
});

el('address-form').addEventListener('submit', event => { event.preventDefault(); navigate(el('address').value); });
document.querySelectorAll('[data-url]').forEach(button => button.addEventListener('click', () => navigate(button.dataset.url)));
for (const action of ['back', 'forward', 'reload']) el(action).addEventListener('click', () => { try { frame?.[action](); } catch (error) { setError('browser-error', error); } });
el('fullscreen').addEventListener('click', async () => {
  try { if (document.fullscreenElement) await document.exitFullscreen(); else await el('browser').requestFullscreen(); }
  catch { setError('browser-error', 'Bu tarayıcı tam ekranı desteklemiyor.'); }
});

const initialRevision = authRevision;
try {
  const state = await api('session');
  if (initialRevision === authRevision) setAuthenticated(state.authenticated);
} catch (error) { if (initialRevision === authRevision) setError('login-error', error); }
