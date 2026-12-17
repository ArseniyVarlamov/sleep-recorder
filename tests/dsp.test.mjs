import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TARGET_RATE,
  RingBuffer,
  Resampler,
  ClipEngine,
  encodeWav,
  decodeWavInfo,
  concatWavBuffers,
  normalize,
  frameDb,
  loudnessDots,
  SENSITIVITY_DB,
  MIN_TRIGGER_DB,
} from '../js/dsp.js';

import {
  DEFAULT_SETTINGS,
  sanitizeSettings,
  selectExpiredSessions,
  summarizeStorage,
  pluralRu,
  formatBytes,
  formatDuration,
  clipFilename,
} from '../js/settings.js';
import { openM4aTrack, readSampleSlice, buildMiniM4a } from '../js/m4a-slicer.js';

function makeSine(freq, sr, sec, amp = 0.5, phase = 0) {
  const n = Math.round(sr * sec);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sr + phase);
  }
  return out;
}

function makeNoise(sr, sec, amp = 0.002, seed = 42) {
  const n = Math.round(sr * sec);
  const out = new Float32Array(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i++) {
    x = (1664525 * x + 1013904223) >>> 0;
    out[i] = (((x / 0xffffffff) * 2) - 1) * amp;
  }
  return out;
}

function concatF32(arrays) {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Float32Array(total);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

test('RingBuffer preserves order across wrap-around and overflow', () => {
  const rb = new RingBuffer(5);
  rb.push(new Float32Array([1, 2, 3]));
  assert.deepEqual(Array.from(rb.last(10)), [1, 2, 3]);

  rb.push(new Float32Array([4, 5, 6, 7]));
  assert.deepEqual(Array.from(rb.last(5)), [3, 4, 5, 6, 7]);
  assert.deepEqual(Array.from(rb.last(3)), [5, 6, 7]);

  rb.push(new Float32Array([10, 11, 12, 13, 14, 15, 16]));
  assert.deepEqual(Array.from(rb.last(5)), [12, 13, 14, 15, 16]);

  rb.clear();
  assert.deepEqual(Array.from(rb.last(5)), []);
});

test('Resampler downsamples 48kHz and 44.1kHz to 16kHz cleanly without chunk clicks', () => {
  for (const inRate of [48000, 44100]) {
    const sig = makeSine(440, inRate, 2.0, 0.5);
    const single = new Resampler(inRate, TARGET_RATE).process(sig);

    // Ожидаемая длина ≈ 2.0 * 16000 = 32000 с точностью до 2 сэмплов.
    assert.ok(Math.abs(single.length - TARGET_RATE * 2) <= 2, `len=${single.length}`);

    // Потоковая обработка рваными блоками должна совпадать с цельной обработкой.
    const streamed = new Resampler(inRate, TARGET_RATE);
    const pieces = [];
    const blockSizes = [128, 513, 2048, 0, 777, 4096];
    let pos = 0;
    let bi = 0;
    while (pos < sig.length) {
      const sz = blockSizes[bi++ % blockSizes.length];
      pieces.push(streamed.process(sig.subarray(pos, Math.min(sig.length, pos + sz))));
      pos += sz;
    }
    const joined = concatF32(pieces);
    assert.ok(Math.abs(joined.length - single.length) <= 1, `len mismatch ${joined.length} vs ${single.length}`);

    let maxDiff = 0;
    const cmpLen = Math.min(joined.length, single.length);
    for (let i = 0; i < cmpLen; i++) {
      const d = Math.abs(joined[i] - single[i]);
      if (d > maxDiff) maxDiff = d;
    }
    assert.ok(maxDiff < 1e-5, `chunk mismatch maxDiff=${maxDiff}`);

    // Проверяем доминирующую частоту ~440 Гц через пересечения нуля во второй половине.
    let zc = 0;
    const start = Math.floor(joined.length * 0.5);
    for (let i = start + 1; i < joined.length; i++) {
      if (joined[i - 1] <= 0 && joined[i] > 0) zc++;
    }
    const estFreq = zc / ((joined.length - start) / TARGET_RATE);
    assert.ok(Math.abs(estFreq - 440) < 3, `estFreq=${estFreq}`);
  }
});

test('Resampler attenuates DC offset and Nyquist-aliasing frequencies', () => {
  const sr = 48000;
  // Постоянная составляющая +1.0 должна гаситься ФВЧ 60 Гц.
  const dc = new Float32Array(sr * 1).fill(0.8);
  const dcOut = new Resampler(sr, TARGET_RATE).process(dc);
  const tailDb = frameDb(dcOut, Math.floor(dcOut.length * 0.5));
  assert.ok(tailDb < -40, `DC not attenuated: ${tailDb} dB`);

  // Сигнал 15 кГц выше Найквиста 16 кГц (8 кГц) должен сильно подавляться ФНЧ.
  const hi = makeSine(15000, sr, 1.0, 0.8);
  const hiOut = new Resampler(sr, TARGET_RATE).process(hi);
  const hiDb = frameDb(hiOut, Math.floor(hiOut.length * 0.25));
  assert.ok(hiDb < -28, `High freq not attenuated: ${hiDb} dB`);
});

test('ClipEngine calibrates noise floor even with brief spike during calibration', () => {
  let calibratedFloor = null;
  const clips = [];
  const engine = new ClipEngine({
    calibrationSec: 10,
    sensitivityDb: SENSITIVITY_DB.medium,
    onCalibrated: (f) => { calibratedFloor = f; },
    onClip: (c) => clips.push(c),
  });

  // 8 сек тихого шума (~-59 дБ) + 2 сек громкого звука во время калибровки.
  const quietA = makeNoise(TARGET_RATE, 4, 0.002, 1);
  const loud = makeSine(500, TARGET_RATE, 2, 0.2);
  const quietB = makeNoise(TARGET_RATE, 4, 0.002, 2);
  const stream = concatF32([quietA, loud, quietB]);

  engine.push(stream, 100_000);
  assert.equal(engine.calibrated, true);
  assert.ok(calibratedFloor !== null);
  // 20-й перцентиль должен поймать именно тихий фон (~-59 дБ), а не всплеск (-17 дБ).
  assert.ok(calibratedFloor < -50 && calibratedFloor > -70, `floor=${calibratedFloor}`);
  assert.equal(clips.length, 0);
});

test('ClipEngine captures pre-roll, ignores 1-frame click, ends after quietEndSec', () => {
  const clips = [];
  const windows = [];
  const engine = new ClipEngine({
    calibrationSec: 5,
    sensitivityDb: 10,
    preRollSec: 3,
    quietEndSec: 4,
    maxClipSec: 60,
    attackFrames: 2,
    levelWindowSec: 10,
    onClip: (c) => clips.push(c),
    onWindow: (w) => windows.push(w),
  });

  const t0 = 1_700_000_000_000;
  let wall = t0;
  const feed = (arr) => {
    wall += (arr.length / TARGET_RATE) * 1000;
    engine.push(arr, wall);
  };

  // 5 сек калибровка
  feed(makeNoise(TARGET_RATE, 5, 0.001, 11));
  assert.equal(engine.state, 'idle');

  // 4 сек тишины с одиночным 50мс щелчком (1 кадр < attackFrames=2) — не должен сработать.
  feed(makeNoise(TARGET_RATE, 2, 0.001, 12));
  feed(makeSine(800, TARGET_RATE, 0.05, 0.3));
  feed(makeNoise(TARGET_RATE, 4, 0.001, 13));
  assert.equal(clips.length, 0);

  // Речь длительностью 2 сек (громче фона), потом 5 сек тишины.
  feed(makeSine(400, TARGET_RATE, 2.0, 0.15));
  feed(makeNoise(TARGET_RATE, 5.0, 0.001, 14));

  assert.equal(clips.length, 1);
  const clip = clips[0];
  assert.equal(clip.reason, 'quiet');
  // Ожидаемая длина клипа: 3s pre-roll (включая 0.1s attack) + ~1.9s речи + 4s тишины ≈ 8.9-9.0 сек.
  assert.ok(clip.duration >= 8.5 && clip.duration <= 9.5, `duration=${clip.duration}`);
  // Проверяем, что в первых 2.5 сек тихо (предзапись), а в середине есть сигнал (непрерывность).
  const preDb = frameDb(clip.samples, 0, TARGET_RATE * 2);
  const midDb = frameDb(clip.samples, TARGET_RATE * 3, TARGET_RATE * 4.5);
  const tailDb = frameDb(clip.samples, TARGET_RATE * 6, clip.samples.length);
  assert.ok(midDb > preDb + 20, `midDb=${midDb}, preDb=${preDb}`);
  assert.ok(midDb > tailDb + 20, `midDb=${midDb}, tailDb=${tailDb}`);

  // Окна для графика громкости должны генерироваться.
  assert.ok(windows.length >= 1);
});

test('ClipEngine prevents pre-roll overlap between back-to-back clips', () => {
  const clips = [];
  const engine = new ClipEngine({
    calibrationSec: 4,
    sensitivityDb: 10,
    preRollSec: 3,
    quietEndSec: 2,
    maxClipSec: 60,
    onClip: (c) => clips.push(c),
  });

  let wall = 1_700_000_000_000;
  const feed = (arr) => {
    wall += (arr.length / TARGET_RATE) * 1000;
    engine.push(arr, wall);
  };

  feed(makeNoise(TARGET_RATE, 5, 0.001, 21));
  // Клип 1: 1 сек звук + 2.1 сек тишина (завершится через 2 сек тишины).
  feed(makeSine(350, TARGET_RATE, 1.0, 0.2));
  feed(makeNoise(TARGET_RATE, 2.1, 0.001, 22));
  // Сразу через 0.1 сек второй звук 1 сек + 2.5 сек тишины.
  feed(makeSine(600, TARGET_RATE, 1.0, 0.2));
  feed(makeNoise(TARGET_RATE, 2.5, 0.001, 23));

  assert.equal(clips.length, 2);
  const firstEnd = clips[0].startWall + clips[0].duration * 1000;
  assert.ok(
    clips[1].startWall >= firstEnd - 5,
    `overlap detected: firstEnd=${firstEnd}, secondStart=${clips[1].startWall}`
  );
});

test('ClipEngine enforces maxClipSec cap and recalibrates floor on continuous fan noise', () => {
  const clips = [];
  const engine = new ClipEngine({
    calibrationSec: 4,
    sensitivityDb: 10,
    preRollSec: 2,
    quietEndSec: 3,
    maxClipSec: 10,
    onClip: (c) => clips.push(c),
  });

  let wall = 1_700_000_000_000;
  const feed = (arr) => {
    wall += (arr.length / TARGET_RATE) * 1000;
    engine.push(arr, wall);
  };

  feed(makeNoise(TARGET_RATE, 5, 0.001, 31));
  const initialFloor = engine.floor;

  // Включили постоянный шум (вентилятор) на 25 секунд.
  feed(makeNoise(TARGET_RATE, 25, 0.05, 32));

  assert.ok(clips.length >= 2);
  assert.equal(clips[0].reason, 'max');
  assert.ok(clips[0].duration <= 10.1, `exceeded maxClipSec: ${clips[0].duration}`);
  // После двух упёршихся в лимит клипов фон должен подняться сам.
  assert.ok(engine.floor > initialFloor + 15, `floor did not adapt: ${initialFloor} -> ${engine.floor}`);
});

test('ClipEngine flush saves active clip and partial loudness window', () => {
  const clips = [];
  const windows = [];
  const engine = new ClipEngine({
    calibrationSec: 3,
    sensitivityDb: 10,
    preRollSec: 1,
    quietEndSec: 4,
    levelWindowSec: 30,
    onClip: (c) => clips.push(c),
    onWindow: (w) => windows.push(w),
  });

  engine.push(makeNoise(TARGET_RATE, 4, 0.001, 41), 10_000);
  engine.push(makeSine(500, TARGET_RATE, 1.5, 0.25), 11_500);
  assert.equal(engine.state, 'event');
  assert.equal(clips.length, 0);

  engine.flush('stop');
  assert.equal(engine.state, 'idle');
  assert.equal(clips.length, 1);
  assert.equal(clips[0].reason, 'stop');
  assert.equal(windows.length, 1);
});

test('encodeWav produces valid 16kHz 16-bit mono PCM WAV and normalize boosts quiet audio safely', () => {
  const quiet = makeSine(440, TARGET_RATE, 0.5, 0.02);
  const { gain } = normalize(quiet, 0.9, 20);
  assert.ok(gain > 19.9 && gain <= 20.0, `gain=${gain}`);

  const peak = quiet.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  assert.ok(peak > 0.35 && peak <= 0.91, `peak=${peak}`);

  // Проверка клиппинга и заголовка WAV.
  const raw = new Float32Array([0, 0.5, -0.5, 1.5, -1.5]);
  const buf = encodeWav(raw, TARGET_RATE);
  assert.equal(buf.byteLength, 44 + raw.length * 2);

  const info = decodeWavInfo(buf);
  assert.equal(info.riff, 'RIFF');
  assert.equal(info.wave, 'WAVE');
  assert.equal(info.format, 1);
  assert.equal(info.channels, 1);
  assert.equal(info.sampleRate, TARGET_RATE);
  assert.equal(info.bits, 16);
  assert.equal(info.dataBytes, raw.length * 2);

  const view = new DataView(buf);
  assert.equal(view.getInt16(44, true), 0);
  assert.ok(Math.abs(view.getInt16(46, true) - 16383) <= 1);
  assert.ok(Math.abs(view.getInt16(48, true) + 16384) <= 1);
  assert.equal(view.getInt16(50, true), 32767);
  assert.equal(view.getInt16(52, true), -32768);
});

test('loudnessDots maps peak-above-floor to 1..5 scale', () => {
  assert.equal(loudnessDots(-60, -65), 1);
  assert.equal(loudnessDots(-50, -65), 2);
  assert.equal(loudnessDots(-42, -65), 3);
  assert.equal(loudnessDots(-35, -65), 4);
  assert.equal(loudnessDots(-20, -65), 5);
});

test('selectExpiredSessions respects retainDays, active flag, and excludeId', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = 1_800_000_000_000;
  const sessions = [
    { id: 'fresh', startedAt: now - 2 * DAY, endedAt: now - 2 * DAY + 3600_000 },
    { id: 'old10', startedAt: now - 10 * DAY, endedAt: now - 10 * DAY + 3600_000 },
    { id: 'old20-active', startedAt: now - 20 * DAY, endedAt: null, active: true },
    { id: 'old20-open', startedAt: now - 20 * DAY, endedAt: now - 20 * DAY + 1000 },
    { id: 'old35', startedAt: now - 35 * DAY },
  ];

  // Выключено
  assert.deepEqual(selectExpiredSessions(sessions, 0, now), []);

  // 7 дней, исключая old20-open
  const exp7 = selectExpiredSessions(sessions, 7, now, 'old20-open').map((s) => s.id);
  assert.deepEqual(exp7, ['old10', 'old35']);

  // 14 дней
  const exp14 = selectExpiredSessions(sessions, 14, now).map((s) => s.id);
  assert.deepEqual(exp14, ['old20-open', 'old35']);

  // 30 дней
  const exp30 = selectExpiredSessions(sessions, 30, now).map((s) => s.id);
  assert.deepEqual(exp30, ['old35']);
});

