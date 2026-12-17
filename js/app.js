// Главный контроллер интерфейса.

import { concatWavBuffers } from './dsp.js';
import {
  listSessions,
  getSession,
  putSession,
  listClips,
  getClipRecord,
  getClipBlob,
  updateClipTag,
  deleteClip,
  deleteSession,
  requestPersistentStorage,
} from './db.js';
import {
  loadSettings,
  saveSettings,
  selectExpiredSessions,
  summarizeStorage,
  pluralRu,
  formatTime,
  formatTimeWithSec,
  formatNightDate,
  formatDuration,
  formatClipDuration,
  formatBytes,
  clipFilename,
} from './settings.js';
import { NightRecorder, MicTester, explainMicError } from './recorder.js';
import { importAudioFile } from './importer.js';
import { drawLoudnessChart } from './chart.js';

// Тихий WAV (1 сэмпл), чтобы разблокировать <audio> синхронно в касании на iOS Safari.
const SILENT_WAV =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

const SENSITIVITY_HINTS = {
  low: 'Для шумной комнаты, ловит громкие звуки и речь',
  medium: 'Обычная спальня, ловит разговоры, храп и сопение',
  high: 'Тихая комната, ловит шёпот и шорох',
};

const WEEKDAYS_RU = [
  'воскресенье', 'понедельник', 'вторник', 'среда',
  'четверг', 'пятница', 'суббота',
];

const MONTHS_GEN_RU = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
];

const CLIP_TAGS = ['разговор', 'сопение', 'балкон', 'секретно'];

const $ = (id) => document.getElementById(id);

const els = {
  views: {
    night: $('view-night'),
    nights: $('view-nights'),
    detail: $('view-detail'),
    settings: $('view-settings'),
  },
  tabbar: $('tabbar'),
  tabButtons: Array.from(document.querySelectorAll('.tab-btn')),
  tabNightsBadge: $('tab-nights-badge'),
  mainContent: $('main-content'),

  homeTitle: $('home-title'),
  homeClock: $('home-clock'),
  homeDate: $('home-date'),
  btnStartRecord: $('btn-start-record'),
  btnLastNight: $('btn-last-night'),
  lastNightTitle: $('last-night-title'),
  lastNightCount: $('last-night-count'),
  installTip: $('install-tip'),

  storageSummary: $('storage-summary'),
  btnImportFile: $('btn-import-file'),
  importFileInput: $('import-file-input'),
  importProgress: $('import-progress'),
  importProgressText: $('import-progress-text'),
  importProgressFill: $('import-progress-fill'),
  nightsList: $('nights-list'),
  nightsEmpty: $('nights-empty'),

  btnDetailBack: $('btn-detail-back'),
  btnDeleteNight: $('btn-delete-night'),
  detailDate: $('detail-date'),
  detailMeta: $('detail-meta'),
  detailInterruptions: $('detail-interruptions'),
  detailInterruptionList: $('detail-interruption-list'),
  nightChart: $('night-chart'),
  detailClipsTitle: $('detail-clips-title'),
  btnExportPodcast: $('btn-export-podcast'),
  clipsSortBar: $('clips-sort-bar'),
  sortButtons: Array.from(document.querySelectorAll('.sort-btn')),
  clipsList: $('clips-list'),
  clipsEmpty: $('clips-empty'),

  sensitivityHint: $('sensitivity-hint'),
  btnSettingsMicTest: $('btn-settings-mic-test'),
  settingsMicPanel: $('settings-mic-panel'),
  settingsMicLabel: $('settings-mic-label'),
  settingsMicSec: $('settings-mic-sec'),
  settingsMicFill: $('settings-mic-fill'),
  settingsMicHint: $('settings-mic-hint'),
  settingsStorageLine: $('settings-storage-line'),
  btnKiraEaster: $('btn-kira-easter'),

  nightOverlay: $('night-overlay'),
  nightGreeting: $('night-greeting'),
  nightWakelock: $('night-wakelock'),
  btnNightDim: $('btn-night-dim'),
  nightClock: $('night-clock'),
  nightDot: $('night-dot'),
  nightStatus: $('night-status'),
  nightLevelBar: $('night-level-bar'),
  nightStats: $('night-stats'),
  nightWarning: $('night-warning'),
  btnHoldStop: $('btn-hold-stop'),
  holdStopFill: $('hold-stop-fill'),
  holdStopLabel: $('hold-stop-label'),

  kiraModal: $('kira-modal'),
  btnToggleKiraMode: $('btn-toggle-kira-mode'),
  btnKiraClose: $('btn-kira-close'),

  confirmModal: $('confirm-modal'),
  confirmTitle: $('confirm-title'),
  confirmBody: $('confirm-body'),
  btnConfirmCancel: $('btn-confirm-cancel'),
  btnConfirmOk: $('btn-confirm-ok'),

  toast: $('toast'),
  player: $('clip-player'),
};

const state = {
  settings: loadSettings(),
  activeTab: 'night',
  lastSessionId: null,
  openSessionId: null,
  openSession: null,
  openClips: [],
  clipSort: 'time',
  recording: false,
  recordingStartedAt: 0,
  clockTimer: null,
  greetingTimers: [],
  extraDim: false,
  playingClipId: null,
  activeObjectUrl: null,
  audioUnlocked: false,
  playSeq: 0,
  toastTimer: null,
  confirmResolve: null,
  importing: false,
  exportingPodcast: false,
  clockTapCount: 0,
  clockTapTimer: null,
};

