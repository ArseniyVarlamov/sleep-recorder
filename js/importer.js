// Разбор готового аудиофайла (например, 8-часовой записи из Диктофона iPhone):
// - M4A/MP4 (Диктофон iPhone) разбирается потоково кусками по 45 сек через Blob.slice(),
//   поэтому даже 8-10 часов аудио (200+ МБ) обрабатываются прямо на телефоне за ~20 МБ RAM.
// - Прочие форматы (wav/mp3/ogg) декодируются целиком (с лимитом 40 МБ для защиты памяти Safari).

import {
  TARGET_RATE,
  SENSITIVITY_DB,
  MIN_TRIGGER_DB,
  Resampler,
  ClipEngine,
  normalize,
  encodeWav,
} from './dsp.js';
import { addClip, putSession, deleteSession } from './db.js';
import { openM4aTrack, readSampleSlice, buildMiniM4a } from './m4a-slicer.js';

export const MAX_GENERIC_IMPORT_BYTES = 40 * 1024 * 1024;
const M4A_CHUNK_SEC = 45;

function yieldToUi() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function mixToMonoSlice(audioBuf, start, end) {
  const ch0 = audioBuf.getChannelData(0);
  const len = Math.max(0, end - start);
  if (audioBuf.numberOfChannels <= 1) {
    return ch0.subarray(start, end);
  }
  const ch1 = audioBuf.getChannelData(1);
  const out = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = 0.5 * (ch0[start + i] + ch1[start + i]);
  }
  return out;
}

async function saveImportedClip(session, clip) {
  const samples = clip.samples.slice();
  normalize(samples);
  const wav = encodeWav(samples, TARGET_RATE);
  session.clipCount = (session.clipCount || 0) + 1;
  session.totalBytes = (session.totalBytes || 0) + wav.byteLength;

  const meta = {
    sessionId: session.id,
    startedAt: Math.round(clip.startWall),
    duration: Math.round(clip.duration * 10) / 10,
    peakDb: Math.round(clip.peakDb * 10) / 10,
    loudDb: Math.round(clip.loudDb * 10) / 10,
    floorDb: Math.round(clip.floorDb * 10) / 10,
    bytes: wav.byteLength,
    reason: clip.reason || 'quiet',
  };

  await addClip(meta, wav, {
    ...session,
    levels: session.levels.slice(),
    interruptions: [],
  });
}

