'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const ffmpegPath = require('ffmpeg-static');

const PORT = Number(process.env.CLIPPER_PORT || 4173);
const ROOT = __dirname;
const YT_DLP_BINARY = process.env.YT_DLP_PATH || 'yt-dlp';
// Keep app settings beside the project by default so local launches in restricted
// Windows profiles can still save credentials and OAuth tokens. Override with
// CLIPPER_DATA_DIR when a separate writable private directory is preferred.
const APP_DATA_DIR = process.env.CLIPPER_DATA_DIR || path.join(ROOT, '.clipper-data');
const AUTOMATION_DATA_PATH = path.join(APP_DATA_DIR, 'autonomy.json');
const YOUTUBE_REDIRECT_URI = `http://localhost:${PORT}/api/youtube/callback`;
const YOUTUBE_UPLOAD_SCOPE = 'https://www.googleapis.com/auth/youtube.upload';
const FACEBOOK_GRAPH_VERSION = 'v27.0';
// Facebook requires an HTTPS redirect URI for this app. For local development,
// the HTTP fallback remains available; when using a public HTTPS tunnel, set
// CLIPPER_FACEBOOK_REDIRECT_URI to the exact public callback URL registered in Meta.
const FACEBOOK_REDIRECT_HOST = process.env.CLIPPER_FACEBOOK_HOST || 'clipper.localhost';
const DEFAULT_FACEBOOK_REDIRECT_URI = process.env.CLIPPER_FACEBOOK_REDIRECT_URI || `http://${FACEBOOK_REDIRECT_HOST}:${PORT}/api/facebook/callback`;
const CLOUDFLARED_BINARY = process.env.CLOUDFLARED_PATH || '';
const FACEBOOK_OAUTH_SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];
const SAMPLE_NAME = 'AQNjpNSmAtqIxoWHfZtRw5WG0ZK7ZdQSNnylE7kkXct8GQSOVgVpqoy7_4__ThH1sUEPQdHnGz2aqcXECa9xoznhz2vUDOtyAga3idtMwQ.mp4';
const SAMPLE_PATH = path.join(ROOT, SAMPLE_NAME);
const MAX_VIDEO_BYTES = 25 * 1024 * 1024 * 1024;
const MAX_BATCH_BYTES = 500 * 1024 * 1024;
const AUDIO_SAMPLE_RATE = 1000;
const AUDIO_BUCKET_SAMPLES = AUDIO_SAMPLE_RATE / 2;
const SOURCE_TTL_MS = 2 * 60 * 60 * 1000;
const LIVE_TTL_MS = 15 * 60 * 1000;
const YOUTUBE_FREE_TIER_UPLOADS_PER_DAY = 100;
const YOUTUBE_MAX_UPLOAD_CAP = 99;
const YOUTUBE_DAILY_UPLOAD_CAP = 90;
const YOUTUBE_FREE_TIER_SEARCHES_PER_DAY = 100;
const YOUTUBE_DAILY_SEARCH_CAP = 90;
const FACEBOOK_FREE_TIER_REELS_PER_24H = 30;
const FACEBOOK_MAX_UPLOAD_CAP = 29;
const FACEBOOK_REELS_24H_CAP = 28;
const CHANNEL_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const SOURCES = new Map();
const LIVE_CAPTURES = new Map();
const OAUTH_STATES = new Map();
const FACEBOOK_OAUTH_STATES = new Map();
const automationRuntime = {
  enabled: false,
  running: false,
  cancelRequested: false,
  phase: 'idle',
  currentStep: 'Idle',
  streamTitle: '',
  streamChannel: '',
  captureStartedAt: 0,
  captureTotalSeconds: 0,
  clipsTotal: 0,
  clipsCompleted: 0,
  lastRunAt: '',
  lastMessage: 'Autonomous mode is off.',
  nextRunAt: '',
  timer: null,
  captureId: '',
};
const tunnelRuntime = {
  running: false,
  starting: false,
  stopping: false,
  pid: 0,
  mode: 'quick',
  publicUrl: '',
  lastError: '',
  startedAt: '',
  child: null,
};
let automationSaveChain = Promise.resolve();
let automationData = loadAutomationData();
automationRuntime.enabled = Boolean(automationData.settings.enabled);
const STATIC_FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/mobile', ['mobile/index.html', 'text/html; charset=utf-8']],
  ['/mobile/', ['mobile/index.html', 'text/html; charset=utf-8']],
  ['/mobile/index.html', ['mobile/index.html', 'text/html; charset=utf-8']],
  ['/mobile/styles.css', ['mobile/styles.css', 'text/css; charset=utf-8']],
  ['/mobile/app.js', ['mobile/app.js', 'text/javascript; charset=utf-8']],
  ['/mobile/manifest.json', ['mobile/manifest.json', 'application/manifest+json; charset=utf-8']],
]);

function clampUploadCap(value, fallback, max) {
  const num = Math.round(Number(value));
  if (!Number.isFinite(num) || num < 1) return fallback;
  return Math.min(max, num);
}

function getYoutubeUploadCap() {
  return clampUploadCap(automationData?.settings?.youtubeUploadCap, YOUTUBE_DAILY_UPLOAD_CAP, YOUTUBE_MAX_UPLOAD_CAP);
}

function getFacebookUploadCap() {
  return clampUploadCap(automationData?.settings?.facebookUploadCap, FACEBOOK_REELS_24H_CAP, FACEBOOK_MAX_UPLOAD_CAP);
}

function getConfiguredPin() {
  return String(process.env.CLIPPER_ACCESS_PIN || automationData?.settings?.accessPin || '').trim();
}

function normalizePublishTarget(value, fallback = 'both') {
  return ['facebook', 'youtube', 'both'].includes(value) ? value : fallback;
}

function normalizeCloudflareMode(value) {
  return ['quick', 'named', 'token'].includes(value) ? value : 'quick';
}

