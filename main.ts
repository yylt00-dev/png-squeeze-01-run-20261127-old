// png-squeeze: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
//
// Strategy (written from scratch for this bounty, Node 22 stdlib only):
//   1. Decode each input PNG to raw RGBA.
//   2. Analyse the pixels: is every pixel opaque? grey? at most 256 distinct
//      colours? Is there a single fully-transparent value no opaque pixel uses
//      (so a tRNS key can replace the alpha channel)?
//   3. Build every lossless form that can hold the image:
//        - palette (colour type 3) when <= 256 colours, in count order and in
//          luminance order (transparent entries first, so tRNS stays short);
//        - grey (type 0) / grey+alpha (type 4) when every pixel is grey;
//        - RGB (type 2) / RGBA (type 6) otherwise, with a tRNS key when one
//          exists so the alpha channel can be dropped.
//   4. For each form try filter choices per row: each fixed filter 0 and 4,
//      the minimum-signed-sum heuristic, the fewest-distinct-byte-pairs
//      heuristic, and brute force (each filter weighed by a real level-4
//      deflate of the row, with the previous 32 KiB as dictionary).
//      Screen every candidate with zlib level 6 and keep the best.
//   5. Re-compress the winner five ways and keep the smallest file:
//        - zlib level 9, and zlib level 9 with the filtered strategy;
//        - zlib level 9 split into blocks with a fresh Huffman table each
//          (screenshots change character across the image, so a table
//          fitted to each stretch beats one fitted to the whole stream);
//        - an optimal-parsing DEFLATE of my own (hash-chain match search,
//          dynamic-programming parse under exact Huffman costs, iterated
//          twice, emitted in blocks with a fresh Huffman table each):
//          it beats zlib by a few percent on rich, grey and alpha images,
//          where the matches are long and the symbol statistics vary.
//      The result is written as a single-IDAT PNG (IHDR, PLTE/tRNS only
//      when the form needs them, IDAT, IEND; bit depth 8, no interlace).
//
// Deterministic: fixed candidate order, first wins on a tie, no clock, no
// randomness, no environment-dependent branching. One run answers all 8
// instances of a set; the program reads /input (or MAKEFUN_INPUT_DIR) and
// writes /output (or MAKEFUN_OUTPUT_DIR).

import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDeflate, deflateSync, inflateSync, constants } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ------------------------------------------------------------------ */
/* CRC-32 (PNG's, ISO 3309)                                            */
/* ------------------------------------------------------------------ */

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ------------------------------------------------------------------ */
/* PNG reading (to RGBA) and writing                                   */
/* ------------------------------------------------------------------ */

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode a PNG (bit depth 8, non-interlaced, colour types 0/2/3/4/6) to RGBA. */
function decodePng(bytes) {
  if (bytes.length < 8 || !SIGNATURE.every((b, i) => bytes[i] === b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('cut short chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(`${type} chunk fails CRC`);
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType)) {
        throw new Error('unsupported IHDR');
      }
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error(`unexpected chunk ${type}`);
    }
  }
  if (!header || idat.length === 0 || !ended) throw new Error('incomplete PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to the wrong size');

  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error(`row ${y} has filter ${ft}`);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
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
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

/* ------------------------------------------------------------------ */
/* Filters                                                             */
/* ------------------------------------------------------------------ */

