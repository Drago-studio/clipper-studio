'use strict';

const $ = (selector) => document.querySelector(selector);
const video = $('#source-video');
const sampleButton = $('#sample-button');
const fileInput = $('#file-input');
const dropzone = $('#dropzone');
const sourceStatus = $('#source-status');
const analyzeButton = $('#analyze-button');
const candidateList = $('#candidate-list');
const highlightsEmpty = $('#highlights-empty');
const previewEmpty = $('#preview-empty');
const previewButton = $('#preview-button');
const exportButton = document.createElement('button');
const exportAllButton = document.createElement('button');
const toast = $('#toast');

const state = {
  source: null,
  sourceName: '',
  sourceUrl: '',
  sourceFile: null,
  sourceId: '',
  isLiveSource: false,
  sourceObjectUrl: '',
  liveCaptureId: '',
  livePollTimer: 0,
  livePollBusy: false,
  finalizingLive: false,
  capturing: false,
  autoAnalyze: false,
  duration: 0,
  clipDuration: 30,
  candidates: [],
  activeCandidate: -1,
  previewEndHandler: null,
  exporting: false,
  analyzing: false,
  toastTimer: 0,
  autonomySettingsLoaded: false,
  publishTarget: 'both',
  publishTargetSaving: false,
  facebookPagesSignature: '',
  facebookPageChoiceDirty: false,
};

