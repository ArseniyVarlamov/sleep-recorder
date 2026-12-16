// Главный контроллер интерфейса «Сонный диктофон».

import { loudnessDots } from './dsp.js';
import {
  listSessions,
  getSession,
  putSession,
  listClips,
  getClipBlob,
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

// Минимальный тихий WAV (1 сэмпл), чтобы синхронно разблокировать <audio>
// в обработчике касания на iOS Safari до чтения Blob из IndexedDB.
const SILENT_WAV =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';

const SENSITIVITY_HINTS = {
  low: 'Подойдёт для шумной комнаты (вентилятор, улица). Ловит громкий храп и отчётливые фразы.',
  medium: 'Хороший баланс для обычной спальни. Ловит разговоры, храп и сопение.',
  high: 'Максимум чуткости для тихой комнаты. Ловит тихий шёпот, но может записать шорох одеяла.',
};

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

  checklistCard: $('checklist-card'),
  checklistRestore: $('checklist-restore'),
  btnDismissChecklist: $('btn-dismiss-checklist'),
  btnShowChecklist: $('btn-show-checklist'),
  btnStartRecord: $('btn-start-record'),
  btnQuickMicTest: $('btn-quick-mic-test'),
  homeMicPanel: $('home-mic-panel'),
  homeMicLabel: $('home-mic-label'),
  homeMicSec: $('home-mic-sec'),
  homeMicFill: $('home-mic-fill'),
  homeMicHint: $('home-mic-hint'),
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

  nightOverlay: $('night-overlay'),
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
  openSessionId: null,
  openSession: null,
  openClips: [],
  recording: false,
  recordingStartedAt: 0,
  clockTimer: null,
  extraDim: false,
  playingClipId: null,
  activeObjectUrl: null,
  audioUnlocked: false,
  playSeq: 0,
  toastTimer: null,
  confirmResolve: null,
  importing: false,
};

const recorder = new NightRecorder({
  onCalibrated: () => {
    els.nightStatus.textContent = 'Слушаю...';
    els.nightDot.classList.remove('recording');
  },
  onLevel: ({ db, floor, state: engState }) => {
    if (!state.recording) return;
    if (engState === 'calibrating') {
      const elapsed = (Date.now() - state.recordingStartedAt) / 1000;
      const left = Math.max(1, Math.ceil(15 - elapsed));
      els.nightStatus.textContent = `Калибрую тишину... ${left} с`;
      els.nightDot.classList.remove('recording');
    } else if (engState === 'event') {
      els.nightStatus.textContent = 'Записываю отрывок';
      els.nightDot.classList.add('recording');
    } else {
      els.nightStatus.textContent = 'Слушаю...';
      els.nightDot.classList.remove('recording');
    }
    const base = floor != null ? floor - 6 : -72;
    const pct = Math.max(4, Math.min(100, ((db - base) / 42) * 100));
    els.nightLevelBar.style.width = `${pct.toFixed(0)}%`;
  },
  onClipSaved: (count) => {
    els.nightStats.textContent = `Отрывков: ${count}`;
  },
  onWakeLock: (status) => {
    if (status === 'active') {
      els.nightWakelock.textContent = 'Экран не гаснет';
    } else if (status === 'unsupported') {
      els.nightWakelock.textContent = 'Проверь автоблокировку iPhone';
    } else if (status === 'failed') {
      els.nightWakelock.textContent = 'Автоблокировка может погасить экран';
    } else {
      els.nightWakelock.textContent = 'Экран может погаснуть';
    }
  },
  onInterruption: (entry) => {
    if (entry.kind === 'interrupted' || entry.kind === 'hidden' || entry.kind === 'suspended') {
      els.nightWarning.textContent = 'Была пауза. Оставь экран открытым, запись продолжится.';
      els.nightWarning.hidden = false;
    } else if (entry.kind === 'resumed' || entry.kind === 'visible') {
      els.nightWarning.hidden = true;
    }
  },
  onMicLost: () => {
    els.nightWarning.textContent = 'Микрофон отключился системой. Останови запись и запусти её снова.';
    els.nightWarning.hidden = false;
    els.nightStatus.textContent = 'Микрофон на паузе';
    els.nightDot.classList.remove('recording');
  },
  onError: (msg) => showToast(msg),
});

const micTester = new MicTester();
let activeMicTarget = null;

// --- Утилиты UI ---

function showToast(msg, ms = 3200) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    els.toast.hidden = true;
  }, ms);
}

