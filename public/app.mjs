import { addressToUrl } from './address.mjs';
import { downloadName, saveDownload } from './download.mjs';

const el = id => document.getElementById(id);
let frame, controller, initialized, isAuthenticated = false;
let authRevision = 0;
let swReadyPromise, bareMuxConnection, transportPromise;
let transportAuthRevision = -1;
const hookedDocs = new WeakSet();
const copyTimers = new WeakMap();

const setError = (id, error) => {
  const node = el(id);
  if (node) node.textContent = error?.message || String(error || '');
};

function makeApiError(message, status = 0) {
  const err = new Error(message);
  if (status) err.status = status;
  return err;
}

async function api(path, body, { timeoutMs = 0 } = {}) {
  const hasBody = body !== undefined;
  const abortController = timeoutMs > 0 ? new AbortController() : null;
  const timer = abortController ? setTimeout(() => abortController.abort(), timeoutMs) : null;
  let response;
  try {
    response = await fetch(`/api/${path}`, {
      method: hasBody ? 'POST' : 'GET',
      headers: hasBody ? { 'Content-Type': 'application/json' } : {},
      body: hasBody ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      signal: abortController?.signal
    });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw makeApiError('Sunucu yanıtı zaman aşımına uğradı. Lütfen tekrar dene.');
    }
    throw makeApiError('Sunucuya bağlanılamadı. Tünel kapalı veya internet bağlantın kesilmiş olabilir.');
  } finally {
    if (timer) clearTimeout(timer);
  }

  const rawText = await response.text().catch(() => '');
  let result = null;
  if (rawText) {
    try {
      result = JSON.parse(rawText);
    } catch {
      result = null;
    }
  }

  if (!response.ok) {
    if (result && typeof result.error === 'string' && result.error.trim()) {
      throw makeApiError(result.error, response.status);
    }
    const status = response.status;
    if (status === 401) throw makeApiError('Oturum süresi doldu veya yetkisiz istek. Tekrar giriş yap.', status);
    if (status === 403) throw makeApiError('İstek reddedildi (403). Sayfayı yenileyip tekrar dene.', status);
    if (status === 404) throw makeApiError('İstenen servis bulunamadı (404).', status);
    if (status === 429) throw makeApiError('Çok fazla deneme yapıldı. Kısa süre sonra tekrar dene.', status);
    if (status === 502 || status === 503 || status === 504 || rawText.trimStart().startsWith('<')) {
      throw makeApiError(`Proxy sunucusuna şu anda ulaşılamıyor (HTTP ${status}). Tünel yeniden bağlanıyor olabilir, birkaç saniye sonra tekrar dene.`, status);
    }
    const plain = rawText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    throw makeApiError(plain ? plain.slice(0, 180) : `Bağlantı kurulamadı (HTTP ${status}).`, status);
  }

  if (result === null || typeof result !== 'object') {
    if (rawText.trimStart().startsWith('<')) {
      throw makeApiError('Sunucudan JSON yerine beklenmeyen bir HTML sayfası döndü. Sayfayı yenileyip tekrar dene.', response.status);
    }
    throw makeApiError('Sunucu yanıtı okunamadı.', response.status);
  }
  return result;
}

async function copyText(text, button, defaultLabel) {
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {}
  if (!copied) {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
    document.body.append(area);
    area.select();
    try { copied = document.execCommand('copy'); } catch {}
    area.remove();
  }
  if (copied && button) {
    clearTimeout(copyTimers.get(button));
    button.textContent = 'Kopyalandı ✓';
    copyTimers.set(button, setTimeout(() => { button.textContent = defaultLabel; }, 2000));
  }
  return copied;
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
      if (!win) return;
      try {
        Object.defineProperty(win.navigator, 'webdriver', {
          get: () => undefined,
          configurable: true
        });
        const proto = Object.getPrototypeOf(win.navigator);
        if (proto && 'webdriver' in proto) delete proto.webdriver;
      } catch {}

      if (!win.chrome) {
        win.chrome = {
          runtime: {},
          loadTimes: () => {},
          csi: () => {},
          app: { isInstalled: false }
        };
      }
    } catch {}
  };

  frame.frame.addEventListener('load', () => {
    patchFrameStealth();
    const emptyState = el('empty-state');
    if (emptyState && !emptyState.hidden) return;
    el('page-status').textContent = 'Sayfa yüklendi';
    try {
      if (frame?.url?.href) el('address').value = frame.url.href;
    } catch {}
    const doc = frame.frame.contentDocument;
    if (doc && !hookedDocs.has(doc)) {
      hookedDocs.add(doc);
      doc.addEventListener('click', async event => {
        const anchor = event.target.closest?.('a[download]');
        if (!anchor) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        try {
          let url = anchor.href;
          if (url.startsWith(location.origin + '/proxy/')) url = controller.decodeUrl(url);
          const response = await frame.frame.contentWindow.fetch(url);
          if (!response.ok) throw new Error(`Dosya indirilemedi (${response.status}).`);
          const filename = downloadName(response.headers.get('content-disposition'), anchor.getAttribute('download') || new URL(url).pathname.split('/').pop());
          await saveDownload(response.body, filename, response.headers.get('content-type'));
        } catch (error) { setError('browser-error', error); }
      }, { capture: true });
    }
  });
  el('viewport').append(frame.frame);
  return frame;
}

