'use strict';

const STORAGE_URL_KEY = 'clipper_mobile_server_url';
const STORAGE_PIN_KEY = 'clipper_mobile_pin';
const STORAGE_THEME_KEY = 'clipper_mobile_theme';
const STORAGE_SCALE_KEY = 'clipper_mobile_scale';
const STORAGE_FEED_KEY = 'clipper_mobile_feed';
const SCALE_MODES = ['compact', 'normal', 'large', 'xl'];

const $ = (selector) => document.querySelector(selector);

function defaultServerUrl() {
  if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
    if (!['localhost', '127.0.0.1'].includes(window.location.hostname) || window.location.port === '4173') {
      return window.location.origin;
    }
  }
  return 'https://clipper.umer.host';
}

const appState = {
  serverUrl: (localStorage.getItem(STORAGE_URL_KEY) || defaultServerUrl()).replace(/\/+$/, ''),
  pin: localStorage.getItem(STORAGE_PIN_KEY) || '',
  theme: localStorage.getItem(STORAGE_THEME_KEY) || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'),
  scale: localStorage.getItem(STORAGE_SCALE_KEY) || 'large',
  status: null,
  lastStepKey: '',
  setupLoaded: false,
  targetSaving: false,
  feed: (() => {
    try { return JSON.parse(localStorage.getItem(STORAGE_FEED_KEY) || '[]'); } catch { return []; }
  })(),
};

let toastTimer = 0;

function showToast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.classList.remove('visible'), 3200);
}

function applyTheme(theme) {
  appState.theme = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', appState.theme);
  localStorage.setItem(STORAGE_THEME_KEY, appState.theme);
  $('#theme-toggle').textContent = appState.theme === 'dark' ? '☀' : '🌙';
  $('#meta-theme-color').setAttribute('content', appState.theme === 'dark' ? '#0f1017' : '#f6f7fb');
  document.querySelectorAll('#theme-group [data-theme]').forEach((btn) => {
    btn.classList.toggle('selected', btn.dataset.theme === appState.theme);
  });
}

function applyScale(scale) {
  appState.scale = SCALE_MODES.includes(scale) ? scale : 'large';
  document.documentElement.setAttribute('data-scale', appState.scale);
  localStorage.setItem(STORAGE_SCALE_KEY, appState.scale);
  document.querySelectorAll('#scale-group [data-scale]').forEach((btn) => {
    btn.classList.toggle('selected', btn.dataset.scale === appState.scale);
  });
}

function pushFeed(message) {
  if (!message) return;
  const now = new Date();
  const time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  if (appState.feed[0]?.message === message) return;
  appState.feed.unshift({ time, message });
  appState.feed = appState.feed.slice(0, 30);
  localStorage.setItem(STORAGE_FEED_KEY, JSON.stringify(appState.feed));
  renderFeed();
}

function renderFeed() {
  const list = $('#feed-list');
  list.replaceChildren();
  if (!appState.feed.length) {
    const li = document.createElement('li');
    li.className = 'feed-empty';
    li.textContent = 'No events recorded yet.';
    list.append(li);
    return;
  }
  for (const item of appState.feed) {
    const li = document.createElement('li');
    const timeSpan = document.createElement('span');
    timeSpan.className = 'feed-time';
    timeSpan.textContent = item.time;
    li.append(timeSpan, document.createTextNode(item.message));
    list.append(li);
  }
}