function setThemeColor(hex) {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', hex);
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
    showToast('Запись не найдена.');
    switchTab('nights');
    return;
  }
  const clips = await listClips(sessionId);
  state.openSessionId = sessionId;
  state.openSession = session;
  state.openClips = clips;

  for (const [key, node] of Object.entries(els.views)) {
    node.classList.toggle('active', key === 'detail');
  }
  els.tabbar.hidden = false;
  els.mainContent.scrollTop = 0;

  renderNightDetail();
}

// --- Настройки и чеклист ---

function applyChecklistUi() {
  const dismissed = Boolean(state.settings.checklistDismissed);
  els.checklistCard.hidden = dismissed;
  els.checklistRestore.hidden = !dismissed;
}

function applySettingsUi() {
  document.querySelectorAll('.segmented').forEach((group) => {
    const key = group.dataset.setting;
    const current = String(state.settings[key]);
    group.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.value === current);
    });
  });
  els.sensitivityHint.textContent = SENSITIVITY_HINTS[state.settings.sensitivity] || '';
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
          text: 'Приложение закрылось ночью, пойманные отрывки сохранились',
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
    const { bytes, clips, nights } = summarizeStorage(sessions);
    els.settingsStorageLine.textContent = nights
      ? `Занято примерно ${formatBytes(bytes)}: ${nights} ${pluralRu(nights, 'ночь', 'ночи', 'ночей')}, ${clips} ${pluralRu(clips, 'отрывок', 'отрывка', 'отрывков')}.`
      : 'Память свободна, записей пока нет.';
    if (nights > 0) {
      els.tabNightsBadge.textContent = nights > 99 ? '99+' : String(nights);
      els.tabNightsBadge.hidden = false;
    } else {
      els.tabNightsBadge.hidden = true;
    }
  } catch {
    // ignore
  }
}

// --- Проверка микрофона (5 сек) ---

function stopMicTest() {
  micTester.stop();
  if (activeMicTarget === 'home') {
    els.homeMicPanel.hidden = true;
    els.btnQuickMicTest.textContent = 'Проверить микрофон (5 сек)';
  } else if (activeMicTarget === 'settings') {
    els.settingsMicPanel.hidden = true;
    els.btnSettingsMicTest.textContent = 'Проверить сейчас';
  }
  activeMicTarget = null;
}

async function toggleMicTest(target) {
  if (micTester.running && activeMicTarget === target) {
    stopMicTest();
    return;
  }
  stopMicTest();
  activeMicTarget = target;

  const isHome = target === 'home';
  const btn = isHome ? els.btnQuickMicTest : els.btnSettingsMicTest;
  const panel = isHome ? els.homeMicPanel : els.settingsMicPanel;
  const label = isHome ? els.homeMicLabel : els.settingsMicLabel;
  const secEl = isHome ? els.homeMicSec : els.settingsMicSec;
  const fillEl = isHome ? els.homeMicFill : els.settingsMicFill;
  const hintEl = isHome ? els.homeMicHint : els.settingsMicHint;

  panel.hidden = false;
  fillEl.style.width = '0%';
  label.textContent = 'Включаю микрофон...';
  secEl.textContent = '5 с';
  btn.textContent = 'Остановить проверку';

  let maxDb = -100;

  try {
    await micTester.start({
      durationSec: 5,
      onLevel: ({ db, remaining }) => {
        if (db > maxDb) maxDb = db;
        const pct = Math.max(3, Math.min(100, ((db + 75) / 60) * 100));
        fillEl.style.width = `${pct.toFixed(0)}%`;
        secEl.textContent = `${Math.ceil(remaining)} с`;
        label.textContent = db > -42 ? 'Отлично слышно' : 'Слушаю... скажи что-нибудь';
      },
      onDone: () => {
        activeMicTarget = null;
        btn.textContent = isHome ? 'Проверить микрофон (5 сек)' : 'Проверить сейчас';
        secEl.textContent = 'Готово';
        label.textContent = maxDb > -52 ? 'Микрофон работает хорошо' : 'Звук очень тихий';
        hintEl.textContent =
          maxDb > -52
            ? 'Можно спокойно запускать запись на ночь.'
            : 'Проверь, не закрыт ли микрофон чехлом или подушкой.';
      },
    });
  } catch (err) {
    stopMicTest();
    showToast(explainMicError(err), 4200);
  }
}

// --- Ночная запись и OLED-экран ---