function assertSupportedBrowser() {
  if (!window.isSecureContext || !('serviceWorker' in navigator) || !('SharedWorker' in window)) {
    throw new Error('HTTPS veya localhost üzerinden güncel masaüstü Chrome/Edge/Firefox kullan.');
  }
  if (typeof window.$scramjetLoadController !== 'function' || !window.BareMux?.BareMuxConnection) {
    throw new Error('Proxy bileşenleri yüklenemedi. Sayfayı yenileyip tekrar dene.');
  }
}

async function ensureServiceWorker() {
  const registration = await navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' });
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve, reject) => {
      const finish = () => {
        if (!navigator.serviceWorker.controller) return false;
        clearTimeout(timer);
        navigator.serviceWorker.removeEventListener('controllerchange', finish);
        resolve();
        return true;
      };
      const timer = setTimeout(() => {
        navigator.serviceWorker.removeEventListener('controllerchange', finish);
        if (navigator.serviceWorker.controller) resolve();
        else reject(new Error('Proxy başlatılamadı. Sayfayı yenileyip tekrar dene.'));
      }, 10_000);
      navigator.serviceWorker.addEventListener('controllerchange', finish);
      finish();
    });
  }
  return registration;
}

async function warmupEngine() {
  assertSupportedBrowser();
  bareMuxConnection ||= new window.BareMux.BareMuxConnection('/baremux/worker.js');

  if (!controller) {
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
      saveDownload(
        event.download.body,
        event.download.filename || new URL(event.download.url).pathname.split('/').pop(),
        event.download.type
      ).catch(error => setError('browser-error', error));
    });
  }

  // Controller must be active before controller.init() posts loadConfig so SW warms WASM immediately.
  await ensureServiceWorker();
  await controller.init();
}

function startWarmup() {
  if (!window.isSecureContext || !('serviceWorker' in navigator) || !('SharedWorker' in window)) return;
  swReadyPromise ||= warmupEngine().catch(error => {
    swReadyPromise = undefined;
    throw error;
  });
  swReadyPromise.catch(() => {});
}

async function initialize() {
  const currentRevision = authRevision;
  swReadyPromise ||= warmupEngine().catch(error => {
    swReadyPromise = undefined;
    throw error;
  });
  await swReadyPromise;

  if (!transportPromise || transportAuthRevision !== currentRevision) {
    transportAuthRevision = currentRevision;
    const endpoint = new URL('/wisp/', location.href);
    endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    transportPromise = bareMuxConnection.setTransport('/epoxy/index.mjs', [{ wisp: endpoint.href }]).catch(error => {
      transportPromise = undefined;
      throw error;
    });
  }
  await transportPromise;
}

// Sayfa açılır açılmaz SW, Scramjet ve BareMux worker'ı arka planda hemen ısıt
startWarmup();

// Minecraft 1.21.11 + GitHub Ağ Köprüsü Yardımcıları
function ensureMcFrame() {
  let mcFrame = el('mc-frame');
  if (mcFrame) return mcFrame;
  mcFrame = document.createElement('iframe');
  mcFrame.id = 'mc-frame';
  mcFrame.title = 'Minecraft Web Client';
  mcFrame.setAttribute('allow', 'fullscreen; autoplay; clipboard-read; clipboard-write');
  mcFrame.addEventListener('load', () => {
    const src = mcFrame.getAttribute('src') || '';
    if (!src || src === 'about:blank') return;
    try {
      const bodyText = mcFrame.contentDocument?.body?.textContent?.trim() || '';
      if (/^Minecraft istemcisi yüklenemedi:/i.test(bodyText)) {
        if (el('mc-status')) el('mc-status').textContent = '';
        setError('mc-error', bodyText);
        return;
      }
    } catch {}
    if (el('mc-status')) el('mc-status').textContent = 'Minecraft istemcisi hazır.';
  });
  el('mc-viewport')?.append(mcFrame);
  return mcFrame;
}

