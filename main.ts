// Squeeze a PNG smaller, losslessly.
//
// One program answers a set of 8 screenshots in a single run: it reads
// /input/<id>/image.png, decodes it to RGBA, and writes the same pixels
// back as the smallest PNG it can find inside a fixed amount of work.
//
// How it earns its bytes, per image:
//   1. Analyse the pixels: whether every pixel is opaque, whether every
//      pixel is grey, and the distinct colours (up to 256).
//   2. Offer the image in several exact forms: palette forms (colour
//      type 3, entries ordered by count, by luminance, and by first
//      appearance, transparent entries first so tRNS stays short) when
//      it holds at most 256 colours, and a channel form (grey, grey
//      and alpha, RGB, or RGBA, with a tRNS key when one fully
//      transparent value can stand for the alpha channel).
//   3. Screen every form under several whole-image filter plans at
//      zlib level 6: every row unfiltered, every row one fixed filter,
//      and per-row choices by the minimum-sum heuristic and by the
//      fewest-distinct-byte-pairs heuristic. The smallest screened
//      total (zlib stream plus PLTE/tRNS chunk overhead) wins.
//   4. Run a brute-force filter search on the winning form: each row
//      tried under all five filters, each trial deflated at level 4
//      with the previous 32 KiB of chosen output as its dictionary,
//      keeping the smallest trial per row.
//   5. Compress both the screened winner and the brute-force result
//      at zlib level 9 (default and filtered strategies, and a second
//      memory level for the screened winner) and ship the smallest
//      complete PNG: IHDR, PLTE, tRNS, one IDAT holding one zlib
//      stream, IEND, every CRC correct.
//
// Deterministic by construction: the work per image is fixed by the
// image itself. Nothing here reads the clock, randomness, or any
// file outside /input and /output (besides the two directory
// variables the kit's starter uses), so two executions write
// byte-identical files. Node 22 standard library only.
import { constants, deflateSync, inflateSync } from 'node:zlib';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Of(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------- decoder
const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paethPredict(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function chunkType(bytes, at) {
  return String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
}

// Decode any PNG the contest accepts (bit depth 8, non-interlaced,
// colour types 0/2/3/4/6, chunks IHDR/PLTE/tRNS/IDAT/IEND) to RGBA.
// A fully transparent pixel keeps its colour: the expansion below
// carries every channel through, including for palette entries and
// tRNS-keyed pixels (whose alpha becomes 0 but whose colour stays).
function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('file too short for a PNG signature');
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let sawIdat = false;
  let idatClosed = false;
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk header');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk length overruns file');
    const type = chunkType(bytes, at);
    if (!/^[A-Za-z]{4}$/.test(type)) throw new Error('chunk type is not four letters');
    if (crc32Of(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' chunk CRC mismatch');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('duplicate IHDR');
      if (len !== 13) throw new Error('IHDR is not 13 bytes');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.width === 0 || header.height === 0) throw new Error('zero width or height');
      if (header.depth !== 8) throw new Error('bit depth is not 8');
      if (!(header.colourType in CHANNELS)) throw new Error('unsupported colour type ' + header.colourType);
      if (data[10] !== 0 || data[11] !== 0) throw new Error('compression or filter method is not 0');
      if (data[12] !== 0) throw new Error('interlaced PNG');
    } else if (type === 'PLTE') {
      if (header === null) throw new Error('PLTE before IHDR');
      if (header.colourType !== 3) throw new Error('PLTE with colour type ' + header.colourType);
      if (sawIdat) throw new Error('PLTE after IDAT');
      if (palette !== null) throw new Error('duplicate PLTE');
      if (len === 0 || len % 3 !== 0 || len > 768) throw new Error('bad PLTE length');
      palette = data;
    } else if (type === 'tRNS') {
      if (header === null) throw new Error('tRNS before IHDR');
      if (sawIdat) throw new Error('tRNS after IDAT');
      if (trns !== null) throw new Error('duplicate tRNS');
      const ct = header.colourType;
      if (ct === 3) {
        if (palette === null) throw new Error('tRNS before PLTE');
        if (len > palette.length / 3) throw new Error('tRNS longer than palette');
      } else if (ct === 0) {
        if (len !== 2) throw new Error('tRNS length wrong for grey');
        if (data[0] !== 0) throw new Error('tRNS grey sample over 255');
      } else if (ct === 2) {
        if (len !== 6) throw new Error('tRNS length wrong for RGB');
        for (let i = 0; i < 6; i += 2) if (data[i] !== 0) throw new Error('tRNS RGB sample over 255');
      } else throw new Error('tRNS with colour type ' + ct);
      trns = data;
    } else if (type === 'IDAT') {
      if (idatClosed) throw new Error('IDAT after other chunks');
      if (header.colourType === 3 && palette === null) throw new Error('IDAT before PLTE');
      sawIdat = true;
      idatParts.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) throw new Error('IEND is not empty');
      if (idatParts.length === 0) throw new Error('no IDAT');
      ended = true;
    } else {
      throw new Error('unsupported chunk ' + type);
    }
    if (type !== 'IDAT' && sawIdat && type !== 'IEND') idatClosed = true;
  }
  if (!ended) throw new Error('no IEND');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const joined = idatParts.length === 1 ? idatParts[0] : Buffer.concat(idatParts);
  const raw = inflateSync(joined, { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflated size ' + raw.length + ' != ' + expected);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('row ' + y + ' filter type ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = (raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0)) & 0xff;
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = (raw[src + i] + (y > 0 ? samples[p + i] : 0)) & 0xff;
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= bpp ? samples[o + i - bpp] : 0;
        const up = y > 0 ? samples[p + i] : 0;
        samples[o + i] = (raw[src + i] + ((left + up) >> 1)) & 0xff;
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = (raw[src + i] + paethPredict(a, b, c)) & 0xff;
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = g; rgba[d + 1] = g; rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s]; rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range at pixel ' + i);
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis
// One pass: opaque/grey flags plus the distinct colours (capped at 257,
// so a many-coloured image costs one pass and no more). Colours are
// keyed by their 32-bit word only as a grouping key; the recorded
// channels always come back from the bytes, never from the word, and
// every ordering below breaks ties on the channels, so the result
// does not depend on the machine's byte order.
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let aligned = rgba;
  if (rgba.byteOffset % 4 !== 0) aligned = rgba.slice();
  const words = new Uint32Array(aligned.buffer, aligned.byteOffset, n);
  let opaque = true;
  let grey = true;
  const byWord = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const w = words[i];
      const rec = byWord.get(w);
      if (rec === undefined) {
        if (byWord.size >= 256) { many = true; }
        else byWord.set(w, { r, g, b, a, count: 1, first: i, word: w });
      } else rec.count++;
    }
  }
  return { opaque, grey, colours: many ? null : [...byWord.values()] };
}