test('summarizeStorage, sanitizeSettings, and Russian formatting helpers work reliably', () => {
  assert.deepEqual(
    summarizeStorage([
      { totalBytes: 100_000, clipCount: 3 },
      { totalBytes: 250_000, clipCount: 5 },
      { totalBytes: null, clipCount: undefined },
    ]),
    { bytes: 350_000, clips: 8, nights: 3 }
  );

  assert.deepEqual(
    sanitizeSettings({ sensitivity: 'invalid', maxClipSec: 999, retainDays: 7, checklistDismissed: true }),
    { ...DEFAULT_SETTINGS, retainDays: 7, checklistDismissed: true }
  );

  assert.equal(pluralRu(1, 'ночь', 'ночи', 'ночей'), 'ночь');
  assert.equal(pluralRu(2, 'ночь', 'ночи', 'ночей'), 'ночи');
  assert.equal(pluralRu(5, 'ночь', 'ночи', 'ночей'), 'ночей');
  assert.equal(pluralRu(11, 'ночь', 'ночи', 'ночей'), 'ночей');
  assert.equal(pluralRu(21, 'ночь', 'ночи', 'ночей'), 'ночь');

  assert.equal(formatBytes(0), '0 КБ');
  assert.equal(formatBytes(512 * 1024), '512 КБ');
  assert.equal(formatBytes(2.5 * 1024 * 1024), '2.5 МБ');

  assert.equal(formatDuration(45), '45 сек');
  assert.equal(formatDuration(180), '3 мин');
  assert.equal(formatDuration(7 * 3600 + 25 * 60), '7 ч 25 мин');

  assert.match(clipFilename(new Date(2026, 11, 16, 2, 14, 5).getTime()), /^son-2026-12-16-02-14-05\.wav$/);
});