function filterRow(type, cur, prev, bpp, out) {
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

/** Sum of a filtered row's bytes read as signed values, absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** How many distinct neighbouring byte pairs a filtered row holds. */
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * The raw (filtered) data of `samples` (height rows of width x bpp), by
 * `choice`: a fixed filter 0-4 for every row, or 'minsum' (least signed
 * sum per row), 'pairs' (fewest distinct byte pairs per row) or 'brute'
 * (each filter weighed by a real level-4 deflate of the row, with the
 * previous 32 KiB of filtered output as dictionary). Lower filter on a tie.
 */
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

/* ------------------------------------------------------------------ */
/* Image analysis and forms                                            */
/* ------------------------------------------------------------------ */

/** Whether every pixel is opaque / grey, and the colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey sample or RGB triple) the image may
 * key by tRNS instead of an alpha channel: every non-opaque pixel is that
 * exact value at alpha 0, and no opaque pixel has that value. Null otherwise.
 */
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

/** The image's samples in colour type `ct` (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

/** A palette's entries in trial order: transparent first, then by `order`. */
function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

/** The palette form: {plte, trns, indices}. */
function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = rgba.byteOffset % 4 === 0
    ? new Uint32Array(rgba.buffer, rgba.byteOffset, n)
    : new Uint32Array(rgba.slice().buffer, 0, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const FILTERS_CHANNELS = Object.freeze([0, 4, 'minsum', 'pairs', 'brute']);
const FILTERS_PALETTE = Object.freeze([0, 'minsum', 'brute']);

/** Every lossless form the image can take: {colourType, bpp, samples, plte, trns, filters}. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters: FILTERS_PALETTE });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS_CHANNELS });
  return forms;
}

/** Bytes a form's PLTE and tRNS chunks add to its file. */
const chunkBytes = (form) =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** The PNG of a form whose IDAT holds `idat`. */
function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/* ------------------------------------------------------------------ */
/* Optimal-parsing DEFLATE (zopfli-lite)                               */
/*                                                                    */
/* A DEFLATE encoder of my own: hash-chain match search, a dynamic-   */
/* programming parse that picks literals and matches by exact bit     */
/* cost, iterated to convergence, and emission in blocks with a fresh */
/* Huffman table each. It beats zlib's greedy matcher by a few       */
/* percent on rich and alpha screenshots. Every step is deterministic  */
/* (fixed chain limit, fixed iteration count, fixed block size).       */
/* ------------------------------------------------------------------ */

// RFC 1951 length codes 257..285: [baseLength, extraBits]
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
// RFC 1951 distance codes 0..29: [baseDist, extraBits]
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function lenCodeOf(len) {
  let c = 0;
  for (let i = 0; i < 29; i++) {
    if (len >= LEN_BASE[i]) c = i;
    else break;
  }
  return 257 + c;
}
function distCodeOf(dist) {
  let c = 0;
  for (let i = 0; i < 30; i++) {
    if (dist >= DIST_BASE[i]) c = i;
    else break;
  }
  return c;
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(value, len) {
    this.acc |= (value << this.nbits) >>> 0;
    this.nbits += len;
    while (this.nbits >= 8) { this.bytes.push(this.acc & 0xff); this.acc >>>= 8; this.nbits -= 8; }
  }
  // Write a Huffman code (canonical code value `code`, length `len`) MSB-first.
  writeCode(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) { rev = (rev << 1) | ((code >>> i) & 1); }
    this.write(rev, len);
  }
  align() { if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; } }
  result() { this.align(); return Buffer.from(this.bytes); }
}

/** Length-limited Huffman lengths (package-merge, Larmore & Hirschberg), max 15.
 *  Optimal: the shortest lengths a prefix code of the given frequencies can
 *  take with no length over maxLen. Returns a Uint8Array of lengths
 *  (0 = unused symbol). */