// The single fully-transparent colour a tRNS key can stand for, or
// null: every non-opaque pixel is alpha 0 of one value, and no opaque
// pixel shares that value.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

// ---------------------------------------------------------------- palette
function luminance(c) { return 299 * c.r + 587 * c.g + 114 * c.b; }
function rgbTie(a, b) {
  return (a.r - b.r) || (a.g - b.g) || (a.b - b.b) || (a.a - b.a);
}
function orderCompare(order, a, b) {
  if (order === 'count') return (b.count - a.count) || rgbTie(a, b);
  if (order === 'luminance') return (luminance(a) - luminance(b)) || rgbTie(a, b);
  return a.first - b.first; // 'first'
}

// Palette form: transparent entries first (so tRNS covers only the
// leading entries), then the rest in the chosen order.
function buildPalette(rgba, colours, order) {
  const transparent = [];
  const opaque = [];
  for (const c of colours) (c.a === 255 ? opaque : transparent).push(c);
  transparent.sort((a, b) => (a.a - b.a) || orderCompare(order, a, b));
  opaque.sort((a, b) => orderCompare(order, a, b));
  const entries = transparent.concat(opaque);
  const index = new Map();
  const plte = new Uint8Array(entries.length * 3);
  let trnsLen = 0;
  entries.forEach((c, i) => {
    index.set(c.word, i);
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) trnsLen = i + 1;
  });
  const trns = trnsLen === 0 ? null : Uint8Array.from(entries.slice(0, trnsLen), (c) => c.a);
  const n = rgba.length >>> 2;
  let aligned = rgba;
  if (rgba.byteOffset % 4 !== 0) aligned = rgba.slice();
  const words = new Uint32Array(aligned.buffer, aligned.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(words[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// ---------------------------------------------------------------- samples
function channelForm(rgba, info, key) {
  const n = rgba.length >>> 2;
  if (info.grey) {
    if (info.opaque || key !== null) {
      const out = new Uint8Array(n);
      for (let i = 0, d = 0; i < n; i++, d += 4) out[i] = rgba[d];
      const trns = key === null ? null : Uint8Array.of(0, key);
      return { colourType: 0, bpp: 1, samples: out, plte: null, trns };
    }
    const out = new Uint8Array(n * 2);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    return { colourType: 4, bpp: 2, samples: out, plte: null, trns: null };
  }
  if (info.opaque || key !== null) {
    const out = new Uint8Array(n * 3);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2];
    }
    const trns = key === null ? null : Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    return { colourType: 2, bpp: 3, samples: out, plte: null, trns };
  }
  return { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null };
}

// ---------------------------------------------------------------- filters
function filterRowInto(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
  } else if (type === 2) {
    if (prev === null) { out.set(cur); return; }
    for (let i = 0; i < n; i++) out[i] = (cur[i] - prev[i]) & 0xff;
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev === null ? 0 : prev[i];
      out[i] = (cur[i] - ((left + up) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = (cur[i] - paethPredict(a, b, c)) & 0xff;
    }
  }
}

// The PNG specification's minimum-sum heuristic cost: filtered bytes
// read as signed values, summed absolutely.
function signedCost(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// How many distinct neighbouring byte pairs a filtered row holds: a
// stand-in for how well a dictionary compressor will do on it.
const PAIR_SEEN = new Uint32Array(65536);
let pairStamp = 0;
function pairsCost(row) {
  pairStamp++;
  if (pairStamp === 0xffffffff) { PAIR_SEEN.fill(0); pairStamp = 1; }
  const stamp = pairStamp;
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (PAIR_SEEN[pair] !== stamp) { PAIR_SEEN[pair] = stamp; n++; }
  }
  return n;
}

function filterFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    raw[at] = type;
    filterRowInto(type, samples.subarray(y * stride, (y + 1) * stride),
      y === 0 ? null : samples.subarray((y - 1) * stride, y * stride), bpp,
      raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// One pass over the rows computing all five filtered trials; returns
// the minimum-sum-chosen raw and the fewest-pairs-chosen raw.
function filterAdaptivePair(samples, width, height, bpp) {
  const stride = width * bpp;
  const rawMin = new Uint8Array(height * (stride + 1));
  const rawPairs = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let bestMin = Infinity, typeMin = 0, bestPairs = Infinity, typePairs = 0;
    for (let t = 0; t < 5; t++) {
      filterRowInto(t, cur, prev, bpp, trials[t]);
      const sc = signedCost(trials[t]);
      if (sc < bestMin) { bestMin = sc; typeMin = t; }
      const pc = pairsCost(trials[t]);
      if (pc < bestPairs) { bestPairs = pc; typePairs = t; }
    }
    const at = y * (stride + 1);
    rawMin[at] = typeMin;
    rawMin.set(trials[typeMin], at + 1);
    rawPairs[at] = typePairs;
    rawPairs.set(trials[typePairs], at + 1);
  }
  return { minsum: rawMin, pairs: rawPairs };
}

// Brute force per row: each trial deflated at level 4 with the
// previous 32 KiB of chosen output as dictionary; the smallest
// stream wins the row. Fixed work: five small deflations per row.
function filterBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trials[t][0] = t;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let t = 0; t < 5; t++) filterRowInto(t, cur, prev, bpp, trials[t].subarray(1));
    const at = y * (stride + 1);
    let bestLen = Infinity, bestType = 0;
    const dict = at === 0 ? null : raw.subarray(Math.max(0, at - 32768), at);
    for (let t = 0; t < 5; t++) {
      const opts = dict === null
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: dict };
      const len = deflateSync(trials[t], opts).length;
      if (len < bestLen) { bestLen = len; bestType = t; }
    }
    raw.set(trials[bestType], at);
  }
  return raw;
}

