// График громкости за ночь на Canvas с учётом Retina (devicePixelRatio).

import { formatTime, formatTimeWithSec } from './settings.js';

export function drawLoudnessChart(canvas, session, clips = []) {
  if (!canvas || !session) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(240, Math.round(rect.width || 320));
  const cssH = Math.max(110, Math.round(rect.height || 136));

  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);

  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  const levels = Array.isArray(session.levels) ? session.levels : [];
  const padL = 10;
  const padR = 10;
  const padT = 14;
  const padB = 26;
  const plotW = cssW - padL - padR;
  const plotH = cssH - padT - padB;

  const startT = session.startedAt || (levels[0] ? levels[0].t : 0);
  const endT = Math.max(
    session.endedAt || (levels.length ? levels[levels.length - 1].t : 0),
    levels.length ? levels[levels.length - 1].t : 0,
    startT + 1000
  );
  const spanT = endT - startT;

  if (levels.length < 2 || spanT < 45_000) {
    ctx.fillStyle = 'rgba(154, 163, 186, 0.72)';
    ctx.font = '13px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Запись короткая — график появится от 1 минуты', cssW / 2, cssH / 2);
    return;
  }

  // Диапазон дБ: берём от фона (или минимума) до максимума с запасом.
  let minDb = session.floorDb != null ? session.floorDb - 4 : -75;
  let maxDb = -15;
  for (const pt of levels) {
    if (pt.avgDb < minDb) minDb = pt.avgDb - 2;
    if (pt.maxDb > maxDb) maxDb = pt.maxDb + 2;
  }
  minDb = Math.max(-85, Math.min(minDb, maxDb - 25));
  maxDb = Math.min(0, Math.max(maxDb, minDb + 25));

  const xOf = (t) => padL + Math.max(0, Math.min(1, (t - startT) / spanT)) * plotW;
  const yOf = (db) => {
    const norm = Math.max(0, Math.min(1, (db - minDb) / (maxDb - minDb)));
    return padT + (1 - norm) * plotH;
  };

  // Мягкие горизонтальные линии сетки.
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 2; i++) {
    const y = Math.round(padT + (plotH * i) / 2) + 0.5;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
  }

  // Линия фона комнаты, если откалиброван.
  if (typeof session.floorDb === 'number') {
    const fy = yOf(session.floorDb);
    ctx.save();
    ctx.setLineDash([3, 4]);
    ctx.strokeStyle = 'rgba(154, 163, 186, 0.25)';
    ctx.beginPath();
    ctx.moveTo(padL, fy);
    ctx.lineTo(padL + plotW, fy);
    ctx.stroke();
    ctx.restore();
  }

  // Прореживаем точки, если ночь длинная, сохраняя пики в каждом пиксельном столбце.
  const maxCols = Math.max(40, Math.floor(plotW / 2));
  let pts = levels;
  if (levels.length > maxCols) {
    const step = levels.length / maxCols;
    pts = [];
    for (let i = 0; i < maxCols; i++) {
      const from = Math.floor(i * step);
      const to = Math.min(levels.length, Math.floor((i + 1) * step));
      let avgSum = 0;
      let peak = -200;
      let tMid = levels[from].t;
      const count = Math.max(1, to - from);
      for (let j = from; j < to; j++) {
        avgSum += levels[j].avgDb;
        if (levels[j].maxDb > peak) peak = levels[j].maxDb;
      }
      tMid = levels[Math.floor((from + to - 1) / 2)].t;
      pts.push({ t: tMid, avgDb: avgSum / count, maxDb: peak });
    }
  }

  // Пики громкости — тонкие вертикальные штрихи.
  ctx.strokeStyle = 'rgba(230, 184, 115, 0.35)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (const pt of pts) {
    const x = xOf(pt.t);
    ctx.moveTo(x, yOf(pt.avgDb));
    ctx.lineTo(x, yOf(pt.maxDb));
  }
  ctx.stroke();

  // Заливка среднего фона.
  const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
  grad.addColorStop(0, 'rgba(230, 184, 115, 0.26)');
  grad.addColorStop(1, 'rgba(230, 184, 115, 0.02)');

  const firstX = xOf(pts[0].t);
  const firstY = yOf(pts[0].avgDb);
  ctx.beginPath();
  ctx.moveTo(padL, padT + plotH);
  ctx.lineTo(padL, firstY);
  if (firstX > padL + 1) ctx.lineTo(firstX, firstY);
  for (const pt of pts) ctx.lineTo(xOf(pt.t), yOf(pt.avgDb));
  ctx.lineTo(xOf(pts[pts.length - 1].t), padT + plotH);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  // Линия средней громкости.
  ctx.beginPath();
  ctx.moveTo(padL, firstY);
  pts.forEach((pt) => {
    ctx.lineTo(xOf(pt.t), yOf(pt.avgDb));
  });
  ctx.strokeStyle = 'rgba(230, 184, 115, 0.85)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Отметки пойманных отрывков вверху.
  if (clips.length > 0) {
    ctx.fillStyle = '#f2c785';
    for (const c of clips) {
      const x = xOf(c.startedAt);
      const y = yOf(c.peakDb != null ? c.peakDb : maxDb);
      ctx.beginPath();
      ctx.arc(x, Math.max(padT + 3, Math.min(padT + plotH - 3, y)), 2.8, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Подписи времени по оси X.
  const fmtTick = spanT < 180_000 ? formatTimeWithSec : formatTime;
  ctx.fillStyle = 'rgba(154, 163, 186, 0.78)';
  ctx.font = '11px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.textBaseline = 'top';
  const labelY = padT + plotH + 8;

  ctx.textAlign = 'left';
  ctx.fillText(fmtTick(startT), padL, labelY);

  ctx.textAlign = 'center';
  ctx.fillText(fmtTick(startT + spanT / 2), padL + plotW / 2, labelY);

  ctx.textAlign = 'right';
  ctx.fillText(fmtTick(endT), padL + plotW, labelY);
}