function formatClipCountText(count) {
  return `${count} ${pluralRu(count, 'отрывок', 'отрывка', 'отрывков')}`;
}

function cleanFileTitle(name) {
  return String(name || 'Запись из файла').replace(/\.(wav|m4a|mp3|aac|ogg|mp4|webm)$/i, '');
}

function sessionDisplayTitle(s) {
  return s.source === 'import' && s.fileName
    ? cleanFileTitle(s.fileName)
    : formatNightDate(s.startedAt);
}

function countRealInterruptions(s) {
  const ints = Array.isArray(s?.interruptions) ? s.interruptions : [];
  return ints.filter((item) => item && item.kind !== 'visible' && item.kind !== 'resumed').length;
}

const recorder = new NightRecorder({
  onCalibrated: () => {
    els.nightStatus.textContent = 'Тихо';
    els.nightDot.classList.remove('recording');
  },
  onLevel: ({ db, floor, state: engState }) => {
    if (!state.recording) return;
    if (engState === 'calibrating') {
      const elapsed = (Date.now() - state.recordingStartedAt) / 1000;
      const left = Math.max(1, Math.ceil(15 - elapsed));
      els.nightStatus.textContent = `Настройка фона, ${left} с`;
      els.nightDot.classList.remove('recording');
    } else if (engState === 'event') {
      els.nightStatus.textContent = 'Идёт звук';
      els.nightDot.classList.add('recording');
    } else {
      els.nightStatus.textContent = 'Тихо';
      els.nightDot.classList.remove('recording');
    }
    const base = floor != null ? floor - 6 : -72;
    const pct = Math.max(4, Math.min(100, ((db - base) / 42) * 100));
    els.nightLevelBar.style.width = `${pct.toFixed(0)}%`;
  },
  onClipSaved: (count) => {
    els.nightStats.textContent = formatClipCountText(count);
  },
  onWakeLock: (status) => {
    if (status === 'active') {
      els.nightWakelock.textContent = 'Экран не гаснет';
    } else if (status === 'unsupported') {
      els.nightWakelock.textContent = 'Проверь автоблокировку';
    } else {
      els.nightWakelock.textContent = 'Экран может погаснуть';
    }
  },
  onInterruption: (entry) => {
    if (entry.kind === 'interrupted' || entry.kind === 'hidden' || entry.kind === 'suspended') {
      els.nightWarning.textContent = 'Была пауза, оставь экран открытым';
      els.nightWarning.hidden = false;
    } else if (entry.kind === 'resumed' || entry.kind === 'visible') {
      els.nightWarning.hidden = true;
    }
  },
  onMicLost: () => {
    els.nightWarning.textContent = 'Микрофон отключился. Останови и запусти снова';
    els.nightWarning.hidden = false;
    els.nightStatus.textContent = 'Пауза';
    els.nightDot.classList.remove('recording');
  },
  onError: (msg) => showToast(msg),
});

const micTester = new MicTester();

// --- Утилиты UI ---

function showToast(msg, ms = 3000) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, ms);
}

function showConfirm({ title, body, okText = 'Удалить' }) {
  return new Promise((resolve) => {
    state.confirmResolve = resolve;
    els.confirmTitle.textContent = title;
    els.confirmBody.textContent = body;
    els.btnConfirmOk.textContent = okText;
    els.confirmModal.hidden = false;
  });
}

function closeConfirm(result) {
  els.confirmModal.hidden = true;
  const r = state.confirmResolve;
  state.confirmResolve = null;
  if (r) r(result);
}

function isIosSafariNotStandalone() {
  const ua = navigator.userAgent || '';
  const isIos = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone =
    window.navigator.standalone === true ||
    window.matchMedia?.('(display-mode: standalone)').matches;
  return isIos && !standalone;
}

function updateClocks() {
  const now = new Date();
  const timeStr = formatTime(now.getTime());
  els.homeClock.textContent = timeStr;
  els.nightClock.textContent = timeStr;
  els.homeDate.textContent = `${WEEKDAYS_RU[now.getDay()]}, ${now.getDate()} ${MONTHS_GEN_RU[now.getMonth()]}`;
}

// --- Навигация ---

function switchTab(tab) {
  stopPlayback();
  stopMicTest();
  state.activeTab = tab;
  state.openSessionId = null;

  for (const [key, node] of Object.entries(els.views)) {
    node.classList.toggle('active', key === tab);
  }
  for (const btn of els.tabButtons) {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  }
  els.tabbar.hidden = false;
  els.mainContent.scrollTop = 0;

  if (tab === 'nights') renderNightsList();
  if (tab === 'settings') refreshStorageLine();
}

async function openNightDetail(sessionId) {
  stopPlayback();
  stopMicTest();
  const session = await getSession(sessionId);
  if (!session) {
    showToast('Запись не найдена');
    switchTab('nights');
    return;
  }
  const clips = await listClips(sessionId);
  state.openSessionId = sessionId;
  state.openSession = session;
  state.openClips = clips;
  state.clipSort = 'time';
  for (const b of els.sortButtons) {
    b.classList.toggle('active', b.dataset.sort === 'time');
  }

  for (const [key, node] of Object.entries(els.views)) {
    node.classList.toggle('active', key === 'detail');
  }
  for (const btn of els.tabButtons) {
    btn.classList.toggle('active', btn.dataset.tab === 'nights');
  }
  els.tabbar.hidden = false;
  els.mainContent.scrollTop = 0;

  renderNightDetail();
}

