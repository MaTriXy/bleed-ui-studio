// Pure-TypeScript PNG decoder, encoder, pixel-diff, side-by-side strip builder,
// and streaming 8K synthetic fixture generator using only node:zlib and node:fs.

import { createDeflate, deflateSync, inflateSync } from "node:zlib";
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface PngHeader {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  compression: number;
  filter: number;
  interlace: number;
}

export interface DiffBbox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PngDiffResult {
  totalPixels: number;
  changedPixels: number;
  changedPct: number;
  changedRatio: number;
  maxChannelDelta: number;
  meanChannelDelta: number;
  bbox: DiffBbox | null;
  sizeMismatch: boolean;
  baseSize: { width: number; height: number };
  currSize: { width: number; height: number };
  diffImage: RgbaImage;
}

export interface StripPanel {
  label: string;
  image: RgbaImage;
  accent?: [number, number, number];
}

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const buf of parts) {
    for (let i = 0; i < buf.length; i++) {
      c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function readU32BE(buf: Uint8Array, off: number): number {
  return (
    ((buf[off]! << 24) |
      (buf[off + 1]! << 16) |
      (buf[off + 2]! << 8) |
      buf[off + 3]!) >>>
    0
  );
}

function writeU32BE(buf: Uint8Array, off: number, val: number): void {
  buf[off] = (val >>> 24) & 0xff;
  buf[off + 1] = (val >>> 16) & 0xff;
  buf[off + 2] = (val >>> 8) & 0xff;
  buf[off + 3] = val & 0xff;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new Uint8Array([
    type.charCodeAt(0),
    type.charCodeAt(1),
    type.charCodeAt(2),
    type.charCodeAt(3),
  ]);
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  out.set(typeBytes, 4);
  out.set(data, 8);
  writeU32BE(out, 8 + data.length, crc32([typeBytes, data]));
  return out;
}

export function isPngSignature(buf: Uint8Array): boolean {
  if (buf.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== PNG_SIG[i]) return false;
  }
  return true;
}

export function readPngHeader(buf: Uint8Array): PngHeader {
  if (buf.length < 33 || !isPngSignature(buf)) {
    throw new Error("Invalid PNG signature or truncated header");
  }
  const len = readU32BE(buf, 8);
  const type = String.fromCharCode(buf[12]!, buf[13]!, buf[14]!, buf[15]!);
  if (type !== "IHDR" || len < 13) {
    throw new Error(`Expected IHDR chunk, got ${type} (${len})`);
  }
  const width = readU32BE(buf, 16);
  const height = readU32BE(buf, 20);
  const bitDepth = buf[24]!;
  const colorType = buf[25]!;
  const compression = buf[26]!;
  const filter = buf[27]!;
  const interlace = buf[28]!;
  if (width === 0 || height === 0) {
    throw new Error(`Invalid PNG dimensions ${width}x${height}`);
  }
  return { width, height, bitDepth, colorType, compression, filter, interlace };
}

function channelsForColorType(colorType: number): number {
  switch (colorType) {
    case 0:
      return 1;
    case 2:
      return 3;
    case 3:
      return 1;
    case 4:
      return 2;
    case 6:
      return 4;
    default:
      throw new Error(`Unsupported PNG colorType ${colorType}`);
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function unfilterPass(
  src: Uint8Array,
  srcOffset: number,
  width: number,
  height: number,
  bitsPerPixel: number,
): { raw: Uint8Array; nextOffset: number; stride: number } {
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const raw = new Uint8Array(stride * height);
  let off = srcOffset;
  for (let y = 0; y < height; y++) {
    if (off + 1 + stride > src.length) {
      throw new Error(`Truncated PNG IDAT data at row ${y}/${height}`);
    }
    const ftype = src[off++]!;
    const rowStart = y * stride;
    const prevStart = (y - 1) * stride;
    if (ftype === 0) {
      raw.set(src.subarray(off, off + stride), rowStart);
    } else if (ftype === 1) {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? raw[rowStart + x - bpp]! : 0;
        raw[rowStart + x] = (src[off + x]! + a) & 0xff;
      }
    } else if (ftype === 2) {
      if (y === 0) {
        raw.set(src.subarray(off, off + stride), rowStart);
      } else {
        for (let x = 0; x < stride; x++) {
          raw[rowStart + x] = (src[off + x]! + raw[prevStart + x]!) & 0xff;
        }
      }
    } else if (ftype === 3) {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? raw[rowStart + x - bpp]! : 0;
        const b = y > 0 ? raw[prevStart + x]! : 0;
        raw[rowStart + x] = (src[off + x]! + ((a + b) >> 1)) & 0xff;
      }
    } else if (ftype === 4) {
      for (let x = 0; x < stride; x++) {
        const a = x >= bpp ? raw[rowStart + x - bpp]! : 0;
        const b = y > 0 ? raw[prevStart + x]! : 0;
        const c = y > 0 && x >= bpp ? raw[prevStart + x - bpp]! : 0;
        raw[rowStart + x] = (src[off + x]! + paeth(a, b, c)) & 0xff;
      }
    } else {
      throw new Error(`Unknown PNG filter type ${ftype} at row ${y}`);
    }
    off += stride;
  }
  return { raw, nextOffset: off, stride };
}

function readSample(raw: Uint8Array, rowStart: number, idx: number, bitDepth: number): number {
  if (bitDepth === 8) return raw[rowStart + idx]!;
  if (bitDepth === 16) return raw[rowStart + idx * 2]!;
  const perByte = 8 / bitDepth;
  const byteVal = raw[rowStart + Math.floor(idx / perByte)]!;
  const shift = (perByte - 1 - (idx % perByte)) * bitDepth;
  const mask = (1 << bitDepth) - 1;
  return (byteVal >> shift) & mask;
}

function writePassToRgba(
  raw: Uint8Array,
  stride: number,
  pw: number,
  ph: number,
  hdr: PngHeader,
  palette: Uint8Array | null,
  trns: Uint8Array | null,
  dst: Uint8Array,
  x0: number,
  y0: number,
  dx: number,
  dy: number,
): void {
  const { width, bitDepth, colorType } = hdr;
  const scale = bitDepth < 8 ? 255 / ((1 << bitDepth) - 1) : 1;

  if (colorType === 6 && bitDepth === 8 && dx === 1 && dy === 1 && x0 === 0 && y0 === 0) {
    dst.set(raw);
    return;
  }
  if (colorType === 2 && bitDepth === 8 && !trns && dx === 1 && dy === 1 && x0 === 0 && y0 === 0) {
    let si = 0;
    let di = 0;
    const total = pw * ph;
    for (let i = 0; i < total; i++) {
      dst[di++] = raw[si++]!;
      dst[di++] = raw[si++]!;
      dst[di++] = raw[si++]!;
      dst[di++] = 255;
    }
    return;
  }

  for (let py = 0; py < ph; py++) {
    const rowStart = py * stride;
    const ty = y0 + py * dy;
    for (let px = 0; px < pw; px++) {
      const tx = x0 + px * dx;
      const di = (ty * width + tx) * 4;
      if (colorType === 0) {
        const s = readSample(raw, rowStart, px, bitDepth);
        const v = bitDepth < 8 ? Math.round(s * scale) : s;
        let a = 255;
        if (trns && trns.length >= 2) {
          const key = bitDepth === 16 ? (trns[0]! << 8) | trns[1]! : trns[1]!;
          const rawS = bitDepth === 16 ? (raw[rowStart + px * 2]! << 8) | raw[rowStart + px * 2 + 1]! : s;
          if (rawS === key) a = 0;
        }
        dst[di] = v;
        dst[di + 1] = v;
        dst[di + 2] = v;
        dst[di + 3] = a;
      } else if (colorType === 2) {
        const r = readSample(raw, rowStart, px * 3, bitDepth);
        const g = readSample(raw, rowStart, px * 3 + 1, bitDepth);
        const b = readSample(raw, rowStart, px * 3 + 2, bitDepth);
        let a = 255;
        if (trns && trns.length >= 6) {
          if (bitDepth === 16) {
            const rr = (raw[rowStart + px * 6]! << 8) | raw[rowStart + px * 6 + 1]!;
            const gg = (raw[rowStart + px * 6 + 2]! << 8) | raw[rowStart + px * 6 + 3]!;
            const bb = (raw[rowStart + px * 6 + 4]! << 8) | raw[rowStart + px * 6 + 5]!;
            if (
              rr === ((trns[0]! << 8) | trns[1]!) &&
              gg === ((trns[2]! << 8) | trns[3]!) &&
              bb === ((trns[4]! << 8) | trns[5]!)
            ) {
              a = 0;
            }
          } else if (r === trns[1] && g === trns[3] && b === trns[5]) {
            a = 0;
          }
        }
        dst[di] = r;
        dst[di + 1] = g;
        dst[di + 2] = b;
        dst[di + 3] = a;
      } else if (colorType === 3) {
        if (!palette) throw new Error("Indexed PNG missing PLTE chunk");
        const idx = readSample(raw, rowStart, px, bitDepth);
        const pi = idx * 3;
        dst[di] = palette[pi] ?? 0;
        dst[di + 1] = palette[pi + 1] ?? 0;
        dst[di + 2] = palette[pi + 2] ?? 0;
        dst[di + 3] = trns && idx < trns.length ? trns[idx]! : 255;
      } else if (colorType === 4) {
        const v = readSample(raw, rowStart, px * 2, bitDepth);
        const a = readSample(raw, rowStart, px * 2 + 1, bitDepth);
        dst[di] = v;
        dst[di + 1] = v;
        dst[di + 2] = v;
        dst[di + 3] = a;
      } else {
        dst[di] = readSample(raw, rowStart, px * 4, bitDepth);
        dst[di + 1] = readSample(raw, rowStart, px * 4 + 1, bitDepth);
        dst[di + 2] = readSample(raw, rowStart, px * 4 + 2, bitDepth);
        dst[di + 3] = readSample(raw, rowStart, px * 4 + 3, bitDepth);
      }
    }
  }
}

const ADAM7: ReadonlyArray<[number, number, number, number]> = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];