function normalizePublicTunnelUrl(value) {
  const raw = String(value || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    if (!['https:', 'http:'].includes(parsed.protocol)) return '';
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

function getFacebookRedirectUri() {
  if (process.env.CLIPPER_FACEBOOK_REDIRECT_URI) return process.env.CLIPPER_FACEBOOK_REDIRECT_URI;
  const publicBase = normalizePublicTunnelUrl(tunnelRuntime.publicUrl || automationData?.settings?.cloudflarePublicUrl);
  if (publicBase) return `${publicBase}/api/facebook/callback`;
  return DEFAULT_FACEBOOK_REDIRECT_URI;
}

function resolveToolBinary(envPath, defaultName, folderName, exeName) {
  if (envPath && fs.existsSync(envPath)) return envPath;
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(localAppData, 'Programs', folderName, exeName),
    path.join(localAppData, 'Microsoft', 'WinGet', 'Links', exeName),
    path.join(process.env['ProgramFiles(x86)'] || `C:\\Program Files (x86)`, folderName, exeName),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', folderName, exeName),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return envPath || defaultName;
}

function resolveCloudflaredBinary() {
  return resolveToolBinary(CLOUDFLARED_BINARY, 'cloudflared', 'cloudflared', 'cloudflared.exe');
}

function resolveYtDlpBinary() {
  return resolveToolBinary(process.env.YT_DLP_PATH || '', YT_DLP_BINARY, 'yt-dlp', 'yt-dlp.exe');
}

function getCloudflareStatus() {
  const settings = automationData.settings;
  const configuredUrl = normalizePublicTunnelUrl(settings.cloudflarePublicUrl);
  const publicUrl = tunnelRuntime.publicUrl || (tunnelRuntime.running && settings.cloudflareMode !== 'quick' ? configuredUrl : '');
  return {
    running: tunnelRuntime.running,
    starting: tunnelRuntime.starting,
    mode: tunnelRuntime.running ? tunnelRuntime.mode : settings.cloudflareMode,
    publicUrl,
    mobileUrl: publicUrl ? `${publicUrl}/mobile` : '',
    lastError: tunnelRuntime.lastError,
    startedAt: tunnelRuntime.startedAt,
    autoStart: Boolean(settings.cloudflareAutoStart),
    tunnelName: settings.cloudflareTunnelName || '',
    tokenSet: Boolean(settings.cloudflareTunnelToken),
    configuredPublicUrl: configuredUrl,
  };
}

function stopCloudflareTunnel() {
  const child = tunnelRuntime.child;
  tunnelRuntime.stopping = true;
  tunnelRuntime.starting = false;
  tunnelRuntime.running = false;
  tunnelRuntime.publicUrl = '';
  tunnelRuntime.pid = 0;
  tunnelRuntime.child = null;
  if (!child || child.killed) {
    tunnelRuntime.stopping = false;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      tunnelRuntime.stopping = false;
      resolve();
    };
    const timer = setTimeout(() => {
      if (process.platform === 'win32' && child.pid) {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.once('exit', finish);
        killer.once('error', finish);
      } else {
        try { child.kill('SIGKILL'); } catch {}
        finish();
      }
    }, 2500);
    child.once('exit', () => {
      clearTimeout(timer);
      finish();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}

async function startCloudflareTunnel({ restart = false } = {}) {
  if (restart && tunnelRuntime.child) await stopCloudflareTunnel();
  if (tunnelRuntime.child && (tunnelRuntime.running || tunnelRuntime.starting)) {
    return getCloudflareStatus();
  }
  const settings = automationData.settings;
  const mode = normalizeCloudflareMode(settings.cloudflareMode);
  let args;
  if (mode === 'token') {
    const token = String(settings.cloudflareTunnelToken || '').trim();
    if (!token) throw new Error('Save your Cloudflare Tunnel token first.');
    args = ['tunnel', '--no-autoupdate', 'run', '--token', token];
  } else if (mode === 'named') {
    const tunnelName = String(settings.cloudflareTunnelName || '').trim();
    if (!tunnelName) throw new Error('Save your Cloudflare Tunnel name first.');
    args = ['tunnel', '--no-autoupdate', 'run', tunnelName];
  } else {
    args = ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${PORT}`];
  }

  const binary = resolveCloudflaredBinary();
  tunnelRuntime.stopping = false;
  tunnelRuntime.starting = true;
  tunnelRuntime.running = true;
  tunnelRuntime.mode = mode;
  tunnelRuntime.publicUrl = mode === 'quick' ? '' : normalizePublicTunnelUrl(settings.cloudflarePublicUrl);
  tunnelRuntime.lastError = '';
  tunnelRuntime.startedAt = new Date().toISOString();

  const child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  tunnelRuntime.child = child;
  tunnelRuntime.pid = child.pid || 0;

  let logTail = '';
  const handleOutput = (chunk) => {
    const text = chunk.toString('utf8');
    logTail = `${logTail}${text}`.slice(-4000);
    for (const line of text.split(/\r?\n/)) {
      if (/\bERR\b|failed to request quick Tunnel/i.test(line)) continue;
      const urlMatch = line.match(/https:\/\/([a-z0-9-]+)\.trycloudflare\.com/i);
      const subdomain = urlMatch?.[1]?.toLowerCase() || '';
      if (urlMatch && subdomain && !['api', 'www', 'update', 'metrics'].includes(subdomain) && tunnelRuntime.child === child) {
        tunnelRuntime.publicUrl = urlMatch[0];
        tunnelRuntime.starting = false;
        tunnelRuntime.lastError = '';
        console.log(`Cloudflare Tunnel ready: ${tunnelRuntime.publicUrl}`);
      } else if (/Registered tunnel connection/i.test(line) && tunnelRuntime.child === child) {
        tunnelRuntime.starting = false;
        tunnelRuntime.lastError = '';
        console.log(`Cloudflare Tunnel connected (${mode}).`);
      }
    }
  };

  child.stdout?.on('data', handleOutput);
  child.stderr?.on('data', handleOutput);

  child.once('error', (error) => {
    if (tunnelRuntime.child !== child) return;
    tunnelRuntime.running = false;
    tunnelRuntime.starting = false;
    tunnelRuntime.pid = 0;
    tunnelRuntime.child = null;
    tunnelRuntime.lastError = error.code === 'ENOENT'
      ? 'cloudflared.exe was not found. Install cloudflared or set CLOUDFLARED_PATH.'
      : (error.message || 'Could not start Cloudflare Tunnel.');
  });

  child.once('exit', (code) => {
    if (tunnelRuntime.child !== child) return;
    const wasStopping = tunnelRuntime.stopping;
    tunnelRuntime.running = false;
    tunnelRuntime.starting = false;
    tunnelRuntime.pid = 0;
    tunnelRuntime.child = null;
    if (!wasStopping && code !== 0) {
      const lastLine = logTail.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-1)[0] || '';
      tunnelRuntime.lastError = lastLine || `cloudflared exited with code ${code}.`;
    }
  });

  return getCloudflareStatus();
}

function getDefaultPublishTarget(data) {
  const hasYoutube = Boolean(data?.tokens?.refresh_token);
  const hasFacebook = Boolean(data?.facebook?.selectedPageId);
  if (hasFacebook && !hasYoutube) return 'facebook';
  if (hasYoutube && !hasFacebook) return 'youtube';
  return 'both';
}

function loadAutomationData() {
  const defaults = {
    settings: {
      apiKey: process.env.YOUTUBE_API_KEY || '',
      clientId: process.env.YOUTUBE_CLIENT_ID || '',
      clientSecret: process.env.YOUTUBE_CLIENT_SECRET || '',
      metaAppId: process.env.FACEBOOK_APP_ID || '',
      metaAppSecret: process.env.FACEBOOK_APP_SECRET || '',
      intervalMinutes: 60,
      captureMinutes: 10,
      clipDuration: 30,
      clipsPerStream: 3,
      privacyStatus: 'public',
      publishTarget: 'both',
      youtubeUploadCap: YOUTUBE_DAILY_UPLOAD_CAP,
      facebookUploadCap: FACEBOOK_REELS_24H_CAP,
      remoteAccessEnabled: false,
      accessPin: '',
      cloudflareAutoStart: true,
      cloudflareMode: 'quick',
      cloudflareTunnelName: '',
      cloudflareTunnelToken: '',
      cloudflarePublicUrl: '',
    },
    tokens: null,
    facebook: {
      userAccessToken: '',
      userExpiresAt: 0,
      pages: [],
      selectedPageId: '',
      uploadTimes: [],
      uploadTimesByPage: {},
    },
    seenVideoIds: [],
    recentChannels: {},
    uploadCountsByDay: {},
    searchCountsByDay: {},
  };
  try {
    const saved = JSON.parse(fs.readFileSync(AUTOMATION_DATA_PATH, 'utf8'));
    const settings = { ...defaults.settings, ...(saved.settings || {}) };
    settings.clipDuration = Number(settings.clipDuration) === 15 ? 15 : 30;
    settings.publishTarget = normalizePublishTarget(saved.settings?.publishTarget, getDefaultPublishTarget(saved));
    settings.youtubeUploadCap = clampUploadCap(saved.settings?.youtubeUploadCap, YOUTUBE_DAILY_UPLOAD_CAP, YOUTUBE_MAX_UPLOAD_CAP);
    settings.facebookUploadCap = clampUploadCap(saved.settings?.facebookUploadCap, FACEBOOK_REELS_24H_CAP, FACEBOOK_MAX_UPLOAD_CAP);
    settings.remoteAccessEnabled = Boolean(saved.settings?.remoteAccessEnabled);
    settings.accessPin = String(saved.settings?.accessPin || '');
    settings.cloudflareAutoStart = saved.settings?.cloudflareAutoStart === undefined ? true : Boolean(saved.settings.cloudflareAutoStart);
    settings.cloudflareMode = normalizeCloudflareMode(saved.settings?.cloudflareMode);
    settings.cloudflareTunnelName = String(saved.settings?.cloudflareTunnelName || '').trim();
    settings.cloudflareTunnelToken = String(saved.settings?.cloudflareTunnelToken || '').trim();
    settings.cloudflarePublicUrl = normalizePublicTunnelUrl(saved.settings?.cloudflarePublicUrl);
    const legacyUploadTimes = Array.isArray(saved.facebook?.uploadTimes)
      ? saved.facebook.uploadTimes.map(Number).filter(Number.isFinite).slice(-100)
      : [];
    const selectedPageId = String(saved.facebook?.selectedPageId || '');
    const uploadTimesByPage = {};
    if (saved.facebook?.uploadTimesByPage && typeof saved.facebook.uploadTimesByPage === 'object') {
      for (const [pageId, times] of Object.entries(saved.facebook.uploadTimesByPage)) {
        if (Array.isArray(times)) {
          uploadTimesByPage[pageId] = times.map(Number).filter(Number.isFinite).slice(-100);
        }
      }
    } else if (selectedPageId && legacyUploadTimes.length) {
      uploadTimesByPage[selectedPageId] = legacyUploadTimes.slice();
    }
    const recentChannels = {};
    if (saved.recentChannels && typeof saved.recentChannels === 'object') {
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      for (const [channelId, ts] of Object.entries(saved.recentChannels)) {
        const num = Number(ts);
        if (channelId && Number.isFinite(num) && num > cutoff) recentChannels[channelId] = num;
      }
    }
    return {
      settings,
      tokens: saved.tokens || null,
      facebook: {
        userAccessToken: String(saved.facebook?.userAccessToken || ''),
        userExpiresAt: Number(saved.facebook?.userExpiresAt || 0),
        pages: Array.isArray(saved.facebook?.pages)
          ? saved.facebook.pages.filter((page) => page && page.id && page.accessToken)
          : [],
        selectedPageId,
        uploadTimes: legacyUploadTimes,
        uploadTimesByPage,
      },
      seenVideoIds: Array.isArray(saved.seenVideoIds) ? saved.seenVideoIds.slice(-500) : [],
      recentChannels,
      uploadCountsByDay: saved.uploadCountsByDay && typeof saved.uploadCountsByDay === 'object' ? saved.uploadCountsByDay : {},
      searchCountsByDay: saved.searchCountsByDay && typeof saved.searchCountsByDay === 'object' ? saved.searchCountsByDay : {},
      quotaPausedByDay: saved.quotaPausedByDay && typeof saved.quotaPausedByDay === 'object' ? saved.quotaPausedByDay : {},
    };
  } catch {
    return defaults;
  }
}

function persistAutomationData() {
  automationSaveChain = automationSaveChain.catch(() => {}).then(async () => {
    await fs.promises.mkdir(APP_DATA_DIR, { recursive: true, mode: 0o700 });
    const temporaryPath = `${AUTOMATION_DATA_PATH}.${process.pid}.tmp`;
    await fs.promises.writeFile(temporaryPath, JSON.stringify(automationData, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.promises.rename(temporaryPath, AUTOMATION_DATA_PATH);
  });
  return automationSaveChain;
}

function sendHeaders(res, extra = {}) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'self' blob: data:; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  for (const [key, value] of Object.entries(extra)) res.setHeader(key, value);
}

function serveStatic(req, res, fileName, contentType) {
  const filePath = path.join(ROOT, fileName);
  fs.stat(filePath, (error, stat) => {
    if (error || !stat.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    sendHeaders(res, { 'Content-Type': contentType, 'Content-Length': stat.size, 'Cache-Control': 'no-store' });
    res.writeHead(200);
    if (req.method === 'HEAD') res.end();
    else fs.createReadStream(filePath).pipe(res);
  });
}

function serveSample(req, res) {
  fs.stat(SAMPLE_PATH, (error, stat) => {
    if (error || !stat.isFile()) {
      res.writeHead(404);
      res.end('Sample video is not available');
      return;
    }

    const range = req.headers.range;
    if (!range) {
      sendHeaders(res, {
        'Accept-Ranges': 'bytes',
        'Content-Type': 'video/mp4',
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
      });
      res.writeHead(200);
      if (req.method === 'HEAD') res.end();
      else fs.createReadStream(SAMPLE_PATH).pipe(res);
      return;
    }

    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }

    let start;
    let end;
    if (!match[1]) {
      const suffixLength = Number(match[2]);
      start = Math.max(0, stat.size - suffixLength);
      end = stat.size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    }

    if (start >= stat.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }

    sendHeaders(res, {
      'Accept-Ranges': 'bytes',
      'Content-Type': 'video/mp4',
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Cache-Control': 'no-store',
    });
    res.writeHead(206);
    if (req.method === 'HEAD') res.end();
    else fs.createReadStream(SAMPLE_PATH, { start, end }).pipe(res);
  });
}

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value));
  sendHeaders(res, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.writeHead(status);
  res.end(body);
}

function validateLiveUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value || '').trim());
  } catch {
    throw new Error('Paste a valid YouTube Live or Twitch channel link.');
  }
  const host = parsed.hostname.toLowerCase();
  const isYoutube = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(host);
  const isTwitch = ['twitch.tv', 'www.twitch.tv', 'm.twitch.tv'].includes(host);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || (!isYoutube && !isTwitch)) {
    throw new Error('Only HTTPS YouTube Live and Twitch links are supported.');
  }
  if (isTwitch && /^\/videos(?:\/|$)/i.test(parsed.pathname)) {
    throw new Error('Paste the live Twitch channel link, not a past broadcast.');
  }
  if (isYoutube && parsed.hostname !== 'youtu.be') {
    const isWatch = /^\/watch\/?$/i.test(parsed.pathname) && parsed.searchParams.has('v');
    const isLive = /^\/live\/[^/]+\/?$/i.test(parsed.pathname);
    const isChannelLive = /^\/(?:@[^/]+|channel\/[^/]+|c\/[^/]+)\/live\/?$/i.test(parsed.pathname);
    if (!isWatch && !isLive && !isChannelLive) throw new Error('Paste a YouTube Live watch, /live, or channel /live link.');
  }
  if (host === 'youtu.be' && !/^\/[^/]+\/?$/i.test(parsed.pathname)) {
    throw new Error('Paste a YouTube Live video link.');
  }
  if (isTwitch && !/^\/[^/]+\/?$/i.test(parsed.pathname)) {
    throw new Error('Paste a Twitch channel link, not a clip or past broadcast.');
  }
  return { href: parsed.href, platform: isTwitch ? 'Twitch' : 'YouTube Live' };
}

function touchLiveCapture(capture) {
  clearTimeout(capture.expiryTimer);
  capture.expiryTimer = setTimeout(() => { void discardLiveCapture(capture.id); }, LIVE_TTL_MS);
  capture.expiryTimer.unref();
}

function childIsRunning(child) {
  return child && child.exitCode === null && child.signalCode === null;
}

async function waitForDownloader(capture) {
  let timeoutTimer;
  const timeout = new Promise((resolve) => { timeoutTimer = setTimeout(() => resolve({ timedOut: true }), 15000); });
  const result = await Promise.race([capture.downloaderDone, timeout]);
  clearTimeout(timeoutTimer);
  if (result.timedOut && childIsRunning(capture.downloader)) {
    capture.downloader.kill('SIGKILL');
    await capture.downloaderDone;
  }
  return result;
}

async function listLiveRecordings(capture) {
  const entries = await fs.promises.readdir(capture.workDir).catch(() => []);
  const recordings = await Promise.all(entries
    .filter((entry) => entry.startsWith('live-recording.') && !entry.endsWith('.part') && !entry.endsWith('.ytdl'))
    .map(async (entry) => {
      const filePath = path.join(capture.workDir, entry);
      const stat = await fs.promises.stat(filePath).catch(() => null);
      return stat && stat.isFile() ? { path: filePath, size: stat.size } : null;
    }));
  return recordings.filter(Boolean).sort((left, right) => right.size - left.size);
}

function inspectLiveRecording(filePath) {
  return new Promise((resolve) => {
    const child = spawn(ffmpegPath, ['-hide_banner', '-i', filePath], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const finish = (streams) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(streams);
    };
    const timeout = setTimeout(() => {
      if (childIsRunning(child)) child.kill('SIGKILL');
      finish({ hasVideo: false, hasAudio: false });
    }, 10000);
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 12000) stderr += chunk.toString();
    });
    child.once('error', () => finish({ hasVideo: false, hasAudio: false }));
    child.once('close', () => finish({
      hasVideo: /Stream #\d+:\d+.*Video:/i.test(stderr),
      hasAudio: /Stream #\d+:\d+.*Audio:/i.test(stderr),
    }));
  });
}

async function selectLiveInputs(recordings) {
  const inspected = await Promise.all(recordings.map(async (recording) => ({
    ...recording,
    ...(await inspectLiveRecording(recording.path)),
  })));
  const complete = inspected.find((recording) => recording.hasVideo && recording.hasAudio);
  if (complete) return { videoPath: complete.path, audioPath: complete.path };
  const video = inspected.find((recording) => recording.hasVideo);
  const audio = inspected.find((recording) => recording.hasAudio);
  if (!video) throw new Error('The live capture did not contain a readable video stream.');
  return { videoPath: video.path, audioPath: audio ? audio.path : null };
}

async function discardLiveCapture(id) {
  const capture = LIVE_CAPTURES.get(id);
  if (!capture) return;
  LIVE_CAPTURES.delete(id);
  clearTimeout(capture.expiryTimer);
  if (childIsRunning(capture.downloader)) capture.downloader.kill('SIGTERM');
  await waitForDownloader(capture);
  await fs.promises.rm(capture.workDir, { recursive: true, force: true }).catch(() => {});
}

async function startLiveCaptureCore(source, fromStart = true) {
  if (!ffmpegPath) throw new Error('The local FFmpeg encoder is not available. Restart after installing project dependencies.');
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clipper-live-'));
  const outputTemplate = path.join(workDir, 'live-recording.%(format_id)s.%(ext)s');
  const downloaderArgs = [
    '--ignore-config', '--quiet', '--no-warnings', '--no-progress', '--no-playlist',
    ...(fromStart ? ['--live-from-start'] : []),
    '--no-part', '--hls-use-mpegts', '--format', 'bv*+ba/b', '--ffmpeg-location', ffmpegPath,
    '--output', outputTemplate, '--', source.href,
  ];
  if (source.platform === 'YouTube Live') downloaderArgs.splice(1, 0, '--remote-components', 'ejs:npm');
  const downloader = spawn(resolveYtDlpBinary(), downloaderArgs, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const id = crypto.randomUUID();
  const capture = {
    id,
    workDir,
    platform: source.platform,
    downloader,
    startedAt: Date.now(),
    downloadBytes: 0,
    status: 'connecting',
    error: '',
    stopping: false,
    expiryTimer: null,
  };
  capture.downloaderDone = new Promise((resolve) => {
    downloader.once('close', (code, signal) => {
      capture.downloaderExit = { code, signal };
      void (async () => {
        const recordings = await listLiveRecordings(capture);
        capture.downloadBytes = recordings.reduce((total, recording) => total + recording.size, 0);
        if (code !== 0 && !capture.stopping && capture.status !== 'limit-reached') {
          capture.status = capture.downloadBytes ? 'ended' : 'error';
          if (!capture.downloadBytes && !capture.error) capture.error = 'The link is offline or could not be opened. Check the URL and try again.';
        } else if (!capture.downloadBytes && !capture.stopping && capture.status !== 'error') {
          capture.status = 'error';
          capture.error = 'No stream data arrived. Confirm the channel is live and accessible.';
        } else if (capture.status !== 'error' && capture.status !== 'limit-reached' && !capture.stopping) {
          capture.status = 'ended';
        }
      })().finally(() => resolve({ code, signal }));
    });
  });
  downloader.stderr.on('data', (chunk) => {
    const line = chunk.toString().trim();
    if (line) capture.error = line.slice(-900);
  });
  downloader.once('error', (error) => {
    capture.status = 'error';
    capture.error = error.code === 'ENOENT'
      ? 'yt-dlp was not found. Install yt-dlp and make sure it is available in PATH.'
      : `Could not start yt-dlp: ${error.message}`;
  });
  LIVE_CAPTURES.set(id, capture);
  touchLiveCapture(capture);
  return capture;
}

async function startLiveCapture(req, res) {
  try {
    const body = await readJsonBody(req, 8192);
    const source = validateLiveUrl(body.url);
    const capture = await startLiveCaptureCore(source, body.fromStart !== false);
    sendJson(res, 200, { id: capture.id, platform: source.platform });
  } catch (error) {
    if (res.headersSent) res.destroy(error);
    else sendJson(res, 400, { error: error.message || 'Could not start the live capture.' });
  }
}

async function getLiveCaptureStatus(res, url) {
  const capture = LIVE_CAPTURES.get(url.searchParams.get('id') || '');
  if (!capture) {
    sendJson(res, 404, { error: 'This live capture is no longer available.' });
    return;
  }
  touchLiveCapture(capture);
  const recordings = await listLiveRecordings(capture);
  const fileBytes = recordings.reduce((total, recording) => total + recording.size, 0);
  capture.downloadBytes = Math.max(capture.downloadBytes, fileBytes);
  if (fileBytes > 0 && capture.status === 'connecting') capture.status = 'capturing';
  if (fileBytes > MAX_VIDEO_BYTES && !capture.stopping) {
    capture.status = 'limit-reached';
    capture.error = 'Capture reached the 25 GB limit. Finalize it to scan the recorded moments.';
    if (childIsRunning(capture.downloader)) capture.downloader.kill('SIGTERM');
  }
  sendJson(res, 200, {
    id: capture.id,
    platform: capture.platform,
    status: capture.status,
    seconds: Math.floor((Date.now() - capture.startedAt) / 1000),
    bytes: Math.max(fileBytes, capture.downloadBytes),
    error: capture.error,
  });
}

async function finalizeLiveCapture(id) {
  const capture = LIVE_CAPTURES.get(id);
  if (!capture) throw new Error('This live capture is no longer available.');
  if (capture.stopping) throw new Error('This capture is already being finalized.');
  capture.stopping = true;
  capture.status = 'finalizing';
  clearTimeout(capture.expiryTimer);
  try {
    if (childIsRunning(capture.downloader)) capture.downloader.kill('SIGTERM');
    await waitForDownloader(capture);
    const recordings = await listLiveRecordings(capture);
    const recordedBytes = recordings.reduce((total, recording) => total + recording.size, 0);
    if (recordedBytes < 1024) {
      throw new Error(capture.error || 'No usable stream video was recorded. Check that the link was live and try again.');
    }
    const inputs = await selectLiveInputs(recordings);
    const outputPath = path.join(capture.workDir, 'finalized-live-capture.mp4');
    const audioInputIndex = inputs.audioPath === inputs.videoPath ? 0 : inputs.audioPath ? 1 : -1;
    const ffmpegInputs = ['-hide_banner', '-loglevel', 'error', '-y', '-i', inputs.videoPath];
    if (audioInputIndex === 1) ffmpegInputs.push('-i', inputs.audioPath);
    ffmpegInputs.push('-map', '0:v:0');
    if (audioInputIndex >= 0) ffmpegInputs.push('-map', `${audioInputIndex}:a:0?`);
    const muxArgs = [
      ...ffmpegInputs, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outputPath,
    ];
    try {
      await runFfmpeg(muxArgs);
    } catch {
      await fs.promises.rm(outputPath, { force: true }).catch(() => {});
      await runFfmpeg([
        ...ffmpegInputs, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outputPath,
      ]);
    }
    const outputStat = await fs.promises.stat(outputPath);
    if (!outputStat.isFile() || outputStat.size < 1024) throw new Error('The live capture could not be prepared for clipping.');
    const name = `${capture.platform.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-capture.mp4`;
    await Promise.all(recordings.map((recording) => fs.promises.rm(recording.path, { force: true }).catch(() => {})));
    LIVE_CAPTURES.delete(id);
    const source = { workDir: capture.workDir, inputPath: outputPath, mediaType: 'video/mp4', name };
    SOURCES.set(id, source);
    touchSource(id);
    return { id, name, source };
  } catch (error) {
    capture.status = 'error';
    capture.error = error.message || 'Could not finalize the live capture.';
    capture.stopping = false;
    touchLiveCapture(capture);
    throw error;
  }
}

async function stopLiveCapture(res, url) {
  const id = url.searchParams.get('id') || '';
  try {
    const result = await finalizeLiveCapture(id);
    sendJson(res, 200, { id: result.id, name: result.name });
  } catch (error) {
    const status = /already being finalized/i.test(error.message) ? 409 : /no longer available/i.test(error.message) ? 404 : 400;
    sendJson(res, status, { error: error.message || 'Could not finalize the live capture.' });
  }
}

function serveSourceMedia(req, res, url) {
  const source = touchSource(url.searchParams.get('id') || '');
  if (!source || !source.inputPath) {
    res.writeHead(404);
    res.end('Source is no longer available');
    return;
  }
  fs.stat(source.inputPath, (error, stat) => {
    if (error || !stat.isFile()) {
      res.writeHead(404);
      res.end('Source is no longer available');
      return;
    }
    const range = req.headers.range;
    if (!range) {
      sendHeaders(res, { 'Accept-Ranges': 'bytes', 'Content-Type': source.mediaType || 'video/mp4', 'Content-Length': stat.size, 'Cache-Control': 'no-store' });
      res.writeHead(200);
      if (req.method === 'HEAD') res.end();
      else fs.createReadStream(source.inputPath).pipe(res);
      return;
    }
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match || (!match[1] && !match[2])) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    let start;
    let end;
    if (!match[1]) {
      start = Math.max(0, stat.size - Number(match[2]));
      end = stat.size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
    }
    if (start >= stat.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    sendHeaders(res, {
      'Accept-Ranges': 'bytes',
      'Content-Type': source.mediaType || 'video/mp4',
      'Content-Length': end - start + 1,
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Cache-Control': 'no-store',
    });
    res.writeHead(206);
    if (req.method === 'HEAD') res.end();
    else fs.createReadStream(source.inputPath, { start, end }).pipe(res);
  });
}

function touchSource(id) {
  const source = SOURCES.get(id);
  if (!source) return null;
  clearTimeout(source.expiryTimer);
  source.expiryTimer = setTimeout(() => {
    SOURCES.delete(id);
    void fs.promises.rm(source.workDir, { recursive: true, force: true }).catch(() => {});
  }, SOURCE_TTL_MS);
  source.expiryTimer.unref();
  return source;
}

async function removeSource(id) {
  const source = SOURCES.get(id);
  if (!source) return;
  SOURCES.delete(id);
  clearTimeout(source.expiryTimer);
  await fs.promises.rm(source.workDir, { recursive: true, force: true });
}

function runAudioScan(inputPath) {
  if (!ffmpegPath) return Promise.reject(new Error('The local media tools are unavailable. Restart the server after installing project dependencies.'));
  return new Promise((resolve, reject) => {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-i', inputPath,
      '-map', '0:a:0?', '-vn', '-ac', '1', '-ar', String(AUDIO_SAMPLE_RATE),
      '-f', 'f32le', 'pipe:1',
    ];
    const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const rms = [];
    const peaks = [];
    let stderr = '';
    let carry = Buffer.alloc(0);
    let bucketCount = 0;
    let sumSquares = 0;
    let peak = 0;

    function finishBucket() {
      if (!bucketCount) return;
      rms.push(Math.sqrt(sumSquares / bucketCount));
      peaks.push(peak);
      bucketCount = 0;
      sumSquares = 0;
      peak = 0;
    }

    child.stdout.on('data', (chunk) => {
      const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      const usableLength = data.length - (data.length % 4);
      for (let offset = 0; offset < usableLength; offset += 4) {
        const sample = data.readFloatLE(offset);
        if (Number.isFinite(sample)) {
          sumSquares += sample * sample;
          peak = Math.max(peak, Math.abs(sample));
          bucketCount += 1;
          if (bucketCount >= AUDIO_BUCKET_SAMPLES) finishBucket();
        }
      }
      carry = usableLength < data.length ? data.subarray(usableLength) : Buffer.alloc(0);
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      finishBucket();
      if (!rms.length) {
        reject(new Error('This VOD has no usable audio track to scan.'));
      } else if (code !== 0) {
        const message = stderr.trim().split(/\r?\n/).slice(-4).join(' ');
        reject(new Error(message || `Stream audio scan exited with code ${code}.`));
      } else {
        resolve({ rms, peaks, bucketSeconds: AUDIO_BUCKET_SAMPLES / AUDIO_SAMPLE_RATE });
      }
    });
  });
}

async function importSource(req, res) {
  let workDir;
  try {
    workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clipper-source-'));
    const inputPath = path.join(workDir, 'source-video');
    await saveUploadedVideo(req, inputPath);
    const id = crypto.randomUUID();
    SOURCES.set(id, { workDir, inputPath });
    touchSource(id);
    sendJson(res, 200, { id });
  } catch (error) {
    if (workDir) await fs.promises.rm(workDir, { recursive: true, force: true });
    if (res.headersSent) res.destroy(error);
    else sendJson(res, error.code === 'ETOOBIG' ? 413 : 400, { error: error.message || 'Could not prepare this VOD.' });
  }
}

async function analyzeSource(res, url, sample = false) {
  try {
    let inputPath = SAMPLE_PATH;
    if (!sample) {
      const id = url.searchParams.get('id') || '';
      const source = touchSource(id);
      if (!source) throw new Error('This VOD import expired. Load the file again to continue.');
      inputPath = source.inputPath;
    }
    const result = await runAudioScan(inputPath);
    sendJson(res, 200, result);
  } catch (error) {
    sendJson(res, 400, { error: error.message || 'Could not scan the stream audio.' });
  }
}

async function exportStoredSource(res, url, batch = false) {
  try {
    const id = url.searchParams.get('id') || '';
    const source = touchSource(id);
    if (!source) throw new Error('This VOD import expired. Load the file again to continue.');
    if (batch) await streamZip(res, source.inputPath, parseBatchOptions(url));
    else await streamMp4(res, source.inputPath, parseExportOptions(url));
  } catch (error) {
    if (res.headersSent) res.destroy(error);
    else sendJson(res, 400, { error: error.message || 'MP4 export failed.' });
  }
}

function parseExportOptions(url) {
  const start = Number(url.searchParams.get('start'));
  const end = Number(url.searchParams.get('end'));
  const mode = url.searchParams.get('mode') === 'fit' ? 'fit' : 'fill';
  const title = String(url.searchParams.get('title') || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 5 || end - start > 30) {
    throw new Error('Choose a clip between 5 and 30 seconds long.');
  }
  return { start, end, duration: end - start, mode, title };
}

function parseBatchOptions(url, body = {}) {
  const mode = url.searchParams.get('mode') === 'fit' ? 'fit' : 'fill';
  const title = String(url.searchParams.get('title') || body.title || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 64);
  let clips = body.clips;
  if (!Array.isArray(clips)) {
    try {
      clips = JSON.parse(url.searchParams.get('clips') || '[]');
    } catch {
      throw new Error('The clip list could not be read.');
    }
  }
  if (!Array.isArray(clips) || clips.length < 2 || clips.length > 8) {
    throw new Error('Choose between 2 and 8 suggested clips to export together.');
  }
  const ranges = clips.map((clip) => {
    const start = Number(clip && clip.start);
    const end = Number(clip && clip.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end - start < 5 || end - start > 30) {
      throw new Error('Each clip must be between 5 and 30 seconds long.');
    }
    return { start, end, duration: end - start, mode, title };
  });
  return ranges;
}

function escapeFilterPath(value) {
  return value.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'");
}

function runFfmpeg(args) {
  if (!ffmpegPath) return Promise.reject(new Error('The local MP4 encoder is not available. Restart the server after installing project dependencies.'));
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim().split(/\r?\n/).slice(-4).join(' ') || `MP4 encoder exited with code ${code}.`));
    });
  });
}

async function encodeClip(inputPath, outputPath, workDir, options) {
  if (!Number.isFinite(options.start) || !Number.isFinite(options.end) || options.end - options.start < 5 || options.end - options.start > 30) {
    throw new Error('Every exported clip must be between 5 and 30 seconds long.');
  }
  const sourceStreams = await inspectLiveRecording(inputPath);
  if (!sourceStreams.hasVideo) {
    throw new Error('The selected source has no video track. Capture or load a source that includes video, then export the clips again.');
  }
  const framing = options.mode === 'fit'
    ? 'scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=0x101017,setsar=1'
    : 'scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,setsar=1';
  let videoFilter = framing;
  if (options.title) {
    const titlePath = path.join(workDir, 'overlay-title.txt');
    await fs.promises.writeFile(titlePath, options.title, 'utf8');
    const fontPath = 'C:/Windows/Fonts/arial.ttf';
    const textFile = escapeFilterPath(titlePath);
    const fontFile = escapeFilterPath(fontPath);
    videoFilter += `,drawtext=fontfile='${fontFile}':textfile='${textFile}':expansion=none:fontcolor=white:fontsize=42:borderw=4:bordercolor=black:x=(w-text_w)/2:y=h-170`;
  }

  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-ss', options.start.toFixed(3), '-i', inputPath, '-t', options.duration.toFixed(3),
    '-map', '0:v:0', '-map', '0:a?',
    '-vf', videoFilter,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p', '-r', '30',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000',
    '-movflags', '+faststart', '-map_metadata', '-1', outputPath,
  ];
  await runFfmpeg(args);
  const stat = await fs.promises.stat(outputPath);
  if (!stat.isFile() || stat.size < 1024) throw new Error('The MP4 encoder returned an empty clip.');
  const outputStreams = await inspectLiveRecording(outputPath);
  if (!outputStreams.hasVideo) {
    await fs.promises.rm(outputPath, { force: true }).catch(() => {});
    throw new Error('The exported clip is missing its video track. Restart the app and capture the stream again.');
  }
  return stat;
}

function googleRequest(url, method = 'GET', headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const request = https.request(new URL(url), { method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = {};
        try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw }; }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          const error = new Error(data.error?.message || data.error_description || `Google API request failed (${response.statusCode}).`);
          error.statusCode = response.statusCode;
          error.apiReason = data.error?.errors?.[0]?.reason || '';
          reject(error);
          return;
        }
        resolve({ statusCode: response.statusCode, headers: response.headers, data });
      });
    });
    request.setTimeout(120000, () => request.destroy(new Error('Google API request timed out.')));
    request.once('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

function facebookGraphRequest(pathname, method = 'GET', params = {}, accessToken = '') {
  const url = new URL(`https://graph.facebook.com/${FACEBOOK_GRAPH_VERSION}${pathname.startsWith('/') ? pathname : `/${pathname}`}`);
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) form.set(key, String(value));
  }
  if (accessToken) form.set('access_token', accessToken);
  const body = method === 'GET' ? '' : form.toString();
  if (method === 'GET') url.search = form.toString();
  const headers = method === 'GET' ? {} : {
    'Content-Type': 'application/x-www-form-urlencoded',
    'Content-Length': Buffer.byteLength(body),
  };
  return new Promise((resolve, reject) => {
    const request = https.request(url, { method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = {};
        try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw }; }
        if (response.statusCode < 200 || response.statusCode >= 300 || data.error) {
          const error = new Error(data.error?.message || `Meta Graph API request failed (${response.statusCode}).`);
          error.statusCode = response.statusCode;
          error.graphCode = data.error?.code;
          reject(error);
          return;
        }
        resolve({ statusCode: response.statusCode, headers: response.headers, data });
      });
    });
    request.setTimeout(120000, () => request.destroy(new Error('Meta Graph API request timed out.')));
    request.once('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

function getFacebookSelectedPage() {
  const facebook = automationData.facebook;
  return facebook.pages.find((page) => page.id === facebook.selectedPageId && page.accessToken) || null;
}

function getFacebookPageUploadTimes(pageId) {
  const threshold = Date.now() - 24 * 60 * 60 * 1000;
  const facebook = automationData.facebook;
  if (!facebook.uploadTimesByPage || typeof facebook.uploadTimesByPage !== 'object') {
    facebook.uploadTimesByPage = {};
  }
  const key = String(pageId || '');
  if (!key) {
    facebook.uploadTimes = (facebook.uploadTimes || []).filter((time) => time > threshold);
    return facebook.uploadTimes;
  }
  const current = Array.isArray(facebook.uploadTimesByPage[key]) ? facebook.uploadTimesByPage[key] : [];
  const pruned = current.filter((time) => time > threshold).slice(-100);
  facebook.uploadTimesByPage[key] = pruned;
  return pruned;
}

function getFacebookUploadsInLast24Hours(pageId = automationData.facebook.selectedPageId) {
  return getFacebookPageUploadTimes(pageId).length;
}

async function recordFacebookUploadAttempt(pageId) {
  const now = Date.now();
  const times = getFacebookPageUploadTimes(pageId);
  times.push(now);
  automationData.facebook.uploadTimesByPage[String(pageId)] = times.slice(-100);
  automationData.facebook.uploadTimes = [...(automationData.facebook.uploadTimes || []).filter((time) => time > now - 24 * 60 * 60 * 1000), now].slice(-100);
  await persistAutomationData();
}

function uploadFacebookReelFile(uploadUrl, filePath, accessToken, size) {
  const endpoint = new URL(uploadUrl);
  if (endpoint.protocol !== 'https:' || endpoint.hostname !== 'rupload.facebook.com') {
    return Promise.reject(new Error('Meta returned an unexpected Reel upload URL.'));
  }
  return new Promise((resolve, reject) => {
    const request = https.request(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${accessToken}`,
        offset: '0',
        file_size: String(size),
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(size),
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = {};
        try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw }; }
        if (response.statusCode < 200 || response.statusCode >= 300 || data.error || data.success === false) {
          reject(new Error(data.error?.message || data.message || `Facebook Reel upload failed (${response.statusCode}).`));
          return;
        }
        resolve(data);
      });
    });
    request.setTimeout(5 * 60 * 1000, () => request.destroy(new Error('Facebook Reel upload timed out.')));
    request.once('error', reject);
    fs.createReadStream(filePath).once('error', (error) => request.destroy(error)).pipe(request);
  });
}

async function getYoutubeAccessToken() {
  const { settings, tokens } = automationData;
  if (!settings.clientId || !settings.clientSecret) throw new Error('Save your YouTube OAuth client ID and secret first.');
  if (!tokens?.refresh_token) throw new Error('Connect your YouTube account before enabling uploads.');
  if (tokens.access_token && Number(tokens.expires_at) > Date.now() + 60000) return tokens.access_token;
  const form = new URLSearchParams({
    client_id: settings.clientId,
    client_secret: settings.clientSecret,
    refresh_token: tokens.refresh_token,
    grant_type: 'refresh_token',
  });
  const refreshed = await googleRequest('https://oauth2.googleapis.com/token', 'POST', {
    'Content-Type': 'application/x-www-form-urlencoded',
    'Content-Length': Buffer.byteLength(form.toString()),
  }, form.toString());
  automationData.tokens = {
    ...tokens,
    ...refreshed.data,
    refresh_token: tokens.refresh_token,
    expires_at: Date.now() + Number(refreshed.data.expires_in || 3600) * 1000,
  };
  await persistAutomationData();
  return automationData.tokens.access_token;
}

function getPacificDateKey() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function getDailyBucketCount(bucketName) {
  const dateKey = getPacificDateKey();
  const counts = automationData[bucketName] || {};
  return Number(counts[dateKey] || 0);
}

async function markDailyBucketExhausted(bucketName) {
  const dateKey = getPacificDateKey();
  const paused = automationData.quotaPausedByDay || (automationData.quotaPausedByDay = {});
  paused[bucketName] = dateKey;
  await persistAutomationData();
}

function isDailyBucketPaused(bucketName) {
  const dateKey = getPacificDateKey();
  return automationData.quotaPausedByDay?.[bucketName] === dateKey;
}

async function recordDailyBucketAttempt(bucketName, cap, limitErrorMessage) {
  if (isDailyBucketPaused(bucketName)) throw new Error(limitErrorMessage);
  const dateKey = getPacificDateKey();
  const counts = automationData[bucketName] || (automationData[bucketName] = {});
  const used = Number(counts[dateKey] || 0);
  if (used >= cap) throw new Error(limitErrorMessage);
  counts[dateKey] = used + 1;
  for (const key of Object.keys(counts)) {
    if (key !== dateKey) delete counts[key];
  }
  await persistAutomationData();
}

function getYoutubeUploadsToday() {
  return getDailyBucketCount('uploadCountsByDay');
}

function getYoutubeSearchesToday() {
  return getDailyBucketCount('searchCountsByDay');
}

async function recordDailyUploadAttempt() {
  const cap = getYoutubeUploadCap();
  await recordDailyBucketAttempt(
    'uploadCountsByDay',
    cap,
    `Paused YouTube uploads for today (${cap}/${cap}) to stay under your configured cap (YouTube free tier: ${YOUTUBE_FREE_TIER_UPLOADS_PER_DAY}/day).`
  );
}

async function recordDailySearchAttempt() {
  await recordDailyBucketAttempt(
    'searchCountsByDay',
    YOUTUBE_DAILY_SEARCH_CAP,
    `Paused YouTube stream discovery for today (${YOUTUBE_DAILY_SEARCH_CAP}/${YOUTUBE_DAILY_SEARCH_CAP}) to stay under YouTube’s ${YOUTUBE_FREE_TIER_SEARCHES_PER_DAY} search.list/day free limit.`
  );
}

function isYoutubeQuotaError(error) {
  const reason = String(error?.apiReason || '');
  const message = String(error?.message || '');
  return ['quotaExceeded', 'dailyLimitExceeded', 'uploadLimitExceeded', 'rateLimitExceeded'].includes(reason)
    || /quota|daily upload limit|upload limit reached/i.test(message);
}

function pruneRecentChannels() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const recent = automationData.recentChannels || (automationData.recentChannels = {});
  for (const [channelId, ts] of Object.entries(recent)) {
    if (!Number.isFinite(Number(ts)) || Number(ts) <= cutoff) delete recent[channelId];
  }
  return recent;
}

function rankLiveStreamCandidates(videos) {
  const seen = new Set(automationData.seenVideoIds);
  const candidates = (Array.isArray(videos) ? videos : [])
    .filter((item) => item.id?.videoId && item.snippet?.liveBroadcastContent === 'live' && !seen.has(item.id.videoId));
  if (!candidates.length) return [];
  const recent = pruneRecentChannels();
  const cooldownCutoff = Date.now() - CHANNEL_COOLDOWN_MS;
  const fresh = [];
  const cooled = [];
  for (const item of candidates) {
    const channelId = String(item.snippet?.channelId || '');
    if (!channelId || !recent[channelId] || Number(recent[channelId]) <= cooldownCutoff) {
      fresh.push(item);
    } else {
      cooled.push(item);
    }
  }
  cooled.sort((left, right) => {
    const leftTime = Number(recent[String(left.snippet?.channelId || '')] || 0);
    const rightTime = Number(recent[String(right.snippet?.channelId || '')] || 0);
    return leftTime - rightTime;
  });
  return [...fresh, ...cooled];
}

function selectNextLiveStream(videos) {
  return rankLiveStreamCandidates(videos)[0] || null;
}

function isUnusableStreamError(message) {
  return /sign in to confirm your age|confirm your age|age-restricted|members-only|private video|video unavailable|offline|no usable (?:stream video|audio)/i.test(String(message || ''));
}

async function recordProcessedStream(stream, includeChannelCooldown = true) {
  if (!stream?.id) return;
  automationData.seenVideoIds.push(stream.id);
  automationData.seenVideoIds = Array.from(new Set(automationData.seenVideoIds)).slice(-500);
  if (includeChannelCooldown && stream.channelId) {
    const recent = pruneRecentChannels();
    recent[stream.channelId] = Date.now();
  }
  await persistAutomationData();
}

function mapStreamCandidate(stream) {
  return {
    id: stream.id.videoId,
    title: String(stream.snippet.title || 'GTA live stream'),
    channelId: String(stream.snippet.channelId || ''),
    channelTitle: String(stream.snippet.channelTitle || 'YouTube creator'),
    url: `https://www.youtube.com/watch?v=${encodeURIComponent(stream.id.videoId)}`,
  };
}

async function findPopularGtaLiveStreams(limit = 5) {
  const apiKey = automationData.settings.apiKey;
  if (!apiKey) throw new Error('Save a YouTube Data API key to enable live stream discovery.');
  await recordDailySearchAttempt();
  const query = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    eventType: 'live',
    videoLicense: 'creativeCommon',
    order: 'viewCount',
    maxResults: '50',
    q: 'GTA',
    key: apiKey,
  });
  let result;
  try {
    result = await googleRequest(`https://www.googleapis.com/youtube/v3/search?${query}`);
  } catch (error) {
    if (isYoutubeQuotaError(error)) {
      await markDailyBucketExhausted('searchCountsByDay', YOUTUBE_DAILY_SEARCH_CAP);
    }
    throw error;
  }
  return rankLiveStreamCandidates(result.data.items).slice(0, limit).map(mapStreamCandidate);
}

function percentile(values, ratio) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * ratio))];
}