// --- Настройки ---

function applySettingsUi() {
  document.querySelectorAll('.segmented').forEach((group) => {
    const key = group.dataset.setting;
    const current = String(state.settings[key]);
    group.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.value === current);
    });
  });
  els.sensitivityHint.textContent = SENSITIVITY_HINTS[state.settings.sensitivity] || '';
  applyKiraModeUi();
}

function applyKiraModeUi() {
  const on = Boolean(state.settings.kiraMode);
  els.homeTitle.textContent = on ? 'Файлы Киры' : 'Сонный диктофон';
  els.btnToggleKiraMode.textContent = on
    ? 'Вернуть Сонный диктофон'
    : 'Включить режим Файлы Киры';
}

function openKiraModal() {
  applyKiraModeUi();
  els.kiraModal.hidden = false;
}

function closeKiraModal() {
  els.kiraModal.hidden = true;
}

function clearGreetingTimers() {
  for (const id of state.greetingTimers) clearTimeout(id);
  state.greetingTimers = [];
  els.nightGreeting.hidden = true;
  els.nightGreeting.classList.remove('fading');
}

function showNightGreeting() {
  clearGreetingTimers();
  els.nightGreeting.hidden = false;
  els.nightGreeting.classList.remove('fading');
  state.greetingTimers.push(setTimeout(() => {
    els.nightGreeting.classList.add('fading');
  }, 1800));
  state.greetingTimers.push(setTimeout(() => {
    els.nightGreeting.hidden = true;
    els.nightGreeting.classList.remove('fading');
  }, 2500));
}

async function runAutoPrune(excludeId = null) {
  if (!state.settings.retainDays) return 0;
  try {
    const sessions = await listSessions();
    const expired = selectExpiredSessions(sessions, state.settings.retainDays, Date.now(), excludeId);
    for (const s of expired) {
      await deleteSession(s.id);
    }
    return expired.length;
  } catch (err) {
    console.error('prune error:', err);
    return 0;
  }
}

async function recoverUnfinishedSessions() {
  try {
    const sessions = await listSessions();
    for (const s of sessions) {
      if (s.active) {
        const lastLevel = s.levels && s.levels.length ? s.levels[s.levels.length - 1].t : null;
        s.active = false;
        s.endedAt = lastLevel && lastLevel > s.startedAt ? lastLevel : s.startedAt + 60000;
        s.interruptions = Array.isArray(s.interruptions) ? s.interruptions : [];
        s.interruptions.push({
          t: s.endedAt,
          kind: 'killed',
          text: 'Приложение закрылось ночью, отрывки сохранились',
        });
        await putSession(s);
      }
    }
  } catch (err) {
    console.error('recover error:', err);
  }
}

async function refreshStorageLine() {
  try {
    const sessions = await listSessions();
    const { bytes, nights } = summarizeStorage(sessions);
    els.settingsStorageLine.textContent = nights
      ? `Записи хранятся только на этом телефоне и никуда не отправляются. Занято ${formatBytes(bytes)}`
      : 'Записи хранятся только на этом телефоне и никуда не отправляются';
    if (nights > 0) {
      els.tabNightsBadge.textContent = nights > 99 ? '99+' : String(nights);
      els.tabNightsBadge.hidden = false;
      const latest = sessions[0];
      state.lastSessionId = latest.id;
      els.lastNightTitle.textContent = sessionDisplayTitle(latest);
      els.lastNightCount.textContent = latest.clipCount > 0
        ? formatClipCountText(latest.clipCount)
        : 'тихо';
      els.btnLastNight.hidden = false;
    } else {
      els.tabNightsBadge.hidden = true;
      state.lastSessionId = null;
      els.btnLastNight.hidden = true;
    }
  } catch {
    // ignore
  }
}

// --- Проверка микрофона (5 сек, в Настройках) ---

function stopMicTest() {
  micTester.stop();
  els.settingsMicPanel.hidden = true;
  els.btnSettingsMicTest.textContent = 'Проверить микрофон';
}

async function toggleMicTest() {
  if (micTester.running) {
    stopMicTest();
    return;
  }

  els.settingsMicPanel.hidden = false;
  els.settingsMicFill.style.width = '0%';
  els.settingsMicLabel.textContent = 'Скажи что-нибудь';
  els.settingsMicSec.textContent = '5 с';
  els.settingsMicHint.textContent = '';
  els.btnSettingsMicTest.textContent = 'Остановить проверку';

  let maxDb = -100;

  try {
    await micTester.start({
      durationSec: 5,
      onLevel: ({ db, remaining }) => {
        if (db > maxDb) maxDb = db;
        const pct = Math.max(3, Math.min(100, ((db + 75) / 60) * 100));
        els.settingsMicFill.style.width = `${pct.toFixed(0)}%`;
        els.settingsMicSec.textContent = `${Math.ceil(remaining)} с`;
        els.settingsMicLabel.textContent = db > -42 ? 'Слышно хорошо' : 'Скажи что-нибудь';
      },
      onDone: () => {
        els.btnSettingsMicTest.textContent = 'Проверить микрофон';
        els.settingsMicSec.textContent = 'Готово';
        els.settingsMicLabel.textContent = maxDb > -52 ? 'Микрофон работает' : 'Звук очень тихий';
        els.settingsMicHint.textContent = maxDb > -52 ? '' : 'Проверь, не закрыт ли микрофон чехлом';
      },
    });
  } catch (err) {
    stopMicTest();
    showToast(explainMicError(err), 4000);
  }
}

