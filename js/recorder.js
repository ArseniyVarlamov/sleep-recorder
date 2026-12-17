// Запись ночи на iOS Safari и десктопе:
// - AudioContext создаётся и пробуждается синхронно внутри нажатия пользователя
// - AudioWorklet с откатом на ScriptProcessorNode
// - Подключение через GainNode(0) к destination, чтобы WebKit не усыплял граф
// - Screen Wake Lock с перезахватом при возврате на экран
// - Учёт всех прерываний iOS (visibilitychange, pagehide, AudioContext interrupted, track mute/ended)
// - Последовательная запись в IndexedDB с периодическим сохранением сессии

import {
  TARGET_RATE,
  SENSITIVITY_DB,
  MIN_TRIGGER_DB,
  Resampler,
  ClipEngine,
  normalize,
  encodeWav,
  frameDb,
} from './dsp.js';
import { addClip, putSession } from './db.js';

function getAudioContextCtor() {
  return window.AudioContext || window.webkitAudioContext;
}

async function openMicrophoneStream() {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    throw new Error('Браузер не даёт доступ к микрофону. Откройте сайт по HTTPS в Safari.');
  }
  const preferred = {
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      channelCount: 1,
    },
  };
  try {
    return await navigator.mediaDevices.getUserMedia(preferred);
  } catch (err) {
    // Отказ пользователя или запрет в системе — повторять с другими параметрами бессмысленно.
    if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
      throw err;
    }
    return await navigator.mediaDevices.getUserMedia({ audio: true });
  }
}

export function explainMicError(err) {
  if (!err) return 'Не удалось включить микрофон.';
  const name = err.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Нет доступа к микрофону. Разрешите его в Safari или в Настройках iPhone.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'Микрофон не найден.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Микрофон сейчас занят другим приложением.';
  }
  return err.message || 'Не удалось включить микрофон.';
}

export class NightRecorder {
  constructor(callbacks = {}) {
    this.cb = callbacks;
    this.running = false;
    this.stopping = false;
    this.ctx = null;
    this.stream = null;
    this.source = null;
    this.processor = null;
    this.silentGain = null;
    this.resampler = null;
    this.engine = null;
    this.wakeLock = null;
    this.wakeLockStatus = 'idle'; // 'active' | 'unsupported' | 'failed' | 'released'
    this.session = null;
    this.writeQueue = Promise.resolve();
    this.checkpointTimer = null;
    this.wasInterrupted = false;
    this.usingWorklet = false;
    this._boundVis = () => this._onVisibilityChange();
    this._boundPageHide = () => this._onPageHide();
  }