function say(message) {
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(state.toastTimer);
  state.toastTimer = window.setTimeout(() => toast.classList.remove('visible'), 3600);
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}` : `${minutes}:${String(remainder).padStart(2, '0')}`;
}

function setSourceStatus(message, status = '') {
  sourceStatus.className = `source-status ${status}`.trim();
  sourceStatus.innerHTML = `<span class="status-dot"></span><span>${escapeHtml(message)}</span>`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function releaseObjectUrl() {
  if (state.sourceObjectUrl) URL.revokeObjectURL(state.sourceObjectUrl);
  state.sourceObjectUrl = '';
}

function releaseServerSource() {
  if (!state.sourceId) return;
  const id = state.sourceId;
  state.sourceId = '';
  fetch(`/api/source?id=${encodeURIComponent(id)}`, { method: 'DELETE', keepalive: true }).catch(() => {});
}

function releaseLiveCapture() {
  if (state.livePollTimer) clearTimeout(state.livePollTimer);
  state.livePollTimer = 0;
  if (!state.liveCaptureId) return;
  const id = state.liveCaptureId;
  state.liveCaptureId = '';
  fetch(`/api/live?id=${encodeURIComponent(id)}`, { method: 'DELETE', keepalive: true }).catch(() => {});
}

function resetPicks() {
  state.candidates = [];
  state.activeCandidate = -1;
  candidateList.replaceChildren();
  highlightsEmpty.hidden = false;
  $('#pick-count').hidden = true;
  $('#highlight-subtitle').textContent = 'Your best moments will show up here.';
  $('#trim-controls').hidden = true;
  $('#selected-time').textContent = '—';
  const actions = $('#candidate-actions');
  if (actions) actions.hidden = true;
  const progress = $('#export-progress');
  if (progress) progress.hidden = true;
  previewButton.disabled = true;
  updateExportButton();
}

function setVideoSource(sourceUrl, sourceName, sourceFile = null) {
  if (state.analyzing || state.exporting || state.capturing) return;
  releaseServerSource();
  video.pause();
  if (state.previewEndHandler) video.removeEventListener('timeupdate', state.previewEndHandler);
  resetPicks();
  releaseObjectUrl();

  state.sourceUrl = sourceUrl;
  state.sourceName = sourceName;
  state.sourceFile = sourceFile;
  state.isLiveSource = false;
  state.autoAnalyze = false;
  state.duration = 0;
  video.src = sourceUrl;
  video.hidden = false;
  video.style.objectFit = $('#frame-mode').value === 'fit' ? 'contain' : 'cover';
  previewEmpty.hidden = true;
  $('#preview-bottom').hidden = false;
  $('#preview-overlay').hidden = false;
  updateOverlayText();
  setVideoControlsEnabled(false);
  setSourceStatus(`Loading ${sourceName}`, 'loading');
  analyzeButton.disabled = true;
  video.load();
}

function setVideoControlsEnabled(ready) {
  const busy = state.analyzing || state.exporting || state.capturing;
  analyzeButton.disabled = !ready || busy;
  sampleButton.disabled = busy;
  fileInput.disabled = busy;
  $('#count-select').disabled = busy;
  $('#frame-mode').disabled = busy;
  $('#overlay-text').disabled = busy;
  $('#start-time').disabled = busy;
  $('#end-time').disabled = busy;
  $('#duration-choices').querySelectorAll('button').forEach((button) => { button.disabled = busy; });
  previewButton.disabled = busy || state.activeCandidate < 0;
  updateExportButton();
  updateLiveControls();
}

function updateOverlayText() {
  const title = $('#overlay-text').value.trim();
  const overlay = $('#preview-overlay');
  overlay.textContent = title;
  overlay.hidden = !title || video.hidden;
}

function onVideoReady() {
  state.duration = video.duration;
  setSourceStatus(`${state.sourceName} · ${formatTime(state.duration)} · ${video.videoWidth}×${video.videoHeight}`, 'ready');
  setVideoControlsEnabled(true);
  updateOverlayText();
  video.currentTime = 0;
  if (state.autoAnalyze) {
    state.autoAnalyze = false;
    window.setTimeout(() => analyzeHighlights(), 0);
  }
}

function useSample() {
  if (state.exporting || state.analyzing || state.capturing) return;
  sampleButton.disabled = true;
  setVideoSource('/sample', 'provided sample');
}

function useFile(file) {
  if (!file || state.exporting || state.analyzing || state.capturing) return;
  if (!file.type.startsWith('video/')) {
    say('Please choose a video file such as MP4, MOV, or WebM.');
    return;
  }
  if (file.size > 25 * 1024 * 1024 * 1024) {
    say('This VOD is larger than the 25 GB limit.');
    return;
  }
  const objectUrl = URL.createObjectURL(file);
  setVideoSource(objectUrl, file.name, file);
  state.sourceObjectUrl = objectUrl;
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function updateLiveControls() {
  const startButton = $('#start-live-button');
  const stopButton = $('#stop-live-button');
  const urlInput = $('#stream-url');
  if (!startButton || !stopButton || !urlInput) return;
  startButton.disabled = state.capturing || state.analyzing || state.exporting;
  urlInput.disabled = state.capturing || state.analyzing || state.exporting;
  stopButton.hidden = !state.capturing;
  stopButton.disabled = !state.liveCaptureId || state.finalizingLive;
  stopButton.textContent = state.finalizingLive ? 'Finalizing stream…' : 'Stop & find clips';
  $('#live-capture-status').hidden = !state.capturing;
}

async function startLiveCapture() {
  if (state.capturing || state.analyzing || state.exporting) return;
  const url = $('#stream-url').value.trim();
  if (!url) {
    say('Paste a YouTube Live or Twitch link first.');
    return;
  }
  video.pause();
  resetPicks();
  state.capturing = true;
  setVideoControlsEnabled(false);
  updateLiveControls();
  $('#live-capture-status').textContent = 'Connecting and checking available replay…';
  setSourceStatus('Connecting to live stream and checking replay', 'loading');
  try {
    const response = await fetch('/api/live/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.id) throw new Error(payload.error || 'Could not start the live capture.');
    state.liveCaptureId = payload.id;
    $('#live-capture-status').textContent = `${payload.platform} · backfilling available replay, then following live`;
    updateLiveControls();
    await pollLiveCapture();
  } catch (error) {
    state.capturing = false;
    state.liveCaptureId = '';
    setVideoControlsEnabled(Boolean(state.sourceUrl && state.duration >= 5));
    updateLiveControls();
    setSourceStatus(error.message || 'Could not start the live capture.', '');
    say(error.message || 'Could not start the live capture.');
  }
}

function scheduleLivePoll() {
  if (state.livePollTimer) clearTimeout(state.livePollTimer);
  if (state.liveCaptureId && !state.finalizingLive) {
    state.livePollTimer = window.setTimeout(() => { void pollLiveCapture(); }, 2500);
  }
}

async function pollLiveCapture() {
  if (!state.liveCaptureId || state.livePollBusy || state.finalizingLive) return;
  state.livePollBusy = true;
  try {
    const response = await fetch(`/api/live/status?id=${encodeURIComponent(state.liveCaptureId)}`);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || 'Live capture status is unavailable.');
    const time = formatTime(payload.seconds || 0);
    const size = formatBytes(payload.bytes || 0);
    const label = payload.status === 'capturing'
      ? `Backfilling/recording ${payload.platform} · ${time} · ${size}`
      : payload.status === 'connecting'
        ? `Connecting to ${payload.platform} · checking replay · ${time}`
        : payload.status === 'finalizing'
          ? 'Finalizing live capture…'
          : payload.status === 'limit-reached'
            ? `Capture limit reached · ${size} · stop to scan what was recorded`
            : payload.status === 'ended'
              ? `Stream ended · ${size} recorded · stop to scan`
              : `Capture error · ${payload.error || 'Check the link and stream status'}`;
    $('#live-capture-status').textContent = label;
    setSourceStatus(label, payload.status === 'error' ? '' : 'loading');
    if (payload.error && payload.status === 'error') say(payload.error);
    if ((payload.status === 'ended' || payload.status === 'limit-reached') && payload.bytes > 1024) {
      await stopLiveCapture();
      return;
    }
    if (payload.status === 'error' && !payload.bytes) {
      await fetch(`/api/live?id=${encodeURIComponent(state.liveCaptureId)}`, { method: 'DELETE' }).catch(() => {});
      state.liveCaptureId = '';
      state.capturing = false;
      setVideoControlsEnabled(Boolean(state.sourceUrl && state.duration >= 5));
      updateLiveControls();
      return;
    }
  } catch (error) {
    $('#live-capture-status').textContent = error.message || 'Live capture status is unavailable.';
    setSourceStatus(error.message || 'Live capture status is unavailable.', '');
  } finally {
    state.livePollBusy = false;
    scheduleLivePoll();
  }
}

async function stopLiveCapture() {
  if (!state.liveCaptureId || state.finalizingLive) return;
  state.finalizingLive = true;
  updateLiveControls();
  $('#live-capture-status').textContent = 'Stopping capture and preparing the clip scan…';
  setSourceStatus('Finalizing the local stream recording', 'loading');
  if (state.livePollTimer) clearTimeout(state.livePollTimer);
  try {
    const response = await fetch(`/api/live/stop?id=${encodeURIComponent(state.liveCaptureId)}`, { method: 'POST' });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.id) {
      const error = new Error(payload.error || 'Could not finalize the live capture.');
      error.discardCapture = !payload.partial;
      throw error;
    }
    state.liveCaptureId = '';
    state.capturing = false;
    state.finalizingLive = false;
    setVideoSource(`/api/source-media?id=${encodeURIComponent(payload.id)}`, payload.name || 'live stream capture', null);
    state.sourceId = payload.id;
    state.isLiveSource = true;
    state.autoAnalyze = true;
    setVideoControlsEnabled(false);
    updateLiveControls();
    $('#live-capture-status').textContent = 'Capture ready · scanning for action and audio hooks';
    say('Live capture is ready. Finding high-energy moments and audio hooks…');
  } catch (error) {
    state.finalizingLive = false;
    if (error.discardCapture && state.liveCaptureId) {
      const id = state.liveCaptureId;
      state.liveCaptureId = '';
      state.capturing = false;
      fetch(`/api/live?id=${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
      setVideoControlsEnabled(Boolean(state.sourceUrl && state.duration >= 5));
    }
    updateLiveControls();
    $('#live-capture-status').textContent = error.message || 'Could not finalize the live capture.';
    setSourceStatus(error.message || 'Could not finalize the live capture.', '');
    say(error.message || 'Could not finalize the live capture.');
  }
}

function readDurationSetting() {
  return state.clipDuration;
}

function percentile(values, ratio) {
  const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * ratio))];
}