export function decodePng(buf: Uint8Array): RgbaImage {
  const hdr = readPngHeader(buf);
  if (hdr.compression !== 0 || hdr.filter !== 0) {
    throw new Error(`Unsupported PNG compression/filter (${hdr.compression}/${hdr.filter})`);
  }
  if (![1, 2, 4, 8, 16].includes(hdr.bitDepth)) {
    throw new Error(`Unsupported PNG bitDepth ${hdr.bitDepth}`);
  }
  if (hdr.interlace !== 0 && hdr.interlace !== 1) {
    throw new Error(`Unsupported PNG interlace ${hdr.interlace}`);
  }

  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let idatTotal = 0;

  let off = 8;
  while (off + 12 <= buf.length) {
    const len = readU32BE(buf, off);
    const type = String.fromCharCode(buf[off + 4]!, buf[off + 5]!, buf[off + 6]!, buf[off + 7]!);
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk ${type}`);
    }
    if (type === "PLTE") {
      palette = buf.subarray(dataStart, dataEnd);
    } else if (type === "tRNS") {
      trns = buf.subarray(dataStart, dataEnd);
    } else if (type === "IDAT") {
      idatParts.push(buf.subarray(dataStart, dataEnd));
      idatTotal += len;
    } else if (type === "IEND") {
      break;
    }
    off = dataEnd + 4;
  }

  if (idatTotal === 0) {
    throw new Error("PNG has no IDAT chunks");
  }

  let compressed: Uint8Array;
  if (idatParts.length === 1) {
    compressed = idatParts[0]!;
  } else {
    compressed = new Uint8Array(idatTotal);
    let pos = 0;
    for (const part of idatParts) {
      compressed.set(part, pos);
      pos += part.length;
    }
  }

  const inflated = inflateSync(compressed);
  const channels = channelsForColorType(hdr.colorType);
  const bitsPerPixel = channels * hdr.bitDepth;
  const dst = new Uint8Array(hdr.width * hdr.height * 4);

  if (hdr.interlace === 0) {
    const { raw, stride } = unfilterPass(inflated, 0, hdr.width, hdr.height, bitsPerPixel);
    writePassToRgba(raw, stride, hdr.width, hdr.height, hdr, palette, trns, dst, 0, 0, 1, 1);
  } else {
    let cursor = 0;
    for (const [x0, y0, dx, dy] of ADAM7) {
      const pw = Math.ceil((hdr.width - x0) / dx);
      const ph = Math.ceil((hdr.height - y0) / dy);
      if (pw <= 0 || ph <= 0) continue;
      const res = unfilterPass(inflated, cursor, pw, ph, bitsPerPixel);
      cursor = res.nextOffset;
      writePassToRgba(res.raw, res.stride, pw, ph, hdr, palette, trns, dst, x0, y0, dx, dy);
    }
  }

  return { width: hdr.width, height: hdr.height, data: dst };
}

export function encodePng(
  img: RgbaImage,
  opts: { level?: number; filter?: 0 | 1 | 2; rgb?: boolean } = {},
): Uint8Array {
  const { width, height, data } = img;
  if (width <= 0 || height <= 0 || data.length < width * height * 4) {
    throw new Error(`Invalid RgbaImage ${width}x${height} (len=${data.length})`);
  }
  const rgb = opts.rgb ?? false;
  const bpp = rgb ? 3 : 4;
  const filter = opts.filter ?? 1;
  const level = opts.level ?? 3;
  const stride = width * bpp;
  const filtered = new Uint8Array((stride + 1) * height);

  if (!rgb && filter === 0) {
    for (let y = 0; y < height; y++) {
      const dstOff = y * (stride + 1);
      filtered[dstOff] = 0;
      filtered.set(data.subarray(y * stride, (y + 1) * stride), dstOff + 1);
    }
  } else {
    const row = new Uint8Array(stride);
    const prev = new Uint8Array(stride);
    for (let y = 0; y < height; y++) {
      if (rgb) {
        let si = y * width * 4;
        let ri = 0;
        for (let x = 0; x < width; x++) {
          row[ri++] = data[si++]!;
          row[ri++] = data[si++]!;
          row[ri++] = data[si++]!;
          si++;
        }
      } else {
        row.set(data.subarray(y * stride, (y + 1) * stride));
      }
      const dstOff = y * (stride + 1);
      if (filter === 0 || (filter === 2 && y === 0)) {
        filtered[dstOff] = 0;
        filtered.set(row, dstOff + 1);
      } else if (filter === 1) {
        filtered[dstOff] = 1;
        for (let x = 0; x < bpp; x++) filtered[dstOff + 1 + x] = row[x]!;
        for (let x = bpp; x < stride; x++) {
          filtered[dstOff + 1 + x] = (row[x]! - row[x - bpp]!) & 0xff;
        }
      } else {
        filtered[dstOff] = 2;
        for (let x = 0; x < stride; x++) {
          filtered[dstOff + 1 + x] = (row[x]! - prev[x]!) & 0xff;
        }
      }
      if (filter === 2) prev.set(row);
    }
  }

  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, width);
  writeU32BE(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = rgb ? 2 : 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(filtered, { level });
  const cIhdr = makeChunk("IHDR", ihdr);
  const cIdat = makeChunk("IDAT", idat);
  const cIend = makeChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(8 + cIhdr.length + cIdat.length + cIend.length);
  let pos = 0;
  out.set(PNG_SIG, pos);
  pos += 8;
  out.set(cIhdr, pos);
  pos += cIhdr.length;
  out.set(cIdat, pos);
  pos += cIdat.length;
  out.set(cIend, pos);
  return out;
}

export function diffPng(
  base: RgbaImage,
  curr: RgbaImage,
  opts: { channelTol?: number; diffColor?: [number, number, number] } = {},
): PngDiffResult {
  const tol = opts.channelTol ?? 2;
  const [mr, mg, mb] = opts.diffColor ?? [0xff, 0x3e, 0xc8];
  const width = Math.max(base.width, curr.width);
  const height = Math.max(base.height, curr.height);
  const sizeMismatch = base.width !== curr.width || base.height !== curr.height;
  const diffData = new Uint8Array(width * height * 4);
  const bd = base.data;
  const cd = curr.data;

  let changedPixels = 0;
  let maxChannelDelta = 0;
  let sumDelta = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const inBaseY = y < base.height;
    const inCurrY = y < curr.height;
    const bRow = y * base.width * 4;
    const cRow = y * curr.width * 4;
    const dRow = y * width * 4;
    for (let x = 0; x < width; x++) {
      const di = dRow + x * 4;
      const inBase = inBaseY && x < base.width;
      const inCurr = inCurrY && x < curr.width;
      if (!inBase || !inCurr) {
        changedPixels++;
        maxChannelDelta = 255;
        sumDelta += 255;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        diffData[di] = mr;
        diffData[di + 1] = mg;
        diffData[di + 2] = mb;
        diffData[di + 3] = 255;
        continue;
      }
      const bi = bRow + x * 4;
      const ci = cRow + x * 4;
      const br = bd[bi]!;
      const bg = bd[bi + 1]!;
      const bb = bd[bi + 2]!;
      const ba = bd[bi + 3]!;
      const dr = Math.abs(br - cd[ci]!);
      const dg = Math.abs(bg - cd[ci + 1]!);
      const db = Math.abs(bb - cd[ci + 2]!);
      const da = Math.abs(ba - cd[ci + 3]!);
      const d = Math.max(dr, dg, db, da);
      if (d > maxChannelDelta) maxChannelDelta = d;
      sumDelta += d;
      if (d > tol) {
        changedPixels++;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        diffData[di] = mr;
        diffData[di + 1] = mg;
        diffData[di + 2] = mb;
        diffData[di + 3] = 255;
      } else {
        const lum = Math.round((0.299 * br + 0.587 * bg + 0.114 * bb) * 0.34 + 18);
        diffData[di] = lum;
        diffData[di + 1] = lum;
        diffData[di + 2] = lum;
        diffData[di + 3] = 255;
      }
    }
  }

  const totalPixels = width * height;
  const changedRatio = totalPixels > 0 ? changedPixels / totalPixels : 0;
  const bbox =
    maxX >= minX && maxY >= minY
      ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 }
      : null;

  return {
    totalPixels,
    changedPixels,
    changedPct: +(changedRatio * 100).toFixed(4),
    changedRatio,
    maxChannelDelta,
    meanChannelDelta: totalPixels > 0 ? +(sumDelta / totalPixels).toFixed(4) : 0,
    bbox,
    sizeMismatch,
    baseSize: { width: base.width, height: base.height },
    currSize: { width: curr.width, height: curr.height },
    diffImage: { width, height, data: diffData },
  };
}

export function resizeBox(img: RgbaImage, scale: number): RgbaImage {
  if (Math.abs(scale - 1) < 1e-4) return img;
  const dstW = Math.max(1, Math.round(img.width * scale));
  const dstH = Math.max(1, Math.round(img.height * scale));
  const dst = new Uint8Array(dstW * dstH * 4);
  const src = img.data;
  const xRatio = img.width / dstW;
  const yRatio = img.height / dstH;

  if (scale === 0.5 && img.width % 2 === 0 && img.height % 2 === 0) {
    const sw = img.width * 4;
    for (let y = 0; y < dstH; y++) {
      const r0 = y * 2 * sw;
      const r1 = r0 + sw;
      const dr = y * dstW * 4;
      for (let x = 0; x < dstW; x++) {
        const s0 = r0 + x * 8;
        const s1 = r1 + x * 8;
        const di = dr + x * 4;
        dst[di] = (src[s0]! + src[s0 + 4]! + src[s1]! + src[s1 + 4]! + 2) >> 2;
        dst[di + 1] = (src[s0 + 1]! + src[s0 + 5]! + src[s1 + 1]! + src[s1 + 5]! + 2) >> 2;
        dst[di + 2] = (src[s0 + 2]! + src[s0 + 6]! + src[s1 + 2]! + src[s1 + 6]! + 2) >> 2;
        dst[di + 3] = (src[s0 + 3]! + src[s0 + 7]! + src[s1 + 3]! + src[s1 + 7]! + 2) >> 2;
      }
    }
    return { width: dstW, height: dstH, data: dst };
  }

  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.floor(y * yRatio);
    const sy1 = Math.min(img.height, Math.max(sy0 + 1, Math.ceil((y + 1) * yRatio)));
    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.floor(x * xRatio);
      const sx1 = Math.min(img.width, Math.max(sx0 + 1, Math.ceil((x + 1) * xRatio)));
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const sr = sy * img.width * 4;
        for (let sx = sx0; sx < sx1; sx++) {
          const si = sr + sx * 4;
          r += src[si]!;
          g += src[si + 1]!;
          b += src[si + 2]!;
          a += src[si + 3]!;
          n++;
        }
      }
      const di = (y * dstW + x) * 4;
      dst[di] = Math.round(r / n);
      dst[di + 1] = Math.round(g / n);
      dst[di + 2] = Math.round(b / n);
      dst[di + 3] = Math.round(a / n);
    }
  }
  return { width: dstW, height: dstH, data: dst };
}

// Compact 5x7 uppercase bitmap font for crisp strip header labels.
const FONT_5X7: Record<string, number[]> = {
  " ": [0, 0, 0, 0, 0, 0, 0],
  A: [14, 17, 17, 31, 17, 17, 17],
  B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14],
  D: [28, 18, 17, 17, 17, 18, 28],
  E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 23, 17, 17, 15],
  H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14],
  J: [7, 2, 2, 2, 18, 18, 12],
  K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 25, 21, 19, 17, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13],
  R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30],
  T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4],
  W: [17, 17, 17, 21, 21, 27, 17],
  X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4],
  Z: [31, 1, 2, 4, 8, 16, 31],
  "0": [14, 19, 21, 21, 25, 17, 14],
  "1": [4, 12, 4, 4, 4, 4, 14],
  "2": [14, 17, 1, 6, 8, 16, 31],
  "3": [30, 1, 1, 14, 1, 1, 30],
  "4": [2, 6, 10, 18, 31, 2, 2],
  "5": [31, 16, 30, 1, 1, 17, 14],
  "6": [6, 8, 16, 30, 17, 17, 14],
  "7": [31, 1, 2, 4, 8, 8, 8],
  "8": [14, 17, 17, 14, 17, 17, 14],
  "9": [14, 17, 17, 15, 1, 2, 12],
  "-": [0, 0, 0, 31, 0, 0, 0],
  _: [0, 0, 0, 0, 0, 0, 31],
  ".": [0, 0, 0, 0, 0, 12, 12],
  ",": [0, 0, 0, 0, 0, 4, 8],
  ":": [0, 12, 12, 0, 12, 12, 0],
  "/": [1, 2, 2, 4, 8, 8, 16],
  "|": [4, 4, 4, 4, 4, 4, 4],
  "(": [2, 4, 8, 8, 8, 4, 2],
  ")": [8, 4, 2, 2, 2, 4, 8],
  "[": [14, 8, 8, 8, 8, 8, 14],
  "]": [14, 2, 2, 2, 2, 2, 14],
  "%": [25, 25, 2, 4, 8, 19, 19],
  "+": [0, 4, 4, 31, 4, 4, 0],
  "=": [0, 0, 31, 0, 31, 0, 0],
  "!": [4, 4, 4, 4, 4, 0, 4],
  "#": [10, 31, 10, 10, 31, 10, 0],
  "@": [14, 17, 23, 21, 23, 16, 14],
  ">": [16, 8, 4, 2, 4, 8, 16],
  "<": [1, 2, 4, 8, 4, 2, 1],
};

function drawText(
  img: RgbaImage,
  text: string,
  x0: number,
  y0: number,
  maxX: number,
  scale: number,
  color: [number, number, number],
): void {
  const upper = text.toUpperCase();
  let cx = x0;
  const step = 6 * scale;
  for (let i = 0; i < upper.length; i++) {
    if (cx + 5 * scale > maxX) break;
    const ch = upper[i]!;
    const glyph = FONT_5X7[ch] ?? FONT_5X7["-"]!;
    for (let gy = 0; gy < 7; gy++) {
      const bits = glyph[gy]!;
      for (let gx = 0; gx < 5; gx++) {
        if ((bits & (1 << (4 - gx))) === 0) continue;
        for (let sy = 0; sy < scale; sy++) {
          const py = y0 + gy * scale + sy;
          if (py < 0 || py >= img.height) continue;
          const row = py * img.width * 4;
          for (let sx = 0; sx < scale; sx++) {
            const px = cx + gx * scale + sx;
            if (px < 0 || px >= img.width) continue;
            const di = row + px * 4;
            img.data[di] = color[0];
            img.data[di + 1] = color[1];
            img.data[di + 2] = color[2];
            img.data[di + 3] = 255;
          }
        }
      }
    }
    cx += step;
  }
}

function fillRect(
  img: RgbaImage,
  x0: number,
  y0: number,
  w: number,
  h: number,
  color: [number, number, number],
): void {
  const x1 = Math.min(img.width, Math.max(0, x0 + w));
  const y1 = Math.min(img.height, Math.max(0, y0 + h));
  const sx = Math.max(0, x0);
  const sy = Math.max(0, y0);
  for (let y = sy; y < y1; y++) {
    const row = y * img.width * 4;
    for (let x = sx; x < x1; x++) {
      const di = row + x * 4;
      img.data[di] = color[0];
      img.data[di + 1] = color[1];
      img.data[di + 2] = color[2];
      img.data[di + 3] = 255;
    }
  }
}

export function makeStrip(
  panels: StripPanel[],
  opts: {
    gap?: number;
    headerH?: number;
    scale?: number;
    bg?: [number, number, number];
  } = {},
): RgbaImage {
  if (panels.length === 0) {
    throw new Error("makeStrip requires at least one panel");
  }
  const scale = opts.scale ?? 1;
  const scaled = panels.map((p) => ({
    ...p,
    image: scale === 1 ? p.image : resizeBox(p.image, scale),
  }));
  const gap = opts.gap ?? Math.max(8, Math.round(16 * scale));
  const headerH = opts.headerH ?? (scaled[0]!.image.width >= 1600 ? 44 : 32);
  const bg: [number, number, number] = opts.bg ?? [20, 20, 22];

  const totalW =
    scaled.reduce((acc, p) => acc + p.image.width, 0) + gap * (scaled.length - 1);
  const maxH = scaled.reduce((acc, p) => Math.max(acc, p.image.height), 0);
  const totalH = headerH + maxH;
  const out: RgbaImage = {
    width: totalW,
    height: totalH,
    data: new Uint8Array(totalW * totalH * 4),
  };

  fillRect(out, 0, 0, totalW, totalH, bg);
  const textScale = headerH >= 40 ? 3 : 2;
  const textY = Math.floor((headerH - 7 * textScale) / 2);

  let cx = 0;
  for (const p of scaled) {
    const pw = p.image.width;
    const ph = p.image.height;
    fillRect(out, cx, 0, pw, headerH, [30, 30, 33]);
    const accent: [number, number, number] = p.accent ?? [225, 38, 49];
    fillRect(out, cx, headerH - 2, pw, 2, accent);
    fillRect(out, cx + 12, Math.floor((headerH - 10) / 2), 10, 10, accent);
    drawText(out, p.label, cx + 30, textY, cx + pw - 12, textScale, [242, 242, 244]);

    const rowBytes = pw * 4;
    for (let y = 0; y < ph; y++) {
      const srcOff = y * rowBytes;
      const dstOff = ((headerH + y) * totalW + cx) * 4;
      out.data.set(p.image.data.subarray(srcOff, srcOff + rowBytes), dstOff);
    }
    cx += pw + gap;
  }

  return out;
}

// Streams a deterministic 8192x8192 (or custom size) RGB PNG to disk with
// quadrant markers, smooth gradient, 256px/2048px tile-seam grid, and
// checkerboard — keeping peak RAM under ~8 MiB instead of allocating 256 MiB.
export async function generateSynthetic8kPng(
  outPath: string,
  size = 8192,
): Promise<{ path: string; width: number; height: number; bytes: number }> {
  mkdirSync(dirname(outPath), { recursive: true });
  const ws = createWriteStream(outPath);
  let totalBytes = 0;

  const writeBuf = (buf: Uint8Array): Promise<void> => {
    totalBytes += buf.length;
    if (ws.write(buf)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      ws.once("drain", resolve);
      ws.once("error", reject);
    });
  };

  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, size);
  writeU32BE(ihdr, 4, size);
  ihdr[8] = 8;
  ihdr[9] = 2; // RGB8
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  await writeBuf(PNG_SIG);
  await writeBuf(makeChunk("IHDR", ihdr));

  const deflate = createDeflate({ level: 1, chunkSize: 256 * 1024 });
  const idatDone = (async () => {
    for await (const chunk of deflate) {
      const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      await writeBuf(makeChunk("IDAT", u8));
    }
  })();

  const stride = size * 3;
  const rowsPerBatch = 32;
  const batch = new Uint8Array((stride + 1) * rowsPerBatch);
  const half = size >> 1;

  for (let y0 = 0; y0 < size; y0 += rowsPerBatch) {
    const count = Math.min(rowsPerBatch, size - y0);
    for (let rIdx = 0; rIdx < count; rIdx++) {
      const y = y0 + rIdx;
      const rowOff = rIdx * (stride + 1);
      batch[rowOff] = 0; // filter None (fast & compresses well with periodic checker)
      const qy = y >= half ? 1 : 0;
      const majorY = y % 2048 === 0 || y === size - 1;
      const tileY = y % 256 === 0;
      const gy = (y * 120) / size;
      const cy = (y >> 5) & 1;
      let p = rowOff + 1;
      for (let x = 0; x < size; x++) {
        if (majorY || x % 2048 === 0 || x === size - 1) {
          batch[p++] = 225;
          batch[p++] = 38;
          batch[p++] = 49;
          continue;
        }
        if (tileY || x % 256 === 0) {
          batch[p++] = 240;
          batch[p++] = 240;
          batch[p++] = 240;
          continue;
        }
        const qx = x >= half ? 1 : 0;
        const checker = (((x >> 5) & 1) ^ cy) === 0 ? 22 : -18;
        const gx = ((x * 120) / size) | 0;
        let r = 64 + gx + checker;
        let g = 64 + (gy | 0) + checker;
        let b = 80 + checker;
        if (qx === 0 && qy === 0) r += 40;
        else if (qx === 1 && qy === 0) g += 40;
        else if (qx === 0 && qy === 1) b += 60;
        else {
          r += 32;
          g += 24;
        }
        batch[p++] = r < 0 ? 0 : r > 255 ? 255 : r;
        batch[p++] = g < 0 ? 0 : g > 255 ? 255 : g;
        batch[p++] = b < 0 ? 0 : b > 255 ? 255 : b;
      }
    }
    const slice = Buffer.from(batch.subarray(0, count * (stride + 1)));
    if (!deflate.write(slice)) {
      await new Promise<void>((resolve) => deflate.once("drain", resolve));
    }
  }
  deflate.end();
  await idatDone;
  await writeBuf(makeChunk("IEND", new Uint8Array(0)));

  await new Promise<void>((resolve, reject) => {
    ws.once("error", reject);
    ws.end(() => resolve());
  });

  return { path: outPath, width: size, height: size, bytes: totalBytes };
}