function rankAudioClips(scan, duration, clipDuration, requested) {
  const { rms, peaks, bucketSeconds } = scan;
  const count = Math.min(rms.length, peaks.length);
  if (!count) return [];
  const floor = percentile(rms, 0.2);
  const reference = percentile(rms, 0.95);
  const peakReference = percentile(peaks, 0.98);
  if (reference < 0.00001 || peakReference < 0.00001) return [];
  const range = Math.max(reference - floor, 0.00001);
  const moments = new Float32Array(count);
  for (let index = 0; index < count; index += 1) {
    let recentTotal = 0;
    let recentCount = 0;
    for (let recent = Math.max(0, index - 4); recent < index; recent += 1) {
      recentTotal += rms[recent];
      recentCount += 1;
    }
    const level = Math.max(0, Math.min(1.25, (rms[index] - floor) / range));
    const peak = Math.max(0, Math.min(1.25, peaks[index] / peakReference));
    const rising = recentCount ? Math.max(0, Math.min(1, (rms[index] - recentTotal / recentCount) / range * 1.7)) : 0;
    const burst = Math.max(0, Math.min(1, peak - level * 0.8));
    moments[index] = Math.min(1, level * 0.38 + peak * 0.28 + rising * 0.18 + burst * 0.16);
  }
  const length = Math.min(30, clipDuration, duration);
  const windowBlocks = Math.max(1, Math.floor(length / bucketSeconds));
  const stride = Math.max(1, Math.floor(2 / bucketSeconds));
  const lastStart = Math.max(0, count - windowBlocks);
  const starts = [];
  for (let start = 0; start <= lastStart; start += stride) starts.push(start);
  if (starts[starts.length - 1] !== lastStart) starts.push(lastStart);
  const windows = starts.map((startBlock) => {
    const values = Array.from(moments.slice(startBlock, Math.min(count, startBlock + windowBlocks)));
    const sorted = values.slice().sort((a, b) => b - a);
    const mean = values.reduce((total, value) => total + value, 0) / Math.max(1, values.length);
    const topCount = Math.max(1, Math.ceil(values.length * 0.15));
    const peakMean = sorted.slice(0, topCount).reduce((total, value) => total + value, 0) / topCount;
    const peakPosition = (values.indexOf(sorted[0]) + 0.5) / Math.max(1, values.length);
    const centered = Math.max(0, 1 - Math.abs(peakPosition - 0.55) / 0.55);
    const actionScore = Math.min(100, (mean * 0.35 + peakMean * 0.5 + (sorted[0] || 0) * 0.15) * (0.7 + centered * 0.3) * 100);
    const hook = values.slice(0, Math.min(6, values.length));
    const hookMean = hook.reduce((total, value) => total + value, 0) / Math.max(1, hook.length);
    const hookPeak = Math.max(...hook);
    const hookRise = hook.length > 1 ? Math.max(0, hook[hook.length - 1] - hook[0]) : 0;
    const hookScore = Math.round(Math.min(100, (hookMean * 0.4 + hookPeak * 0.45 + hookRise * 0.15) * 100));
    const score = Math.round(actionScore * 0.68 + hookScore * 0.32);
    const start = startBlock * bucketSeconds;
    return { start, end: Math.min(duration, start + length), score, hookScore, actionScore: Math.round(actionScore) };
  });
  windows.sort((left, right) => right.score - left.score);
  const picks = [];
  const minimumGap = Math.min(length * 0.75, 24);
  for (const item of windows) {
    if (picks.every((pick) => item.end + minimumGap <= pick.start || item.start >= pick.end + minimumGap)) picks.push(item);
    if (picks.length >= requested) break;
  }
  return picks;
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function ensureAutomationContinues() {
  if (automationRuntime.cancelRequested) throw new Error('Autonomous run stopped before the next upload.');
}

async function uploadYoutubeShort(filePath, stream, momentNumber) {
  const accessToken = await getYoutubeAccessToken();
  const stat = await fs.promises.stat(filePath);
  const suffix = `: GTA live moment ${momentNumber} #Shorts`;
  const title = `${stream.channelTitle.slice(0, Math.max(1, 100 - suffix.length))}${suffix}`;
  const description = [
    `A high-energy moment from ${stream.title}.`,
    `Original stream: ${stream.url}`,
    `Creator: ${stream.channelTitle}${stream.channelId ? ` (https://www.youtube.com/channel/${stream.channelId})` : ''}`,
    'Source discovered with YouTube Creative Commons license filtering. Attribution is included for the original creator.',
  ].join('\n');
  const metadata = {
    snippet: { title, description, tags: ['Shorts', 'GTA', 'Grand Theft Auto', 'Gaming'], categoryId: '20' },
    status: { privacyStatus: automationData.settings.privacyStatus || 'public' },
  };
  const initUrl = 'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&notifySubscribers=false';
  await recordDailyUploadAttempt();
  let initiated;
  try {
    initiated = await googleRequest(initUrl, 'POST', {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': 'video/mp4',
      'X-Upload-Content-Length': String(stat.size),
      'Content-Length': Buffer.byteLength(JSON.stringify(metadata)),
    }, JSON.stringify(metadata));
  } catch (error) {
    if (isYoutubeQuotaError(error)) {
      await markDailyBucketExhausted('uploadCountsByDay', YOUTUBE_DAILY_UPLOAD_CAP);
    }
    throw error;
  }
  const uploadUrl = initiated.headers.location;
  if (!uploadUrl) throw new Error('YouTube did not return a resumable upload URL.');
  return new Promise((resolve, reject) => {
    const request = https.request(new URL(uploadUrl), {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'video/mp4',
        'Content-Length': String(stat.size),
      },
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = {};
        try { data = raw ? JSON.parse(raw) : {}; } catch {}
        if (response.statusCode < 200 || response.statusCode >= 300) {
          const error = new Error(data.error?.message || `YouTube upload failed (${response.statusCode}).`);
          error.statusCode = response.statusCode;
          error.apiReason = data.error?.errors?.[0]?.reason || '';
          if (isYoutubeQuotaError(error)) {
            void markDailyBucketExhausted('uploadCountsByDay', YOUTUBE_DAILY_UPLOAD_CAP);
          }
          reject(error);
          return;
        }
        resolve(data);
      });
    });
    request.setTimeout(5 * 60 * 1000, () => request.destroy(new Error('YouTube upload timed out.')));
    request.once('error', reject);
    fs.createReadStream(filePath).once('error', reject).pipe(request);
  });
}