function audioActivity(rms, peaks, duration) {
  const blockSeconds = 0.5;
  const count = Math.min(rms.length, peaks.length);
  if (!count) throw new Error('This VOD has no usable audio track to scan.');
  const floor = percentile(rms, 0.2);
  const reference = percentile(rms, 0.95);
  const peakReference = percentile(peaks, 0.98);
  if (reference < 0.00001 || peakReference < 0.00001) throw new Error('This VOD has no usable audio track to scan.');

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

  const clipLength = Math.min(30, readDurationSetting(), duration);
  const windowBlocks = Math.max(1, Math.floor(clipLength / blockSeconds));
  const stride = 4;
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
    const start = startBlock * blockSeconds;
    return { start, end: Math.min(duration, start + clipLength), score, hookScore, actionScore: Math.round(actionScore) };
  });
  windows.sort((a, b) => b.score - a.score);

  const requested = Number($('#count-select').value);
  const picks = [];
  const minimumGap = Math.min(clipLength * 0.75, 24);
  for (const item of windows) {
    const separated = picks.every((pick) => item.end + minimumGap <= pick.start || item.start >= pick.end + minimumGap);
    if (separated) picks.push(item);
    if (picks.length >= requested) break;
  }
  return picks.sort((a, b) => a.start - b.start);
}

function importSourceFile(file) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', '/api/source');
    request.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    request.upload.addEventListener('progress', (event) => {
      if (!event.lengthComputable) return;
      const percent = Math.min(100, Math.round((event.loaded / event.total) * 100));
      setSourceStatus(`Preparing local VOD copy · ${percent}%`, 'loading');
    });
    request.upload.addEventListener('load', () => setSourceStatus('VOD copied locally · scanning full stream', 'loading'));
    request.addEventListener('load', () => {
      let payload = {};
      try { payload = JSON.parse(request.responseText || '{}'); } catch {}
      if (request.status < 200 || request.status >= 300 || !payload.id) {
        reject(new Error(payload.error || `Could not prepare this VOD (${request.status}).`));
        return;
      }
      resolve(payload.id);
    });
    request.addEventListener('error', () => reject(new Error('The local VOD upload was interrupted.')));
    request.addEventListener('abort', () => reject(new Error('The local VOD upload was cancelled.')));
    request.send(file);
  });
}

async function scanSourceAudio() {
  let endpoint = '/api/analyze-sample';
  if (state.sourceFile && !state.sourceId) {
    if (!state.sourceId) state.sourceId = await importSourceFile(state.sourceFile);
  }
  if (state.isLiveSource && !state.sourceId) throw new Error('This live capture expired. Capture the stream again to continue.');
  if (state.sourceId) {
    endpoint = `/api/analyze-source?id=${encodeURIComponent(state.sourceId)}`;
  }
  setSourceStatus('Scanning the full VOD audio locally', 'loading');
  let response = await fetch(endpoint, { method: 'POST' });
  let payload = await response.json().catch(() => ({}));
    if (!response.ok && state.sourceFile && String(payload.error || '').includes('expired')) {
    state.sourceId = await importSourceFile(state.sourceFile);
    endpoint = `/api/analyze-source?id=${encodeURIComponent(state.sourceId)}`;
    response = await fetch(endpoint, { method: 'POST' });
    payload = await response.json().catch(() => ({}));
  }
  if (!response.ok) throw new Error(payload.error || `Could not scan the VOD (${response.status}).`);
  return payload;
}

async function analyzeHighlights() {
  if (!state.sourceUrl || state.exporting || state.analyzing) return;
  if (state.duration < 5) {
    say('Choose a video that is at least 5 seconds long.');
    return;
  }
  state.analyzing = true;
  setVideoControlsEnabled(false);
  analyzeButton.disabled = true;
  analyzeButton.classList.add('busy');
  analyzeButton.querySelector('span:nth-child(2)').textContent = 'Preparing VOD…';
  setSourceStatus('Preparing the local stream scan', 'loading');
  resetPicks();

  try {
    analyzeButton.querySelector('span:nth-child(2)').textContent = 'Finding action…';
    const { rms, peaks } = await scanSourceAudio();
    const picks = audioActivity(rms, peaks, state.duration);
    if (!picks.length) throw new Error('No highlight windows could be found in this video.');
    state.candidates = picks;
    state.activeCandidate = 0;
    renderCandidates();
    selectCandidate(0, true);
    const endMessage = 'Ranked by stream energy and first-three-second audio hooks. Preview each pick before export.';
    $('#highlight-subtitle').textContent = endMessage;
    setSourceStatus(`${state.sourceName} · ${formatTime(state.duration)} · analysis complete`, 'ready');
    say('Highlight picks are ready. Preview a moment before exporting.');
  } catch (error) {
    const message = error && error.message ? error.message : 'Could not scan this local VOD.';
    setSourceStatus(message, '');
    say(message);
  } finally {
    state.analyzing = false;
    analyzeButton.classList.remove('busy');
    analyzeButton.querySelector('span:nth-child(2)').textContent = 'Find stream moments';
    setVideoControlsEnabled(Boolean(state.sourceUrl && Number.isFinite(state.duration) && state.duration >= 5));
  }
}