async function importM4aStreaming(file, track, settings, onProgress) {
  const durationSec = track.durationSec;
  if (!durationSec || durationSec < 5) {
    throw new Error('Запись слишком короткая (меньше 5 секунд)');
  }

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) throw new Error('Браузер не умеет декодировать аудио');

  const baseTime = file.lastModified && file.lastModified > 0
    ? Math.max(0, file.lastModified - durationSec * 1000)
    : Date.now() - durationSec * 1000;

  const sensitivity = settings.sensitivity || 'medium';
  const maxClipSec = settings.maxClipSec || 60;
  const sensitivityDb = SENSITIVITY_DB[sensitivity] ?? SENSITIVITY_DB.medium;
  const minTriggerDb = MIN_TRIGGER_DB[sensitivity] ?? MIN_TRIGGER_DB.medium;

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
    sampleRate: track.timescale,
    source: 'import',
    fileName: file.name || 'Запись из Диктофона',
  };

  await putSession(session);

  const pendingClips = [];
  const calibSec = Math.min(12, Math.max(3, Math.floor(durationSec * 0.15)));
  const engine = new ClipEngine({
    sampleRate: TARGET_RATE,
    calibrationSec: calibSec,
    sensitivityDb,
    minTriggerDb,
    preRollSec: 2,
    quietEndSec: 2.5,
    attackFrames: 4,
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

  const ctx = new AudioCtx();
  let resampler = null;
  const targetChunkTicks = M4A_CHUNK_SEC * track.timescale;

  try {
    let segStart = 0;
    let ticksElapsed = 0;

    while (segStart < track.sampleCount) {
      let segEnd = segStart;
      let segTicks = 0;
      while (segEnd < track.sampleCount && segTicks < targetChunkTicks) {
        segTicks += track.sampleDeltas[segEnd];
        segEnd++;
      }

      // Берём 2 сэмпла перекрытия до начала сегмента, чтобы на стыках AAC не было щелчков.
      const overlap = Math.min(2, segStart);
      let overlapTicks = 0;
      for (let i = segStart - overlap; i < segStart; i++) {
        overlapTicks += track.sampleDeltas[i];
      }

      const sliceStartIdx = segStart - overlap;
      const sliceCount = segEnd - sliceStartIdx;
      const payload = await readSampleSlice(file, track, sliceStartIdx, sliceCount);
      const { buffer: miniBuf } = buildMiniM4a(track, sliceStartIdx, sliceCount, payload);

      let audioBuf;
      try {
        audioBuf = await ctx.decodeAudioData(miniBuf);
      } catch {
        throw new Error('Не удалось декодировать этот m4a файл');
      }

      const sr = audioBuf.sampleRate;
      if (!resampler || resampler.inRate !== sr) {
        resampler = new Resampler(sr, TARGET_RATE);
        session.sampleRate = sr;
      }

      const skipSamples = Math.min(
        audioBuf.length,
        Math.round((overlapTicks / track.timescale) * sr)
      );
      const coreSamples = Math.round((segTicks / track.timescale) * sr);
      const endSample = Math.min(audioBuf.length, skipSamples + coreSamples);

      // Прогоняем блоками по ~1 секунде, чтобы клипы и таймстемпы совпадали точно.
      const step = Math.max(4096, Math.round(sr));
      for (let off = skipSamples; off < endSample; off += step) {
        const stop = Math.min(endSample, off + step);
        const mono = mixToMonoSlice(audioBuf, off, stop);
        const down = resampler.process(mono);
        const secIntoSeg = (stop - skipSamples) / sr;
        const blockEndWall = baseTime + (ticksElapsed / track.timescale + secIntoSeg) * 1000;
        if (down.length > 0) engine.push(down, blockEndWall);

        while (pendingClips.length > 0) {
          await saveImportedClip(session, pendingClips.shift());
        }
      }

      ticksElapsed += segTicks;
      segStart = segEnd;

      const pct = Math.min(98, Math.max(5, Math.round((segStart / track.sampleCount) * 96)));
      onProgress({
        stage: 'scan',
        pct,
        text: `Ищу звуки... ${pct}% (найдено ${session.clipCount})`,
      });
      await yieldToUi();
    }
  } catch (err) {
    try { await deleteSession(session.id); } catch {}
    throw err;
  } finally {
    try { await ctx.close(); } catch {}
  }

  engine.flush('stop');
  while (pendingClips.length > 0) {
    await saveImportedClip(session, pendingClips.shift());
  }

  await putSession(session);
  onProgress({ stage: 'done', pct: 100, text: 'Готово' });
  return session;
}

export async function importAudioFile(file, settings, onProgress = () => {}) {
  if (!file) throw new Error('Файл не выбран');

  onProgress({ stage: 'read', pct: 3, text: 'Читаю заголовок файла...' });

  // 1. Сначала пробуем потоковый M4A/MP4 (формат встроенного Диктофона iPhone — без лимита по размеру).
  const m4aTrack = await openM4aTrack(file);
  if (m4aTrack) {
    return await importM4aStreaming(file, m4aTrack, settings, onProgress);
  }

  // 2. Прочие форматы (wav, mp3, ogg) — целиком в память с защитным лимитом.
  if (file.size > MAX_GENERIC_IMPORT_BYTES) {
    throw new Error(
      'Слишком большой файл в этом формате (больше 40 МБ). Записи m4a из встроенного Диктофона iPhone поддерживаются любой длины'
    );
  }

  onProgress({ stage: 'read', pct: 8, text: 'Читаю файл...' });
  const arrayBuf = await file.arrayBuffer();

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) throw new Error('Браузер не умеет декодировать аудио');

  onProgress({ stage: 'decode', pct: 18, text: 'Декодирую звук...' });
  const ctx = new AudioCtx();
  let audioBuf;
  try {
    audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0));
  } catch {
    throw new Error('Не удалось прочитать файл. Подойдут m4a, mp3 или wav из Диктофона');
  } finally {
    try { await ctx.close(); } catch {}
  }

  const sr = audioBuf.sampleRate;
  const totalSamples = audioBuf.length;
  const durationSec = audioBuf.duration;
  if (!totalSamples || durationSec < 5) {
    throw new Error('Запись слишком короткая (меньше 5 секунд)');
  }

  const baseTime = file.lastModified && file.lastModified > 0
    ? Math.max(0, file.lastModified - durationSec * 1000)
    : Date.now() - durationSec * 1000;

  const sensitivity = settings.sensitivity || 'medium';
  const maxClipSec = settings.maxClipSec || 60;
  const sensitivityDb = SENSITIVITY_DB[sensitivity] ?? SENSITIVITY_DB.medium;
  const minTriggerDb = MIN_TRIGGER_DB[sensitivity] ?? MIN_TRIGGER_DB.medium;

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
    minTriggerDb,
    preRollSec: 2,
    quietEndSec: 2.5,
    attackFrames: 4,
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

  const chunkLen = Math.max(4096, Math.round(sr));
  let lastYield = performance.now();

  try {
    for (let off = 0; off < totalSamples; off += chunkLen) {
      const end = Math.min(totalSamples, off + chunkLen);
      const mono = mixToMonoSlice(audioBuf, off, end);
      const down = resampler.process(mono);
      const blockEndWall = baseTime + (end / sr) * 1000;
      if (down.length > 0) engine.push(down, blockEndWall);

      while (pendingClips.length > 0) {
        await saveImportedClip(session, pendingClips.shift());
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
      await saveImportedClip(session, pendingClips.shift());
    }

    await putSession(session);
  } catch (err) {
    try { await deleteSession(session.id); } catch {}
    throw err;
  }
  onProgress({ stage: 'done', pct: 100, text: 'Готово' });
  return session;
}