test('concatWavBuffers merges clips with silence gap into valid WAV', () => {
  const a = encodeWav(makeSine(440, TARGET_RATE, 0.5, 0.3), TARGET_RATE);
  const b = encodeWav(makeSine(880, TARGET_RATE, 0.25, 0.4), TARGET_RATE);
  const merged = concatWavBuffers([a, b], 0.5, TARGET_RATE);
  assert.ok(merged instanceof ArrayBuffer);

  const info = decodeWavInfo(merged);
  assert.equal(info.sampleRate, TARGET_RATE);
  assert.equal(info.channels, 1);
  assert.equal(info.bits, 16);
  // 0.5s + 0.5s gap + 0.25s = 1.25s => 20000 samples => 40000 bytes
  assert.equal(info.dataBytes, Math.round(1.25 * TARGET_RATE) * 2);

  // Check silence gap is zeroed
  const pcm = new Int16Array(merged, 44);
  const gapStart = Math.round(0.5 * TARGET_RATE);
  const gapEnd = gapStart + Math.round(0.5 * TARGET_RATE);
  for (let i = gapStart; i < gapEnd; i++) {
    assert.equal(pcm[i], 0);
  }
});

test('m4a-slicer round-trips synthetic mini-M4A and preserves sample offsets & deltas', async () => {
  const fakeFtyp = new Uint8Array([
    0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, // size=20, 'ftyp'
    0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0,  // 'M4A ', minor=0
    0x4d, 0x34, 0x41, 0x20,              // compatible 'M4A '
  ]);
  const fakeStsd = new Uint8Array(24);
  new DataView(fakeStsd.buffer).setUint32(0, 24, false);
  fakeStsd.set([0x73, 0x74, 0x73, 0x64], 4); // 'stsd'

  const sampleCount = 12;
  const sampleSizes = new Uint32Array(sampleCount).fill(32);
  const sampleDeltas = new Uint32Array(sampleCount).fill(1024);
  const payload = new Uint8Array(sampleCount * 32);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;

  const syntheticTrack = {
    ftypBytes: fakeFtyp,
    stsdBox: fakeStsd,
    timescale: 48000,
    sampleCount,
    sampleSizes,
    sampleDeltas,
  };
  const { buffer } = buildMiniM4a(syntheticTrack, 0, sampleCount, payload);
  const blob = new Blob([buffer]);

  const parsed = await openM4aTrack(blob);
  assert.ok(parsed);
  assert.equal(parsed.timescale, 48000);
  assert.equal(parsed.sampleCount, sampleCount);
  assert.ok(Math.abs(parsed.durationSec - (sampleCount * 1024) / 48000) < 1e-6);

  const sub = await readSampleSlice(blob, parsed, 4, 5);
  assert.equal(sub.byteLength, 5 * 32);
  assert.deepEqual(sub, payload.subarray(4 * 32, 9 * 32));
});