function renderCandidates() {
  candidateList.replaceChildren();
  highlightsEmpty.hidden = state.candidates.length > 0;
  if (!state.candidates.length) return;
  $('#pick-count').hidden = false;
  $('#pick-count').textContent = String(state.candidates.length).padStart(2, '0');
  $('#highlight-subtitle').textContent = 'Action energy + opening audio hook · select one to preview.';

  state.candidates.forEach((candidate, index) => {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = `candidate-card${index === state.activeCandidate ? ' active' : ''}`;
    card.setAttribute('aria-label', `Stream moment ${index + 1}, ${formatTime(candidate.start)} to ${formatTime(candidate.end)}, hook score ${candidate.hookScore}, energy score ${candidate.actionScore}`);
    card.innerHTML = `
      <span class="candidate-index">${String(index + 1).padStart(2, '0')}</span>
      <span class="candidate-info"><strong>Potential action moment</strong><span>${formatTime(candidate.start)} — ${formatTime(candidate.end)}</span></span>
      <span class="candidate-metric"><span>${candidate.hookScore} hook</span><span class="metric-track"><i class="metric-fill"></i></span></span>`;
    card.querySelector('.metric-fill').style.width = `${candidate.hookScore}%`;
    card.addEventListener('click', () => selectCandidate(index, true));
    candidateList.append(card);
  });

  if (!$('#candidate-actions')) {
    const actions = document.createElement('div');
    actions.id = 'candidate-actions';
    actions.className = 'candidate-actions';
    actions.innerHTML = '<p class="export-note">Review the cut before export. Your VOD stays on this device.</p>';
    exportButton.id = 'export-button';
    exportButton.type = 'button';
    exportButton.className = 'export-button';
    exportButton.innerHTML = '<span aria-hidden="true">↓</span> Export Short';
    exportButton.addEventListener('click', exportSelectedClip);
    actions.append(exportButton);
    exportAllButton.id = 'export-all-button';
    exportAllButton.type = 'button';
    exportAllButton.className = 'export-button export-button-secondary';
    exportAllButton.addEventListener('click', exportAllCandidates);
    actions.append(exportAllButton);
    candidateList.after(actions);
    const progress = document.createElement('div');
    progress.className = 'export-progress';
    progress.id = 'export-progress';
    progress.hidden = true;
    progress.innerHTML = '<span></span>';
    actions.after(progress);
  } else {
    $('#candidate-actions').hidden = false;
    $('#export-progress').hidden = true;
  }
  $('#candidate-actions').hidden = false;
  updateExportButton();
}

function updateExportButton() {
  const busy = state.exporting || state.analyzing;
  exportButton.disabled = state.activeCandidate < 0 || busy;
  exportAllButton.disabled = state.candidates.length < 2 || busy;
  if (state.candidates.length > 1 && !state.exporting) {
    exportAllButton.innerHTML = `<span aria-hidden="true">↓</span> Export all ${state.candidates.length} (ZIP)`;
  } else if (!state.exporting) {
    exportAllButton.textContent = 'Need 2+ suggestions';
  }
}

function selectCandidate(index, seek) {
  if (!state.candidates[index]) return;
  state.activeCandidate = index;
  const candidate = state.candidates[index];
  $('#start-time').value = candidate.start.toFixed(1);
  $('#end-time').value = candidate.end.toFixed(1);
  $('#end-time').max = Math.min(state.duration, candidate.start + 30).toFixed(1);
  $('#trim-controls').hidden = false;
  $('#selected-time').textContent = `${formatTime(candidate.start)} — ${formatTime(candidate.end)}`;
  previewButton.disabled = false;
  candidateList.querySelectorAll('.candidate-card').forEach((card, cardIndex) => {
    card.classList.toggle('active', cardIndex === index);
  });
  updateExportButton();
  updateOverlayText();
  if (seek) video.currentTime = candidate.start;
}

function updateCandidateRange() {
  if (state.activeCandidate < 0) return;
  const startInput = $('#start-time');
  const endInput = $('#end-time');
  const maxStart = Math.max(0, state.duration - 5);
  const start = Math.max(0, Math.min(Number(startInput.value) || 0, maxStart));
  const end = Math.max(start + 5, Math.min(Number(endInput.value) || start + 5, state.duration, start + 30));
  startInput.value = start.toFixed(1);
  endInput.value = Math.min(end, state.duration).toFixed(1);
  endInput.max = Math.min(state.duration, start + 30).toFixed(1);
  state.candidates[state.activeCandidate].start = start;
  state.candidates[state.activeCandidate].end = Math.min(end, state.duration);
  $('#selected-time').textContent = `${formatTime(start)} — ${formatTime(Math.min(end, state.duration))}`;
  if (video.currentTime < start || video.currentTime > end) video.currentTime = start;
  renderCandidateTimesOnly();
}

function renderCandidateTimesOnly() {
  candidateList.querySelectorAll('.candidate-card').forEach((card, index) => {
    const candidate = state.candidates[index];
    const time = card.querySelector('.candidate-info span');
    if (candidate && time) time.textContent = `${formatTime(candidate.start)} — ${formatTime(candidate.end)}`;
  });
}

function setFrameMode() {
  const mode = $('#frame-mode').value;
  video.style.objectFit = mode === 'fit' ? 'contain' : 'cover';
}

function playSelected() {
  if (state.activeCandidate < 0) return;
  const candidate = state.candidates[state.activeCandidate];
  if (state.previewEndHandler) video.removeEventListener('timeupdate', state.previewEndHandler);
  if (video.currentTime < candidate.start || video.currentTime >= candidate.end) video.currentTime = candidate.start;
  state.previewEndHandler = () => {
    if (video.currentTime >= candidate.end) {
      video.pause();
      video.currentTime = candidate.start;
      video.removeEventListener('timeupdate', state.previewEndHandler);
      state.previewEndHandler = null;
    }
  };
  video.addEventListener('timeupdate', state.previewEndHandler);
  video.play().catch(() => say('Press play on the preview to start playback.'));
}

async function exportSelectedClip() {
  if (state.activeCandidate < 0 || state.exporting) return;
  const start = Math.max(0, Number($('#start-time').value) || 0);
  const end = Math.min(state.duration, Number($('#end-time').value) || start + 5);
  if (end - start < 5) {
    say('A Short needs at least 5 seconds. Extend the selected range.');
    return;
  }
  if (end - start > 30) {
    say('A Short cannot be longer than 30 seconds.');
    return;
  }

  await exportClips([{ start, end }], false);
}

async function exportAllCandidates() {
  if (state.exporting || state.candidates.length < 2) return;
  await exportClips(state.candidates.map(({ start, end }) => ({ start, end })), true);
}