// --- Ночная запись и OLED-экран ---

async function startNightRecording() {
  if (state.recording) return;
  stopPlayback();
  stopMicTest();

  els.btnStartRecord.disabled = true;
  try {
    state.recordingStartedAt = Date.now();
    await recorder.start(state.settings);

    state.recording = true;
    state.extraDim = false;
    els.nightOverlay.classList.remove('extra-dim');
    els.btnNightDim.textContent = 'Тусклее';
    els.nightStatus.textContent = 'Настройка фона, 15 с';
    els.nightDot.classList.remove('recording');
    els.nightLevelBar.style.width = '4%';
    els.nightStats.textContent = '0 отрывков';
    els.nightWarning.hidden = true;
    els.holdStopFill.style.width = '0%';
    els.holdStopLabel.textContent = 'Удерживай, чтобы остановить';

    updateClocks();
    els.nightOverlay.hidden = false;
    showNightGreeting();
  } catch (err) {
    showToast(explainMicError(err), 4200);
  } finally {
    els.btnStartRecord.disabled = false;
  }
}

async function stopNightRecording() {
  if (!state.recording) return;
  state.recording = false;
  clearGreetingTimers();

  els.holdStopLabel.textContent = 'Сохраняю';
  const finished = await recorder.stop();

  els.nightOverlay.hidden = true;
  await refreshStorageLine();

  if (finished) {
    await openNightDetail(finished.id);
    const durSec = Math.max(0, ((finished.endedAt || Date.now()) - finished.startedAt) / 1000);
    const hour = new Date().getHours();
    const countPart = finished.clipCount > 0
      ? formatClipCountText(finished.clipCount)
      : 'ночь прошла тихо';

    if (durSec >= 7200 && hour >= 13 && hour < 18) {
      showToast(`Вот теперь реально доброе. ${countPart}`, 4200);
    } else if (durSec >= 7200 && hour >= 5 && hour < 13) {
      showToast(`Доброе утро, Кира топ. ${countPart}`, 4200);
    } else if (finished.clipCount > 0) {
      showToast(`Сохранено ${formatClipCountText(finished.clipCount)}`);
    } else {
      showToast('Запись сохранена, громких звуков не было');
    }
  }
}

function setupHoldToStop() {
  const HOLD_MS = 1500;
  let activePointerId = null;
  let holdStart = 0;
  let rafId = null;
  let triggered = false;

  const reset = () => {
    activePointerId = null;
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    if (!triggered) {
      els.holdStopFill.style.width = '0%';
      els.holdStopLabel.textContent = 'Удерживай, чтобы остановить';
    }
  };

  const tick = () => {
    if (activePointerId === null || triggered) return;
    const pct = Math.min(100, ((performance.now() - holdStart) / HOLD_MS) * 100);
    els.holdStopFill.style.width = `${pct.toFixed(1)}%`;
    if (pct >= 100) {
      triggered = true;
      activePointerId = null;
      rafId = null;
      if (navigator.vibrate) navigator.vibrate(25);
      stopNightRecording().finally(() => { triggered = false; });
      return;
    }
    rafId = requestAnimationFrame(tick);
  };

  els.btnHoldStop.addEventListener('pointerdown', (e) => {
    if (!state.recording || triggered) return;
    e.preventDefault();
    activePointerId = e.pointerId;
    holdStart = performance.now();
    els.holdStopLabel.textContent = 'Держи ещё';
    try { els.btnHoldStop.setPointerCapture(e.pointerId); } catch {}
    rafId = requestAnimationFrame(tick);
  });

  const endHandler = (e) => {
    if (e.pointerId !== activePointerId) return;
    reset();
  };

  els.btnHoldStop.addEventListener('pointerup', endHandler);
  els.btnHoldStop.addEventListener('pointercancel', endHandler);
  els.btnHoldStop.addEventListener('lostpointercapture', endHandler);
  els.btnHoldStop.addEventListener('contextmenu', (e) => e.preventDefault());
}

// --- Список ночей ---