  // ВАЖНО: вызывать напрямую из обработчика click/tap!
  // AudioContext создаётся и resume() вызывается до первого await.
  async start(settings) {
    if (this.running) return this.session;
    const AudioCtx = getAudioContextCtor();
    if (!AudioCtx) {
      throw new Error('Этот браузер не поддерживает запись звука.');
    }

    // 1. Синхронно в жесте пользователя создаём и будим AudioContext.
    const ctx = new AudioCtx();
    this.ctx = ctx;
    try {
      const p = ctx.resume();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      // ignore
    }

    // 2. Запрашиваем микрофон.
    let stream;
    try {
      stream = await openMicrophoneStream();
    } catch (err) {
      this._cleanupAudioOnly();
      throw err;
    }
    this.stream = stream;

    // 3. После диалога разрешения iOS может снова приостановить AudioContext — будим ещё раз.
    if (ctx.state !== 'running') {
      try {
        await ctx.resume();
      } catch {
        // продолжим, обработчик statechange подхватит
      }
    }

    const now = Date.now();
    this.session = {
      id: `n-${now}-${Math.random().toString(36).slice(2, 6)}`,
      startedAt: now,
      endedAt: null,
      active: true,
      clipCount: 0,
      totalBytes: 0,
      floorDb: null,
      levels: [],
      interruptions: [],
      sensitivity: settings.sensitivity || 'medium',
      maxClipSec: settings.maxClipSec || 60,
      sampleRate: ctx.sampleRate || 48000,
      source: 'mic',
    };

    const sensitivityDb = SENSITIVITY_DB[this.session.sensitivity] ?? SENSITIVITY_DB.medium;
    const minTriggerDb = MIN_TRIGGER_DB[this.session.sensitivity] ?? MIN_TRIGGER_DB.medium;
    this.resampler = new Resampler(ctx.sampleRate || 48000, TARGET_RATE);
    this.engine = new ClipEngine({
      sampleRate: TARGET_RATE,
      calibrationSec: 15,
      sensitivityDb,
      minTriggerDb,
      preRollSec: 2,
      quietEndSec: 2.5,
      attackFrames: 4,
      maxClipSec: this.session.maxClipSec,
      levelWindowSec: 30,
      onCalibrated: (floorDb) => {
        if (!this.session) return;
        this.session.floorDb = Math.round(floorDb * 10) / 10;
        this._checkpoint();
        this.cb.onCalibrated?.(floorDb);
      },
      onLevel: (info) => {
        this.cb.onLevel?.(info);
      },
      onWindow: (win) => {
        if (!this.session) return;
        this.session.levels.push({
          t: Math.round(win.t),
          avgDb: Math.round(win.avgDb * 10) / 10,
          maxDb: Math.round(win.maxDb * 10) / 10,
        });
      },
      onClip: (clip) => {
        this._handleClip(clip);
      },
    });

    // 4. Собираем аудиограф: source -> (AudioWorklet | ScriptProcessor) -> zeroGain -> destination.
    this.source = ctx.createMediaStreamSource(stream);
    this.silentGain = ctx.createGain();
    this.silentGain.gain.value = 0;

    let connected = false;
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        const workletUrl = new URL('./capture-worklet.js', import.meta.url).href;
        await ctx.audioWorklet.addModule(workletUrl);
        const node = new AudioWorkletNode(ctx, 'capture-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        node.port.onmessage = (e) => {
          if (!this.running || !e.data) return;
          this._onPcmBlock(e.data);
        };
        this.processor = node;
        this.usingWorklet = true;
        connected = true;
      } catch {
        // Откатываемся на ScriptProcessorNode ниже.
      }
    }

    if (!connected) {
      if (typeof ctx.createScriptProcessor !== 'function') {
        this._cleanupAudioOnly();
        throw new Error('Браузер не поддерживает обработку звука в реальном времени.');
      }
      const sp = ctx.createScriptProcessor(4096, 1, 1);
      sp.onaudioprocess = (e) => {
        if (!this.running) return;
        const ch = e.inputBuffer.getChannelData(0);
        if (ch && ch.length) this._onPcmBlock(ch);
      };
      this.processor = sp;
      this.usingWorklet = false;
    }

    this.source.connect(this.processor);
    this.processor.connect(this.silentGain);
    this.silentGain.connect(ctx.destination);

    // 5. Подписываемся на прерывания iOS (AudioContext, дорожка микрофона, видимость).
    ctx.onstatechange = () => this._onContextStateChange();
    const track = stream.getAudioTracks()[0];
    if (track) {
      track.onended = () => this._onTrackEnded();
      track.onmute = () => this._logInterruption('muted', 'Микрофон временно отключился');
      track.onunmute = () => this._logInterruption('unmuted', 'Микрофон снова слышит');
    }

    document.addEventListener('visibilitychange', this._boundVis);
    window.addEventListener('pagehide', this._boundPageHide);

    this.running = true;
    this.stopping = false;
    this.wasInterrupted = false;

    // 6. Сохраняем начальную запись ночи сразу, чтобы не потерять её при сбое.
    this._checkpoint();
    this.checkpointTimer = window.setInterval(() => this._checkpoint(), 30000);

    // 7. Пробуем удержать экран включённым.
    await this._acquireWakeLock();

    return this.session;
  }

  _onPcmBlock(float32) {
    if (!this.running || !this.resampler || !this.engine) return;
    // Если iOS внезапно поменял частоту AudioContext, пересоздаём ресемплер.
    if (this.ctx && this.ctx.sampleRate && this.ctx.sampleRate !== this.resampler.inRate) {
      this.resampler = new Resampler(this.ctx.sampleRate, TARGET_RATE);
      if (this.session) this.session.sampleRate = this.ctx.sampleRate;
    }
    const down = this.resampler.process(float32);
    if (down.length > 0) {
      this.engine.push(down, Date.now());
    }
  }

  _handleClip(clip) {
    if (!this.session) return;
    const samples = clip.samples;
    normalize(samples);
    const wav = encodeWav(samples, clip.sampleRate);
    const bytes = wav.byteLength;
    const meta = {
      sessionId: this.session.id,
      startedAt: Math.round(clip.startWall),
      duration: Math.round(clip.duration * 10) / 10,
      peakDb: Math.round(clip.peakDb * 10) / 10,
      loudDb: Math.round(clip.loudDb * 10) / 10,
      floorDb: Math.round(clip.floorDb * 10) / 10,
      reason: clip.reason,
      bytes,
    };

    this.session.clipCount++;
    this.session.totalBytes += bytes;
    const snapshot = this._sessionSnapshot();
    const countNow = this.session.clipCount;
    this.cb.onClipSaved?.(countNow, meta);

    this.writeQueue = this.writeQueue
      .then(() => addClip(meta, wav, snapshot))
      .catch((err) => {
        this.cb.onError?.('Не удалось сохранить отрывок в память телефона.');
        console.error('addClip error:', err);
      });
  }

  _sessionSnapshot() {
    if (!this.session) return null;
    return {
      ...this.session,
      levels: this.session.levels.slice(),
      interruptions: this.session.interruptions.slice(),
    };
  }

  _checkpoint() {
    if (!this.session) return;
    const snap = this._sessionSnapshot();
    this.writeQueue = this.writeQueue
      .then(() => putSession(snap))
      .catch((err) => console.error('checkpoint error:', err));
  }

  _logInterruption(kind, text) {
    if (!this.session) return;
    const entry = { t: Date.now(), kind, text };
    this.session.interruptions.push(entry);
    this._checkpoint();
    this.cb.onInterruption?.(entry, this.session.interruptions.length);
  }

  async _acquireWakeLock() {
    if (!('wakeLock' in navigator) || !navigator.wakeLock) {
      this.wakeLockStatus = 'unsupported';
      this.cb.onWakeLock?.('unsupported');
      return;
    }
    try {
      if (this.wakeLock) {
        try { await this.wakeLock.release(); } catch {}
        this.wakeLock = null;
      }
      const lock = await navigator.wakeLock.request('screen');
      this.wakeLock = lock;
      this.wakeLockStatus = 'active';
      this.cb.onWakeLock?.('active');
      lock.addEventListener('release', () => {
        if (this.wakeLock === lock) {
          this.wakeLock = null;
          if (this.running) {
            this.wakeLockStatus = 'released';
            this.cb.onWakeLock?.('released');
          }
        }
      });
    } catch {
      this.wakeLockStatus = 'failed';
      this.cb.onWakeLock?.('failed');
    }
  }

  async _releaseWakeLock() {
    const lock = this.wakeLock;
    this.wakeLock = null;
    if (lock) {
      try { await lock.release(); } catch {}
    }
  }

  async _onVisibilityChange() {
    if (!this.running) return;
    if (document.visibilityState === 'hidden') {
      this.wasInterrupted = true;
      this._hiddenAt = Date.now();
      this.engine?.flush('interrupted');
      this._logInterruption('hidden', 'Экран погас или приложение свернули');
    } else if (document.visibilityState === 'visible') {
      await this._acquireWakeLock();
      if (this.ctx && this.ctx.state !== 'running') {
        try { await this.ctx.resume(); } catch {}
      }
      const track = this.stream?.getAudioTracks?.()[0];
      if (!track || track.readyState === 'ended') {
        this._logInterruption('ended-on-return', 'Микрофон остановился в фоне');
        this.cb.onMicLost?.();
      } else if (this.wasInterrupted) {
        this.wasInterrupted = false;
        const hiddenMs = this._hiddenAt ? Date.now() - this._hiddenAt : 0;
        this._hiddenAt = 0;
        const ints = this.session?.interruptions;
        if (hiddenMs < 3500 && ints && ints.length && ints[ints.length - 1].kind === 'hidden') {
          // Короткое переключение на 1-3 секунды, микрофон жив — не пугаем паузой.
          ints.pop();
          this._checkpoint();
          this.cb.onInterruption?.({ t: Date.now(), kind: 'visible', text: '' }, ints.length);
        } else {
          this._logInterruption('visible', 'Приложение снова на экране');
        }
      }
    }
  }

  _onPageHide() {
    if (!this.running) return;
    this.engine?.flush('interrupted');
    this._logInterruption('pagehide', 'Вкладка закрылась или ушла в фон');
  }

  _onContextStateChange() {
    if (!this.running || !this.ctx) return;
    const st = this.ctx.state;
    if (st === 'interrupted') {
      this.wasInterrupted = true;
      this.engine?.flush('interrupted');
      this._logInterruption('interrupted', 'Звук прерван системой (звонок, будильник или блокировка)');
    } else if (st === 'suspended' && !this.stopping) {
      this.wasInterrupted = true;
      this.engine?.flush('interrupted');
      this._logInterruption('suspended', 'Система поставила микрофон на паузу');
    } else if (st === 'running' && this.wasInterrupted) {
      this.wasInterrupted = false;
      this._logInterruption('resumed', 'Запись продолжилась');
    }
  }

  _onTrackEnded() {
    if (!this.running || this.stopping) return;
    this.engine?.flush('interrupted');
    this._logInterruption('track-ended', 'Микрофон отключился');
    this.cb.onMicLost?.();
  }

  async stop() {
    if (!this.running || this.stopping) return this.session;
    this.stopping = true;
    this.running = false;

    if (this.checkpointTimer) {
      clearInterval(this.checkpointTimer);
      this.checkpointTimer = null;
    }

    document.removeEventListener('visibilitychange', this._boundVis);
    window.removeEventListener('pagehide', this._boundPageHide);

    // Сбрасываем незаконченный клип и последнее окно графика.
    this.engine?.flush('stop');
    this._cleanupAudioOnly();
    await this._releaseWakeLock();

    if (this.session) {
      this.session.endedAt = Date.now();
      this.session.active = false;
      const finalSnap = this._sessionSnapshot();
      this.writeQueue = this.writeQueue.then(() => putSession(finalSnap));
    }

    try {
      await this.writeQueue;
    } catch {
      // уже залогировано
    }

    const finished = this.session;
    this.session = null;
    this.engine = null;
    this.resampler = null;
    this.stopping = false;
    return finished;
  }

  _cleanupAudioOnly() {
    if (this.processor) {
      try {
        if (this.usingWorklet && this.processor.port) {
          this.processor.port.onmessage = null;
          this.processor.port.postMessage('stop');
        } else {
          this.processor.onaudioprocess = null;
        }
        this.processor.disconnect();
      } catch {}
      this.processor = null;
    }
    if (this.source) {
      try { this.source.disconnect(); } catch {}
      this.source = null;
    }
    if (this.silentGain) {
      try { this.silentGain.disconnect(); } catch {}
      this.silentGain = null;
    }
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        t.onended = null;
        t.onmute = null;
        t.onunmute = null;
        try { t.stop(); } catch {}
      }
      this.stream = null;
    }
    if (this.ctx) {
      this.ctx.onstatechange = null;
      try { this.ctx.close(); } catch {}
      this.ctx = null;
    }
  }
}