async function exportClips(clips, batch) {
  if (state.exporting) return;

  state.exporting = true;
  setVideoControlsEnabled(false);
  updateExportButton();
  exportButton.innerHTML = batch
    ? `<span aria-hidden="true">◉</span> Encoding ${clips.length} MP4s…`
    : '<span aria-hidden="true">◉</span> Encoding MP4…';
  if (batch) exportAllButton.textContent = `Preparing ${clips.length} MP4s…`;
  const progress = $('#export-progress');
  const progressBar = progress.querySelector('span');
  progress.hidden = false;
  progressBar.style.width = '35%';
  progressBar.classList.add('indeterminate');
  video.pause();

  try {
    if (state.isLiveSource && !state.sourceId) throw new Error('This live capture expired. Capture the stream again to continue.');
    if (state.sourceFile && !state.sourceId) state.sourceId = await importSourceFile(state.sourceFile);
    const query = new URLSearchParams({
      mode: $('#frame-mode').value,
      title: $('#overlay-text').value.trim(),
    });
    let endpoint;
    let headers;
    let body;
    if (batch) {
      query.set('clips', JSON.stringify(clips));
      if (state.sourceId) {
        query.set('id', state.sourceId);
        endpoint = '/api/export-batch-source';
      } else {
        endpoint = '/api/export-batch-sample';
      }
      headers = state.sourceId ? undefined : { 'Content-Type': 'application/json' };
      body = state.sourceId ? undefined : JSON.stringify({ clips });
    } else {
      const [clip] = clips;
      query.set('start', clip.start.toFixed(3));
      query.set('end', clip.end.toFixed(3));
      if (state.sourceId) {
        query.set('id', state.sourceId);
        endpoint = '/api/export-source';
      } else {
        endpoint = '/api/export-sample';
      }
      headers = state.sourceId ? undefined : { 'Content-Type': 'application/json' };
      body = state.sourceId ? undefined : JSON.stringify({});
    }
    const response = await fetch(`${endpoint}?${query.toString()}`, { method: 'POST', headers, body });
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      if (String(payload.error || '').includes('expired')) state.sourceId = '';
      throw new Error(payload.error || `MP4 export failed (${response.status}).`);
    }
    const contentType = response.headers.get('content-type') || '';
    if (batch ? !contentType.includes('application/zip') : !contentType.includes('video/mp4')) {
      throw new Error(batch ? 'The encoder did not return a ZIP of MP4 clips.' : 'The encoder did not return an MP4 file.');
    }
    const blob = await response.blob();
    if (blob.size < 1024) throw new Error('The MP4 encoder returned an empty clip.');
    const downloadUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = downloadUrl;
    link.download = batch ? 'clipper-highlights.zip' : `clipper-short-${formatTime(clips[0].start).replaceAll(':', '-')}.mp4`;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 60_000);
    progressBar.style.width = '100%';
    say(batch ? `${clips.length} MP4 clips are ready in the ZIP download.` : 'Your MP4 Short is ready to play or upload.');
  } catch (error) {
    say(error && error.message ? error.message : 'Could not export this clip.');
  } finally {
    progressBar.classList.remove('indeterminate');
    video.pause();
    state.exporting = false;
    setVideoControlsEnabled(Boolean(state.sourceUrl && state.duration >= 5));
    updateExportButton();
    exportButton.innerHTML = '<span aria-hidden="true">↓</span> Export Short';
    if (state.candidates.length > 1) exportAllButton.innerHTML = `<span aria-hidden="true">↓</span> Export all ${state.candidates.length} (ZIP)`;
    window.setTimeout(() => { if (!state.exporting) progress.hidden = true; }, 1200);
  }
}

function handleDrop(event) {
  event.preventDefault();
  dropzone.classList.remove('drag-active');
  const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
  if (file) useFile(file);
}

function renderPublishTargetButtons(running = false) {
  const container = $('#autonomy-target-choices');
  if (!container) return;
  container.querySelectorAll('[data-target]').forEach((button) => {
    button.classList.toggle('selected', button.dataset.target === state.publishTarget);
    button.setAttribute('aria-pressed', String(button.dataset.target === state.publishTarget));
    button.disabled = running;
  });
}

function getOffStatusMessage(status, target) {
  if (!status.youtubeApiKeySet) return 'Off · save a YouTube Data API key for stream discovery';
  if (target === 'facebook') {
    return status.facebookConnected
      ? `Off · ready to post Reels to ${status.facebookPageName} only`
      : 'Off · connect Facebook and select a Page to start';
  }
  if (target === 'youtube') {
    return status.youtubeConnected
      ? 'Off · ready to post Shorts to YouTube only'
      : 'Off · connect YouTube to start';
  }
  if (!status.youtubeConnected || !status.facebookConnected) {
    return 'Off · connect both YouTube and a Facebook Page to post to both';
  }
  return 'Off · ready to post to YouTube and Facebook at the same time';
}

function isTargetReady(status, target) {
  if (!status.youtubeApiKeySet) return false;
  const needsYoutube = target === 'youtube' || target === 'both';
  const needsFacebook = target === 'facebook' || target === 'both';
  if (needsYoutube && !status.youtubeConnected) return false;
  if (needsFacebook && !status.facebookConnected) return false;
  return true;
}