async function uploadFacebookReel(filePath, stream, momentNumber) {
  const page = getFacebookSelectedPage();
  if (!page) throw new Error('Choose a Facebook Page before enabling Facebook Reels uploads.');
  const fbCap = getFacebookUploadCap();
  if (getFacebookUploadsInLast24Hours(page.id) >= fbCap) {
    throw new Error(`Paused Facebook Reels for ${page.name} (${fbCap}/${fbCap}) to stay under your configured cap (Meta free tier: ${FACEBOOK_FREE_TIER_REELS_PER_24H}/24h).`);
  }
  const stat = await fs.promises.stat(filePath);
  const started = await facebookGraphRequest(`/${page.id}/video_reels`, 'POST', { upload_phase: 'start' }, page.accessToken);
  const videoId = started.data.video_id;
  const uploadUrl = started.data.upload_url;
  if (!videoId || !uploadUrl) throw new Error('Meta did not return a Reel upload session.');
  await uploadFacebookReelFile(uploadUrl, filePath, page.accessToken, stat.size);
  const suffix = `: GTA live moment ${momentNumber}`;
  const title = `${stream.channelTitle.slice(0, Math.max(1, 255 - suffix.length))}${suffix}`;
  const description = [
    'High-energy gaming moment 🎮',
    `Credit: ${stream.channelTitle} (YouTube, CC BY)`,
    '',
    '#GTA #GTAV #GTA5 #GTAOnline #GrandTheftAuto #Gaming #GamingClips #Gamer #Livestream #StreamHighlights #ViralReels #FYP #Reels #GamingReels #Clips',
  ].join('\n');
  const published = await facebookGraphRequest(`/${page.id}/video_reels`, 'POST', {
    video_id: videoId,
    upload_phase: 'finish',
    video_state: 'PUBLISHED',
    title,
    description,
  }, page.accessToken);
  if (published.data.success === false) throw new Error('Meta did not publish the Facebook Reel.');
  await recordFacebookUploadAttempt(page.id);
  return { id: videoId, pageName: page.name };
}

