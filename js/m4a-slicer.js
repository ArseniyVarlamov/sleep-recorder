// Потоковый разбор M4A/MP4 (формат встроенного Диктофона iPhone) без загрузки всего файла в RAM.
// Читает только заголовок moov через Blob.slice(), нарезает аудиодорожку на мини-MP4 по ~45 секунд
// (с сохранением оригинального stsd — работает и для AAC, и для ALAC) и отдаёт их по одному в decodeAudioData.

function readFourCC(view, off) {
  return (
    String.fromCharCode(view.getUint8(off)) +
    String.fromCharCode(view.getUint8(off + 1)) +
    String.fromCharCode(view.getUint8(off + 2)) +
    String.fromCharCode(view.getUint8(off + 3))
  );
}

function writeFourCC(view, off, str) {
  for (let i = 0; i < 4; i++) view.setUint8(off + i, str.charCodeAt(i));
}

function readUint64(view, off) {
  const hi = view.getUint32(off, false);
  const lo = view.getUint32(off + 4, false);
  return hi * 4294967296 + lo;
}

// Проходит дочерние боксы внутри буфера [start, end).
function iterBoxes(bytes, start, end) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const list = [];
  let off = start;
  while (off + 8 <= end) {
    let size = view.getUint32(off, false);
    const type = readFourCC(view, off + 4);
    let hdr = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      size = readUint64(view, off + 8);
      hdr = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < hdr || off + size > end) break;
    list.push({ type, start: off, dataStart: off + hdr, end: off + size, size });
    off += size;
  }
  return list;
}

function findBox(bytes, start, end, type) {
  for (const b of iterBoxes(bytes, start, end)) {
    if (b.type === type) return b;
  }
  return null;
}

// Ищет ftyp и moov на верхнем уровне File/Blob, читая по 16 байт на бокс (не трогая mdat).
export async function findTopLevelMoov(file) {
  const total = file.size;
  let off = 0;
  let ftypBytes = null;
  let moovBox = null;
  let safety = 0;

  while (off + 8 <= total && safety++ < 256) {
    const hdrBuf = await file.slice(off, Math.min(total, off + 16)).arrayBuffer();
    const hdrView = new DataView(hdrBuf);
    let size = hdrView.getUint32(0, false);
    const type = readFourCC(hdrView, 4);
    let hdrLen = 8;
    if (size === 1) {
      if (hdrBuf.byteLength < 16) return null;
      size = readUint64(hdrView, 8);
      hdrLen = 16;
    } else if (size === 0) {
      size = total - off;
    }
    if (size < hdrLen || off + size > total) return null;

    if (type === 'ftyp' && !ftypBytes && size <= 1024) {
      ftypBytes = new Uint8Array(await file.slice(off, off + size).arrayBuffer());
    } else if (type === 'moov') {
      moovBox = { offset: off, size, hdrLen };
      if (ftypBytes) break;
    }
    off += size;
  }

  if (!ftypBytes || !moovBox) return null;
  // Защита от повреждённого файла с гигантским moov (> 64 МБ).
  if (moovBox.size > 64 * 1024 * 1024) return null;

  const moovBytes = new Uint8Array(
    await file.slice(moovBox.offset, moovBox.offset + moovBox.size).arrayBuffer()
  );
  return { ftypBytes, moovBytes };
}

