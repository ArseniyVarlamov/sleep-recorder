// График шума за ночь на Canvas с учётом Retina (devicePixelRatio).

import { formatTime, formatTimeWithSec } from './settings.js';

export function drawLoudnessChart(canvas, session, clips = []) {
  if (!canvas || !session) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(240, Math.round(rect.width || 320));
  const cssH = Math.max(110, Math.round(rect.height || 128));

  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);

  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  const levels = Array.isArray(session.levels) ? session.levels : [];
  const padL = 6;
  const padR = 6;
  const padT = 12;
  const padB = 24;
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
    ctx.fillStyle = 'rgba(142, 142, 147, 0.8)';
    ctx.font = '13px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Запись короче минуты, график появится на длинной записи', cssW / 2, cssH / 2);
    return;
  }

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

  // Горизонтальные линии сетки.
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 2; i++) {
    const y = Math.round(padT + (plotH * i) / 2) + 0.5;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + plotW, y);
    ctx.stroke();
  }

  // Прореживаем точки, если ночь длинная, сохраняя пики.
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
      const count = Math.max(1, to - from);
      for (let j = from; j < to; j++) {
        avgSum += levels[j].avgDb;
        if (levels[j].maxDb > peak) peak = levels[j].maxDb;
      }
      const tMid = levels[Math.floor((from + to - 1) / 2)].t;
      pts.push({ t: tMid, avgDb: avgSum / count, maxDb: peak });
    }
  }

  // Заливка под линией.
  const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
  grad.addColorStop(0, 'rgba(125, 122, 255, 0.28)');
  grad.addColorStop(1, 'rgba(125, 122, 255, 0.01)');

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

  // Линия уровня.
  ctx.beginPath();
  ctx.moveTo(padL, firstY);
  for (const pt of pts) {
    ctx.lineTo(xOf(pt.t), yOf(pt.avgDb));
  }
  ctx.strokeStyle = 'rgba(125, 122, 255, 0.9)';
  ctx.lineWidth = 1.6;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // Отметки пойманных отрывков.
  if (clips.length > 0) {
    ctx.fillStyle = '#ff453a';
    for (const c of clips) {
      const x = xOf(c.startedAt);
      const y = yOf(c.peakDb != null ? c.peakDb : maxDb);
      ctx.beginPath();
      ctx.arc(x, Math.max(padT + 3, Math.min(padT + plotH - 3, y)), 3, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Подписи времени по оси X.
  const fmtTick = spanT < 180_000 ? formatTimeWithSec : formatTime;
  ctx.fillStyle = 'rgba(142, 142, 147, 0.85)';
  ctx.font = '11px -apple-system, BlinkMacSystemFont, sans-serif';
  ctx.textBaseline = 'top';
  const labelY = padT + plotH + 7;

  ctx.textAlign = 'left';
  ctx.fillText(fmtTick(startT), padL, labelY);

  ctx.textAlign = 'center';
  ctx.fillText(fmtTick(startT + spanT / 2), padL + plotW / 2, labelY);

  ctx.textAlign = 'right';
  ctx.fillText(fmtTick(endT), padL + plotW, labelY);
}
