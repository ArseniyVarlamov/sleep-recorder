// Чистая логика обработки звука, без DOM и Web Audio.
// Работает и в браузере, и в Node (тесты в tests/dsp.test.mjs).

export const TARGET_RATE = 16000;   // в таком виде храним клипы: 16 кГц, моно, 16 бит
export const FRAME_SEC = 0.05;      // детектор смотрит на кадры по 50 мс

export function rmsToDb(rms) {
  return 20 * Math.log10(rms + 1e-10);
}

export function frameDb(samples, start = 0, end = samples.length) {
  let sum = 0;
  for (let i = start; i < end; i++) sum += samples[i] * samples[i];
  const n = end - start;
  return rmsToDb(n > 0 ? Math.sqrt(sum / n) : 0);
}

// Кольцевой буфер Float32 фиксированной ёмкости: держит последние N сэмплов
// (из него берётся «предзапись» — пара секунд до срабатывания).
export class RingBuffer {
  constructor(capacity) {
    this.capacity = capacity;
    this.buf = new Float32Array(capacity);
    this.write = 0;     // позиция следующей записи
    this.size = 0;      // сколько валидных сэмплов
  }
  push(samples) {
    const n = samples.length;
    if (n >= this.capacity) {
      this.buf.set(samples.subarray(n - this.capacity));
      this.write = 0;
      this.size = this.capacity;
      return;
    }
    const first = Math.min(n, this.capacity - this.write);
    this.buf.set(samples.subarray(0, first), this.write);
    if (first < n) this.buf.set(samples.subarray(first), 0);
    this.write = (this.write + n) % this.capacity;
    this.size = Math.min(this.capacity, this.size + n);
  }
  // Последние n сэмплов в хронологическом порядке (копия).
  last(n) {
    n = Math.min(n, this.size);
    const out = new Float32Array(n);
    let start = this.write - n;
    if (start < 0) start += this.capacity;
    const first = Math.min(n, this.capacity - start);
    out.set(this.buf.subarray(start, start + first), 0);
    if (first < n) out.set(this.buf.subarray(0, n - first), first);
    return out;
  }
  clear() { this.write = 0; this.size = 0; }
}

// Биквад-фильтр (RBJ cookbook), состояние сохраняется между блоками.
class Biquad {
  constructor(type, fs, f0, q = Math.SQRT1_2) {
    const w0 = 2 * Math.PI * f0 / fs;
    const cos = Math.cos(w0), alpha = Math.sin(w0) / (2 * q);
    let b0, b1, b2;
    if (type === 'lowpass') { b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2; }
    else { b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2; }
    const a0 = 1 + alpha;
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0;
    this.a1 = (-2 * cos) / a0; this.a2 = (1 - alpha) / a0;
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }
  processInPlace(x) {
    let { b0, b1, b2, a1, a2, x1, x2, y1, y2 } = this;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i];
      const yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = yi;
      x[i] = yi;
    }
    this.x1 = x1; this.x2 = x2; this.y1 = y1; this.y2 = y2;
  }
}

// Потоковый ресемплер: произвольная частота (iOS даёт 44.1/48 кГц, иногда
// меняет её после getUserMedia) → 16 кГц. Антиалиасинг ФНЧ 4-го порядка
// на 7 кГц + ФВЧ 60 Гц (убирает постоянную составляющую и низкий гул),
// затем линейная интерполяция. Для речи/храпа качества хватает с запасом.
export class Resampler {
  constructor(inRate, outRate = TARGET_RATE) {
    this.inRate = inRate;
    this.outRate = outRate;
    this.step = inRate / outRate;
    this.filters = [new Biquad('highpass', inRate, 60)];
    if (inRate > outRate) {
      const fc = Math.min(7000, outRate * 0.45);
      this.filters.push(new Biquad('lowpass', inRate, fc), new Biquad('lowpass', inRate, fc));
    }
    this.pos = 0;        // дробная позиция следующего выходного сэмпла относительно начала текущего блока
    this.prev = 0;       // последний входной сэмпл прошлого блока (индекс -1)
  }
  process(input) {
    const x = Float32Array.from(input);
    for (const f of this.filters) f.processInPlace(x);
    const n = x.length;
    const outLen = Math.max(0, Math.ceil((n - this.pos) / this.step));
    const out = new Float32Array(outLen);
    let pos = this.pos, k = 0;
    while (pos < n && k < outLen) {
      const i = Math.floor(pos);
      const frac = pos - i;
      const a = i - 1 >= 0 ? x[i - 1] : this.prev; // интерполируем между i-1 и i
      const b = x[i];
      // pos отсчитывается так, что целая часть указывает на «правый» сэмпл
      out[k++] = a + (b - a) * frac;
      pos += this.step;
    }
    this.pos = pos - n;
    if (n > 0) this.prev = x[n - 1];
    return k === outLen ? out : out.subarray(0, k);
  }
}