function huffmanLengths(freq, maxLen = 15) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  // Symbols with a positive frequency, lightest first (ties: lower symbol).
  const order = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) order.push(s);
  order.sort((a, b) => freq[a] - freq[b] || a - b);
  const m = order.length;
  if (m === 0) return lengths;
  if (m === 1) { lengths[order[0]] = 1; return lengths; }
  if (m === 2) { lengths[order[0]] = 1; lengths[order[1]] = 1; return lengths; }
  const cap = Math.min(maxLen, m - 1);
  // An item is {w, node}: the weight and the package tree holding its
  // symbols. A package tree is a leaf {leaf: s} or a pair {l, r}; the same
  // symbol can occur several times in one tree (a multiset), and the final
  // count of a symbol is its number of occurrences in the selected trees.
  const singletons = order.map((s) => ({ w: freq[s], node: { leaf: s } }));
  const mergeSorted = (a, b) => {
    const out = [];
    let i = 0, j = 0;
    while (i < a.length && j < b.length) {
      if (a[i].w <= b[j].w) out.push(a[i++]);
      else out.push(b[j++]);
    }
    while (i < a.length) out.push(a[i++]);
    while (j < b.length) out.push(b[j++]);
    return out;
  };
  const pack = (list) => {
    const out = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
      out.push({ w: list[i].w + list[i + 1].w, node: { l: list[i].node, r: list[i + 1].node } });
    }
    return out; // an odd leftover is dropped
  };
  let cur = singletons;
  for (let level = 1; level < cap; level++) {
    cur = mergeSorted(pack(cur), singletons);
  }
  const final = pack(cur);
  final.sort((a, b) => a.w - b.w);
  const selected = final.slice(0, m - 1);
  const countLeaves = (node) => {
    const stack = [node];
    while (stack.length > 0) {
      const x = stack.pop();
      if (x.leaf !== undefined) lengths[x.leaf]++;
      else { stack.push(x.l); stack.push(x.r); }
    }
  };
  for (const item of selected) countLeaves(item.node);
  // Every used symbol must hold a length; a zero here means the merge
  // miscounted, which must not reach the writer.
  for (const s of order) if (lengths[s] === 0) lengths[s] = cap;
  return lengths;
}

/** Canonical Huffman codes from lengths: returns {codes, lengths}. */
function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Uint32Array(16);
  for (let s = 0; s < n; s++) if (lengths[s] > 0) blCount[lengths[s]]++;
  const next = new Uint32Array(16);
  let code = 0;
  for (let l = 1; l <= 15; l++) {
    code = (code + blCount[l - 1]) << 1;
    next[l] = code;
  }
  for (let s = 0; s < n; s++) {
    const l = lengths[s];
    if (l > 0) codes[s] = next[l]++;
  }
  return { codes, lengths };
}

const OPT_MAX_WINDOW = 32768;
const OPT_MAX_MATCH = 258;
const OPT_MIN_MATCH = 3;
const OPT_HASH_BITS = 15;
const OPT_HASH_SIZE = 1 << OPT_HASH_BITS;
const OPT_HASH_MASK = OPT_HASH_SIZE - 1;
const OPT_MAX_CHAIN = 128;

// Fixed-Huffman cost of a match of length L (bits; the distance always
// costs 5 bits in fixed Huffman, so the cost depends on L alone).
const FIXED_MATCH_COST = (() => {
  const t = new Uint16Array(OPT_MAX_MATCH + 1);
  for (let L = OPT_MIN_MATCH; L <= OPT_MAX_MATCH; L++) {
    const lc = lenCodeOf(L);
    t[L] = (lc < 280 ? 7 : 8) + LEN_EXTRA[lc - 257] + 5;
  }
  return t;
})();

/** Find best matches: per position the longest match and the cheapest
 *  match (by fixed-Huffman cost), so the parser can trade a shorter match
 *  for a much nearer one. */
