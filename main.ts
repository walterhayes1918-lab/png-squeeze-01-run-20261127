// png-squeeze-01-run-20261127 — lossless PNG recompressor.
//
// Reads 8 RGBA screenshots (1280x720) and rewrites each as the smallest
// lossless PNG it can find: colour-type reduction (palette / grey / grey+alpha
// / RGB / RGBA, with tRNS where it is exact), per-row filter choice, and
// zlib level 9. Only Node built-ins. Deterministic: no clock, no environment
// input beyond the input/output directories.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as ZLIB } from 'node:zlib';

const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CHAN = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- Paeth
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p >= a ? p - a : a - p;
  const pb = p >= b ? p - b : b - p;
  const pc = p >= c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ------------------------------------------------------- PNG -> RGBA decode
function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk header');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('truncated chunk');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`bad CRC on ${type}`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('duplicate IHDR');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = {
        width: dv.getUint32(0),
        height: dv.getUint32(4),
        depth: data[8],
        colourType: data[9],
        interlace: data[12],
      };
      if (header.depth !== 8) throw new Error('bit depth is not 8');
      if (!(header.colourType in CHAN)) throw new Error('unsupported colour type');
      if (header.interlace !== 0) throw new Error('interlaced PNG');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatParts.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!ended || header === null || idatParts.length === 0) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHAN[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const idat = idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts);
  const raw = inflateSync(idat, { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to wrong length');

  // Unfilter rows into samples.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`bad filter type ${ft} on row ${y}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        samples[o + i] = raw[src + i] + ((a + b) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }

  // Expand samples to RGBA.
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] =
        ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ------------------------------------------------------------ row filtering
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

// Cost of a filtered row: sum over bytes of log2(1 + |byte|) with the byte
// read as signed. This entropy-flavoured cost picks better filters than a
// plain sum of absolute values on these screenshots.
const LOG_COST = new Float64Array(256);
for (let v = 0; v < 256; v++) {
  const a = v < 128 ? v : 256 - v;
  LOG_COST[v] = a === 0 ? 0 : Math.log2(1 + a);
}
function logCost(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) s += LOG_COST[row[i]];
  return s;
}

// Filter the whole image: per row, the filter type with the lowest signed
// cost (lowest type wins a tie); or one fixed type for every row.
function filterImage(samples, width, height, bpp, mode) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (mode === 'minsum') {
    const trial = [];
    for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      let bestType = 0;
      let bestCost = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRowInto(t, cur, prev, bpp, trial[t]);
        const c = logCost(trial[t]);
        if (c < bestCost) {
          bestCost = c;
          bestType = t;
        }
      }
      raw[y * (stride + 1)] = bestType;
      raw.set(trial[bestType], y * (stride + 1) + 1);
    }
  } else {
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      raw[y * (stride + 1)] = mode;
      filterRowInto(mode, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    }
  }
  return raw;
}

// ------------------------------------------------------------ PNG assembly
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function ihdrData(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function assemblePng(width, height, colourType, idat, palette, trns) {
  const parts = [new Uint8Array(SIG)];
  parts.push(chunk('IHDR', ihdrData(width, height, colourType)));
  if (palette !== null) parts.push(chunk('PLTE', palette));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return Buffer.concat(parts);
}

// ------------------------------------------------- image analysis & candidates
function analyse(rgba) {
  const n = rgba.length / 4;
  let grey = true;
  let opaque = true;
  const colours = new Map();
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) opaque = false;
    if (colours.size <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!colours.has(key)) colours.set(key, colours.size);
    }
  }
  return { n, grey, opaque, colours, paletteSize: colours.size };
}

// A tRNS key for colour types 0/2 is exact only when every pixel showing
// that sample value is transparent and every transparent pixel shows it.
function findTrnsKey(rgba, grey) {
  let key = -1;
  let keyOpaque = false;
  let otherTransparent = false;
  const n = rgba.length / 4;
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    const k = grey ? r : (r << 16) | (g << 8) | b;
    if (a === 0) {
      if (key === -1) key = k;
      else if (key !== k) otherTransparent = true;
    } else if (key !== -1 && k === key) {
      keyOpaque = true;
    }
  }
  if (key === -1 || keyOpaque || otherTransparent) return -1;
  // A pixel with the key value but opaque would have set keyOpaque above
  // only if seen after the key was found; re-scan is unnecessary: opaque
  // pixels with value `key` seen before any transparent pixel are missed,
  // so check once more from the start.
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    const k = grey ? r : (r << 16) | (g << 8) | b;
    if (k === key && a !== 0) return -1;
    if (a === 0 && k !== key) return -1;
  }
  return key;
}