function updateNightClock() {
  els.nightClock.textContent = formatTime(Date.now());
}

async function startNightRecording() {
  if (state.recording) return;
  stopPlayback();
  stopMicTest();

  els.btnStartRecord.disabled = true;
  try {
    state.recordingStartedAt = Date.now();
    // ВАЖНО: recorder.start вызывается синхронно в обработчике click.
    await recorder.start(state.settings);

    state.recording = true;
    state.extraDim = false;
    els.nightOverlay.classList.remove('extra-dim');
    els.btnNightDim.textContent = 'Тусклее';
    els.nightStatus.textContent = 'Калибрую тишину... 15 с';
    els.nightDot.classList.remove('recording');
    els.nightLevelBar.style.width = '4%';
    els.nightStats.textContent = 'Отрывков: 0';
    els.nightWarning.hidden = true;
    els.holdStopFill.style.width = '0%';
    els.holdStopLabel.textContent = 'Удерживай, чтобы остановить';

    updateNightClock();
    clearInterval(state.clockTimer);
    state.clockTimer = setInterval(updateNightClock, 1000);

    els.nightOverlay.hidden = false;
    setThemeColor('#000000');
  } catch (err) {
    showToast(explainMicError(err), 4500);
  } finally {
    els.btnStartRecord.disabled = false;
  }
}

async function stopNightRecording() {
  if (!state.recording) return;
  state.recording = false;
  clearInterval(state.clockTimer);
  state.clockTimer = null;

  els.holdStopLabel.textContent = 'Сохраняю...';
  const finished = await recorder.stop();

  els.nightOverlay.hidden = true;
  setThemeColor('#0b0d14');
  await refreshStorageLine();

  if (finished) {
    await openNightDetail(finished.id);
    if (finished.clipCount > 0) {
      showToast(
        `Сохранено ${finished.clipCount} ${pluralRu(finished.clipCount, 'отрывок', 'отрывка', 'отрывков')}`
      );
    } else {
      showToast('Ночь сохранена. Звуков громче фона не было.');
    }
  }
}

// Долгое нажатие (~1.5 сек) на кнопку остановки, чтобы не нажать во сне.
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
    els.holdStopLabel.textContent = 'Держи ещё чуть-чуть...';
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

// --- Список ночей (утренний экран) ---