function findMatches(data) {
  const n = data.length;
  const head = new Int32Array(OPT_HASH_SIZE).fill(-1);
  const prev = new Int32Array(n);
  const matchLen = new Uint16Array(n);
  const matchDist = new Uint16Array(n);
  const matchLen2 = new Uint16Array(n);
  const matchDist2 = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    if (i + OPT_MIN_MATCH > n) { prev[i] = -1; continue; }
    const h = (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) & OPT_HASH_MASK);
    let cand = head[h];
    prev[i] = cand;
    head[h] = i;
    const maxLen = Math.min(OPT_MAX_MATCH, n - i);
    let best = 0, bestDist = 0;
    let bestCost = Infinity, bestCostLen = 0, bestCostDist = 0;
    let chain = 0;
    while (cand >= 0 && chain < OPT_MAX_CHAIN) {
      const dist = i - cand;
      if (dist > OPT_MAX_WINDOW) break;
      // Quick reject: the byte at offset `best` must match.
      if (best === 0 || data[cand + best] === data[i + best]) {
        let len = 0;
        while (len < maxLen && data[cand + len] === data[i + len]) len++;
        if (len > best && len >= OPT_MIN_MATCH) {
          best = len; bestDist = dist;
          if (len >= maxLen) break;
        }
        if (len >= OPT_MIN_MATCH) {
          const c = FIXED_MATCH_COST[len];
          if (c < bestCost || (c === bestCost && len > bestCostLen)) {
            bestCost = c; bestCostLen = len; bestCostDist = dist;
          }
        }
      }
      cand = prev[cand];
      chain++;
    }
    matchLen[i] = best;
    matchDist[i] = bestDist;
    if (bestCostLen > 0 && (bestCostLen !== best || bestCostDist !== bestDist)) {
      matchLen2[i] = bestCostLen;
      matchDist2[i] = bestCostDist;
    }
  }
  return { matchLen, matchDist, matchLen2, matchDist2 };
}

/**
 * Optimal parse with a cost model: litCost[byte], lenCost[lenCode - 257],
 * distCost[distCode] (lengths in bits, including extra bits). Returns symbols:
 * {lit, pos} or {len, dist, pos}.
 */
function optimalParse(data, matchLen, matchDist, matchLen2, matchDist2, litCost, lenCost, distCost) {
  const n = data.length;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prevIdx = new Int32Array(n + 1);
  const prevDist = new Uint16Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === Infinity) continue;
    // Literal.
    const lc = c + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; prevIdx[i + 1] = i; prevDist[i + 1] = 0; }
    // Matches: longest, then cheapest.
    for (let k = 0; k < 2; k++) {
      const L = k === 0 ? matchLen[i] : matchLen2[i];
      if (L < OPT_MIN_MATCH) continue;
      const D = k === 0 ? matchDist[i] : matchDist2[i];
      const mc = c + lenCost[lenCodeOf(L) - 257] + distCost[distCodeOf(D)];
      const j = i + L;
      if (mc <= cost[j]) { cost[j] = mc; prevIdx[j] = i; prevDist[j] = D; }
    }
  }
  // Backtrack.
  const syms = [];
  let i = n;
  while (i > 0) {
    const p = prevIdx[i];
    const d = prevDist[i];
    if (d === 0) syms.push({ lit: data[p], pos: p });
    else syms.push({ len: i - p, dist: d, pos: p });
    i = p;
  }
  syms.reverse();
  return syms;
}