async function apiFetch(pathname, options = {}) {
  const headers = new Headers(options.headers || {});
  if (appState.pin) headers.set('X-Clipper-Pin', appState.pin);
  const response = await fetch(`${appState.serverUrl}${pathname}`, {
    ...options,
    headers,
    cache: 'no-store',
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(payload.error || `Request failed (${response.status})`);
    err.status = response.status;
    throw err;
  }
  return payload;
}

function formatClock(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function renderPipeline(phase, running) {
  const order = ['searching', 'capturing', 'encoding', 'uploading'];
  const normalized = phase === 'scanning' ? 'encoding' : phase;
  const activeIdx = running ? order.indexOf(normalized) : -1;
  document.querySelectorAll('.pipe-step').forEach((el) => {
    const idx = order.indexOf(el.dataset.stage);
    el.classList.remove('done', 'active');
    if (activeIdx >= 0) {
      if (idx < activeIdx) el.classList.add('done');
      else if (idx === activeIdx) el.classList.add('active');
    }
  });
}

function renderStatus(status) {
  appState.status = status;
  $('#conn-dot').className = 'conn-dot ok';
  $('#conn-text').textContent = 'PC Connected';

  const autoPill = $('#auto-pill');
  autoPill.textContent = status.enabled ? 'AUTO ON' : 'AUTO OFF';
  autoPill.classList.toggle('on', Boolean(status.enabled));

  const stateChip = $('#state-chip');
  stateChip.textContent = status.running ? '● LIVE RUN' : status.enabled ? '● SCHEDULED' : '○ IDLE';
  stateChip.classList.toggle('live', Boolean(status.running || status.enabled));

  let stepText = status.currentStep || 'Idle';
  if (status.running && status.phase === 'capturing' && status.captureTotalSeconds > 0) {
    stepText = `Capturing · ${formatClock(status.captureElapsedSeconds)} / ${formatClock(status.captureTotalSeconds)}`;
  }
  $('#hero-step').textContent = stepText;
  $('#hero-sub').textContent = status.running && status.streamTitle
    ? status.streamTitle
    : (status.lastMessage || 'Ready to discover live GTA streams.');
  const pct = status.running ? Math.max(5, Number(status.progressPercent || 0)) : 0;
  $('#progress-pct').textContent = `${pct}%`;
  $('#progress-fill').style.width = `${pct}%`;
  renderPipeline(status.phase, status.running);

  const feedKey = `${status.running}|${status.currentStep}|${status.lastMessage}`;
  if (feedKey !== appState.lastStepKey) {
    appState.lastStepKey = feedKey;
    pushFeed(status.running ? `${stepText}${status.streamChannel ? ` (${status.streamChannel})` : ''}` : status.lastMessage);
  }

  const target = status.settings?.publishTarget || 'both';
  if (!appState.targetSaving) {
    document.querySelectorAll('#target-group [data-target]').forEach((btn) => {
      btn.classList.toggle('selected', btn.dataset.target === target);
      btn.disabled = Boolean(status.running);
    });
  }

  const ytCap = status.youtubeUploadCap || 90;
  const ytUsed = status.uploadsToday || 0;
  $('#yt-used').textContent = String(ytUsed);
  $('#yt-cap-label').textContent = `/ ${ytCap} day`;
  $('#yt-bar').style.width = `${Math.min(100, Math.round((ytUsed / Math.max(1, ytCap)) * 100))}%`;

  const fbCap = status.facebookUploadCap || 28;
  const fbUsed = status.facebookUploadsLast24Hours || 0;
  $('#fb-used').textContent = String(fbUsed);
  $('#fb-cap-label').textContent = `/ ${fbCap} 24h`;
  $('#fb-bar').style.width = `${Math.min(100, Math.round((fbUsed / Math.max(1, fbCap)) * 100))}%`;

  const needsYt = target === 'youtube' || target === 'both';
  const needsFb = target === 'facebook' || target === 'both';
  const ready = Boolean(status.youtubeApiKeySet && (!needsYt || status.youtubeConnected) && (!needsFb || status.facebookConnected));

  $('#btn-run-once').disabled = Boolean(status.running || !ready);
  $('#btn-start-auto').disabled = Boolean(status.enabled || !ready);
  $('#btn-stop-bot').disabled = Boolean(!status.enabled && !status.running);

  $('#acc-yt').textContent = status.youtubeConnected ? 'Connected' : 'Not connected';
  $('#acc-fb').textContent = status.facebookConnected ? status.facebookPageName : 'Not connected';
  $('#acc-searches').textContent = `${status.searchesToday || 0} / ${status.youtubeSearchCap || 90}`;
  $('#acc-next').textContent = status.nextRunAt ? new Date(status.nextRunAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';

  if (!appState.setupLoaded && status.settings) {
    $('#cfg-yt-cap').value = String(ytCap);
    $('#cfg-yt-cap-val').textContent = String(ytCap);
    $('#cfg-fb-cap').value = String(fbCap);
    $('#cfg-fb-cap-val').textContent = String(fbCap);
    $('#cfg-interval').value = String(status.settings.intervalMinutes || 60);
    $('#cfg-capture').value = String(status.settings.captureMinutes || 10);
    $('#cfg-duration').value = String(status.settings.clipDuration || 30);
    $('#cfg-clips').value = String(status.settings.clipsPerStream || 3);
    appState.setupLoaded = true;
  }
}

async function refreshStatus() {
  try {
    const payload = await apiFetch('/api/autonomy/status');
    if (payload.status) renderStatus(payload.status);
  } catch (error) {
    $('#conn-dot').className = 'conn-dot err';
    $('#conn-text').textContent = error.status === 401 ? 'PIN Required' : 'PC Offline';
  }
}

async function updateConfig(patch, toastText = '') {
  try {
    const payload = await apiFetch('/api/autonomy/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (payload.status) renderStatus(payload.status);
    if (toastText) showToast(toastText);
  } catch (error) {
    showToast(error.message || 'Could not update setting.');
  }
}

async function adjustCap(kind, delta) {
  const status = appState.status;
  if (!status) return;
  if (kind === 'yt') {
    const current = Number(status.youtubeUploadCap || 90);
    const next = Math.max(1, Math.min(99, current + delta));
    $('#cfg-yt-cap').value = String(next);
    $('#cfg-yt-cap-val').textContent = String(next);
    await updateConfig({ youtubeUploadCap: next }, `YouTube daily cap set to ${next} / 100`);
  } else {
    const current = Number(status.facebookUploadCap || 28);
    const next = Math.max(1, Math.min(29, current + delta));
    $('#cfg-fb-cap').value = String(next);
    $('#cfg-fb-cap-val').textContent = String(next);
    await updateConfig({ facebookUploadCap: next }, `Facebook 24h cap set to ${next} / 30`);
  }
}

async function runAction(action) {
  try {
    const payload = await apiFetch(`/api/autonomy/${action}`, { method: 'POST' });
    if (payload.status) renderStatus(payload.status);
    showToast(action === 'run' ? 'Started a one-time run.' : action === 'start' ? 'Autonomous mode started.' : 'Stopping bot…');
  } catch (error) {
    showToast(error.message || `Could not ${action} bot.`);
  }
}

function initTabs() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      document.querySelectorAll('.nav-tab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.tab-view').forEach((v) => v.classList.toggle('active', v.id === `tab-${target}`));
    });
  });
}