function resetMinecraftPanel() {
  if (document.fullscreenElement && el('mc-viewport')?.contains(document.fullscreenElement)) {
    document.exitFullscreen().catch(() => {});
  }
  const mcFrame = el('mc-frame');
  if (mcFrame) {
    mcFrame.src = 'about:blank';
    mcFrame.remove();
  }
  if (el('mc-viewport')) el('mc-viewport').hidden = true;
  if (el('mc-fullscreen')) el('mc-fullscreen').hidden = true;
  if (el('mc-close')) el('mc-close').hidden = true;
  if (el('mc-status')) el('mc-status').textContent = '';
  setError('mc-error', '');
}

function buildMinecraftUrl(useLocalMirror = true) {
  const ip = el('mc-ip')?.value.trim() || '';
  const user = (el('mc-user')?.value.trim() || 'Oyuncu').slice(0, 16);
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

// Ev Bilgisayarı (Sunshine & Uzaktan Kapatma) Kontrolü
let pcUnlockedPass = '';
let pcBusy = false;

function setPcActionMsg(text, kind = '') {
  const msg = el('pc-action-msg');
  if (!msg) return;
  msg.textContent = text || '';
  msg.classList.toggle('is-error', kind === 'error');
  msg.classList.toggle('is-success', kind === 'success');
}

function updatePcStatusView(res) {
  const badge = el('pc-sunshine-status');
  const rawStatus = String(res?.sunshineStatus || 'Unknown');
  if (badge) {
    badge.classList.remove('is-running', 'is-stopped');
    if (rawStatus === 'Running') {
      badge.textContent = 'Çalışıyor (Running)';
      badge.classList.add('is-running');
    } else if (rawStatus === 'Stopped') {
      badge.textContent = 'Durduruldu (Stopped)';
      badge.classList.add('is-stopped');
    } else {
      badge.textContent = rawStatus === 'Unknown' ? 'Bilinmiyor' : rawStatus;
    }
  }
  const ip = res?.tailscaleIp || '100.66.11.80';
  if (el('pc-ts-ip')) el('pc-ts-ip').textContent = ip;
  const uiLink = el('pc-sunshine-ui');
  if (uiLink) {
    try {
      const target = new URL(res?.sunshineWebUi || `https://${ip}:47990`);
      if (target.protocol === 'https:' || target.protocol === 'http:') {
        uiLink.href = target.href;
      }
    } catch {}
  }
}

function setPcButtonsDisabled(disabled) {
  for (const id of ['pc-refresh-btn', 'pc-start-sunshine', 'pc-shutdown-btn', 'pc-lock-btn', 'pc-shutdown-confirm-yes']) {
    const btn = el(id);
    if (btn) btn.disabled = disabled;
  }
}

function resetPcPanel() {
  pcUnlockedPass = '';
  pcBusy = false;
  setPcButtonsDisabled(false);
  if (el('pc-unlock-btn')) el('pc-unlock-btn').disabled = false;
  if (el('pc-password')) {
    el('pc-password').disabled = false;
    el('pc-password').value = '';
  }
  if (el('pc-unlock-form')) el('pc-unlock-form').hidden = false;
  if (el('pc-controls-area')) el('pc-controls-area').hidden = true;
  if (el('pc-shutdown-confirm')) el('pc-shutdown-confirm').hidden = true;
  if (el('pc-sunshine-status')) {
    el('pc-sunshine-status').textContent = 'Kontrol ediliyor...';
    el('pc-sunshine-status').classList.remove('is-running', 'is-stopped');
  }
  setError('pc-error', '');
  setPcActionMsg('');
}

function handlePcError(error, fallbackTarget = 'action') {
  const message = error?.message || 'Bilgisayar işlemi gerçekleştirilemedi.';
  if (error?.status === 401 && /proxy oturum/i.test(message)) {
    setAuthenticated(false);
    setError('login-error', 'Oturumun kapandı. Tekrar giriş yap.');
    return;
  }
  if (error?.status === 401 && /kontrol şifresi/i.test(message)) {
    resetPcPanel();
    setError('pc-error', message);
    return;
  }
  if (fallbackTarget === 'unlock') setError('pc-error', message);
  else setPcActionMsg(message, 'error');
}

function setAuthenticated(authenticated) {
  isAuthenticated = authenticated;
  el('login-card').hidden = authenticated;
  el('browser').hidden = !authenticated;
  el('logout').hidden = !authenticated;
  if (el('minecraft-panel')) el('minecraft-panel').hidden = !authenticated;
  if (el('pc-panel')) el('pc-panel').hidden = !authenticated;

  el('status').textContent = authenticated ? 'Oturum açık' : 'Giriş bekleniyor';
  el('status').classList.toggle('ready', authenticated);
  if (!authenticated) {
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    frame?.frame.remove();
    frame = undefined;
    initialized = undefined;
    transportPromise = undefined;
    transportAuthRevision = -1;
    document.body.classList.remove('browsing');
    el('empty-state').hidden = false;
    el('page-status').textContent = 'Bir adresle başla.';
    setError('browser-error', '');
    resetMinecraftPanel();
    resetPcPanel();
  } else {
    if (el('mc-proxy-url')) el('mc-proxy-url').textContent = location.origin;
    const rev = authRevision;
    initialized ||= initialize().then(() => {
      if (isAuthenticated && rev === authRevision) ensureFrame();
    }).catch(error => {
      if (rev === authRevision) {
        initialized = undefined;
        setError('browser-error', error);
      }
    });
  }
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
    if (!isAuthenticated) return;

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

el('mc-form')?.addEventListener('submit', event => {
  event.preventDefault();
  setError('mc-error', '');
  const mcUrl = buildMinecraftUrl(true);
  if (el('mc-status')) el('mc-status').textContent = 'Minecraft istemcisi yükleniyor…';
  el('mc-viewport').hidden = false;
  el('mc-fullscreen').hidden = false;
  el('mc-close').hidden = false;
  const mcFrame = ensureMcFrame();
  mcFrame.src = mcUrl;
  el('mc-viewport').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

el('mc-open-proxied')?.addEventListener('click', () => {
  setError('mc-error', '');
  navigate(buildMinecraftUrl(false));
  el('browser').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

el('mc-fullscreen')?.addEventListener('click', async () => {
  try {
    const vp = el('mc-viewport');
    if (document.fullscreenElement === vp) await document.exitFullscreen();
    else await vp.requestFullscreen();
  } catch {
    setError('mc-error', 'Bu tarayıcı tam ekranı desteklemiyor.');
  }
});

el('mc-close')?.addEventListener('click', resetMinecraftPanel);

el('mc-copy-proxy')?.addEventListener('click', () => {
  copyText(location.origin, el('mc-copy-proxy'), 'Kopyala');
});

el('pc-unlock-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  if (pcBusy) return;
  setError('pc-error', '');
  const pass = el('pc-password')?.value || '';
  if (!pass) {
    setError('pc-error', 'Bilgisayar kontrol şifreni gir.');
    return;
  }
  pcBusy = true;
  const btn = el('pc-unlock-btn');
  const input = el('pc-password');
  if (btn) btn.disabled = true;
  if (input) input.disabled = true;
  try {
    const res = await api('pc/status', { password: pass }, { timeoutMs: 15_000 });
    pcUnlockedPass = pass;
    if (input) input.value = '';
    el('pc-unlock-form').hidden = true;
    el('pc-controls-area').hidden = false;
    el('pc-shutdown-confirm').hidden = true;
    setPcActionMsg('');
    updatePcStatusView(res);
  } catch (error) {
    handlePcError(error, 'unlock');
  } finally {
    pcBusy = false;
    if (btn) btn.disabled = false;
    if (input) input.disabled = false;
  }
});

el('pc-refresh-btn')?.addEventListener('click', async () => {
  if (!pcUnlockedPass || pcBusy) return;
  pcBusy = true;
  setPcButtonsDisabled(true);
  setPcActionMsg('Sunshine durumu yenileniyor…');
  try {
    const res = await api('pc/status', { password: pcUnlockedPass }, { timeoutMs: 15_000 });
    updatePcStatusView(res);
    setPcActionMsg('Durum güncellendi.', 'success');
  } catch (error) {
    handlePcError(error);
  } finally {
    pcBusy = false;
    setPcButtonsDisabled(false);
  }
});

el('pc-start-sunshine')?.addEventListener('click', async () => {
  if (!pcUnlockedPass || pcBusy) return;
  pcBusy = true;
  setPcButtonsDisabled(true);
  el('pc-shutdown-confirm').hidden = true;
  setPcActionMsg('Sunshine başlatılıyor…');
  try {
    const res = await api('pc/start-sunshine', { password: pcUnlockedPass }, { timeoutMs: 15_000 });
    updatePcStatusView({ sunshineStatus: 'Running', tailscaleIp: el('pc-ts-ip')?.textContent });
    setPcActionMsg(res.message || 'Sunshine başlatıldı.', 'success');
  } catch (error) {
    handlePcError(error);
  } finally {
    pcBusy = false;
    setPcButtonsDisabled(false);
  }
});

el('pc-shutdown-btn')?.addEventListener('click', () => {
  if (!pcUnlockedPass || pcBusy) return;
  el('pc-shutdown-confirm').hidden = false;
  el('pc-shutdown-confirm-cancel')?.focus();
});

el('pc-shutdown-confirm-cancel')?.addEventListener('click', () => {
  el('pc-shutdown-confirm').hidden = true;
});

el('pc-shutdown-confirm-yes')?.addEventListener('click', async () => {
  if (!pcUnlockedPass || pcBusy) return;
  pcBusy = true;
  setPcButtonsDisabled(true);
  el('pc-shutdown-confirm').hidden = true;
  setPcActionMsg('Kapatma komutu gönderiliyor…');
  try {
    const res = await api('pc/shutdown', { password: pcUnlockedPass }, { timeoutMs: 15_000 });
    if (el('pc-sunshine-status')) {
      el('pc-sunshine-status').textContent = 'Kapatılıyor…';
      el('pc-sunshine-status').classList.remove('is-running');
      el('pc-sunshine-status').classList.add('is-stopped');
    }
    setPcActionMsg(res.message || 'Bilgisayar kapatılıyor…', 'success');
  } catch (error) {
    handlePcError(error);
  } finally {
    pcBusy = false;
    setPcButtonsDisabled(false);
  }
});

el('pc-lock-btn')?.addEventListener('click', resetPcPanel);

el('pc-copy-ip')?.addEventListener('click', () => {
  copyText(el('pc-ts-ip')?.textContent || '100.66.11.80', el('pc-copy-ip'), 'IP Kopyala');
});

el('login-form').addEventListener('submit', async event => {
  event.preventDefault();
  authRevision++;
  const form = event.currentTarget;
  const button = form.querySelector('button');
  button.disabled = true;
  setError('login-error', '');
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
  const btn = el('logout');
  btn.disabled = true;
  authRevision++;
  try {
    await api('logout', {});
    setAuthenticated(false);
  } catch (error) {
    if (error?.status === 401) setAuthenticated(false);
    else setError('browser-error', error);
  } finally {
    btn.disabled = false;
  }
});

el('address-form').addEventListener('submit', event => {
  event.preventDefault();
  navigate(el('address').value);
});
document.querySelectorAll('[data-url]').forEach(button => button.addEventListener('click', () => navigate(button.dataset.url)));
for (const action of ['back', 'forward', 'reload']) {
  el(action).addEventListener('click', () => {
    if (!frame || !el('empty-state').hidden) return;
    try { frame[action](); } catch (error) { setError('browser-error', error); }
  });
}
el('fullscreen').addEventListener('click', async () => {
  try {
    if (document.fullscreenElement === el('browser')) await document.exitFullscreen();
    else await el('browser').requestFullscreen();
  } catch { setError('browser-error', 'Bu tarayıcı tam ekranı desteklemiyor.'); }
});
document.addEventListener('fullscreenchange', () => {
  const mcBtn = el('mc-fullscreen');
  if (mcBtn) mcBtn.textContent = document.fullscreenElement === el('mc-viewport') ? '✕ Tam Ekrandan Çık' : '⛶ Tam Ekran';
  const brBtn = el('fullscreen');
  if (brBtn) brBtn.textContent = document.fullscreenElement === el('browser') ? '✕' : '⛶';
});

const initialRevision = authRevision;
try {
  const state = await api('session');
  if (initialRevision === authRevision) setAuthenticated(Boolean(state?.authenticated));
} catch (error) {
  if (initialRevision === authRevision) setError('login-error', error);
}