async function setPublishTarget(target) {
  const previous = state.publishTarget;
  state.publishTarget = target;
  state.publishTargetSaving = true;
  renderPublishTargetButtons(false);
  try {
    const response = await fetch('/api/autonomy/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ publishTarget: target }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || 'Could not update publish destination.');
    state.publishTargetSaving = false;
    await refreshAutonomyStatus();
    const label = target === 'facebook'
      ? 'Autonomous bot will post to Facebook only.'
      : target === 'youtube'
        ? 'Autonomous bot will post to YouTube only.'
        : 'Autonomous bot will post to both YouTube and Facebook.';
    say(label);
  } catch (error) {
    state.publishTargetSaving = false;
    state.publishTarget = previous;
    renderPublishTargetButtons(false);
    say(error.message || 'Could not update publish destination.');
  }
}

async function saveAutonomySettings() {
  const settings = {
    apiKey: $('#youtube-api-key').value,
    clientId: $('#youtube-client-id').value,
    clientSecret: $('#youtube-client-secret').value,
    metaAppId: $('#meta-app-id').value,
    metaAppSecret: $('#meta-app-secret').value,
    intervalMinutes: Number($('#autonomy-interval').value),
    captureMinutes: Number($('#autonomy-capture').value),
    clipDuration: Number($('#autonomy-duration').value),
    clipsPerStream: Number($('#autonomy-count').value),
    youtubeUploadCap: Number($('#autonomy-yt-cap').value),
    facebookUploadCap: Number($('#autonomy-fb-cap').value),
    remoteAccessEnabled: $('#autonomy-remote-access').value === 'on',
    accessPin: $('#autonomy-access-pin').value,
    cloudflareAutoStart: $('#cloudflare-autostart').value === 'on',
    cloudflareMode: $('#cloudflare-mode').value,
    cloudflareTunnelName: $('#cloudflare-tunnel-name').value.trim(),
    cloudflareTunnelToken: $('#cloudflare-tunnel-token').value.trim(),
    cloudflarePublicUrl: $('#cloudflare-public-url').value.trim(),
    privacyStatus: $('#autonomy-privacy').value,
    publishTarget: state.publishTarget,
  };
  const response = await fetch('/api/autonomy/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || 'Could not save autonomous settings.');
  $('#youtube-api-key').value = '';
  $('#youtube-client-secret').value = '';
  $('#meta-app-secret').value = '';
  $('#autonomy-access-pin').value = '';
  $('#cloudflare-tunnel-token').value = '';
  state.autonomySettingsLoaded = false;
  await refreshAutonomyStatus();
}

function updateCloudflareModeFields() {
  const mode = $('#cloudflare-mode').value;
  $('#cloudflare-extra-fields').hidden = mode === 'quick';
  $('#cloudflare-name-field').hidden = mode !== 'named';
  $('#cloudflare-token-field').hidden = mode !== 'token';
}

function renderCloudflareStatus(status) {
  const cf = status.cloudflare || {};
  const cfStatus = $('#cloudflare-status');
  const cfText = $('#cloudflare-status-text');
  const cfDetail = $('#cloudflare-detail');
  const urlRow = $('#cloudflare-url-row');
  const urlDisplay = $('#cloudflare-public-url-display');
  cfStatus.className = `autonomy-status${cf.lastError ? ' error' : cf.running ? ' running' : ''}`;
  if (cf.running && cf.publicUrl) {
    cfText.textContent = `Running · ${cf.publicUrl}`;
    cfDetail.textContent = `Mobile URL: ${cf.mobileUrl} · Managed inside Clipper Studio.`;
  } else if (cf.running && cf.starting) {
    cfText.textContent = 'Starting Cloudflare Tunnel…';
    cfDetail.textContent = 'Waiting for Cloudflare to assign your public HTTPS URL.';
  } else if (cf.running) {
    cfText.textContent = `Running (${cf.mode || 'tunnel'})`;
    cfDetail.textContent = 'Cloudflare Tunnel is connected inside Clipper Studio.';
  } else if (cf.lastError) {
    cfText.textContent = 'Cloudflare Tunnel failed';
    cfDetail.textContent = cf.lastError;
  } else {
    cfText.textContent = 'Cloudflare Tunnel is stopped.';
    cfDetail.textContent = 'Clipper starts and stops Cloudflare Tunnel automatically inside one app—no second PowerShell window needed.';
  }
  urlRow.hidden = !cf.publicUrl;
  urlDisplay.textContent = cf.publicUrl || '';
  $('#cloudflare-start').textContent = cf.running ? 'Restart tunnel' : 'Start tunnel';
  $('#cloudflare-stop').disabled = !cf.running;
  $('#cloudflare-copy').disabled = !cf.publicUrl;
  $('#cloudflare-copy').dataset.url = cf.publicUrl || '';
}

async function refreshAutonomyStatus() {
  try {
    const response = await fetch('/api/autonomy/status', { cache: 'no-store' });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.status) throw new Error(payload.error || 'Automation status is unavailable.');
    const status = payload.status;
    const publishTarget = state.publishTargetSaving
      ? state.publishTarget
      : (status.settings?.publishTarget || state.publishTarget || 'both');
    state.publishTarget = publishTarget;
    renderPublishTargetButtons(status.running);
    const statusNode = $('#autonomy-status');
    const statusText = $('#autonomy-status-text');
    statusNode.className = `autonomy-status${status.running ? ' running' : status.enabled ? ' running' : ''}`;
    statusText.textContent = status.running
      ? `Running · ${status.currentStep}`
      : status.enabled
        ? `On · next search ${status.nextRunAt ? new Date(status.nextRunAt).toLocaleString() : 'soon'}`
        : getOffStatusMessage(status, publishTarget);
    const lastRun = status.lastRunAt ? `Last scan ${new Date(status.lastRunAt).toLocaleString()}. ` : '';
    const ytCap = status.youtubeUploadCap || 90;
    const ytFree = status.youtubeFreeTierLimit || 100;
    const ytSearchCap = status.youtubeSearchCap || 90;
    const ytSearchFree = status.youtubeSearchFreeTierLimit || 100;
    $('#autonomy-detail').textContent = `${status.lastMessage || 'YouTube discovery uses live results sorted by current viewers.'} ${lastRun}Free-tier guard: ${status.uploadsToday || 0}/${ytCap} YouTube uploads (${ytFree}/day limit) · ${status.searchesToday || 0}/${ytSearchCap} searches (${ytSearchFree}/day limit).`;
    $('#youtube-redirect-uri').textContent = status.redirectUri;
    $('#youtube-api-key').placeholder = status.youtubeApiKeySet ? 'Saved API key · leave blank to keep it' : 'Paste API key';
    $('#youtube-client-id').placeholder = status.youtubeOAuthConfigured ? 'OAuth client ID saved · enter a new one only to replace it' : 'Google Cloud OAuth client ID';
    $('#youtube-client-secret').placeholder = status.youtubeOAuthConfigured ? 'OAuth client secret saved · leave blank to keep it' : 'Paste client secret';
    $('#meta-app-id').placeholder = status.facebookAppConfigured ? 'Meta App ID saved · enter a new one only to replace it' : 'Meta Developer App ID';
    $('#meta-app-secret').placeholder = status.facebookAppConfigured ? 'Meta App Secret saved · leave blank to keep it' : 'Meta Developer App Secret';
    if (!state.autonomySettingsLoaded) {
      $('#autonomy-interval').value = String(status.settings.intervalMinutes);
      $('#autonomy-capture').value = String(status.settings.captureMinutes);
      $('#autonomy-duration').value = String(status.settings.clipDuration);
      $('#autonomy-count').value = String(status.settings.clipsPerStream);
      $('#autonomy-yt-cap').value = String(status.settings.youtubeUploadCap || 90);
      $('#autonomy-fb-cap').value = String(status.settings.facebookUploadCap || 28);
      $('#autonomy-remote-access').value = status.settings.remoteAccessEnabled ? 'on' : 'off';
      $('#autonomy-access-pin').placeholder = status.pinRequired ? 'PIN saved · leave blank to keep' : 'Optional PIN for mobile APK';
      $('#cloudflare-autostart').value = status.settings.cloudflareAutoStart === false ? 'off' : 'on';
      $('#cloudflare-mode').value = status.settings.cloudflareMode || 'quick';
      $('#cloudflare-tunnel-name').value = status.settings.cloudflareTunnelName || '';
      $('#cloudflare-public-url').value = status.settings.cloudflarePublicUrl || '';
      $('#cloudflare-tunnel-token').placeholder = status.cloudflare?.tokenSet ? 'Token saved · leave blank to keep' : 'Paste Cloudflare tunnel token';
      updateCloudflareModeFields();
      $('#autonomy-privacy').value = status.settings.privacyStatus;
      state.autonomySettingsLoaded = true;
    }
    renderCloudflareStatus(status);
    $('#youtube-connect').textContent = status.youtubeConnected ? 'Reconnect YouTube' : 'Connect YouTube';
    $('#youtube-connect').disabled = !status.youtubeOAuthConfigured;
    $('#youtube-disconnect').disabled = !status.youtubeConnected;
    $('#facebook-redirect-uri').textContent = status.facebookRedirectUri;
    const facebookStatus = $('#facebook-status');
    const facebookStatusText = $('#facebook-status-text');
    const facebookPageSelect = $('#facebook-page-select');
    const facebookPages = status.facebookPages || [];
    const pagesSignature = JSON.stringify({
      appConfigured: status.facebookAppConfigured,
      pages: facebookPages.map((page) => [page.id, page.name, page.canCreateContent]),
    });
    if (pagesSignature !== state.facebookPagesSignature) {
      const selectedBeforeRefresh = facebookPageSelect.value;
      facebookPageSelect.replaceChildren();
      if (!facebookPages.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = status.facebookAppConfigured ? 'Connect Facebook to load Pages' : 'Set up a Meta app first';
        facebookPageSelect.append(option);
      } else {
        for (const page of facebookPages) {
          const option = document.createElement('option');
          option.value = page.id;
          option.textContent = `${page.name}${page.canCreateContent ? '' : ' · no content access'}`;
          option.disabled = !page.canCreateContent;
          facebookPageSelect.append(option);
        }
      }
      facebookPageSelect.value = status.facebookPageId || (facebookPages.some((page) => page.id === selectedBeforeRefresh) ? selectedBeforeRefresh : '');
      state.facebookPagesSignature = pagesSignature;
      state.facebookPageChoiceDirty = false;
    } else if (!state.facebookPageChoiceDirty && status.facebookPageId) {
      facebookPageSelect.value = status.facebookPageId;
    }
    facebookPageSelect.disabled = !facebookPages.length;
    facebookStatus.className = `autonomy-status${status.facebookConnected ? ' running' : ''}`;
    if (status.facebookConnected) {
      facebookStatusText.textContent = publishTarget === 'youtube'
        ? `Connected to ${status.facebookPageName}. Skipped while YouTube-only mode is selected.`
        : publishTarget === 'facebook'
          ? `Connected to ${status.facebookPageName}. Autonomous mode will publish Reels here only.`
          : `Connected to ${status.facebookPageName}. Autonomous uploads will also publish Reels here.`;
    } else if (facebookPages.length) {
      facebookStatusText.textContent = 'Facebook connected. Select a Page to finish setup.';
    } else if (status.facebookAppConfigured) {
      facebookStatusText.textContent = 'Meta app saved. Connect Facebook to choose a Page.';
    } else {
      facebookStatusText.textContent = 'Facebook is optional. Add a Meta Developer App to connect a Page.';
    }
    const fbCap = status.facebookUploadCap || 28;
    const fbFree = status.facebookFreeTierLimit || 30;
    $('#facebook-detail').textContent = `Page Reels publish publicly. Free-tier guard: ${status.facebookUploadsLast24Hours || 0}/${fbCap} Reels used in the last 24h (under Meta’s ${fbFree}/24h limit).`;
    $('#facebook-connect').textContent = status.facebookLinked ? 'Reconnect Facebook' : 'Connect Facebook Page';
    $('#facebook-connect').disabled = !status.facebookAppConfigured;
    $('#facebook-disconnect').disabled = !status.facebookLinked;
    $('#facebook-page-save').disabled = !facebookPageSelect.value || facebookPageSelect.value === status.facebookPageId || !facebookPages.length;
    const targetReady = isTargetReady(status, publishTarget);
    $('#autonomy-start').disabled = status.enabled || !targetReady;
    $('#autonomy-stop').disabled = !status.enabled && !status.running;
    $('#autonomy-run-now').disabled = status.running || !targetReady;
    $('#autonomy-save').disabled = status.running;
  } catch (error) {
    $('#autonomy-status').className = 'autonomy-status error';
    $('#autonomy-status-text').textContent = error.message || 'Automation status is unavailable.';
  }
}

async function runAutonomyAction(action) {
  try {
    if (action === 'start' || action === 'run') await saveAutonomySettings();
    const response = await fetch(`/api/autonomy/${action}`, { method: 'POST' });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || `Could not ${action} autonomous mode.`);
    await refreshAutonomyStatus();
    if (action !== 'run') say(action === 'start' ? 'Autonomous mode started.' : 'Autonomous mode stopped after the current run.');
  } catch (error) {
    say(error.message || 'Could not update autonomous mode.');
  }
}