async function renderNightsList() {
  const sessions = await listSessions();
  const { bytes, clips, nights } = summarizeStorage(sessions);

  if (nights === 0) {
    els.storageSummary.textContent = 'Пока нет записей';
    els.nightsList.replaceChildren();
    els.nightsEmpty.hidden = false;
    els.tabNightsBadge.hidden = true;
    return;
  }

  els.nightsEmpty.hidden = true;
  els.storageSummary.textContent =
    `${nights} ${pluralRu(nights, 'ночь', 'ночи', 'ночей')}, ` +
    `${clips} ${pluralRu(clips, 'отрывок', 'отрывка', 'отрывков')} (${formatBytes(bytes)})`;
  els.tabNightsBadge.textContent = nights > 99 ? '99+' : String(nights);
  els.tabNightsBadge.hidden = false;

  const frag = document.createDocumentFragment();
  for (const s of sessions) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'night-card';
    card.addEventListener('click', () => openNightDetail(s.id));

    const main = document.createElement('div');
    main.className = 'night-card-main';

    const top = document.createElement('div');
    top.className = 'night-card-top';

    const dateSpan = document.createElement('span');
    dateSpan.className = 'night-card-date';
    dateSpan.textContent = s.source === 'import' && s.fileName
      ? s.fileName
      : formatNightDate(s.startedAt);
    top.appendChild(dateSpan);

    const timeSpan = document.createElement('span');
    timeSpan.className = 'night-card-time';
    const endT = s.endedAt || s.startedAt;
    timeSpan.textContent = `${formatTime(s.startedAt)}-${formatTime(endT)}`;
    top.appendChild(timeSpan);

    const meta = document.createElement('div');
    meta.className = 'night-card-meta';

    const durSec = Math.max(0, (endT - s.startedAt) / 1000);
    const durSpan = document.createElement('span');
    durSpan.textContent = formatDuration(durSec);
    meta.appendChild(durSpan);

    if (s.source === 'import') {
      const impBadge = document.createElement('span');
      impBadge.className = 'badge badge-import';
      impBadge.textContent = 'Из файла';
      meta.appendChild(impBadge);
    }

    const intCount = Array.isArray(s.interruptions) ? s.interruptions.length : 0;
    if (intCount > 0) {
      const warnBadge = document.createElement('span');
      warnBadge.className = 'badge badge-warn';
      warnBadge.textContent = intCount === 1 ? 'Была пауза' : `Пауз: ${intCount}`;
      meta.appendChild(warnBadge);
    }

    main.appendChild(top);
    main.appendChild(meta);

    const right = document.createElement('div');
    right.className = 'night-card-right';

    const countPill = document.createElement('span');
    const cCount = s.clipCount || 0;
    countPill.className = `clip-count-pill${cCount === 0 ? ' zero' : ''}`;
    countPill.textContent = String(cCount);
    countPill.title = `${cCount} ${pluralRu(cCount, 'отрывок', 'отрывка', 'отрывков')}`;
    right.appendChild(countPill);

    const chev = document.createElement('span');
    chev.className = 'chevron';
    chev.setAttribute('aria-hidden', 'true');
    chev.innerHTML =
      '<svg viewBox="0 0 20 20" width="18" height="18" fill="none"><path d="M8 5l5 5-5 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    right.appendChild(chev);

    card.appendChild(main);
    card.appendChild(right);
    frag.appendChild(card);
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

  els.detailDate.textContent =
    s.source === 'import' && s.fileName ? s.fileName : formatNightDate(s.startedAt);
  els.detailMeta.textContent =
    `${formatTime(s.startedAt)}-${formatTime(endT)} · ${formatDuration(durSec)} · ${formatBytes(s.totalBytes || 0)}`;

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

  // Рисуем график на следующем кадре, чтобы canvas уже получил актуальные размеры.
  requestAnimationFrame(() => drawLoudnessChart(els.nightChart, s, clips));

  els.detailClipsTitle.textContent =
    clips.length > 0
      ? `Отрывки (${clips.length})`
      : 'Отрывки';

  if (clips.length === 0) {
    els.clipsList.replaceChildren();
    els.clipsEmpty.hidden = false;
    return;
  }

  els.clipsEmpty.hidden = true;
  const frag = document.createDocumentFragment();

  for (const clip of clips) {
    const card = document.createElement('div');
    card.className = 'clip-card';
    card.dataset.clipId = String(clip.id);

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

    const timeRow = document.createElement('div');
    timeRow.className = 'clip-time-row';

    const timeEl = document.createElement('span');
    timeEl.className = 'clip-time';
    timeEl.textContent = formatTimeWithSec(clip.startedAt);

    const durEl = document.createElement('span');
    durEl.className = 'clip-dur';
    durEl.textContent = formatClipDuration(clip.duration);

    timeRow.appendChild(timeEl);
    timeRow.appendChild(durEl);

    const dotsWrap = document.createElement('div');
    dotsWrap.className = 'loud-dots';
    const dotsCount = loudnessDots(
      clip.peakDb ?? -40,
      clip.floorDb ?? s.floorDb ?? -65
    );
    dotsWrap.setAttribute('aria-label', `Громкость ${dotsCount} из 5`);
    for (let i = 1; i <= 5; i++) {
      const dot = document.createElement('span');
      dot.className = `loud-dot${i <= dotsCount ? ' on' : ''}`;
      dotsWrap.appendChild(dot);
    }

    info.appendChild(timeRow);
    info.appendChild(dotsWrap);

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

    const progWrap = document.createElement('div');
    progWrap.className = 'clip-progress-wrap';
    progWrap.hidden = true;

    const progBar = document.createElement('div');
    progBar.className = 'clip-progress-bar';
    const progFill = document.createElement('div');
    progFill.className = 'clip-progress-fill';
    progBar.appendChild(progFill);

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

    card.appendChild(row);
    card.appendChild(progWrap);
    frag.appendChild(card);
  }

  els.clipsList.replaceChildren(frag);
}

