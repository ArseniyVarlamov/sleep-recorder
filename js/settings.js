// Настройки приложения, правила автоудаления и форматирование для интерфейса.
// Модуль без привязки к DOM, поэтому его можно напрямую гонять в Node-тестах.

const STORAGE_KEY = 'sleep-recorder-settings-v1';

export const DEFAULT_SETTINGS = Object.freeze({
  sensitivity: 'medium', // 'low' | 'medium' | 'high'
  maxClipSec: 60,        // 30 | 60 | 120
  retainDays: 14,        // 0 (выкл) | 7 | 14 | 30
  checklistDismissed: false,
  kiraMode: false,
});

const VALID_SENSITIVITY = new Set(['low', 'medium', 'high']);
const VALID_MAX_CLIP = new Set([30, 60, 120]);
const VALID_RETAIN_DAYS = new Set([0, 7, 14, 30]);

export function sanitizeSettings(raw) {
  const s = { ...DEFAULT_SETTINGS };
  if (!raw || typeof raw !== 'object') return s;
  if (VALID_SENSITIVITY.has(raw.sensitivity)) s.sensitivity = raw.sensitivity;
  if (VALID_MAX_CLIP.has(Number(raw.maxClipSec))) s.maxClipSec = Number(raw.maxClipSec);
  if (VALID_RETAIN_DAYS.has(Number(raw.retainDays))) s.retainDays = Number(raw.retainDays);
  if (typeof raw.checklistDismissed === 'boolean') s.checklistDismissed = raw.checklistDismissed;
  if (typeof raw.kiraMode === 'boolean') s.kiraMode = raw.kiraMode;
  return s;
}

export function loadSettings() {
  try {
    if (typeof localStorage === 'undefined') return { ...DEFAULT_SETTINGS };
    const text = localStorage.getItem(STORAGE_KEY);
    if (!text) return { ...DEFAULT_SETTINGS };
    return sanitizeSettings(JSON.parse(text));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(patch) {
  const next = sanitizeSettings({ ...loadSettings(), ...patch });
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // Private browsing or quota full
  }
  return next;
}

// Чистая логика отбора устаревших ночей для автоудаления.
export function selectExpiredSessions(sessions, retainDays, nowMs = Date.now(), excludeId = null) {
  const days = Number(retainDays);
  if (!Number.isFinite(days) || days <= 0) return [];
  const cutoff = nowMs - days * 24 * 60 * 60 * 1000;
  return (sessions || []).filter((s) => {
    if (!s || s.id == null) return false;
    if (excludeId != null && s.id === excludeId) return false;
    if (s.active) return false;
    const stamp = typeof s.endedAt === 'number' && s.endedAt > 0 ? s.endedAt : s.startedAt;
    return typeof stamp === 'number' && stamp < cutoff;
  });
}

export function summarizeStorage(sessions) {
  let bytes = 0;
  let clips = 0;
  let nights = 0;
  for (const s of sessions || []) {
    if (!s) continue;
    nights++;
    bytes += Math.max(0, Number(s.totalBytes) || 0);
    clips += Math.max(0, Number(s.clipCount) || 0);
  }
  return { bytes, clips, nights };
}

export function pluralRu(n, one, few, many) {
  const abs = Math.abs(Math.trunc(n)) % 100;
  const last = abs % 10;
  if (abs >= 11 && abs <= 19) return many;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}

export function pad2(n) {
  return String(Math.trunc(n)).padStart(2, '0');
}

export function formatTime(ms) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatTimeWithSec(ms) {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

const MONTHS_SHORT = [
  'янв', 'фев', 'мар', 'апр', 'май', 'июн',
  'июл', 'авг', 'сен', 'окт', 'ноя', 'дек',
];

export function formatNightDate(ms, nowMs = Date.now()) {
  const d = new Date(ms);
  const now = new Date(nowMs);
  const startOfDay = (dt) => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);
  if (diffDays === 0) return 'Сегодня';
  if (diffDays === 1) return 'Вчера';
  const base = `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}`;
  if (d.getFullYear() !== now.getFullYear()) return `${base} ${d.getFullYear()}`;
  return base;
}

export function formatDuration(sec) {
  const s = Math.max(0, Math.round(sec || 0));
  if (s < 60) return `${s} сек`;
  const totalMin = Math.floor(s / 60);
  if (totalMin < 60) return `${totalMin} мин`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? `${h} ч` : `${h} ч ${m} мин`;
}

export function formatClipDuration(sec) {
  const s = Math.max(1, Math.round(sec || 0));
  if (s < 60) return `${s} сек`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m} мин ${pad2(rem)} сек`;
}

export function formatBytes(bytes) {
  const b = Math.max(0, Number(bytes) || 0);
  if (b < 1024) return '0 КБ';
  if (b < 1024 * 1024) return `${Math.round(b / 1024)} КБ`;
  if (b < 100 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} МБ`;
  return `${Math.round(b / (1024 * 1024))} МБ`;
}

export function clipFilename(startedAt) {
  const d = new Date(startedAt || Date.now());
  return (
    `son-${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` +
    `-${pad2(d.getHours())}-${pad2(d.getMinutes())}-${pad2(d.getSeconds())}.wav`
  );
}