async function renderNightsList() {
  const sessions = await listSessions();
  const { bytes, clips, nights } = summarizeStorage(sessions);

  if (nights === 0) {
    els.storageSummary.textContent = '';
    els.nightsList.replaceChildren();
    els.nightsList.hidden = true;
    els.nightsEmpty.hidden = false;
    els.tabNightsBadge.hidden = true;
    return;
  }

  els.nightsEmpty.hidden = true;
  els.nightsList.hidden = false;
  els.storageSummary.textContent =
    `${nights} ${pluralRu(nights, 'ночь', 'ночи', 'ночей')}, ${formatClipCountText(clips)}, ${formatBytes(bytes)}`;
  els.tabNightsBadge.textContent = nights > 99 ? '99+' : String(nights);
  els.tabNightsBadge.hidden = false;

  const frag = document.createDocumentFragment();
  for (const s of sessions) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'night-row';
    row.addEventListener('click', () => openNightDetail(s.id));

    const main = document.createElement('div');
    main.className = 'night-row-main';

    const title = document.createElement('div');
    title.className = 'night-row-title';
    title.textContent = sessionDisplayTitle(s);

    const meta = document.createElement('div');
    meta.className = 'night-row-meta';
    const endT = s.endedAt || s.startedAt;
    const durSec = Math.max(0, (endT - s.startedAt) / 1000);
    const metaSpan = document.createElement('span');
    metaSpan.textContent = `${formatTime(s.startedAt)}-${formatTime(endT)}, ${formatDuration(durSec)}`;
    meta.appendChild(metaSpan);

    const intCount = countRealInterruptions(s);
    if (intCount > 0) {
      const pauseSpan = document.createElement('span');
      pauseSpan.className = 'pause-tag';
      pauseSpan.textContent = intCount === 1 ? 'была пауза' : `${intCount} ${pluralRu(intCount, 'пауза', 'паузы', 'пауз')}`;
      meta.appendChild(pauseSpan);
    }

    main.appendChild(title);
    main.appendChild(meta);

    const right = document.createElement('div');
    right.className = 'night-row-right';

    const countEl = document.createElement('span');
    countEl.className = 'night-row-count';
    countEl.textContent = (s.clipCount || 0) > 0
      ? formatClipCountText(s.clipCount)
      : 'тихо';
    right.appendChild(countEl);

    const chev = document.createElement('span');
    chev.className = 'chevron';
    chev.setAttribute('aria-hidden', 'true');
    chev.innerHTML =
      '<svg viewBox="0 0 20 20" width="16" height="16" fill="none"><path d="M8 5l5 5-5 5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    right.appendChild(chev);

    row.appendChild(main);
    row.appendChild(right);
    frag.appendChild(row);
  }

  els.nightsList.replaceChildren(frag);
}

// --- Детальный экран ночи и плеер ---

function renderNightDetail() {
  const s = state.openSession;
  const clips = state.openClips;
  if (!s) return;

  const endT = s.endedAt || s.startedAt;
  const durSec = Math.max(0, (endT - s.startedAt) / 1000);

  els.detailDate.textContent = s.source === 'import' && s.fileName
    ? cleanFileTitle(s.fileName)
    : formatNightDate(s.startedAt);
  els.detailMeta.textContent =
    `${formatTime(s.startedAt)}-${formatTime(endT)}, ${formatDuration(durSec)}, ${formatBytes(s.totalBytes || 0)}`;

  const ints = Array.isArray(s.interruptions) ? s.interruptions : [];
  if (ints.length > 0) {
    els.detailInterruptions.hidden = false;
    const listFrag = document.createDocumentFragment();
    for (const item of ints) {
      const li = document.createElement('li');
      li.textContent = `${formatTimeWithSec(item.t)} ${item.text}`;
      listFrag.appendChild(li);
    }
    els.detailInterruptionList.replaceChildren(listFrag);
  } else {
    els.detailInterruptions.hidden = true;
  }

  requestAnimationFrame(() => drawLoudnessChart(els.nightChart, s, clips));

  els.detailClipsTitle.textContent = clips.length > 0
    ? `Отрывки (${clips.length})`
    : 'Отрывки';
  els.btnExportPodcast.hidden = clips.length < 2;
  els.clipsSortBar.hidden = clips.length < 2;

  if (clips.length === 0) {
    els.clipsList.replaceChildren();
    els.clipsList.hidden = true;
    els.clipsEmpty.hidden = false;
    return;
  }

  els.clipsEmpty.hidden = true;
  els.clipsList.hidden = false;
  const displayClips = state.clipSort === 'loud'
    ? clips.slice().sort((a, b) => (b.peakDb ?? -200) - (a.peakDb ?? -200))
    : clips;
  const frag = document.createDocumentFragment();

  for (const clip of displayClips) {
    const wrap = document.createElement('div');
    wrap.className = 'clip-row-wrap';
    wrap.dataset.clipId = String(clip.id);

    const row = document.createElement('div');
    row.className = 'clip-row';

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'play-btn';
    playBtn.setAttribute('aria-label', 'Слушать отрывок');
    playBtn.innerHTML = iconPlay();
    playBtn.addEventListener('click', () => togglePlayClip(clip));

    const info = document.createElement('div');
    info.className = 'clip-info';

    const timeEl = document.createElement('span');
    timeEl.className = 'clip-time';
    timeEl.textContent = formatTimeWithSec(clip.startedAt);

    const metaLine = document.createElement('div');
    metaLine.className = 'clip-meta-line';

    const durEl = document.createElement('span');
    durEl.className = 'clip-dur';
    durEl.textContent = formatClipDuration(clip.duration);

    const tagBtn = document.createElement('button');
    tagBtn.type = 'button';
    tagBtn.className = `clip-tag-btn${clip.tag ? ' has-tag' : ''}`;
    tagBtn.textContent = clip.tag || '+ тег';

    metaLine.appendChild(durEl);
    metaLine.appendChild(tagBtn);

    info.appendChild(timeEl);
    info.appendChild(metaLine);

    const actions = document.createElement('div');
    actions.className = 'clip-actions';

    const shareBtn = document.createElement('button');
    shareBtn.type = 'button';
    shareBtn.className = 'clip-act-btn';
    shareBtn.setAttribute('aria-label', 'Поделиться или сохранить');
    shareBtn.innerHTML = iconShare();
    shareBtn.addEventListener('click', () => shareClip(clip));

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'clip-act-btn del';
    delBtn.setAttribute('aria-label', 'Удалить отрывок');
    delBtn.innerHTML = iconTrash();
    delBtn.addEventListener('click', () => handleDeleteClip(clip));

    actions.appendChild(shareBtn);
    actions.appendChild(delBtn);

    row.appendChild(playBtn);
    row.appendChild(info);
    row.appendChild(actions);

    const tagPicker = document.createElement('div');
    tagPicker.className = 'clip-tag-picker';
    tagPicker.hidden = true;

    for (const tagName of CLIP_TAGS) {
      const choice = document.createElement('button');
      choice.type = 'button';
      choice.className = `tag-choice${clip.tag === tagName ? ' active' : ''}`;
      choice.textContent = tagName;
      choice.addEventListener('click', async () => {
        const nextTag = clip.tag === tagName ? null : tagName;
        clip.tag = nextTag;
        tagBtn.textContent = nextTag || '+ тег';
        tagBtn.classList.toggle('has-tag', Boolean(nextTag));
        tagPicker.querySelectorAll('.tag-choice').forEach((b) => {
          b.classList.toggle('active', b.textContent === nextTag);
        });
        tagPicker.hidden = true;
        try {
          await updateClipTag(clip.id, nextTag);
        } catch {
          showToast('Не удалось сохранить тег');
        }
      });
      tagPicker.appendChild(choice);
    }

    tagBtn.addEventListener('click', () => {
      tagPicker.hidden = !tagPicker.hidden;
    });

    const progWrap = document.createElement('div');
    progWrap.className = 'clip-progress-wrap';
    progWrap.hidden = true;

    const progBar = document.createElement('div');
    progBar.className = 'clip-progress-bar';
    const progTrack = document.createElement('div');
    progTrack.className = 'clip-progress-track';
    const progFill = document.createElement('div');
    progFill.className = 'clip-progress-fill';
    progTrack.appendChild(progFill);
    progBar.appendChild(progTrack);

    progBar.addEventListener('click', (e) => {
      if (state.playingClipId !== clip.id) return;
      const rect = progBar.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      if (Number.isFinite(els.player.duration) && els.player.duration > 0) {
        els.player.currentTime = ratio * els.player.duration;
      }
    });

    const progTime = document.createElement('span');
    progTime.className = 'clip-progress-time';
    progTime.textContent = '0:00';

    progWrap.appendChild(progBar);
    progWrap.appendChild(progTime);

    wrap.appendChild(row);
    wrap.appendChild(tagPicker);
    wrap.appendChild(progWrap);
    frag.appendChild(wrap);
  }

  els.clipsList.replaceChildren(frag);
}