// Короткая 5-секундная проверка микрофона перед сном.
export class MicTester {
  constructor() {
    this.running = false;
    this.ctx = null;
    this.stream = null;
    this.raf = null;
    this.stopTimer = null;
  }

  async start({ durationSec = 5, onLevel, onDone }) {
    this.stop();
    const AudioCtx = getAudioContextCtor();
    if (!AudioCtx) throw new Error('Браузер не поддерживает Web Audio.');

    // Синхронно внутри нажатия пользователя.
    const ctx = new AudioCtx();
    this.ctx = ctx;
    try {
      const p = ctx.resume();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {}

    let stream;
    try {
      stream = await openMicrophoneStream();
    } catch (err) {
      this.stop();
      throw err;
    }
    this.stream = stream;
    if (ctx.state !== 'running') {
      try { await ctx.resume(); } catch {}
    }

    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    const silent = ctx.createGain();
    silent.gain.value = 0;
    source.connect(analyser);
    analyser.connect(silent);
    silent.connect(ctx.destination);

    const buf = new Float32Array(analyser.fftSize);
    const startedAt = performance.now();
    this.running = true;

    const tick = () => {
      if (!this.running) return;
      analyser.getFloatTimeDomainData(buf);
      const db = frameDb(buf);
      const elapsed = (performance.now() - startedAt) / 1000;
      const remaining = Math.max(0, durationSec - elapsed);
      onLevel?.({ db, elapsed, remaining });
      if (elapsed >= durationSec) {
        this.stop();
        onDone?.();
        return;
      }
      this.raf = requestAnimationFrame(tick);
    };

    this.raf = requestAnimationFrame(tick);
    this.stopTimer = window.setTimeout(() => {
      if (this.running) {
        this.stop();
        onDone?.();
      }
    }, durationSec * 1000 + 250);
  }

  stop() {
    this.running = false;
    if (this.raf) { cancelAnimationFrame(this.raf); this.raf = null; }
    if (this.stopTimer) { clearTimeout(this.stopTimer); this.stopTimer = null; }
    if (this.stream) {
      for (const t of this.stream.getTracks()) {
        try { t.stop(); } catch {}
      }
      this.stream = null;
    }
    if (this.ctx) {
      try { this.ctx.close(); } catch {}
      this.ctx = null;
    }
  }
}