// WAV PCM 16 бит моно. Возвращает ArrayBuffer (так надёжнее хранить в
// IndexedDB Safari, чем Blob).
export function encodeWav(samples, sampleRate = TARGET_RATE) {
  const n = samples.length;
  const buffer = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buffer);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, n * 2, true);
  let off = 44;
  for (let i = 0; i < n; i++, off += 2) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

export function decodeWavInfo(buffer) {
  const v = new DataView(buffer);
  const tag = (off) => String.fromCharCode(v.getUint8(off), v.getUint8(off + 1), v.getUint8(off + 2), v.getUint8(off + 3));
  return {
    riff: tag(0), wave: tag(8), format: v.getUint16(20, true), channels: v.getUint16(22, true),
    sampleRate: v.getUint32(24, true), bits: v.getUint16(34, true), dataBytes: v.getUint32(40, true),
  };
}

// Нормализация громкости клипа для прослушивания: тихий шёпот на расстоянии
// метра почти не слышен без усиления. Пиковое значение → ~0.9, не больше x20.
export function normalize(samples, targetPeak = 0.9, maxGain = 20) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) { const a = Math.abs(samples[i]); if (a > peak) peak = a; }
  if (peak < 1e-6) return { gain: 1 };
  const gain = Math.min(maxGain, targetPeak / peak);
  if (gain > 1) for (let i = 0; i < samples.length; i++) samples[i] *= gain;
  return { gain };
}

export const SENSITIVITY_DB = { low: 22, medium: 16, high: 11 };
export const MIN_TRIGGER_DB = { low: -32, medium: -38, high: -45 };

function percentile(arr, p) {
  if (!arr.length) return -100;
  const s = Array.from(arr).sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))];
}

// Движок клипов: принимает поток 16 кГц, калибрует фон, ловит события,
// склеивает клип «предзапись + событие + тишина до конца» и отдаёт его.
export class ClipEngine {
  constructor(opts = {}) {
    this.sr = opts.sampleRate ?? TARGET_RATE;
    this.frame = Math.round(this.sr * FRAME_SEC);
    this.calibrationSec = opts.calibrationSec ?? 15;
    this.sensitivityDb = opts.sensitivityDb ?? SENSITIVITY_DB.medium;
    this.minTriggerDb = opts.minTriggerDb ?? -Infinity;
    this.preRollSec = opts.preRollSec ?? 2;
    this.quietEndSec = opts.quietEndSec ?? 2.5;
    this.maxClipSec = opts.maxClipSec ?? 60;
    this.minFloorDb = opts.minFloorDb ?? -80;
    this.attackFrames = opts.attackFrames ?? 4;
    this.hysteresisDb = opts.hysteresisDb ?? 3;
    this.levelWindowSec = opts.levelWindowSec ?? 30;
    this.onClip = opts.onClip ?? (() => {});
    this.onLevel = opts.onLevel ?? (() => {});        // каждый кадр: {db, floor, threshold, state}
    this.onWindow = opts.onWindow ?? (() => {});      // раз в levelWindowSec: {t, avgDb, maxDb}
    this.onCalibrated = opts.onCalibrated ?? (() => {});

    this.ring = new RingBuffer(Math.ceil(this.sr * (this.preRollSec + 1)));
    this.pending = new Float32Array(0);  // недобранный кадр
    this.totalSamples = 0;               // всего обработано (для времени)
    this.samplesSinceClipEnd = Infinity;
    this.calib = [];
    this.floor = null;
    this.state = 'calibrating';          // calibrating | idle | event
    this.aboveCount = 0;
    this.attackPeak = -200;
    this.lastWall = 0;
    this.clip = null;                    // {chunks, length, startWall, loudDbs, allDbs, peak, lastLoudSample}
    this.cappedInRow = 0;
    this.win = { sumPow: 0, n: 0, max: -200, startSample: 0 };
  }