async function connectYoutubeAccount() {
  try {
    await saveAutonomySettings();
    window.location.href = '/api/youtube/connect';
  } catch (error) {
    say(error.message || 'Could not begin YouTube connection.');
  }
}

async function connectFacebookAccount() {
  try {
    await saveAutonomySettings();
    window.location.href = '/api/facebook/connect';
  } catch (error) {
    say(error.message || 'Could not begin Facebook connection.');
  }
}

async function selectFacebookPage() {
  try {
    const response = await fetch('/api/facebook/page', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: $('#facebook-page-select').value }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || 'Could not select the Facebook Page.');
    state.facebookPageChoiceDirty = false;
    await refreshAutonomyStatus();
    say(payload.message || 'Facebook Page selected.');
  } catch (error) {
    say(error.message || 'Could not select the Facebook Page.');
  }
}

async function disconnectFacebookAccount() {
  try {
    const response = await fetch('/api/facebook/disconnect', { method: 'DELETE' });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || 'Could not disconnect Facebook.');
    state.facebookPagesSignature = '';
    state.facebookPageChoiceDirty = false;
    await refreshAutonomyStatus();
    say('Facebook Page access removed from this computer.');
  } catch (error) {
    say(error.message || 'Could not disconnect Facebook.');
  }
}