function scheduleAutonomy(delayMs = Number(automationData.settings.intervalMinutes || 60) * 60000) {
  if (automationRuntime.timer) clearTimeout(automationRuntime.timer);
  automationRuntime.timer = null;
  if (!automationRuntime.enabled) return;
  automationRuntime.nextRunAt = new Date(Date.now() + delayMs).toISOString();
  automationRuntime.timer = setTimeout(() => { void runAutomationCycle(); }, delayMs);
  automationRuntime.timer.unref();
}

async function validateAutomationTargets(publishTarget) {
  if (!automationData.settings.apiKey) throw new Error('Add a YouTube Data API key first.');
  const target = normalizePublishTarget(publishTarget, getDefaultPublishTarget(automationData));
  const postToYoutube = target === 'youtube' || target === 'both';
  const postToFacebook = target === 'facebook' || target === 'both';
  if (postToYoutube) await getYoutubeAccessToken();
  const facebookPage = postToFacebook ? getFacebookSelectedPage() : null;
  if (postToFacebook && !facebookPage) throw new Error('Connect Facebook and select a Page before posting Facebook Reels.');

  const youtubeSearchRemaining = isDailyBucketPaused('searchCountsByDay')
    ? 0
    : Math.max(0, YOUTUBE_DAILY_SEARCH_CAP - getYoutubeSearchesToday());
  if (youtubeSearchRemaining <= 0) {
    throw new Error(`Paused stream discovery for today (${YOUTUBE_DAILY_SEARCH_CAP}/${YOUTUBE_DAILY_SEARCH_CAP}) to stay under YouTube’s ${YOUTUBE_FREE_TIER_SEARCHES_PER_DAY} searches/day free limit.`);
  }
  const ytCap = getYoutubeUploadCap();
  const fbCap = getFacebookUploadCap();
  const youtubeRemaining = postToYoutube && !isDailyBucketPaused('uploadCountsByDay')
    ? Math.max(0, ytCap - getYoutubeUploadsToday())
    : 0;
  const facebookRemaining = postToFacebook && facebookPage
    ? Math.max(0, fbCap - getFacebookUploadsInLast24Hours(facebookPage.id))
    : 0;

  if (target === 'youtube' && youtubeRemaining <= 0) {
    throw new Error(`Paused YouTube uploads for today (${ytCap}/${ytCap}) to stay under your cap (free tier: ${YOUTUBE_FREE_TIER_UPLOADS_PER_DAY}/day).`);
  }
  if (target === 'facebook' && facebookRemaining <= 0) {
    throw new Error(`Paused Facebook Reels for ${facebookPage.name} (${fbCap}/${fbCap}) to stay under your cap (free tier: ${FACEBOOK_FREE_TIER_REELS_PER_24H}/24h).`);
  }
  if (target === 'both' && youtubeRemaining <= 0 && facebookRemaining <= 0) {
    throw new Error(`Paused uploads: YouTube (${ytCap}/day) and Facebook (${fbCap}/24h) both reached your configured caps.`);
  }

  return {
    target,
    postToYoutube,
    postToFacebook,
    facebookPage,
    youtubeRemaining,
    facebookRemaining,
  };
}