// Разбирает moov и возвращает индекс всех сэмплов первой аудиодорожки.
export function parseMoovAudioTrack(moovBytes, ftypBytes) {
  const moovBoxes = iterBoxes(moovBytes, 8, moovBytes.byteLength);
  const view = new DataView(moovBytes.buffer, moovBytes.byteOffset, moovBytes.byteLength);

  for (const trak of moovBoxes) {
    if (trak.type !== 'trak') continue;
    const mdia = findBox(moovBytes, trak.dataStart, trak.end, 'mdia');
    if (!mdia) continue;

    const hdlr = findBox(moovBytes, mdia.dataStart, mdia.end, 'hdlr');
    if (!hdlr || hdlr.end - hdlr.dataStart < 12) continue;
    const handlerType = readFourCC(view, hdlr.dataStart + 8);
    if (handlerType !== 'soun') continue;

    const mdhd = findBox(moovBytes, mdia.dataStart, mdia.end, 'mdhd');
    if (!mdhd) continue;
    const mdhdVer = view.getUint8(mdhd.dataStart);
    const timescale = mdhdVer === 1
      ? view.getUint32(mdhd.dataStart + 20, false)
      : view.getUint32(mdhd.dataStart + 12, false);
    if (!timescale) continue;

    const minf = findBox(moovBytes, mdia.dataStart, mdia.end, 'minf');
    if (!minf) continue;
    const stbl = findBox(moovBytes, minf.dataStart, minf.end, 'stbl');
    if (!stbl) continue;

    const stsd = findBox(moovBytes, stbl.dataStart, stbl.end, 'stsd');
    const stts = findBox(moovBytes, stbl.dataStart, stbl.end, 'stts');
    const stsc = findBox(moovBytes, stbl.dataStart, stbl.end, 'stsc');
    const stsz = findBox(moovBytes, stbl.dataStart, stbl.end, 'stsz');
    const stco = findBox(moovBytes, stbl.dataStart, stbl.end, 'stco');
    const co64 = findBox(moovBytes, stbl.dataStart, stbl.end, 'co64');
    if (!stsd || !stts || !stsc || !stsz || (!stco && !co64)) continue;

    // 1. stsz: размеры каждого сэмпла.
    const uniformSize = view.getUint32(stsz.dataStart + 4, false);
    const sampleCount = view.getUint32(stsz.dataStart + 8, false);
    if (!sampleCount || sampleCount > 10_000_000) continue;

    const sampleSizes = new Uint32Array(sampleCount);
    if (uniformSize > 0) {
      sampleSizes.fill(uniformSize);
    } else {
      let p = stsz.dataStart + 12;
      for (let i = 0; i < sampleCount; i++) {
        sampleSizes[i] = view.getUint32(p, false);
        p += 4;
      }
    }

    // 2. stts: длительности сэмплов в единицах timescale.
    const sttsCount = view.getUint32(stts.dataStart + 4, false);
    const sampleDeltas = new Uint32Array(sampleCount);
    let sIdx = 0;
    let totalDurationTicks = 0;
    let tp = stts.dataStart + 8;
    for (let i = 0; i < sttsCount && sIdx < sampleCount; i++) {
      const cnt = view.getUint32(tp, false);
      const delta = view.getUint32(tp + 4, false);
      tp += 8;
      const limit = Math.min(sampleCount, sIdx + cnt);
      for (; sIdx < limit; sIdx++) {
        sampleDeltas[sIdx] = delta;
        totalDurationTicks += delta;
      }
    }

    // 3. stco / co64: смещения чанков в файле.
    const chunkOffsets = [];
    if (stco) {
      const nChunks = view.getUint32(stco.dataStart + 4, false);
      let cp = stco.dataStart + 8;
      for (let i = 0; i < nChunks; i++) {
        chunkOffsets.push(view.getUint32(cp, false));
        cp += 4;
      }
    } else {
      const nChunks = view.getUint32(co64.dataStart + 4, false);
      let cp = co64.dataStart + 8;
      for (let i = 0; i < nChunks; i++) {
        chunkOffsets.push(readUint64(view, cp));
        cp += 8;
      }
    }
    if (chunkOffsets.length === 0) continue;

    // 4. stsc: раскладываем сэмплы по чанкам → получаем точное смещение каждого сэмпла в файле.
    const stscCount = view.getUint32(stsc.dataStart + 4, false);
    const stscEntries = [];
    let sp = stsc.dataStart + 8;
    for (let i = 0; i < stscCount; i++) {
      stscEntries.push({
        firstChunk: view.getUint32(sp, false), // 1-based
        samplesPerChunk: view.getUint32(sp + 4, false),
      });
      sp += 12;
    }

    const sampleOffsets = new Float64Array(sampleCount);
    let curSample = 0;
    for (let e = 0; e < stscEntries.length && curSample < sampleCount; e++) {
      const startChunk = stscEntries[e].firstChunk;
      const endChunk = e + 1 < stscEntries.length
        ? stscEntries[e + 1].firstChunk - 1
        : chunkOffsets.length;
      const spc = stscEntries[e].samplesPerChunk;
      for (let ch = startChunk; ch <= endChunk && curSample < sampleCount; ch++) {
        let byteOff = chunkOffsets[ch - 1];
        for (let k = 0; k < spc && curSample < sampleCount; k++) {
          sampleOffsets[curSample] = byteOff;
          byteOff += sampleSizes[curSample];
          curSample++;
        }
      }
    }

    if (curSample !== sampleCount) continue;

    return {
      ftypBytes: ftypBytes.slice(),
      stsdBox: moovBytes.slice(stsd.start, stsd.end),
      timescale,
      sampleCount,
      sampleSizes,
      sampleDeltas,
      sampleOffsets,
      totalDurationTicks,
      durationSec: totalDurationTicks / timescale,
    };
  }

  return null;
}