// Build one candidate encoding (samples + colour type + palette + tRNS) and
// return its smallest PNG bytes. Six filter strategies are tried (the five
// fixed filters plus per-row minimum log-cost); they are screened with a
// fast level-6 deflate, whose ranking matches level 9 on this image family,
// and the best two are re-deflated at level 9 under both the default and
// the filtered strategy. All work is bounded and deterministic.
function encodeCandidate(width, height, samples, bpp, colourType, palette, trns) {
  const raws = [];
  for (let t = 0; t < 5; t++) raws.push(filterImage(samples, width, height, bpp, t));
  raws.push(filterImage(samples, width, height, bpp, 'minsum'));
  const screened = raws.map((raw) => ({ raw, l6: deflateSync(raw, { level: 6 }).length }));
  screened.sort((a, b) => a.l6 - b.l6);
  let best = null;
  for (const { raw } of screened.slice(0, 2)) {
    for (const strategy of [ZLIB.Z_DEFAULT_STRATEGY, ZLIB.Z_FILTERED]) {
      const png = assemblePng(
        width,
        height,
        colourType,
        deflateSync(raw, { level: 9, strategy }),
        palette,
        trns,
      );
      if (best === null || png.length < best.length) best = png;
    }
  }
  return best;
}

function encodeBest(rgba, width, height) {
  const { n, grey, opaque, colours, paletteSize } = analyse(rgba);
  let best = null;
  const keep = (png) => {
    if (png !== null && (best === null || png.length < best.length)) best = png;
  };

  // Palette candidate (flat images: at most 256 distinct RGBA colours).
  if (paletteSize <= 256) {
    const palette = new Uint8Array(paletteSize * 3);
    const alphas = new Uint8Array(paletteSize);
    for (const [key, idx] of colours) {
      palette[idx * 3] = (key >>> 24) & 0xff;
      palette[idx * 3 + 1] = (key >>> 16) & 0xff;
      palette[idx * 3 + 2] = (key >>> 8) & 0xff;
      alphas[idx] = key & 0xff;
    }
    const samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const key = (rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3];
      samples[i] = colours.get(key);
    }
    let trns = null;
    if (!opaque) {
      let last = paletteSize - 1;
      while (last > 0 && alphas[last] === 255) last--;
      trns = alphas.subarray(0, last + 1);
    }
    keep(encodeCandidate(width, height, samples, 1, 3, palette, trns));
  }

  // Grey candidate.
  if (grey) {
    const samples = new Uint8Array(n);
    for (let i = 0; i < n; i++) samples[i] = rgba[i * 4];
    if (opaque) {
      keep(encodeCandidate(width, height, samples, 1, 0, null, null));
    } else {
      const key = findTrnsKey(rgba, true);
      if (key !== -1) {
        const trns = new Uint8Array([0, key]);
        keep(encodeCandidate(width, height, samples, 1, 0, null, trns));
      }
      const ga = new Uint8Array(n * 2);
      for (let i = 0; i < n; i++) {
        ga[i * 2] = rgba[i * 4];
        ga[i * 2 + 1] = rgba[i * 4 + 3];
      }
      keep(encodeCandidate(width, height, ga, 2, 4, null, null));
    }
    return best;
  }

  // Colour candidate: RGB when opaque, RGBA otherwise (plus exact tRNS).
  if (opaque) {
    const samples = new Uint8Array(n * 3);
    for (let i = 0, s = 0; i < n; i++, s += 3) {
      samples[s] = rgba[i * 4];
      samples[s + 1] = rgba[i * 4 + 1];
      samples[s + 2] = rgba[i * 4 + 2];
    }
    keep(encodeCandidate(width, height, samples, 3, 2, null, null));
  } else {
    const key = findTrnsKey(rgba, false);
    if (key !== -1) {
      const samples = new Uint8Array(n * 3);
      for (let i = 0, s = 0; i < n; i++, s += 3) {
        samples[s] = rgba[i * 4];
        samples[s + 1] = rgba[i * 4 + 1];
        samples[s + 2] = rgba[i * 4 + 2];
      }
      const trns = new Uint8Array([
        0, (key >>> 16) & 0xff,
        0, (key >>> 8) & 0xff,
        0, key & 0xff,
      ]);
      keep(encodeCandidate(width, height, samples, 3, 2, null, trns));
    }
    keep(encodeCandidate(width, height, rgba, 4, 6, null, null));
  }
  return best;
}

// ------------------------------------------------------------------- main
const IN = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(IN).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(IN, id, 'image.png'))));
  const png = encodeBest(image.rgba, image.width, image.height);
  mkdirSync(join(OUT, id), { recursive: true });
  writeFileSync(join(OUT, id, 'image.png'), png);
}