async function runAutomationCycle(manual = false) {
  if (automationRuntime.running || (!automationRuntime.enabled && !manual)) return;
  automationRuntime.running = true;
  automationRuntime.cancelRequested = false;
  automationRuntime.phase = 'searching';
  automationRuntime.streamTitle = '';
  automationRuntime.streamChannel = '';
  automationRuntime.captureStartedAt = 0;
  automationRuntime.captureTotalSeconds = 0;
  automationRuntime.clipsTotal = 0;
  automationRuntime.clipsCompleted = 0;
  automationRuntime.lastRunAt = new Date().toISOString();
  automationRuntime.nextRunAt = '';
  automationRuntime.lastMessage = 'Searching for a popular Creative Commons GTA Live stream…';
  let sourceId = '';
  let clipDir = '';
  let keepalive = null;
  let activeStream = null;
  try {
    const {
      postToYoutube,
      postToFacebook,
      facebookPage,
      youtubeRemaining,
      facebookRemaining,
    } = await validateAutomationTargets(automationData.settings.publishTarget);
    const activeYoutube = postToYoutube && youtubeRemaining > 0;
    const activeFacebook = postToFacebook && facebookPage && facebookRemaining > 0;
    automationRuntime.phase = 'searching';
    automationRuntime.currentStep = 'Searching YouTube Live';
    const candidates = await findPopularGtaLiveStreams(5);
    ensureAutomationContinues();
    if (!candidates.length) {
      automationRuntime.lastMessage = 'No unprocessed Creative Commons GTA Live stream appeared in the current search results.';
      return;
    }
    const captureMinutes = Number(automationData.settings.captureMinutes || 10);
    let stream = null;
    let finalized = null;
    for (let attempt = 0; attempt < candidates.length; attempt += 1) {
      const candidate = candidates[attempt];
      activeStream = candidate;
      automationRuntime.phase = 'capturing';
      automationRuntime.streamTitle = candidate.title;
      automationRuntime.streamChannel = candidate.channelTitle;
      automationRuntime.captureStartedAt = Date.now();
      automationRuntime.captureTotalSeconds = captureMinutes * 60;
      automationRuntime.currentStep = `Capturing ${candidate.channelTitle}`;
      automationRuntime.lastMessage = `Capturing ${candidate.title} for ${captureMinutes} minutes.`;
      const capture = await startLiveCaptureCore(validateLiveUrl(candidate.url), false);
      automationRuntime.captureId = capture.id;
      ensureAutomationContinues();
      keepalive = setInterval(() => touchLiveCapture(capture), 5 * 60 * 1000);
      keepalive.unref();
      let captureTimer;
      await Promise.race([
        capture.downloaderDone,
        new Promise((resolve) => { captureTimer = setTimeout(resolve, captureMinutes * 60000); }),
      ]);
      clearTimeout(captureTimer);
      clearInterval(keepalive);
      keepalive = null;
      ensureAutomationContinues();
      if (childIsRunning(capture.downloader)) capture.downloader.kill('SIGTERM');
      await waitForDownloader(capture);
      automationRuntime.phase = 'scanning';
      automationRuntime.currentStep = 'Preparing highlight scan';
      try {
        finalized = await finalizeLiveCapture(capture.id);
        automationRuntime.captureId = '';
        stream = candidate;
        break;
      } catch (captureError) {
        if (automationRuntime.captureId) {
          await discardLiveCapture(automationRuntime.captureId).catch(() => {});
          automationRuntime.captureId = '';
        }
        if (!automationRuntime.cancelRequested && isUnusableStreamError(captureError?.message) && attempt < candidates.length - 1) {
          await recordProcessedStream(candidate, false).catch(() => {});
          automationRuntime.lastMessage = `Skipped ${candidate.channelTitle} (${captureError.message.split('\n')[0]}). Trying next stream…`;
          continue;
        }
        throw captureError;
      }
    }
    if (!finalized || !stream) {
      throw new Error('No accessible Creative Commons GTA Live stream could be captured.');
    }
    sourceId = finalized.id;
    const source = finalized.source;
    const durationScan = await runAudioScan(source.inputPath);
    ensureAutomationContinues();
    const duration = durationScan.rms.length * durationScan.bucketSeconds;
    const clipDuration = Number(automationData.settings.clipDuration || 30);
    const requestedCount = Number(automationData.settings.clipsPerStream || 3);
    const clipCount = Math.max(1, Math.min(requestedCount, Math.max(activeYoutube ? youtubeRemaining : 0, activeFacebook ? facebookRemaining : 0)));
    const clips = rankAudioClips(durationScan, duration, clipDuration, clipCount);
    if (!clips.length) throw new Error('The captured stream had no usable audio peaks to score.');
    automationRuntime.clipsTotal = clips.length;
    automationRuntime.clipsCompleted = 0;
    clipDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clipper-auto-export-'));
    let youtubeUploaded = 0;
    const uploadedIds = [];
    const ytCap = getYoutubeUploadCap();
    const fbCap = getFacebookUploadCap();
    let youtubeError = postToYoutube && youtubeRemaining <= 0
      ? `Skipped YouTube (${ytCap}/${ytCap} cap reached today)`
      : '';
    let facebookUploaded = 0;
    let facebookError = postToFacebook && facebookPage && facebookRemaining <= 0
      ? `Skipped Facebook (${fbCap}/${fbCap} cap reached in 24h)`
      : '';
    for (const [index, clip] of clips.entries()) {
      const canYoutube = activeYoutube && !youtubeError && youtubeUploaded < youtubeRemaining;
      const canFacebook = activeFacebook && !facebookError && facebookUploaded < facebookRemaining;
      if (!canYoutube && !canFacebook) break;
      ensureAutomationContinues();
      automationRuntime.phase = 'encoding';
      automationRuntime.currentStep = `Encoding clip ${index + 1} of ${clips.length}`;
      const outputPath = path.join(clipDir, `gta-short-${index + 1}.mp4`);
      await encodeClip(source.inputPath, outputPath, clipDir, {
        start: clip.start,
        end: clip.end,
        duration: clip.end - clip.start,
        mode: 'fill',
        title: '',
      });
      ensureAutomationContinues();
      automationRuntime.phase = 'uploading';
      if (canYoutube && canFacebook) {
        automationRuntime.currentStep = `Posting clip ${index + 1} of ${clips.length} to YouTube & ${facebookPage.name}`;
      } else if (canYoutube) {
        automationRuntime.currentStep = `Uploading Short ${index + 1} of ${clips.length} to YouTube`;
      } else {
        automationRuntime.currentStep = `Publishing Reel ${index + 1} of ${clips.length} to ${facebookPage.name}`;
      }
      const tasks = [];
      if (canYoutube) {
        tasks.push(
          uploadYoutubeShort(outputPath, stream, index + 1)
            .then((uploadedVideo) => ({ ok: true, platform: 'youtube', value: uploadedVideo }))
            .catch((error) => ({ ok: false, platform: 'youtube', error }))
        );
      }
      if (canFacebook) {
        tasks.push(
          uploadFacebookReel(outputPath, stream, index + 1)
            .then((result) => ({ ok: true, platform: 'facebook', value: result }))
            .catch((error) => ({ ok: false, platform: 'facebook', error }))
        );
      }
      const results = await Promise.all(tasks);
      let clipUploaded = false;
      for (const result of results) {
        if (result.ok) {
          clipUploaded = true;
          if (result.platform === 'youtube') {
            youtubeUploaded += 1;
            if (result.value?.id) uploadedIds.push(result.value.id);
          } else {
            facebookUploaded += 1;
          }
        } else {
          const message = result.error?.message || 'Upload failed.';
          if (result.platform === 'youtube') youtubeError = message;
          else facebookError = message;
        }
      }
      if (clipUploaded) {
        automationRuntime.clipsCompleted = index + 1;
        await recordProcessedStream(stream);
      }
    }
    if (youtubeUploaded === 0 && facebookUploaded === 0 && (youtubeError || facebookError)) {
      throw new Error([youtubeError, facebookError].filter(Boolean).join(' · '));
    }
    const summaryParts = [];
    if (postToYoutube) {
      summaryParts.push(`Uploaded ${youtubeUploaded} Short${youtubeUploaded === 1 ? '' : 's'} to YouTube`);
    }
    if (postToFacebook && facebookPage) {
      summaryParts.push(`${postToYoutube ? '' : 'Published '}${facebookUploaded} Reel${facebookUploaded === 1 ? '' : 's'} to ${facebookPage.name}`);
    }
    if (youtubeError) summaryParts.push(`YouTube stopped: ${youtubeError}`);
    if (facebookError) summaryParts.push(`Facebook stopped: ${facebookError}`);
    if (uploadedIds.length) summaryParts.push(uploadedIds.map((id) => `youtu.be/${id}`).join(', '));
    automationRuntime.lastMessage = `${summaryParts.join(' · ')} from ${stream.channelTitle}.`;
  } catch (error) {
    if (activeStream && !automationRuntime.cancelRequested && isUnusableStreamError(error?.message)) {
      await recordProcessedStream(activeStream, false).catch(() => {});
    }
    automationRuntime.lastMessage = error.message || 'The autonomous run failed.';
  } finally {
    if (keepalive) clearInterval(keepalive);
    if (automationRuntime.captureId) {
      const capture = LIVE_CAPTURES.get(automationRuntime.captureId);
      if (capture) await discardLiveCapture(capture.id).catch(() => {});
      automationRuntime.captureId = '';
    }
    if (sourceId) await removeSource(sourceId).catch(() => {});
    if (clipDir) await fs.promises.rm(clipDir, { recursive: true, force: true }).catch(() => {});
    automationRuntime.running = false;
    automationRuntime.phase = 'idle';
    automationRuntime.captureStartedAt = 0;
    automationRuntime.captureTotalSeconds = 0;
    automationRuntime.currentStep = automationRuntime.enabled ? 'Waiting for next scan' : 'Idle';
    if (automationRuntime.enabled) scheduleAutonomy();
  }
}

function getAutonomyStatus() {
  const settings = automationData.settings;
  const facebookPage = getFacebookSelectedPage();
  const ytCap = getYoutubeUploadCap();
  const fbCap = getFacebookUploadCap();
  let progressPercent = 0;
  let captureElapsedSeconds = 0;
  if (automationRuntime.running) {
    if (automationRuntime.phase === 'searching') progressPercent = 8;
    else if (automationRuntime.phase === 'capturing') {
      captureElapsedSeconds = automationRuntime.captureStartedAt
        ? Math.max(0, Math.floor((Date.now() - automationRuntime.captureStartedAt) / 1000))
        : 0;
      const total = Math.max(1, automationRuntime.captureTotalSeconds || 300);
      progressPercent = Math.min(55, 10 + Math.round((captureElapsedSeconds / total) * 45));
    } else if (automationRuntime.phase === 'scanning') progressPercent = 62;
    else if (automationRuntime.phase === 'encoding') {
      const total = Math.max(1, automationRuntime.clipsTotal || 1);
      progressPercent = Math.min(82, 65 + Math.round((automationRuntime.clipsCompleted / total) * 18));
    } else if (automationRuntime.phase === 'uploading') {
      const total = Math.max(1, automationRuntime.clipsTotal || 1);
      progressPercent = Math.min(98, 72 + Math.round(((automationRuntime.clipsCompleted + 0.5) / total) * 26));
    }
  }
  return {
    enabled: automationRuntime.enabled,
    running: automationRuntime.running,
    phase: automationRuntime.phase,
    progressPercent,
    streamTitle: automationRuntime.streamTitle,
    streamChannel: automationRuntime.streamChannel,
    captureElapsedSeconds,
    captureTotalSeconds: automationRuntime.captureTotalSeconds,
    clipsTotal: automationRuntime.clipsTotal,
    clipsCompleted: automationRuntime.clipsCompleted,
    currentStep: automationRuntime.currentStep,
    lastRunAt: automationRuntime.lastRunAt,
    lastMessage: automationRuntime.lastMessage,
    nextRunAt: automationRuntime.nextRunAt,
    youtubeApiKeySet: Boolean(settings.apiKey),
    youtubeOAuthConfigured: Boolean(settings.clientId && settings.clientSecret),
    youtubeConnected: Boolean(automationData.tokens?.refresh_token),
    uploadsToday: getYoutubeUploadsToday(),
    youtubeUploadCap: ytCap,
    youtubeMaxUploadCap: YOUTUBE_MAX_UPLOAD_CAP,
    youtubeFreeTierLimit: YOUTUBE_FREE_TIER_UPLOADS_PER_DAY,
    searchesToday: getYoutubeSearchesToday(),
    youtubeSearchCap: YOUTUBE_DAILY_SEARCH_CAP,
    youtubeSearchFreeTierLimit: YOUTUBE_FREE_TIER_SEARCHES_PER_DAY,
    redirectUri: YOUTUBE_REDIRECT_URI,
    facebookAppConfigured: Boolean(settings.metaAppId && settings.metaAppSecret),
    facebookLinked: Boolean(automationData.facebook.userAccessToken && automationData.facebook.pages.length),
    facebookConnected: Boolean(facebookPage),
    facebookPageId: facebookPage?.id || '',
    facebookPageName: facebookPage?.name || '',
    facebookPages: automationData.facebook.pages.map((page) => ({
      id: page.id,
      name: page.name,
      canCreateContent: (page.tasks || []).includes('CREATE_CONTENT'),
    })),
    facebookRedirectUri: getFacebookRedirectUri(),
    facebookUploadsLast24Hours: getFacebookUploadsInLast24Hours(facebookPage?.id),
    facebookUploadCap: fbCap,
    facebookMaxUploadCap: FACEBOOK_MAX_UPLOAD_CAP,
    facebookFreeTierLimit: FACEBOOK_FREE_TIER_REELS_PER_24H,
    remoteAccessEnabled: Boolean(settings.remoteAccessEnabled),
    pinRequired: Boolean(getConfiguredPin()),
    cloudflare: getCloudflareStatus(),
    settings: {
      intervalMinutes: Number(settings.intervalMinutes || 60),
      captureMinutes: Number(settings.captureMinutes || 10),
      clipDuration: Number(settings.clipDuration) === 15 ? 15 : 30,
      clipsPerStream: Number(settings.clipsPerStream || 3),
      privacyStatus: settings.privacyStatus || 'public',
      publishTarget: normalizePublishTarget(settings.publishTarget, getDefaultPublishTarget(automationData)),
      youtubeUploadCap: ytCap,
      facebookUploadCap: fbCap,
      remoteAccessEnabled: Boolean(settings.remoteAccessEnabled),
      cloudflareAutoStart: Boolean(settings.cloudflareAutoStart),
      cloudflareMode: normalizeCloudflareMode(settings.cloudflareMode),
      cloudflareTunnelName: settings.cloudflareTunnelName || '',
      cloudflarePublicUrl: normalizePublicTunnelUrl(settings.cloudflarePublicUrl),
    },
  };
}