test('ClipEngine ignores bedroom micro-noises and brief ticks while catching real speech', () => {
  const clips = [];
  const eng = new ClipEngine({
    sampleRate: TARGET_RATE,
    calibrationSec: 3,
    sensitivityDb: SENSITIVITY_DB.medium,
    minTriggerDb: MIN_TRIGGER_DB.medium,
    preRollSec: 2,
    quietEndSec: 2.5,
    attackFrames: 4,
    onClip: (c) => clips.push(c),
  });
  let t = 1_700_000_000_000;
  const pushTone = (sec, amp) => {
    const s = makeSine(300, TARGET_RATE, sec, amp);
    t += sec * 1000;
    eng.push(s, t);
  };

  // Тихая комната (-60 dBFS, amp ~0.0014)
  pushTone(4, 0.0014);
  // Микро-шорох (-46 dBFS, amp ~0.007 — выше фона на +14 dB, но ниже minTriggerDb -38 dB)
  pushTone(3, 0.007);
  pushTone(3, 0.0014);
  // Короткий 100 мс щелчок (-20 dBFS, но < attackFrames=4)
  pushTone(0.1, 0.14);
  pushTone(3, 0.0014);
  // Настоящий голос (-22 dBFS, 1.5 сек)
  pushTone(1.5, 0.11);
  pushTone(4, 0.0014);
  eng.flush('stop');

  assert.equal(clips.length, 1);
  assert.ok(clips[0].duration >= 4 && clips[0].duration <= 7);
});