async function disconnectYoutubeAccount() {
  try {
    const response = await fetch('/api/youtube/disconnect', { method: 'DELETE' });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || 'Could not disconnect the YouTube account.');
    await refreshAutonomyStatus();
    say('YouTube upload access removed from this computer.');
  } catch (error) {
    say(error.message || 'Could not disconnect the YouTube account.');
  }
}

video.addEventListener('loadedmetadata', onVideoReady);
video.addEventListener('error', () => {
  setSourceStatus('The browser could not read this video file.', '');
  say('Could not open that video. Try an MP4, MOV, or WebM file.');
  setVideoControlsEnabled(false);
});
fileInput.addEventListener('change', (event) => useFile(event.target.files[0]));
sampleButton.addEventListener('click', useSample);
analyzeButton.addEventListener('click', analyzeHighlights);
previewButton.addEventListener('click', playSelected);
$('#start-time').addEventListener('change', updateCandidateRange);
$('#end-time').addEventListener('change', updateCandidateRange);
$('#frame-mode').addEventListener('change', setFrameMode);
$('#overlay-text').addEventListener('input', updateOverlayText);
$('#duration-choices').addEventListener('click', (event) => {
  const button = event.target.closest('[data-duration]');
  if (!button) return;
  state.clipDuration = Number(button.dataset.duration);
  $('#duration-choices').querySelectorAll('.choice').forEach((choice) => choice.classList.toggle('selected', choice === button));
  if (state.candidates.length) {
    say('Run the audio scan again to refresh suggestions for this length.');
  }
});
dropzone.addEventListener('dragover', (event) => { event.preventDefault(); dropzone.classList.add('drag-active'); });
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag-active'));
dropzone.addEventListener('drop', handleDrop);
$('#help-button').addEventListener('click', () => $('#help-dialog').showModal());
$('#start-live-button').addEventListener('click', startLiveCapture);
$('#stop-live-button').addEventListener('click', stopLiveCapture);
$('#stream-url').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    startLiveCapture();
  }
});
$('#autonomy-save').addEventListener('click', async () => {
  try {
    await saveAutonomySettings();
    say('Autonomous settings saved on this computer.');
  } catch (error) {
    say(error.message || 'Could not save autonomous settings.');
  }
});
$('#youtube-connect').addEventListener('click', connectYoutubeAccount);
$('#youtube-disconnect').addEventListener('click', disconnectYoutubeAccount);
$('#facebook-connect').addEventListener('click', connectFacebookAccount);
$('#facebook-disconnect').addEventListener('click', disconnectFacebookAccount);
$('#facebook-page-select').addEventListener('change', () => {
  state.facebookPageChoiceDirty = true;
  const saveButton = $('#facebook-page-save');
  saveButton.disabled = !$('#facebook-page-select').value;
});
$('#facebook-page-save').addEventListener('click', selectFacebookPage);
$('#autonomy-target-choices').addEventListener('click', (event) => {
  const button = event.target.closest('[data-target]');
  if (!button || button.disabled) return;
  void setPublishTarget(button.dataset.target);
});
$('#autonomy-start').addEventListener('click', () => { void runAutonomyAction('start'); });
$('#autonomy-stop').addEventListener('click', () => { void runAutonomyAction('stop'); });
$('#autonomy-run-now').addEventListener('click', () => { void runAutonomyAction('run'); });
$('#cloudflare-mode').addEventListener('change', updateCloudflareModeFields);
$('#cloudflare-start').addEventListener('click', async () => {
  try {
    await saveAutonomySettings();
    const response = await fetch('/api/cloudflare/start', { method: 'POST' });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || 'Could not start Cloudflare Tunnel.');
    await refreshAutonomyStatus();
    say('Cloudflare Tunnel is starting inside Clipper Studio.');
  } catch (error) {
    say(error.message || 'Could not start Cloudflare Tunnel.');
  }
});
$('#cloudflare-stop').addEventListener('click', async () => {
  try {
    const response = await fetch('/api/cloudflare/stop', { method: 'POST' });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error || 'Could not stop Cloudflare Tunnel.');
    await refreshAutonomyStatus();
    say('Cloudflare Tunnel stopped.');
  } catch (error) {
    say(error.message || 'Could not stop Cloudflare Tunnel.');
  }
});
$('#cloudflare-copy').addEventListener('click', async () => {
  const url = $('#cloudflare-copy').dataset.url || '';
  if (!url) return;
  try {
    await navigator.clipboard.writeText(url);
    say(`Copied ${url}`);
  } catch {
    say(url);
  }
});
window.setInterval(() => { void refreshAutonomyStatus(); }, 5000);

window.addEventListener('beforeunload', () => {
  releaseObjectUrl();
  releaseServerSource();
  releaseLiveCapture();
});

setVideoControlsEnabled(false);
updateLiveControls();
resetPicks();
const returnParams = new URLSearchParams(window.location.search);
if (returnParams.get('youtube') === 'connected') {
  window.history.replaceState({}, '', window.location.pathname);
  say('YouTube account connected.');
} else if (returnParams.get('facebook') === 'connected') {
  window.history.replaceState({}, '', window.location.pathname);
  say('Facebook connected. Choose the Page for Reels publishing.');
}
void refreshAutonomyStatus();