function getClipCard(clipId) {
  return els.clipsList.querySelector(`.clip-row-wrap[data-clip-id="${clipId}"]`);
}

function updateClipCardPlayingUi(clipId, isPlaying, currentTime = 0, duration = 0) {
  const card = getClipCard(clipId);
  if (!card) return;
  card.classList.toggle('playing', isPlaying);
  const btn = card.querySelector('.play-btn');
  if (btn) btn.innerHTML = isPlaying ? iconPause() : iconPlay();

  const wrap = card.querySelector('.clip-progress-wrap');
  const fill = card.querySelector('.clip-progress-fill');
  const timeEl = card.querySelector('.clip-progress-time');
  if (wrap && fill && timeEl) {
    wrap.hidden = !isPlaying && currentTime <= 0;
    const pct = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0;
    fill.style.width = `${pct.toFixed(1)}%`;
    const m = Math.floor(currentTime / 60);
    const s = Math.floor(currentTime % 60);
    timeEl.textContent = `${m}:${String(s).padStart(2, '0')}`;
  }
}

function stopPlayback() {
  state.playSeq++;
  const prevId = state.playingClipId;
  state.playingClipId = null;

  try {
    els.player.pause();
    els.player.removeAttribute('src');
    els.player.load();
  } catch {}

  if (state.activeObjectUrl) {
    URL.revokeObjectURL(state.activeObjectUrl);
    state.activeObjectUrl = null;
  }
  if (prevId != null) {
    updateClipCardPlayingUi(prevId, false, 0, 0);
  }
}

async function togglePlayClip(clip) {
  const player = els.player;

  if (state.playingClipId === clip.id && state.activeObjectUrl) {
    if (!player.paused) {
      player.pause();
      updateClipCardPlayingUi(clip.id, false, player.currentTime, player.duration || clip.duration);
    } else {
      try {
        await player.play();
        updateClipCardPlayingUi(clip.id, true, player.currentTime, player.duration || clip.duration);
      } catch {
        showToast('Не удалось включить звук');
      }
    }
    return;
  }

  const prevId = state.playingClipId;
  state.playingClipId = null;
  if (prevId != null) updateClipCardPlayingUi(prevId, false, 0, 0);

  const reqSeq = ++state.playSeq;

  if (!state.audioUnlocked) {
    try {
      player.muted = true;
      player.src = SILENT_WAV;
      const p = player.play();
      if (p && typeof p.catch === 'function') p.catch(() => {});
      state.audioUnlocked = true;
    } catch {}
  } else {
    try { player.pause(); } catch {}
  }

  if (state.activeObjectUrl) {
    URL.revokeObjectURL(state.activeObjectUrl);
    state.activeObjectUrl = null;
  }

  const blob = await getClipBlob(clip.id);
  if (reqSeq !== state.playSeq) return;
  if (!blob) {
    showToast('Файл отрывка не найден');
    return;
  }

  const url = URL.createObjectURL(blob);
  state.activeObjectUrl = url;
  state.playingClipId = clip.id;

  player.muted = false;
  player.src = url;
  player.currentTime = 0;

  try {
    await player.play();
    updateClipCardPlayingUi(clip.id, true, 0, clip.duration);
  } catch {
    state.playingClipId = null;
    showToast('Нажми ещё раз, чтобы включить звук');
  }
}