  get threshold() {
    return this.floor === null ? Infinity : Math.max(this.minTriggerDb, this.floor + this.sensitivityDb);
  }
  get calibrated() { return this.floor !== null; }

  setSensitivityDb(db) { this.sensitivityDb = db; }

  // samples: Float32Array 16 кГц; nowMs — время конца этого блока (Date.now()).
  push(samples, nowMs = Date.now()) {
    let data = samples;
    if (this.pending.length) {
      data = new Float32Array(this.pending.length + samples.length);
      data.set(this.pending); data.set(samples, this.pending.length);
    }
    const blockStartWall = nowMs - (data.length / this.sr) * 1000;
    let off = 0;
    while (off + this.frame <= data.length) {
      const fr = data.subarray(off, off + this.frame);
      const frameEndWall = blockStartWall + ((off + this.frame) / this.sr) * 1000;
      this._processFrame(fr, frameEndWall);
      off += this.frame;
    }
    this.pending = data.slice(off);
  }

  _processFrame(fr, frameEndWall) {
    const db = frameDb(fr);
    this.totalSamples += fr.length;
    this.lastWall = frameEndWall;

    // окно для графика громкости за ночь
    const w = this.win;
    w.sumPow += Math.pow(10, db / 10); w.n++; if (db > w.max) w.max = db;
    if (w.n * fr.length >= this.levelWindowSec * this.sr) {
      this.onWindow({ t: frameEndWall, avgDb: 10 * Math.log10(w.sumPow / w.n), maxDb: w.max });
      this.win = { sumPow: 0, n: 0, max: -200 };
    }

    if (this.state === 'calibrating') {
      this.ring.push(fr);
      this.calib.push(db);
      if (this.calib.length * fr.length >= this.calibrationSec * this.sr) {
        this.floor = Math.max(this.minFloorDb, percentile(this.calib, 0.5));
        this.calib = [];
        this.state = 'idle';
        this.onCalibrated(this.floor);
      }
      this.onLevel({ db, floor: this.floor, threshold: this.threshold, state: this.state });
      return;
    }

    if (this.state === 'idle') {
      this.samplesSinceClipEnd += fr.length;
      if (db > this.threshold) {
        this.aboveCount++;
        if (db > this.attackPeak) this.attackPeak = db;
      } else {
        this.aboveCount = 0;
        this.attackPeak = -200;
        // плавная подстройка фона без резкого провала в самые тихие ямы
        const k = db < this.floor ? 0.01 : 0.004;
        this.floor = Math.max(this.minFloorDb, this.floor + (db - this.floor) * k);
      }
      this.ring.push(fr);
      if (this.aboveCount >= this.attackFrames) this._startClip(frameEndWall, Math.max(db, this.attackPeak));
    } else { // event
      this._appendClip(fr, db);
      const c = this.clip;
      if (db > this.threshold - this.hysteresisDb) c.lastLoudSample = c.length;
      const quiet = (c.length - c.lastLoudSample) / this.sr;
      if (quiet >= this.quietEndSec) this._endClip('quiet');
      else if (c.length / this.sr >= this.maxClipSec) this._endClip('max');
    }
    this.onLevel({ db, floor: this.floor, threshold: this.threshold, state: this.state });
  }

  _startClip(frameEndWall, db) {
    // предзапись берём из кольца, но не залезаем в предыдущий клип
    const wantPre = Math.round(this.preRollSec * this.sr);
    const pre = this.ring.last(Math.min(wantPre, this.samplesSinceClipEnd));
    this.ring.clear();
    this.clip = {
      chunks: [pre], length: pre.length,
      startWall: frameEndWall - (pre.length / this.sr) * 1000,
      loudDbs: [db], allDbs: [], peak: db, lastLoudSample: pre.length,
      floorAtStart: this.floor,
    };
    this.aboveCount = 0;
    this.attackPeak = -200;
    this.state = 'event';
  }