// Собирает минимальный валидный бокс MP4 с 4-байтным заголовком.
function makeBox(type, parts) {
  let payloadLen = 0;
  for (const p of parts) payloadLen += p.byteLength;
  const out = new Uint8Array(8 + payloadLen);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.byteLength, false);
  writeFourCC(view, 4, type);
  let off = 8;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function makeFullBox(type, version, flags, payload) {
  const hdr = new Uint8Array(4);
  hdr[0] = version & 0xff;
  hdr[1] = (flags >> 16) & 0xff;
  hdr[2] = (flags >> 8) & 0xff;
  hdr[3] = flags & 0xff;
  return makeBox(type, [hdr, payload]);
}

function buildStts(deltas, startIdx, count) {
  const runs = [];
  let i = 0;
  while (i < count) {
    const d = deltas[startIdx + i];
    let n = 1;
    while (i + n < count && deltas[startIdx + i + n] === d) n++;
    runs.push([n, d]);
    i += n;
  }
  const payload = new Uint8Array(4 + runs.length * 8);
  const v = new DataView(payload.buffer);
  v.setUint32(0, runs.length, false);
  for (let r = 0; r < runs.length; r++) {
    v.setUint32(4 + r * 8, runs[r][0], false);
    v.setUint32(8 + r * 8, runs[r][1], false);
  }
  return makeFullBox('stts', 0, 0, payload);
}

function buildStsc(count) {
  const payload = new Uint8Array(4 + 12);
  const v = new DataView(payload.buffer);
  v.setUint32(0, 1, false);
  v.setUint32(4, 1, false);
  v.setUint32(8, count, false);
  v.setUint32(12, 1, false);
  return makeFullBox('stsc', 0, 0, payload);
}

function buildStsz(sizes, startIdx, count) {
  const payload = new Uint8Array(8 + count * 4);
  const v = new DataView(payload.buffer);
  v.setUint32(0, 0, false);
  v.setUint32(4, count, false);
  for (let i = 0; i < count; i++) {
    v.setUint32(8 + i * 4, sizes[startIdx + i], false);
  }
  return makeFullBox('stsz', 0, 0, payload);
}

function buildStco(mdatDataOffset) {
  const payload = new Uint8Array(8);
  const v = new DataView(payload.buffer);
  v.setUint32(0, 1, false);
  v.setUint32(4, mdatDataOffset, false);
  return makeFullBox('stco', 0, 0, payload);
}

function buildMvhd(timescale, duration) {
  const p = new Uint8Array(96);
  const v = new DataView(p.buffer);
  v.setUint32(8, timescale, false);
  v.setUint32(12, duration, false);
  v.setUint32(16, 0x00010000, false); // rate 1.0
  v.setUint16(20, 0x0100, false);     // volume 1.0
  // identity matrix
  v.setUint32(32, 0x00010000, false);
  v.setUint32(48, 0x00010000, false);
  v.setUint32(64, 0x40000000, false);
  v.setUint32(92, 2, false);          // next_track_ID
  return makeFullBox('mvhd', 0, 0, p);
}

function buildTkhd(duration) {
  const p = new Uint8Array(80);
  const v = new DataView(p.buffer);
  v.setUint32(8, 1, false);           // track_ID
  v.setUint32(16, duration, false);
  v.setUint16(32, 0x0100, false);     // volume 1.0
  v.setUint32(36, 0x00010000, false);
  v.setUint32(52, 0x00010000, false);
  v.setUint32(68, 0x40000000, false);
  return makeFullBox('tkhd', 0, 3, p); // flags=3 (enabled + in_movie)
}