// ---------------------------------------------------------------- assembly
function assemblePng(width, height, form, compressed) {
  const chunks = [];
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = form.colourType;
  chunks.push(['IHDR', ihdr]);
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', compressed]);
  chunks.push(['IEND', new Uint8Array(0)]);
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const ov = new DataView(out.buffer);
  out.set(PNG_SIG, 0);
  let at = 8;
  for (const [type, data] of chunks) {
    ov.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    ov.setUint32(at + 8 + data.length, crc32Of(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

const chunkOverhead = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

// ---------------------------------------------------------------- encode
function encodeImage(rgba, width, height) {
  const info = analyse(rgba);
  const key = info.opaque ? null : transparentKey(rgba, info.grey);
  const forms = [];
  if (info.colours !== null) {
    for (const order of ['count', 'luminance', 'first']) forms.push(buildPalette(rgba, info.colours, order));
  }
  forms.push(channelForm(rgba, info, key));

  let best = null;
  for (const form of forms) {
    const overhead = chunkOverhead(form);
    const adapt = filterAdaptivePair(form.samples, width, height, form.bpp);
    const trials = [
      filterFixed(form.samples, width, height, form.bpp, 0),
      adapt.minsum,
      adapt.pairs,
    ];
    if (form.bpp > 1) {
      trials.push(filterFixed(form.samples, width, height, form.bpp, 2));
      trials.push(filterFixed(form.samples, width, height, form.bpp, 4));
    }
    for (const raw of trials) {
      const total = deflateSync(raw, SCREEN_OPTS).length + overhead;
      if (best === null || total < best.screenBytes) best = { form, raw, screenBytes: total };
    }
  }

  const bruteRaw = filterBrute(best.form.samples, width, height, best.form.bpp);
  const combos = [
    [best.raw, 0, 8],
    [best.raw, 1, 8],
    [best.raw, 0, 9],
    [bruteRaw, 0, 8],
    [bruteRaw, 1, 8],
  ];
  let bestPng = null;
  let bestLen = Infinity;
  for (const [raw, strategy, memLevel] of combos) {
    const comp = deflateSync(raw, { level: 9, memLevel, strategy });
    const png = assemblePng(width, height, best.form,
      new Uint8Array(comp.buffer, comp.byteOffset, comp.length));
    if (png.length < bestLen) { bestLen = png.length; bestPng = png; }
  }
  return bestPng;
}

// ---------------------------------------------------------------- driver
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const inPath = join(I, id, 'image.png');
  if (!existsSync(inPath)) continue;
  const image = decodePng(new Uint8Array(readFileSync(inPath)));
  const png = encodeImage(image.rgba, image.width, image.height);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), png);
}