  _appendClip(fr, db) {
    const c = this.clip;
    c.chunks.push(fr.slice());
    c.length += fr.length;
    c.allDbs.push(db);
    if (db > this.threshold) c.loudDbs.push(db);
    if (db > c.peak) c.peak = db;
  }

  // Принудительно закрыть текущий клип и сбросить неполное окно графика (стоп, уход в фон).
  flush(reason = 'stop') {
    if (this.state === 'event') this._endClip(reason);
    const w = this.win;
    if (w.n > 0 && w.n * this.frame >= this.sr * 2) {
      this.onWindow({ t: this.lastWall || Date.now(), avgDb: 10 * Math.log10(w.sumPow / w.n), maxDb: w.max });
      this.win = { sumPow: 0, n: 0, max: -200 };
    }
  }

  _endClip(reason) {
    const c = this.clip;
    const samples = new Float32Array(c.length);
    let o = 0;
    for (const ch of c.chunks) { samples.set(ch, o); o += ch.length; }
    const loudPow = c.loudDbs.reduce((s, d) => s + Math.pow(10, d / 10), 0) / c.loudDbs.length;
    const clip = {
      samples, sampleRate: this.sr, startWall: c.startWall,
      duration: c.length / this.sr, peakDb: c.peak, loudDb: 10 * Math.log10(loudPow),
      floorDb: c.floorAtStart, reason,
    };
    // Если клип упёрся в лимит и даже «тихие» его части громкие — фон
    // поменялся (включили вентилятор). Перекалибруемся, чтобы не писать
    // всю ночь подряд кусками по минуте.
    if (reason === 'max') {
      this.cappedInRow++;
      const p50 = percentile(c.allDbs, 0.5);
      if (this.cappedInRow >= 2 && p50 > this.threshold - this.hysteresisDb) {
        this.floor = p50;
      }
    } else this.cappedInRow = 0;

    this.clip = null;
    this.state = 'idle';
    this.samplesSinceClipEnd = 0;
    this.aboveCount = 0;
    this.onClip(clip);
  }
}

// Пять «точек громкости» для интерфейса: насколько пик выше фона.
export function loudnessDots(peakDb, floorDb) {
  const d = peakDb - floorDb;
  if (d < 10) return 1;
  if (d < 18) return 2;
  if (d < 26) return 3;
  if (d < 34) return 4;
  return 5;
}

// Находит PCM-данные в стандартном WAV-буфере (ищет чанк 'data').
function extractWavPcm(buf) {
  if (!buf || buf.byteLength <= 44) return null;
  const view = new DataView(buf);
  let off = 12;
  while (off + 8 <= buf.byteLength) {
    const id =
      String.fromCharCode(view.getUint8(off)) +
      String.fromCharCode(view.getUint8(off + 1)) +
      String.fromCharCode(view.getUint8(off + 2)) +
      String.fromCharCode(view.getUint8(off + 3));
    const size = view.getUint32(off + 4, true);
    const dataStart = off + 8;
    if (id === 'data') {
      const len = Math.min(size, buf.byteLength - dataStart);
      return len > 0 ? new Uint8Array(buf, dataStart, len) : null;
    }
    off = dataStart + size + (size % 2);
  }
  return new Uint8Array(buf, 44);
}

// Склеивает массив WAV-буферов (16 кГц, 16-бит моно) в один файл с паузой тишины между ними.
export function concatWavBuffers(buffers, gapSec = 0.6, sampleRate = TARGET_RATE) {
  const parts = [];
  for (const b of buffers || []) {
    const pcm = extractWavPcm(b);
    if (pcm && pcm.byteLength > 0) parts.push(pcm);
  }
  if (parts.length === 0) return null;

  const gapSamples = Math.max(0, Math.round(gapSec * sampleRate));
  const gapBytes = gapSamples * 2;
  let dataBytes = 0;
  for (let i = 0; i < parts.length; i++) {
    dataBytes += parts[i].byteLength;
    if (i > 0) dataBytes += gapBytes;
  }

  const out = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(out);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataBytes, true);

  const dst = new Uint8Array(out, 44);
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) pos += gapBytes; // уже заполнено нулями
    dst.set(parts[i], pos);
    pos += parts[i].byteLength;
  }
  return out;
}