async function shareClip(clip) {
  try {
    const blob = await getClipBlob(clip.id);
    if (!blob) {
      showToast('Не удалось прочитать файл');
      return;
    }
    const name = clipFilename(clip.startedAt);
    const file = new File([blob], name, { type: 'audio/wav' });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: 'Отрывок сна' });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    showToast('Файл сохранён');
  } catch {
    showToast('Не удалось сохранить файл');
  }
}

async function exportNightPodcast() {
  if (state.exportingPodcast || !state.openSession || state.openClips.length < 2) return;
  state.exportingPodcast = true;
  els.btnExportPodcast.disabled = true;
  els.btnExportPodcast.textContent = 'Склеиваю...';

  try {
    const buffers = [];
    for (const c of state.openClips) {
      const rec = await getClipRecord(c.id);
      if (!rec || !rec.data) continue;
      if (rec.data instanceof Blob) {
        buffers.push(await rec.data.arrayBuffer());
      } else {
        buffers.push(rec.data);
      }
    }
    const merged = concatWavBuffers(buffers, 0.6);
    if (!merged) {
      showToast('Не удалось собрать подкаст');
      return;
    }

    const d = new Date(state.openSession.startedAt || Date.now());
    const dateTag = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const name = `night-podcast-${dateTag}.wav`;
    const blob = new Blob([merged], { type: 'audio/wav' });
    const file = new File([blob], name, { type: 'audio/wav' });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: 'Ночной подкаст' });
        return;
      } catch (err) {
        if (err && err.name === 'AbortError') return;
      }
    }

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    showToast('Подкаст сохранён');
  } catch {
    showToast('Не удалось собрать подкаст');
  } finally {
    state.exportingPodcast = false;
    els.btnExportPodcast.disabled = false;
    els.btnExportPodcast.textContent = 'Собрать подкаст';
  }
}

async function handleDeleteClip(clip) {
  if (state.playingClipId === clip.id) stopPlayback();
  try {
    await deleteClip(clip.id, state.openSessionId);
    state.openSession = await getSession(state.openSessionId);
    state.openClips = await listClips(state.openSessionId);
    renderNightDetail();
    refreshStorageLine();
    showToast('Отрывок удалён');
  } catch {
    showToast('Не удалось удалить отрывок');
  }
}

async function handleDeleteNight() {
  if (!state.openSessionId) return;
  const ok = await showConfirm({
    title: 'Удалить ночь',
    body: 'Все отрывки этой ночи удалятся с телефона',
    okText: 'Удалить',
  });
  if (!ok) return;

  stopPlayback();
  try {
    await deleteSession(state.openSessionId);
    state.openSessionId = null;
    state.openSession = null;
    state.openClips = [];
    await refreshStorageLine();
    switchTab('nights');
    showToast('Ночь удалена');
  } catch {
    showToast('Не удалось удалить ночь');
  }
}

// --- Разбор готового файла ---

async function handleImportFile(file) {
  if (!file || state.importing) return;
  state.importing = true;
  els.btnImportFile.disabled = true;
  els.importProgress.hidden = false;
  els.importProgressFill.style.width = '4%';
  els.importProgressText.textContent = 'Читаю файл';

  try {
    const session = await importAudioFile(file, state.settings, ({ pct, text }) => {
      els.importProgressFill.style.width = `${Math.max(4, Math.min(100, pct))}%`;
      els.importProgressText.textContent = text;
    });
    await refreshStorageLine();
    await renderNightsList();
    await openNightDetail(session.id);
    showToast(
      session.clipCount > 0
        ? `Найдено ${formatClipCountText(session.clipCount)}`
        : 'Громких звуков не нашлось'
    );
  } catch (err) {
    showToast(err?.message || 'Не удалось разобрать файл', 4500);
  } finally {
    state.importing = false;
    els.btnImportFile.disabled = false;
    els.importProgress.hidden = true;
    els.importFileInput.value = '';
  }
}

// --- Иконки SVG ---

function iconPlay() {
  return '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5-11-6.5Z"/></svg>';
}

function iconPause() {
  return '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><rect x="6.5" y="5.5" width="4" height="13" rx="1.2"/><rect x="13.5" y="5.5" width="4" height="13" rx="1.2"/></svg>';
}