async function saveAutonomySettings(req, res) {
  try {
    const body = await readJsonBody(req, 8192);
    const current = automationData.settings;
    const intervalMinutes = Math.max(30, Math.min(1440, Math.round(Number(body.intervalMinutes) || current.intervalMinutes || 60)));
    const captureMinutes = Math.max(3, Math.min(30, Math.round(Number(body.captureMinutes) || current.captureMinutes || 10)));
    const clipDuration = body.clipDuration !== undefined
      ? (Number(body.clipDuration) === 15 ? 15 : 30)
      : (Number(current.clipDuration) === 15 ? 15 : 30);
    const clipsPerStream = Math.max(1, Math.min(3, Math.round(Number(body.clipsPerStream) || current.clipsPerStream || 3)));
    const privacyStatus = ['public', 'unlisted', 'private'].includes(body.privacyStatus) ? body.privacyStatus : current.privacyStatus || 'public';
    const publishTarget = normalizePublishTarget(body.publishTarget, normalizePublishTarget(current.publishTarget, getDefaultPublishTarget(automationData)));
    const youtubeUploadCap = body.youtubeUploadCap !== undefined
      ? clampUploadCap(body.youtubeUploadCap, getYoutubeUploadCap(), YOUTUBE_MAX_UPLOAD_CAP)
      : getYoutubeUploadCap();
    const facebookUploadCap = body.facebookUploadCap !== undefined
      ? clampUploadCap(body.facebookUploadCap, getFacebookUploadCap(), FACEBOOK_MAX_UPLOAD_CAP)
      : getFacebookUploadCap();
    const remoteAccessEnabled = body.remoteAccessEnabled !== undefined
      ? Boolean(body.remoteAccessEnabled)
      : Boolean(current.remoteAccessEnabled);
    const accessPin = body.clearAccessPin
      ? ''
      : (String(body.accessPin || '').trim() || current.accessPin || '');
    const cloudflareAutoStart = body.cloudflareAutoStart !== undefined
      ? Boolean(body.cloudflareAutoStart)
      : Boolean(current.cloudflareAutoStart);
    const cloudflareMode = body.cloudflareMode !== undefined
      ? normalizeCloudflareMode(body.cloudflareMode)
      : normalizeCloudflareMode(current.cloudflareMode);
    const cloudflareTunnelName = body.cloudflareTunnelName !== undefined
      ? String(body.cloudflareTunnelName || '').trim()
      : String(current.cloudflareTunnelName || '').trim();
    const cloudflareTunnelToken = body.clearCloudflareToken
      ? ''
      : (String(body.cloudflareTunnelToken || '').trim() || current.cloudflareTunnelToken || '');
    const cloudflarePublicUrl = body.cloudflarePublicUrl !== undefined
      ? normalizePublicTunnelUrl(body.cloudflarePublicUrl)
      : normalizePublicTunnelUrl(current.cloudflarePublicUrl);
    automationData.settings = {
      ...current,
      apiKey: String(body.apiKey || '').trim() || current.apiKey || '',
      clientId: String(body.clientId || '').trim() || current.clientId || '',
      clientSecret: String(body.clientSecret || '').trim() || current.clientSecret || '',
      metaAppId: String(body.metaAppId || '').trim() || current.metaAppId || '',
      metaAppSecret: String(body.metaAppSecret || '').trim() || current.metaAppSecret || '',
      intervalMinutes,
      captureMinutes,
      clipDuration,
      clipsPerStream,
      privacyStatus,
      publishTarget,
      youtubeUploadCap,
      facebookUploadCap,
      remoteAccessEnabled,
      accessPin,
      cloudflareAutoStart,
      cloudflareMode,
      cloudflareTunnelName,
      cloudflareTunnelToken,
      cloudflarePublicUrl,
    };
    await persistAutomationData();
    sendJson(res, 200, { status: getAutonomyStatus(), message: 'Autonomous settings saved on this computer.' });
  } catch (error) {
    sendJson(res, 400, { error: error.message || 'Could not save autonomous settings.' });
  }
}

async function startAutonomy(res) {
  try {
    await validateAutomationTargets(automationData.settings.publishTarget);
    automationRuntime.enabled = true;
    automationRuntime.lastMessage = 'Autonomous mode is starting its first scan.';
    automationData.settings.enabled = true;
    await persistAutomationData();
    if (automationRuntime.timer) clearTimeout(automationRuntime.timer);
    automationRuntime.timer = null;
    void runAutomationCycle();
    sendJson(res, 200, { status: getAutonomyStatus() });
  } catch (error) {
    sendJson(res, 400, { error: error.message || 'Could not start autonomous mode.' });
  }
}

function haltAutomationRuntime() {
  automationRuntime.enabled = false;
  automationRuntime.cancelRequested = true;
  automationData.settings.enabled = false;
  automationRuntime.nextRunAt = '';
  if (automationRuntime.timer) clearTimeout(automationRuntime.timer);
  automationRuntime.timer = null;
  const capture = LIVE_CAPTURES.get(automationRuntime.captureId);
  if (capture && childIsRunning(capture.downloader)) capture.downloader.kill('SIGTERM');
}

async function stopAutonomy(res) {
  haltAutomationRuntime();
  automationRuntime.lastMessage = automationRuntime.running
    ? 'Stopping autonomous mode; the current upload may finish.'
    : 'Autonomous mode is off.';
  try {
    await persistAutomationData();
    sendJson(res, 200, { status: getAutonomyStatus() });
  } catch (error) {
    sendJson(res, 500, { error: error.message || 'Could not save the stopped state.' });
  }
}

function connectYoutube(res) {
  const { clientId, clientSecret } = automationData.settings;
  if (!clientId || !clientSecret) {
    sendJson(res, 400, { error: 'Save your YouTube OAuth client ID and secret first.' });
    return;
  }
  for (const [oldState, pending] of OAUTH_STATES) {
    if (Date.now() - pending.createdAt > 10 * 60 * 1000) OAUTH_STATES.delete(oldState);
  }
  const state = crypto.randomBytes(24).toString('hex');
  OAUTH_STATES.set(state, { createdAt: Date.now() });
  const authorization = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  authorization.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: YOUTUBE_REDIRECT_URI,
    response_type: 'code',
    scope: YOUTUBE_UPLOAD_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state,
  }).toString();
  sendHeaders(res, { Location: authorization.href, 'Cache-Control': 'no-store' });
  res.writeHead(302);
  res.end();
}

async function finishYoutubeConnect(res, url) {
  const state = url.searchParams.get('state') || '';
  const pending = OAUTH_STATES.get(state);
  OAUTH_STATES.delete(state);
  if (!pending || Date.now() - pending.createdAt > 10 * 60 * 1000 || !url.searchParams.get('code')) {
    sendJson(res, 400, { error: url.searchParams.get('error_description') || 'YouTube account connection was cancelled or expired.' });
    return;
  }
  try {
    const form = new URLSearchParams({
      code: url.searchParams.get('code'),
      client_id: automationData.settings.clientId,
      client_secret: automationData.settings.clientSecret,
      redirect_uri: YOUTUBE_REDIRECT_URI,
      grant_type: 'authorization_code',
    });
    const result = await googleRequest('https://oauth2.googleapis.com/token', 'POST', {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Content-Length': Buffer.byteLength(form.toString()),
    }, form.toString());
    const refreshToken = result.data.refresh_token || automationData.tokens?.refresh_token;
    if (!refreshToken) throw new Error('Google did not return a refresh token. Revoke the app in your Google account and connect again.');
    automationData.tokens = {
      ...result.data,
      refresh_token: refreshToken,
      expires_at: Date.now() + Number(result.data.expires_in || 3600) * 1000,
    };
    await persistAutomationData();
    sendHeaders(res, { Location: '/?youtube=connected', 'Cache-Control': 'no-store' });
    res.writeHead(302);
    res.end();
  } catch (error) {
    sendJson(res, 400, { error: error.message || 'Could not connect the YouTube account.' });
  }
}

function connectFacebook(res) {
  const { metaAppId, metaAppSecret } = automationData.settings;
  if (!metaAppId || !metaAppSecret) {
    sendJson(res, 400, { error: 'Save your Meta App ID and App Secret first.' });
    return;
  }
  for (const [oldState, pending] of FACEBOOK_OAUTH_STATES) {
    if (Date.now() - pending.createdAt > 10 * 60 * 1000) FACEBOOK_OAUTH_STATES.delete(oldState);
  }
  const state = crypto.randomBytes(24).toString('hex');
  const redirectUri = getFacebookRedirectUri();
  FACEBOOK_OAUTH_STATES.set(state, { createdAt: Date.now(), redirectUri });
  const authorization = new URL(`https://www.facebook.com/${FACEBOOK_GRAPH_VERSION}/dialog/oauth`);
  authorization.search = new URLSearchParams({
    client_id: metaAppId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: FACEBOOK_OAUTH_SCOPES.join(','),
    state,
  }).toString();
  sendHeaders(res, { Location: authorization.href, 'Cache-Control': 'no-store' });
  res.writeHead(302);
  res.end();
}

async function finishFacebookConnect(res, url) {
  const state = url.searchParams.get('state') || '';
  const pending = FACEBOOK_OAUTH_STATES.get(state);
  FACEBOOK_OAUTH_STATES.delete(state);
  if (!pending || Date.now() - pending.createdAt > 10 * 60 * 1000 || !url.searchParams.get('code')) {
    sendJson(res, 400, { error: url.searchParams.get('error_description') || 'Facebook connection was cancelled or expired. Start Connect Facebook again.' });
    return;
  }
  try {
    const { metaAppId, metaAppSecret } = automationData.settings;
    const shortToken = await facebookGraphRequest('/oauth/access_token', 'GET', {
      client_id: metaAppId,
      client_secret: metaAppSecret,
      redirect_uri: pending.redirectUri || getFacebookRedirectUri(),
      code: url.searchParams.get('code'),
    });
    if (!shortToken.data.access_token) throw new Error('Meta did not return a Facebook access token.');
    let longToken = shortToken.data;
    try {
      const exchanged = await facebookGraphRequest('/oauth/access_token', 'GET', {
        grant_type: 'fb_exchange_token',
        client_id: metaAppId,
        client_secret: metaAppSecret,
        fb_exchange_token: shortToken.data.access_token,
      });
      if (exchanged.data.access_token) longToken = exchanged.data;
    } catch {
      // Keep the valid short-lived token if Meta does not allow token exchange for this app.
    }
    const userAccessToken = longToken.access_token || shortToken.data.access_token;
    const pageResult = await facebookGraphRequest('/me/accounts', 'GET', {
      fields: 'id,name,access_token,tasks',
      limit: 100,
    }, userAccessToken);
    const pages = (Array.isArray(pageResult.data.data) ? pageResult.data.data : [])
      .filter((page) => page.id && page.access_token && Array.isArray(page.tasks) && page.tasks.includes('CREATE_CONTENT'))
      .map((page) => ({
        id: String(page.id),
        name: String(page.name || 'Facebook Page'),
        accessToken: String(page.access_token),
        tasks: page.tasks,
      }));
    if (!pages.length) {
      throw new Error('No Facebook Page with CREATE_CONTENT access was returned. Give your account content access to a Page, then connect again.');
    }
    const previousPageId = automationData.facebook.selectedPageId;
    const selectedPageId = pages.some((page) => page.id === previousPageId)
      ? previousPageId
      : pages.length === 1 ? pages[0].id : '';
    automationData.facebook = {
      ...automationData.facebook,
      userAccessToken,
      userExpiresAt: Date.now() + Number(longToken.expires_in || shortToken.data.expires_in || 0) * 1000,
      pages,
      selectedPageId,
    };
    await persistAutomationData();
    sendHeaders(res, { Location: `http://127.0.0.1:${PORT}/?facebook=connected`, 'Cache-Control': 'no-store' });
    res.writeHead(302);
    res.end();
  } catch (error) {
    sendJson(res, 400, { error: error.message || 'Could not connect the Facebook Page.' });
  }
}

async function selectFacebookPage(req, res) {
  try {
    const body = await readJsonBody(req, 8192);
    const page = automationData.facebook.pages.find((item) => item.id === String(body.pageId || ''));
    if (!page || !page.accessToken || !(page.tasks || []).includes('CREATE_CONTENT')) {
      throw new Error('Choose a Facebook Page where your account has the CREATE_CONTENT task.');
    }
    automationData.facebook.selectedPageId = page.id;
    await persistAutomationData();
    sendJson(res, 200, { status: getAutonomyStatus(), message: `Facebook Reels will publish to ${page.name}.` });
  } catch (error) {
    sendJson(res, 400, { error: error.message || 'Could not select the Facebook Page.' });
  }
}

async function streamMp4(res, inputPath, options) {
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clipper-export-'));
  const outputPath = path.join(workDir, 'clipper-short.mp4');
  try {
    const stat = await encodeClip(inputPath, outputPath, workDir, options);
    sendHeaders(res, {
      'Accept-Ranges': 'none',
      'Content-Type': 'video/mp4',
      'Content-Length': stat.size,
      'Content-Disposition': 'attachment; filename="clipper-short.mp4"',
      'Cache-Control': 'no-store',
    });
    res.writeHead(200);
    await pipeline(fs.createReadStream(outputPath), res);
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true });
  }
}

const ZIP_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < table.length; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let value = 0xffffffff;
  for (const byte of buffer) value = ZIP_CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

async function createZip(files) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  let centralSize = 0;
  let totalFileBytes = 0;
  for (const file of files) {
    const data = await fs.promises.readFile(file.path);
    totalFileBytes += data.length;
    if (totalFileBytes > MAX_BATCH_BYTES) throw new Error('The ZIP would be larger than 500 MB. Export fewer clips at once.');
    const name = Buffer.from(file.name, 'utf8');
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x0021, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x0021, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(localOffset, 42);
    centralParts.push(central, name);
    localOffset += local.length + name.length + data.length;
    centralSize += central.length + name.length;
  }

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(localOffset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, ...centralParts, end]);
}

async function streamZip(res, inputPath, clips) {
  const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clipper-batch-'));
  try {
    const files = [];
    for (let index = 0; index < clips.length; index += 1) {
      const outputPath = path.join(workDir, `clip-${String(index + 1).padStart(2, '0')}.mp4`);
      await encodeClip(inputPath, outputPath, workDir, clips[index]);
      files.push({ path: outputPath, name: `clip-${String(index + 1).padStart(2, '0')}.mp4` });
    }
    const archive = await createZip(files);
    sendHeaders(res, {
      'Content-Type': 'application/zip',
      'Content-Length': archive.length,
      'Content-Disposition': 'attachment; filename="clipper-highlights.zip"',
      'Cache-Control': 'no-store',
    });
    res.writeHead(200);
    res.end(archive);
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true });
  }
}

async function readJsonBody(req, maxBytes = 4096) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > maxBytes) throw new Error('Export request is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new Error('The export settings could not be read.');
  }
}