function initEvents() {
  $('#theme-toggle').addEventListener('click', () => applyTheme(appState.theme === 'dark' ? 'light' : 'dark'));
  $('#scale-toggle').addEventListener('click', () => {
    const next = SCALE_MODES[(SCALE_MODES.indexOf(appState.scale) + 1) % SCALE_MODES.length];
    applyScale(next);
    showToast(`Display size: ${next.toUpperCase()}`);
  });
  document.querySelectorAll('#theme-group [data-theme]').forEach((btn) => {
    btn.addEventListener('click', () => applyTheme(btn.dataset.theme));
  });
  document.querySelectorAll('#scale-group [data-scale]').forEach((btn) => {
    btn.addEventListener('click', () => {
      applyScale(btn.dataset.scale);
      showToast(`Display size: ${btn.textContent}`);
    });
  });

  document.querySelectorAll('#target-group [data-target]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      appState.targetSaving = true;
      document.querySelectorAll('#target-group [data-target]').forEach((b) => b.classList.toggle('selected', b === btn));
      await updateConfig({ publishTarget: btn.dataset.target }, `Target set to ${btn.textContent}`);
      appState.targetSaving = false;
      void refreshStatus();
    });
  });

  document.querySelectorAll('.step-btn').forEach((btn) => {
    btn.addEventListener('click', () => { void adjustCap(btn.dataset.cap, Number(btn.dataset.delta)); });
  });

  $('#btn-run-once').addEventListener('click', () => { void runAction('run'); });
  $('#btn-start-auto').addEventListener('click', () => { void runAction('start'); });
  $('#btn-stop-bot').addEventListener('click', () => { void runAction('stop'); });

  $('#clear-feed').addEventListener('click', () => {
    appState.feed = [];
    localStorage.removeItem(STORAGE_FEED_KEY);
    renderFeed();
  });

  $('#cfg-yt-cap').addEventListener('input', (e) => { $('#cfg-yt-cap-val').textContent = e.target.value; });
  $('#cfg-fb-cap').addEventListener('input', (e) => { $('#cfg-fb-cap-val').textContent = e.target.value; });

  $('#btn-connect-pc').addEventListener('click', async () => {
    const rawUrl = $('#cfg-server-url').value.trim().replace(/\/+$/, '');
    if (!rawUrl) {
      showToast('Enter your PC Server URL first.');
      return;
    }
    appState.serverUrl = rawUrl;
    appState.pin = $('#cfg-pin').value.trim();
    localStorage.setItem(STORAGE_URL_KEY, appState.serverUrl);
    localStorage.setItem(STORAGE_PIN_KEY, appState.pin);
    appState.setupLoaded = false;
    try {
      const ping = await apiFetch('/api/mobile/ping');
      if (ping.pinRequired && !ping.authorized) {
        showToast('Invalid Access PIN.');
        return;
      }
      showToast('Connected to Clipper PC!');
      void refreshStatus();
    } catch (error) {
      showToast(error.message || 'Could not reach PC server.');
    }
  });

  $('#btn-save-settings').addEventListener('click', async () => {
    await updateConfig({
      youtubeUploadCap: Number($('#cfg-yt-cap').value),
      facebookUploadCap: Number($('#cfg-fb-cap').value),
      intervalMinutes: Number($('#cfg-interval').value),
      captureMinutes: Number($('#cfg-capture').value),
      clipDuration: Number($('#cfg-duration').value),
      clipsPerStream: Number($('#cfg-clips').value),
    }, 'Bot settings saved on PC.');
  });
}

applyTheme(appState.theme);
applyScale(appState.scale);
$('#cfg-server-url').value = appState.serverUrl;
$('#cfg-pin').value = appState.pin;
renderFeed();
initTabs();
initEvents();
void refreshStatus();
window.setInterval(() => { void refreshStatus(); }, 3000);