function getClipCard(clipId) {
  return els.clipsList.querySelector(`.clip-card[data-clip-id="${clipId}"]`);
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

  // Если нажали на уже загруженный клип — пауза/продолжение синхронно в жесте!
  if (state.playingClipId === clip.id && state.activeObjectUrl) {
    if (!player.paused) {
      player.pause();
      updateClipCardPlayingUi(clip.id, false, player.currentTime, player.duration || clip.duration);
    } else {
      try {
        await player.play();
        updateClipCardPlayingUi(clip.id, true, player.currentTime, player.duration || clip.duration);
      } catch {
        showToast('Не удалось воспроизвести звук.');
      }
    }
    return;
  }

  // Переключаемся на новый клип.
  const prevId = state.playingClipId;
  state.playingClipId = null;
  if (prevId != null) updateClipCardPlayingUi(prevId, false, 0, 0);

  const reqSeq = ++state.playSeq;

  // Разблокируем <audio> синхронно в момент касания на iOS Safari до await IndexedDB.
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
  if (reqSeq !== state.playSeq) return; // пользователь успел нажать другой клип
  if (!blob) {
    showToast('Аудиоданные этого отрывка не найдены.');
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
    showToast('Нажми ещё раз, чтобы включить звук.');
  }
}

async function shareClip(clip) {
  try {
    const blob = await getClipBlob(clip.id);
    if (!blob) {
      showToast('Не удалось прочитать файл.');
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
        // иначе падаем в скачивание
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
    showToast('Не удалось сохранить файл.');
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
    showToast('Не удалось удалить отрывок.');
  }
}

async function handleDeleteNight() {
  if (!state.openSessionId) return;
  const ok = await showConfirm({
    title: 'Удалить эту ночь?',
    body: 'Все отрывки и график за эту ночь удалятся с телефона без возможности вернуть.',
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
    showToast('Не удалось удалить ночь.');
  }
}

// --- Разбор готового файла ---

async function handleImportFile(file) {
  if (!file || state.importing) return;
  state.importing = true;
  els.btnImportFile.disabled = true;
  els.importProgress.hidden = false;
  els.importProgressFill.style.width = '4%';
  els.importProgressText.textContent = 'Читаю файл...';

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
        ? `Найдено ${session.clipCount} ${pluralRu(session.clipCount, 'отрывок', 'отрывка', 'отрывков')}`
        : 'Файл разобран, громких звуков не нашлось.'
    );
  } catch (err) {
    showToast(err?.message || 'Не удалось разобрать файл.', 4800);
  } finally {
    state.importing = false;
    els.btnImportFile.disabled = false;
    els.importProgress.hidden = true;
    els.importFileInput.value = '';
  }
}

// --- Иконки SVG ---

function iconPlay() {
  return '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5-11-6.5Z"/></svg>';
}

function iconPause() {
  return '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><rect x="6.5" y="5.5" width="4" height="13" rx="1.2"/><rect x="13.5" y="5.5" width="4" height="13" rx="1.2"/></svg>';
}

function iconShare() {
  return '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true"><path d="M12 3v12m0-12L8 7m4-4 4 4M5 14v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

function iconTrash() {
  return '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true"><path d="M5 7h14m-2 0-.7 10.6A2 2 0 0 1 14.3 19.5H9.7a2 2 0 0 1-2-1.9L7 7m2.5 0V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}

// --- Привязка событий ---

function bindEvents() {
  els.tabButtons.forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  els.btnDismissChecklist.addEventListener('click', () => {
    state.settings = saveSettings({ checklistDismissed: true });
    applyChecklistUi();
  });

  els.btnShowChecklist.addEventListener('click', () => {
    state.settings = saveSettings({ checklistDismissed: false });
    applyChecklistUi();
  });

  els.btnStartRecord.addEventListener('click', () => startNightRecording());
  els.btnQuickMicTest.addEventListener('click', () => toggleMicTest('home'));
  els.btnSettingsMicTest.addEventListener('click', () => toggleMicTest('settings'));

  els.btnNightDim.addEventListener('click', () => {
    state.extraDim = !state.extraDim;
    els.nightOverlay.classList.toggle('extra-dim', state.extraDim);
    els.btnNightDim.textContent = state.extraDim ? 'Чуть ярче' : 'Тусклее';
  });

  els.btnDetailBack.addEventListener('click', () => switchTab('nights'));
  els.btnDeleteNight.addEventListener('click', () => handleDeleteNight());

  els.btnImportFile.addEventListener('click', () => {
    if (!state.importing) els.importFileInput.click();
  });
  els.importFileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleImportFile(file);
  });

  // Сегментные контролы настроек.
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

  // События аудиоплеера.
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

  // Модалка подтверждения.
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
  applyChecklistUi();
  applySettingsUi();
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

  // Локальный демо-режим по параметру ?demo=1 (работает, если рядом лежит tests/test-night-demo.wav).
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
      // Демо-файл отсутствует в продакшене — просто игнорируем
    }
  }
}

init();
