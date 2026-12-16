// Безопасный разбор готового аудиофайла (например, из Диктофона iPhone):
// прогоняет файл через тот же детектор тишины и сохраняет отрывки как отдельную запись.

import {
  TARGET_RATE,
  SENSITIVITY_DB,
  Resampler,
  ClipEngine,
  normalize,
  encodeWav,
} from './dsp.js';
import { addClip, putSession } from './db.js';

export const MAX_IMPORT_BYTES = 35 * 1024 * 1024; // 35 МБ: защищает память Safari на iPhone

function yieldToUi() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export async function importAudioFile(file, settings, onProgress = () => {}) {
  if (!file) throw new Error('Файл не выбран.');
  if (file.size > MAX_IMPORT_BYTES) {
    throw new Error(
      'Файл слишком большой (больше 35 МБ). На iPhone браузер может закрыться от нехватки памяти. Для длинной ночи лучше использовать обычную ночную запись.'
    );
  }

  onProgress({ stage: 'read', pct: 5, text: 'Читаю файл...' });
  const arrayBuf = await file.arrayBuffer();

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) throw new Error('Браузер не умеет декодировать аудио.');

  onProgress({ stage: 'decode', pct: 18, text: 'Декодирую звук...' });
  const ctx = new AudioCtx();
  let audioBuf;
  try {
    audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0));
  } catch {
    throw new Error('Не удалось прочитать этот файл. Подойдут m4a, mp3 или wav из Диктофона.');
  } finally {
    try { await ctx.close(); } catch {}
  }

  const sr = audioBuf.sampleRate;
  const totalSamples = audioBuf.length;
  const durationSec = audioBuf.duration;
  if (!totalSamples || durationSec < 5) {
    throw new Error('Запись слишком короткая (меньше 5 секунд).');
  }

  // Сводим в моно без создания лишнего массива, если дорожка уже моно.
  const ch0 = audioBuf.getChannelData(0);
  const ch1 = audioBuf.numberOfChannels > 1 ? audioBuf.getChannelData(1) : null;

  const baseTime = file.lastModified && file.lastModified > 0
    ? Math.max(0, file.lastModified - durationSec * 1000)
    : Date.now() - durationSec * 1000;

  const sensitivity = settings.sensitivity || 'medium';
  const maxClipSec = settings.maxClipSec || 60;
  const sensitivityDb = SENSITIVITY_DB[sensitivity] ?? SENSITIVITY_DB.medium;

  const session = {
    id: `imp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    startedAt: Math.round(baseTime),
    endedAt: Math.round(baseTime + durationSec * 1000),
    active: false,
    clipCount: 0,
    totalBytes: 0,
    floorDb: null,
    levels: [],
    interruptions: [],
    sensitivity,
    maxClipSec,
    sampleRate: sr,
    source: 'import',
    fileName: file.name || 'Аудиофайл',
  };

  await putSession(session);

  const pendingClips = [];
  const calibSec = Math.min(12, Math.max(3, Math.floor(durationSec * 0.15)));
  const resampler = new Resampler(sr, TARGET_RATE);
  const engine = new ClipEngine({
    sampleRate: TARGET_RATE,
    calibrationSec: calibSec,
    sensitivityDb,
    preRollSec: 3,
    quietEndSec: 4,
    maxClipSec,
    levelWindowSec: durationSec < 120 ? 10 : 30,
    onCalibrated: (floorDb) => {
      session.floorDb = Math.round(floorDb * 10) / 10;
    },
    onWindow: (win) => {
      session.levels.push({
        t: Math.round(win.t),
        avgDb: Math.round(win.avgDb * 10) / 10,
        maxDb: Math.round(win.maxDb * 10) / 10,
      });
    },
    onClip: (clip) => {
      pendingClips.push(clip);
    },
  });

  // Обрабатываем блоками по ~1 секунде, чтобы не подвешивать интерфейс и не дублировать всю запись в памяти.
  const chunkLen = Math.max(4096, Math.round(sr));
  const monoChunk = ch1 ? new Float32Array(chunkLen) : null;
  let lastYield = performance.now();

  for (let off = 0; off < totalSamples; off += chunkLen) {
    const end = Math.min(totalSamples, off + chunkLen);
    const len = end - off;
    let slice;
    if (ch1) {
      const target = len === chunkLen ? monoChunk : monoChunk.subarray(0, len);
      for (let i = 0; i < len; i++) {
        target[i] = 0.5 * (ch0[off + i] + ch1[off + i]);
      }
      slice = target;
    } else {
      slice = ch0.subarray(off, end);
    }

    const down = resampler.process(slice);
    const blockEndWall = baseTime + (end / sr) * 1000;
    if (down.length > 0) engine.push(down, blockEndWall);

    // Сохраняем найденные клипы сразу, чтобы не копить WAV в RAM.
    while (pendingClips.length > 0) {
      const clip = pendingClips.shift();
      await saveImportedClip(session, clip);
    }

    if (performance.now() - lastYield > 40) {
      const pct = 20 + Math.round((end / totalSamples) * 75);
      onProgress({
        stage: 'scan',
        pct,
        text: `Ищу звуки... ${pct}% (найдено ${session.clipCount})`,
      });
      await yieldToUi();
      lastYield = performance.now();
    }
  }

  engine.flush('stop');
  while (pendingClips.length > 0) {
    const clip = pendingClips.shift();
    await saveImportedClip(session, clip);
  }

  await putSession(session);
  onProgress({ stage: 'done', pct: 100, text: 'Готово' });
  return session;
}

async function saveImportedClip(session, clip) {
  normalize(clip.samples);
  const wav = encodeWav(clip.samples, clip.sampleRate);
  const bytes = wav.byteLength;
  const meta = {
    sessionId: session.id,
    startedAt: Math.round(clip.startWall),
    duration: Math.round(clip.duration * 10) / 10,
    peakDb: Math.round(clip.peakDb * 10) / 10,
    loudDb: Math.round(clip.loudDb * 10) / 10,
    floorDb: Math.round(clip.floorDb * 10) / 10,
    reason: clip.reason,
    bytes,
  };
  session.clipCount++;
  session.totalBytes += bytes;
  await addClip(meta, wav, session);
}