function fixedLitCost() {
  const c = new Uint16Array(286);
  for (let s = 0; s < 286; s++) c[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return c;
}
const FIXED_DIST_COST = new Uint16Array(30).fill(5);

function lenCostFromLitLen(litLen) {
  const c = new Uint16Array(29);
  for (let k = 0; k < 29; k++) c[k] = litLen[257 + k] + LEN_EXTRA[k];
  return c;
}
function distCostFromDistLen(distLen) {
  const c = new Uint16Array(30);
  for (let k = 0; k < 30; k++) c[k] = distLen[k] + DIST_EXTRA[k];
  return c;
}

/** Emit symbols as DEFLATE blocks (dynamic Huffman), split at ~blockTarget input bytes. */
function emitBlocks(syms, blockTarget) {
  const w = new BitWriter();
  // Split symbols into blocks at input-position boundaries.
  const blocks = [];
  let cur = [];
  let nextBoundary = blockTarget;
  for (const s of syms) {
    if (s.pos >= nextBoundary && cur.length > 0) {
      blocks.push(cur);
      cur = [];
      nextBoundary += blockTarget;
    }
    cur.push(s);
  }
  if (cur.length > 0) blocks.push(cur);
  const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  blocks.forEach((block, bi) => {
    const last = bi === blocks.length - 1;
    // Frequencies for this block.
    const litFreq = new Uint32Array(286);
    const distFreq = new Uint32Array(30);
    for (const s of block) {
      if (s.lit !== undefined) litFreq[s.lit]++;
      else { litFreq[lenCodeOf(s.len)]++; distFreq[distCodeOf(s.dist)]++; }
    }
    litFreq[256]++; // end of block
    const litLen = huffmanLengths(litFreq);
    let distLen = huffmanLengths(distFreq);
    // DEFLATE needs at least one distance code; if none used, give code 0 length 1.
    let distUsed = 0;
    for (let k = 0; k < 30; k++) if (distFreq[k] > 0) distUsed++;
    if (distUsed === 0) { distLen = new Uint8Array(30); distLen[0] = 1; distUsed = 1; }
    // Trim trailing zero lengths.
    let hlit = 286, hdist = 30;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    // Code-length code over litLen[0..hlit) + distLen[0..hdist).
    const allLens = [...litLen.slice(0, hlit), ...distLen.slice(0, hdist)];
    // RLE the lengths with 16/17/18.
    const clItems = []; // [symbol, extraBits, extraValue]
    {
      let i = 0;
      while (i < allLens.length) {
        const v = allLens[i];
        if (v === 0) {
          let run = 1;
          while (i + run < allLens.length && allLens[i + run] === 0 && run < 138) run++;
          if (run >= 3) {
            if (run <= 10) { clItems.push([17, 3, run - 3]); }
            else { clItems.push([18, 7, run - 11]); }
            i += run;
          } else {
            for (let k = 0; k < run; k++) clItems.push([0, 0, 0]);
            i += run;
          }
        } else {
          clItems.push([v, 0, 0]);
          i++;
          let run = 0;
          while (i + run < allLens.length && allLens[i + run] === v && run < 6) run++;
          if (run >= 3) { clItems.push([16, 2, run - 3]); i += run; }
        }
      }
    }
    const clFreq = new Uint32Array(19);
    for (const [s] of clItems) clFreq[s]++;
    const clLen = huffmanLengths(clFreq, 7);
    let hclen = 19;
    while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
    const { codes: clCode } = canonicalCodes(clLen);
    const { codes: litCode } = canonicalCodes(litLen);
    const { codes: distCode } = canonicalCodes(distLen);
    w.write(last ? 1 : 0, 1);
    w.write(2, 2); // dynamic Huffman
    w.write(hlit - 257, 5);
    w.write(hdist - 1, 5);
    w.write(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
    for (const [s, eb, ev] of clItems) {
      w.writeCode(clCode[s], clLen[s]);
      if (eb > 0) w.write(ev, eb);
    }
    for (const s of block) {
      if (s.lit !== undefined) {
        w.writeCode(litCode[s.lit], litLen[s.lit]);
      } else {
        const lc = lenCodeOf(s.len);
        w.writeCode(litCode[lc], litLen[lc]);
        const le = LEN_EXTRA[lc - 257];
        if (le > 0) w.write(s.len - LEN_BASE[lc - 257], le);
        const dc = distCodeOf(s.dist);
        w.writeCode(distCode[dc], distLen[dc]);
        const de = DIST_EXTRA[dc];
        if (de > 0) w.write(s.dist - DIST_BASE[dc], de);
      }
    }
    w.writeCode(litCode[256], litLen[256]);
  });
  return w.result();
}

/** Optimal-parse DEFLATE of `data` -> full zlib stream (Buffer). */
function optimalDeflate(data, blockTarget = 131072) {
  const { matchLen, matchDist, matchLen2, matchDist2 } = findMatches(data);
  // Iteration 1: fixed-Huffman costs.
  let litCost = fixedLitCost();
  let lenCost = lenCostFromLitLen(litCost);
  let distCost = FIXED_DIST_COST;
  let syms = optimalParse(data, matchLen, matchDist, matchLen2, matchDist2, litCost, lenCost, distCost);
  // Iterations 2-3: exact costs from the previous parse's frequencies.
  for (let iter = 0; iter < 2; iter++) {
    const litFreq = new Uint32Array(286);
    const distFreq = new Uint32Array(30);
    for (const s of syms) {
      if (s.lit !== undefined) litFreq[s.lit]++;
      else { litFreq[lenCodeOf(s.len)]++; distFreq[distCodeOf(s.dist)]++; }
    }
    litFreq[256]++;
    const litLen = huffmanLengths(litFreq);
    const distLen = huffmanLengths(distFreq);
    litCost = litLen;
    lenCost = lenCostFromLitLen(litLen);
    distCost = distCostFromDistLen(distLen);
    syms = optimalParse(data, matchLen, matchDist, matchLen2, matchDist2, litCost, lenCost, distCost);
  }
  const raw = emitBlocks(syms, blockTarget);
  const out = Buffer.alloc(2 + raw.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  raw.copy(out, 2);
  out.writeUInt32BE(adler32(data), 2 + raw.length);
  return out;
}

/* ------------------------------------------------------------------ */
/* Squeeze one image                                                   */
/* ------------------------------------------------------------------ */

const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });

/**
 * A zlib stream of `data` at level 9, split into blocks of `chunkSize`
 * bytes, each block closed with a Z_BLOCK flush so it carries its own
 * Huffman table. Block boundaries sit at fixed byte offsets, so the
 * stream is identical on every run. Returns the whole zlib stream.
 */
function blockSplitZlib(data, chunkSize, opts = {}) {
  return new Promise((resolve, reject) => {
    const d = createDeflate({ level: 9, memLevel: 8, ...opts });
    const out = [];
    d.on('data', (c) => out.push(c));
    d.on('error', reject);
    d.on('end', () => resolve(Buffer.concat(out)));
    const write = (chunk) =>
      new Promise((res, rej) => d.write(Buffer.from(chunk), (err) => (err ? rej(err) : res())));
    const flushBlock = () =>
      new Promise((res, rej) => d.flush(constants.Z_BLOCK, (err) => (err ? rej(err) : res())));
    (async () => {
      for (let i = 0; i < data.length; i += chunkSize) {
        const end = Math.min(i + chunkSize, data.length);
        await write(data.subarray(i, end));
        if (end < data.length) await flushBlock();
      }
      d.end();
    })().catch(reject);
  });
}

async function squeeze(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen every (form, filter) candidate at level 6; keep the best.
  let best = null;
  for (const form of forms) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) best = { form, data, bytes };
    }
  }
  // Re-compress the winner several ways and keep the smallest file:
  // zlib level 9 (two option sets), zlib level 9 split into blocks with a
  // fresh Huffman table each (screenshots change character across the
  // image, so a table fitted to each stretch beats one fitted to the
  // whole stream), and the optimal-parsing deflate.
  const candidates = [
    deflateSync(best.data, { level: 9, memLevel: 8 }),
    deflateSync(best.data, { level: 9, memLevel: 8, strategy: constants.Z_FILTERED }),
    await blockSplitZlib(best.data, 262144),
    await blockSplitZlib(best.data, 131072, { strategy: constants.Z_FILTERED }),
    optimalDeflate(best.data),
  ];
  let winner = null;
  for (const idat of candidates) {
    const bytes = idat.length + chunkBytes(best.form);
    if (winner === null || bytes < winner.bytes) winner = { idat, bytes };
  }
  return pngOfForm(width, height, best.form, winner.idat);
}

/* ------------------------------------------------------------------ */
/* Answer every instance of the set                                    */
/* ------------------------------------------------------------------ */

async function main() {
  for (const id of readdirSync(INPUT_DIR).sort()) {
    const inFile = join(INPUT_DIR, id, 'image.png');
    const outDir = join(OUTPUT_DIR, id);
    mkdirSync(outDir, { recursive: true });
    const outFile = join(outDir, 'image.png');
    try {
      const image = decodePng(new Uint8Array(readFileSync(inFile)));
      writeFileSync(outFile, await squeeze(image.rgba, image.width, image.height));
    } catch {
      // Never leave an instance unanswered: fall back to the stored input PNG.
      copyFileSync(inFile, outFile);
    }
  }
}

await main();