function buildMdhd(timescale, duration) {
  const p = new Uint8Array(20);
  const v = new DataView(p.buffer);
  v.setUint32(8, timescale, false);
  v.setUint32(12, duration, false);
  v.setUint16(16, 0x55c4, false);     // 'und'
  return makeFullBox('mdhd', 0, 0, p);
}

function buildHdlr() {
  const p = new Uint8Array(21);
  const v = new DataView(p.buffer);
  writeFourCC(v, 4, 'soun');
  return makeFullBox('hdlr', 0, 0, p);
}

function buildSmhd() {
  return makeFullBox('smhd', 0, 0, new Uint8Array(4));
}

function buildDinf() {
  const url = makeFullBox('url ', 0, 1, new Uint8Array(0));
  const drefPayload = new Uint8Array(4 + url.byteLength);
  new DataView(drefPayload.buffer).setUint32(0, 1, false);
  drefPayload.set(url, 4);
  const dref = makeFullBox('dref', 0, 0, drefPayload);
  return makeBox('dinf', [dref]);
}

// Упаковывает сэмплы [startIdx, startIdx + count) и их сырые байты в валидный мини-M4A ArrayBuffer.
export function buildMiniM4a(track, startIdx, count, samplePayloadBytes) {
  let durationTicks = 0;
  for (let i = 0; i < count; i++) durationTicks += track.sampleDeltas[startIdx + i];

  const stts = buildStts(track.sampleDeltas, startIdx, count);
  const stsc = buildStsc(count);
  const stsz = buildStsz(track.sampleSizes, startIdx, count);
  const stcoPlaceholder = buildStco(0);
  const stbl = makeBox('stbl', [track.stsdBox, stts, stsc, stsz, stcoPlaceholder]);
  const minf = makeBox('minf', [buildSmhd(), buildDinf(), stbl]);
  const mdia = makeBox('mdia', [buildMdhd(track.timescale, durationTicks), buildHdlr(), minf]);
  const trak = makeBox('trak', [buildTkhd(durationTicks), mdia]);
  const moov = makeBox('moov', [buildMvhd(track.timescale, durationTicks), trak]);

  const mdatHeaderOffset = track.ftypBytes.byteLength + moov.byteLength;
  const mdatDataOffset = mdatHeaderOffset + 8;

  // Подставляем реальный offset mdat в самый конец moov (последние 4 байта — значение stco!).
  new DataView(moov.buffer, moov.byteOffset, moov.byteLength).setUint32(
    moov.byteLength - 4,
    mdatDataOffset,
    false
  );

  const totalBytes = mdatDataOffset + samplePayloadBytes.byteLength;
  const out = new Uint8Array(totalBytes);
  out.set(track.ftypBytes, 0);
  out.set(moov, track.ftypBytes.byteLength);
  const mdatView = new DataView(out.buffer, mdatHeaderOffset, 8);
  mdatView.setUint32(0, 8 + samplePayloadBytes.byteLength, false);
  writeFourCC(mdatView, 4, 'mdat');
  out.set(samplePayloadBytes, mdatDataOffset);

  return { buffer: out.buffer, durationTicks };
}

// Считывает сэмплы [startIdx, startIdx + count) из File, объединяя смежные участки в минимальное число slice().
export async function readSampleSlice(file, track, startIdx, count) {
  let totalBytes = 0;
  const runs = [];
  for (let i = 0; i < count; i++) {
    const off = track.sampleOffsets[startIdx + i];
    const sz = track.sampleSizes[startIdx + i];
    totalBytes += sz;
    const prev = runs.length > 0 ? runs[runs.length - 1] : null;
    if (prev && prev.end === off) {
      prev.end += sz;
    } else {
      runs.push({ start: off, end: off + sz });
    }
  }

  const out = new Uint8Array(totalBytes);
  let dst = 0;
  for (const r of runs) {
    const buf = await file.slice(r.start, r.end).arrayBuffer();
    out.set(new Uint8Array(buf), dst);
    dst += buf.byteLength;
  }
  return out;
}

// Пытается открыть File как потоковый M4A/MP4. Возвращает track или null (если это не M4A/MP4).
export async function openM4aTrack(file) {
  if (!file || file.size < 64) return null;
  try {
    const top = await findTopLevelMoov(file);
    if (!top) return null;
    return parseMoovAudioTrack(top.moovBytes, top.ftypBytes);
  } catch {
    return null;
  }
}