function iconShare() {
  return '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true"><path d="M12 3v12m0-12L8 7m4-4 4 4M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function iconTrash() {
  return '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true"><path d="M5 7h14m-2 0-.7 10.6A2 2 0 0 1 14.3 19.5H9.7a2 2 0 0 1-2-1.9L7 7m2.5 0V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

// --- Привязка событий ---

function bindEvents() {
  els.tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  els.btnStartRecord.addEventListener('click', () => startNightRecording());
  els.btnLastNight.addEventListener('click', () => {
    if (state.lastSessionId) openNightDetail(state.lastSessionId);
  });
  els.btnSettingsMicTest.addEventListener('click', () => toggleMicTest());

  els.btnNightDim.addEventListener('click', () => {
    state.extraDim = !state.extraDim;
    els.nightOverlay.classList.toggle('extra-dim', state.extraDim);
    els.btnNightDim.textContent = state.extraDim ? 'Чуть ярче' : 'Тусклее';
  });

  els.btnDetailBack.addEventListener('click', () => switchTab('nights'));
  els.btnDeleteNight.addEventListener('click', () => handleDeleteNight());
  els.btnExportPodcast.addEventListener('click', () => exportNightPodcast());

  els.sortButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.sort;
      if (!next || state.clipSort === next) return;
      state.clipSort = next;
      for (const b of els.sortButtons) {
        b.classList.toggle('active', b.dataset.sort === next);
      }
      renderNightDetail();
      if (state.playingClipId != null) {
        const clip = state.openClips.find((c) => c.id === state.playingClipId);
        updateClipCardPlayingUi(
          state.playingClipId,
          !els.player.paused,
          els.player.currentTime,
          els.player.duration || clip?.duration || 0
        );
      }
    });
  });

  // Пасхалка: тап по «Файлы Киры» в настройках или 5 быстрых тапов по часам.
  els.btnKiraEaster.addEventListener('click', () => openKiraModal());
  els.homeClock.addEventListener('click', () => {
    state.clockTapCount += 1;
    clearTimeout(state.clockTapTimer);
    if (state.clockTapCount >= 5) {
      state.clockTapCount = 0;
      openKiraModal();
      return;
    }
    state.clockTapTimer = setTimeout(() => { state.clockTapCount = 0; }, 2200);
  });

  els.btnToggleKiraMode.addEventListener('click', () => {
    state.settings = saveSettings({ kiraMode: !state.settings.kiraMode });
    applyKiraModeUi();
    showToast(state.settings.kiraMode ? 'Режим Файлы Киры включён' : 'Обычный режим');
  });
  els.btnKiraClose.addEventListener('click', () => closeKiraModal());
  els.kiraModal.addEventListener('click', (e) => {
    if (e.target === els.kiraModal) closeKiraModal();
  });

  els.btnImportFile.addEventListener('click', () => {
    if (!state.importing) els.importFileInput.click();
  });
  els.importFileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleImportFile(file);
  });

  document.querySelectorAll('.segmented').forEach((group) => {
    const key = group.dataset.setting;
    group.addEventListener('click', async (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      const raw = btn.dataset.value;
      const val = key === 'sensitivity' ? raw : Number(raw);
      state.settings = saveSettings({ [key]: val });
      applySettingsUi();
      if (key === 'retainDays' && val > 0) {
        const pruned = await runAutoPrune(state.openSessionId);
        if (pruned > 0) {
          showToast(`Удалено старых ночей: ${pruned}`);
          refreshStorageLine();
        }
      }
    });
  });

  els.player.addEventListener('timeupdate', () => {
    if (state.playingClipId == null) return;
    const clip = state.openClips.find((c) => c.id === state.playingClipId);
    const dur = Number.isFinite(els.player.duration) && els.player.duration > 0
      ? els.player.duration
      : (clip?.duration || 0);
    updateClipCardPlayingUi(state.playingClipId, !els.player.paused, els.player.currentTime, dur);
  });

  els.player.addEventListener('ended', () => {
    if (state.playingClipId == null) return;
    const id = state.playingClipId;
    updateClipCardPlayingUi(id, false, 0, 0);
  });

  els.btnConfirmCancel.addEventListener('click', () => closeConfirm(false));
  els.btnConfirmOk.addEventListener('click', () => closeConfirm(true));
  els.confirmModal.addEventListener('click', (e) => {
    if (e.target === els.confirmModal) closeConfirm(false);
  });

  window.addEventListener('resize', () => {
    if (state.openSession && els.views.detail.classList.contains('active')) {
      drawLoudnessChart(els.nightChart, state.openSession, state.openClips);
    }
  });

  setupHoldToStop();
}

async function init() {
  applySettingsUi();
  updateClocks();
  state.clockTimer = setInterval(updateClocks, 1000);

  if (isIosSafariNotStandalone()) {
    els.installTip.hidden = false;
  }

  bindEvents();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  }

  requestPersistentStorage();
  await recoverUnfinishedSessions();
  await runAutoPrune();
  await refreshStorageLine();

  if (new URLSearchParams(window.location.search).get('demo') === '1') {
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('demo');
      window.history.replaceState({}, '', url.toString());
    } catch {}
    switchTab('nights');
    try {
      const res = await fetch('./tests/test-night-demo.wav');
      if (res.ok) {
        const blob = await res.blob();
        const demoFile = new File([blob], 'Тестовая ночь.wav', {
          type: 'audio/wav',
          lastModified: Date.now(),
        });
        await handleImportFile(demoFile);
      }
    } catch {
      // Демо-файл есть только локально
    }
  }
}

init();