async function saveUploadedVideo(req, destination) {
  const declaredLength = Number(req.headers['content-length'] || 0);
  if (declaredLength > MAX_VIDEO_BYTES) {
    const error = new Error('This VOD is larger than the 25 GB limit.');
    error.code = 'ETOOBIG';
    throw error;
  }
  let total = 0;
  const limit = new Transform({
    transform(chunk, encoding, callback) {
      total += chunk.length;
      if (total > MAX_VIDEO_BYTES) {
        const error = new Error('This VOD is larger than the 25 GB limit.');
        error.code = 'ETOOBIG';
        callback(error);
      } else callback(null, chunk);
    },
  });
  await pipeline(req, limit, fs.createWriteStream(destination, { flags: 'wx' }));
  if (!total) throw new Error('No video data was received.');
}

async function exportSample(req, res, url) {
  try {
    const options = parseExportOptions(url);
    if (req.headers['content-length'] && Number(req.headers['content-length']) > 4096) throw new Error('Export request is too large.');
    await readJsonBody(req);
    await streamMp4(res, SAMPLE_PATH, options);
  } catch (error) {
    if (res.headersSent) res.destroy(error);
    else sendJson(res, error.code === 'ETOOBIG' ? 413 : 400, { error: error.message || 'MP4 export failed.' });
  }
}

async function exportUploaded(req, res, url) {
  let workDir;
  try {
    const options = parseExportOptions(url);
    workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clipper-source-'));
    const inputPath = path.join(workDir, 'source-video');
    await saveUploadedVideo(req, inputPath);
    await streamMp4(res, inputPath, options);
  } catch (error) {
    if (res.headersSent) res.destroy(error);
    else sendJson(res, error.code === 'ETOOBIG' ? 413 : 400, { error: error.message || 'MP4 export failed.' });
  } finally {
    if (workDir) await fs.promises.rm(workDir, { recursive: true, force: true });
  }
}

async function exportSampleBatch(req, res, url) {
  try {
    if (req.headers['content-length'] && Number(req.headers['content-length']) > 16 * 1024) throw new Error('Export request is too large.');
    const body = await readJsonBody(req, 16 * 1024);
    const clips = parseBatchOptions(url, body);
    await streamZip(res, SAMPLE_PATH, clips);
  } catch (error) {
    if (res.headersSent) res.destroy(error);
    else sendJson(res, error.code === 'ETOOBIG' ? 413 : 400, { error: error.message || 'Batch MP4 export failed.' });
  }
}

async function exportUploadedBatch(req, res, url) {
  let workDir;
  try {
    const clips = parseBatchOptions(url);
    workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'clipper-batch-source-'));
    const inputPath = path.join(workDir, 'source-video');
    await saveUploadedVideo(req, inputPath);
    await streamZip(res, inputPath, clips);
  } catch (error) {
    if (res.headersSent) res.destroy(error);
    else sendJson(res, error.code === 'ETOOBIG' ? 413 : 400, { error: error.message || 'Batch MP4 export failed.' });
  } finally {
    if (workDir) await fs.promises.rm(workDir, { recursive: true, force: true });
  }
}

function applyCorsHeaders(req, res) {
  const origin = String(req.headers.origin || '');
  const isCapacitorOrigin = ['capacitor://localhost', 'https://localhost', 'http://localhost'].includes(origin)
    || /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin);
  const tunnelOrigin = normalizePublicTunnelUrl(tunnelRuntime.publicUrl || automationData?.settings?.cloudflarePublicUrl);
  if (origin && (isCapacitorOrigin || origin === tunnelOrigin || automationData.settings.remoteAccessEnabled)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Clipper-Pin');
  }
}

function isLoopbackAddress(address) {
  const value = String(address || '');
  return value === '127.0.0.1' || value === '::1' || value === '::ffff:127.0.0.1';
}

function isPinAuthorized(req, pathname) {
  const configuredPin = getConfiguredPin();
  if (!configuredPin) return true;
  if (!pathname.startsWith('/api/')) return true;
  if (['/api/mobile/ping', '/api/youtube/callback', '/api/facebook/callback'].includes(pathname)) return true;
  const origin = String(req.headers.origin || '');
  const host = String(req.headers.host || '');
  const forwarded = Boolean(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']);
  const isLocalHost = !host || /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host);
  const isLocalBrowser = !forwarded && isLocalHost && isLoopbackAddress(req.socket?.remoteAddress)
    && (!origin || origin === `http://127.0.0.1:${PORT}` || origin === `http://localhost:${PORT}`);
  if (isLocalBrowser && !req.headers['x-clipper-pin']) return true;
  const provided = String(req.headers['x-clipper-pin'] || '');
  const expectedBuf = Buffer.from(configuredPin, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

const server = http.createServer((req, res) => {
  applyCorsHeaders(req, res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  let parsedReqUrl;
  try {
    parsedReqUrl = new URL(req.url, 'http://127.0.0.1');
  } catch {
    res.writeHead(400);
    res.end('Bad request');
    return;
  }

  if (!isPinAuthorized(req, parsedReqUrl.pathname)) {
    sendJson(res, 401, { error: 'Access PIN required or invalid.', pinRequired: true });
    return;
  }

  if (req.method === 'DELETE') {
    const url = parsedReqUrl;
    if (url.pathname === '/api/source') {
      void removeSource(url.searchParams.get('id') || '').then(() => {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
      });
      return;
    }
    if (url.pathname === '/api/live') {
      void discardLiveCapture(url.searchParams.get('id') || '').then(() => {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
      });
      return;
    }
    if (url.pathname === '/api/facebook/disconnect') {
      automationData.facebook = {
        userAccessToken: '',
        userExpiresAt: 0,
        pages: [],
        selectedPageId: '',
        uploadTimes: automationData.facebook.uploadTimes || [],
        uploadTimesByPage: automationData.facebook.uploadTimesByPage || {},
      };
      if (normalizePublishTarget(automationData.settings.publishTarget, 'both') !== 'youtube') {
        haltAutomationRuntime();
      }
      void persistAutomationData()
        .then(() => sendJson(res, 200, { status: getAutonomyStatus() }))
        .catch((error) => sendJson(res, 500, { error: error.message || 'Could not clear the local Facebook connection.' }));
      return;
    }
    if (url.pathname === '/api/youtube/disconnect') {
      automationData.tokens = null;
      if (normalizePublishTarget(automationData.settings.publishTarget, 'both') !== 'facebook') {
        haltAutomationRuntime();
      }
      void persistAutomationData()
        .then(() => sendJson(res, 200, { status: getAutonomyStatus() }))
        .catch((error) => sendJson(res, 500, { error: error.message || 'Could not clear the local YouTube connection.' }));
      return;
    }
  }

  if (req.method === 'POST') {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    } catch {
      res.writeHead(400);
      res.end('Bad request');
      return;
    }
    if (pathname === '/api/source') {
      void importSource(req, res);
      return;
    }
    if (pathname === '/api/autonomy/config') {
      void saveAutonomySettings(req, res);
      return;
    }
    if (pathname === '/api/cloudflare/start') {
      void startCloudflareTunnel({ restart: true })
        .then(() => sendJson(res, 200, { status: getAutonomyStatus() }))
        .catch((error) => sendJson(res, 400, { error: error.message || 'Could not start Cloudflare Tunnel.' }));
      return;
    }
    if (pathname === '/api/cloudflare/stop') {
      void stopCloudflareTunnel()
        .then(() => sendJson(res, 200, { status: getAutonomyStatus() }))
        .catch((error) => sendJson(res, 500, { error: error.message || 'Could not stop Cloudflare Tunnel.' }));
      return;
    }
    if (pathname === '/api/facebook/page') {
      void selectFacebookPage(req, res);
      return;
    }
    if (pathname === '/api/autonomy/start') {
      void startAutonomy(res);
      return;
    }
    if (pathname === '/api/autonomy/stop') {
      void stopAutonomy(res);
      return;
    }
    if (pathname === '/api/autonomy/run') {
      if (automationRuntime.running) {
        sendJson(res, 409, { error: 'An autonomous run is already in progress.' });
      } else {
        void validateAutomationTargets(automationData.settings.publishTarget)
          .then(() => {
            void runAutomationCycle(true);
            sendJson(res, 202, { status: getAutonomyStatus() });
          })
          .catch((error) => {
            sendJson(res, 400, { error: error.message || 'Could not start autonomous run.' });
          });
      }
      return;
    }
    if (pathname === '/api/live/start') {
      void startLiveCapture(req, res);
      return;
    }
    if (pathname === '/api/live/stop') {
      void stopLiveCapture(res, new URL(req.url, 'http://127.0.0.1'));
      return;
    }
    if (pathname === '/api/analyze-sample') {
      void analyzeSource(res, new URL(req.url, 'http://127.0.0.1'), true);
      return;
    }
    if (pathname === '/api/analyze-source') {
      void analyzeSource(res, new URL(req.url, 'http://127.0.0.1'));
      return;
    }
    if (pathname === '/api/export-sample') {
      void exportSample(req, res, new URL(req.url, 'http://127.0.0.1'));
      return;
    }
    if (pathname === '/api/export-source') {
      void exportStoredSource(res, new URL(req.url, 'http://127.0.0.1'));
      return;
    }
    if (pathname === '/api/export-batch-source') {
      void exportStoredSource(res, new URL(req.url, 'http://127.0.0.1'), true);
      return;
    }
    if (pathname === '/api/export-file') {
      void exportUploaded(req, res, new URL(req.url, 'http://127.0.0.1'));
      return;
    }
    if (pathname === '/api/export-batch-sample') {
      void exportSampleBatch(req, res, new URL(req.url, 'http://127.0.0.1'));
      return;
    }
    if (pathname === '/api/export-batch-file') {
      void exportUploadedBatch(req, res, new URL(req.url, 'http://127.0.0.1'));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    res.end('Method not allowed');
    return;
  }

  let pathname;
  try {
    pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  } catch {
    res.writeHead(400);
    res.end('Bad request');
    return;
  }

  if (pathname === '/sample') {
    serveSample(req, res);
    return;
  }

  if (pathname === '/api/mobile/ping') {
    sendJson(res, 200, {
      ok: true,
      pinRequired: Boolean(getConfiguredPin()),
      authorized: isPinAuthorized(req, '/api/autonomy/status'),
      remoteAccessEnabled: Boolean(automationData.settings.remoteAccessEnabled),
      version: '1.0.0',
    });
    return;
  }

  if (pathname === '/api/autonomy/status') {
    sendJson(res, 200, { status: getAutonomyStatus() });
    return;
  }

  if (pathname === '/api/youtube/connect') {
    connectYoutube(res);
    return;
  }

  if (pathname === '/api/facebook/connect') {
    connectFacebook(res);
    return;
  }

  if (pathname === '/api/facebook/callback') {
    void finishFacebookConnect(res, new URL(req.url, 'http://127.0.0.1'));
    return;
  }

  if (pathname === '/api/youtube/callback') {
    void finishYoutubeConnect(res, new URL(req.url, 'http://127.0.0.1'));
    return;
  }

  if (pathname === '/api/live/status') {
    void getLiveCaptureStatus(res, new URL(req.url, 'http://127.0.0.1'));
    return;
  }

  if (pathname === '/api/source-media') {
    serveSourceMedia(req, res, new URL(req.url, 'http://127.0.0.1'));
    return;
  }

  const staticFile = STATIC_FILES.get(pathname);
  if (!staticFile) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  serveStatic(req, res, staticFile[0], staticFile[1]);
});

const LISTEN_HOST = process.env.CLIPPER_HOST || (automationData.settings.remoteAccessEnabled ? '0.0.0.0' : '127.0.0.1');

server.listen(PORT, LISTEN_HOST, () => {
  console.log(`Clipper Studio is ready at http://127.0.0.1:${PORT}`);
  if (LISTEN_HOST === '0.0.0.0') {
    const nets = os.networkInterfaces();
    for (const items of Object.values(nets)) {
      for (const info of items || []) {
        if (info.family === 'IPv4' && !info.internal) {
          console.log(`Mobile / LAN URL: http://${info.address}:${PORT}/mobile`);
        }
      }
    }
  } else {
    console.log('Local-only mode: VODs are analyzed and exported on this computer.');
  }
  if (automationRuntime.enabled) {
    automationRuntime.lastMessage = 'Resuming autonomous mode after app restart.';
    const resumeTimer = setTimeout(() => { void runAutomationCycle(); }, 1500);
    resumeTimer.unref();
  }
  if (automationData.settings.cloudflareAutoStart || process.env.CLIPPER_CLOUDFLARE_AUTO === '1') {
    void startCloudflareTunnel().catch((error) => {
      tunnelRuntime.lastError = error.message || 'Could not start Cloudflare Tunnel automatically.';
    });
  }
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Set CLIPPER_PORT to another local port.`);
    process.exitCode = 1;
    return;
  }
  console.error(error.message);
  process.exitCode = 1;
});

async function closeServer() {
  automationRuntime.enabled = false;
  automationRuntime.cancelRequested = true;
  if (automationRuntime.timer) clearTimeout(automationRuntime.timer);
  server.close();
  await stopCloudflareTunnel();
  await Promise.all(Array.from(LIVE_CAPTURES.keys(), (id) => discardLiveCapture(id)));
  await Promise.all(Array.from(SOURCES.keys(), (id) => removeSource(id)));
  process.exit(0);
}

process.once('SIGINT', () => { void closeServer(); });
process.once('SIGTERM', () => { void closeServer(); });
