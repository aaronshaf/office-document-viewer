import { deflateSync, inflateSync } from 'node:zlib';

export interface RgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

export interface SsimResult {
  /** Windowed mean SSIM in [0, 1]; identical images yield 1. */
  readonly meanSsim: number;
  /** Fraction of pixels whose luminance differs by more than 12 (0–255 scale). */
  readonly pixelDiffRatio: number;
  /** Mean absolute luminance error in [0, 1]. */
  readonly mae: number;
  /** min(areaA, areaB) / max(areaA, areaB) when dimensions were aligned. */
  readonly dimensionRatio: number;
}

const PNG_SIG = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = ((): Uint32Array => {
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

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readU32(be: Uint8Array, offset: number): number {
  return (
    ((be[offset]! << 24) | (be[offset + 1]! << 16) | (be[offset + 2]! << 8) | be[offset + 3]!) >>> 0
  );
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function applyPngFilter(
  filterType: number,
  row: Uint8Array,
  prev: Uint8Array | undefined,
  bpp: number,
): void {
  const n = row.length;
  switch (filterType) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < n; i++) row[i] = (row[i]! + row[i - bpp]!) & 0xff;
      return;
    case 2:
      if (prev === undefined) return;
      for (let i = 0; i < n; i++) row[i] = (row[i]! + prev[i]!) & 0xff;
      return;
    case 3:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? row[i - bpp]! : 0;
        const up = prev?.[i] ?? 0;
        row[i] = (row[i]! + Math.floor((left + up) / 2)) & 0xff;
      }
      return;
    case 4:
      for (let i = 0; i < n; i++) {
        const left = i >= bpp ? row[i - bpp]! : 0;
        const up = prev?.[i] ?? 0;
        const upLeft = i >= bpp && prev !== undefined ? prev[i - bpp]! : 0;
        row[i] = (row[i]! + paethPredictor(left, up, upLeft)) & 0xff;
      }
      return;
    default:
      throw new Error(`unsupported PNG filter type ${filterType}`);
  }
}

/** Decodes an 8-bit non-interlaced PNG to RGBA using only `node:zlib`. */
export function decodePngToRgba(bytes: Uint8Array): RgbaImage {
  if (bytes.length < 8 || bytes.subarray(0, 8).some((b, i) => b !== PNG_SIG[i])) {
    throw new Error('invalid PNG signature');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  const idatParts: Uint8Array[] = [];
  let palette: Uint8Array | undefined;
  let transparency: Uint8Array | undefined;

  while (offset + 8 <= bytes.length) {
    const length = readU32(bytes, offset);
    const type = String.fromCharCode(bytes[offset + 4]!, bytes[offset + 5]!, bytes[offset + 6]!, bytes[offset + 7]!);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) throw new Error('truncated PNG chunk');

    const chunkData = bytes.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (length !== 13) throw new Error('invalid IHDR');
      width = readU32(chunkData, 0);
      height = readU32(chunkData, 4);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
      const interlace = chunkData[12]!;
      if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth}`);
      if (interlace !== 0) throw new Error('interlaced PNG not supported');
      if (![0, 2, 3, 4, 6].includes(colorType)) throw new Error(`unsupported color type ${colorType}`);
    } else if (type === 'PLTE') {
      palette = chunkData.slice();
    } else if (type === 'tRNS') {
      transparency = chunkData.slice();
    } else if (type === 'IDAT') {
      idatParts.push(chunkData);
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || colorType < 0) throw new Error('PNG missing IHDR');

  const samplesPerPixel =
    colorType === 0 ? 1
    : colorType === 2 ? 3
    : colorType === 3 ? 1
    : colorType === 4 ? 2
    : 4;
  const bpp = samplesPerPixel;
  const rowBytes = width * samplesPerPixel;

  const compressed = new Uint8Array(idatParts.reduce((n, p) => n + p.length, 0));
  let pos = 0;
  for (const part of idatParts) {
    compressed.set(part, pos);
    pos += part.length;
  }

  const filtered = inflateSync(compressed);
  const expected = height * (1 + rowBytes);
  if (filtered.length < expected) throw new Error('inflated PNG data too short');

  const rawRows: Uint8Array[] = [];
  let scan = 0;
  let prevRow: Uint8Array | undefined;
  for (let y = 0; y < height; y++) {
    const filterType = filtered[scan]!;
    scan += 1;
    const row = filtered.subarray(scan, scan + rowBytes).slice();
    scan += rowBytes;
    applyPngFilter(filterType, row, prevRow, bpp);
    prevRow = row;
    rawRows.push(row);
  }

  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = rawRows[y]!;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (colorType === 0) {
        const g = row[x]!;
        out[o] = g;
        out[o + 1] = g;
        out[o + 2] = g;
        out[o + 3] = 255;
      } else if (colorType === 2) {
        const i = x * 3;
        out[o] = row[i]!;
        out[o + 1] = row[i + 1]!;
        out[o + 2] = row[i + 2]!;
        out[o + 3] = 255;
      } else if (colorType === 3) {
        if (palette === undefined) throw new Error('color type 3 without PLTE');
        const idx = row[x]! * 3;
        out[o] = palette[idx]!;
        out[o + 1] = palette[idx + 1]!;
        out[o + 2] = palette[idx + 2]!;
        const ta = transparency?.[row[x]!];
        out[o + 3] = ta !== undefined ? ta : 255;
      } else if (colorType === 4) {
        const i = x * 2;
        const g = row[i]!;
        out[o] = g;
        out[o + 1] = g;
        out[o + 2] = g;
        out[o + 3] = row[i + 1]!;
      } else {
        const i = x * 4;
        out[o] = row[i]!;
        out[o + 1] = row[i + 1]!;
        out[o + 2] = row[i + 2]!;
        out[o + 3] = row[i + 3]!;
      }
    }
  }

  return { width, height, data: out };
}

function writeU32(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(4 + 4 + data.length + 4);
  writeU32(chunk, 0, data.length);
  for (let i = 0; i < 4; i++) chunk[4 + i] = type.charCodeAt(i)!;
  chunk.set(data, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  writeU32(chunk, 8 + data.length, crc);
  return chunk;
}

/** Encodes RGBA (or grayscale-expanded) to an 8-bit truecolor PNG. */
export function encodeRgbaToPng(img: RgbaImage): Uint8Array {
  const { width, height, data } = img;
  if (data.length !== width * height * 4) throw new Error('RGBA buffer size mismatch');

  const ihdr = new Uint8Array(13);
  writeU32(ihdr, 0, width);
  writeU32(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowBytes = 1 + width * 4;
  const raw = new Uint8Array(height * rowBytes);
  let prev: Uint8Array | undefined;
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0;
    const rgbaRow = raw.subarray(rowStart + 1, rowStart + 1 + width * 4);
    const srcOff = y * width * 4;
    rgbaRow.set(data.subarray(srcOff, srcOff + width * 4));
    applyPngFilter(0, rgbaRow, prev, 4);
    prev = rgbaRow.slice();
  }

  const deflated = deflateSync(raw);
  const parts = [PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflated), pngChunk('IEND', new Uint8Array(0))];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** Encodes a single-channel grayscale image as color type 0. */
export function encodeGrayscaleToPng(width: number, height: number, gray: Uint8Array): Uint8Array {
  if (gray.length !== width * height) throw new Error('grayscale buffer size mismatch');
  const ihdr = new Uint8Array(13);
  writeU32(ihdr, 0, width);
  writeU32(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 0;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowBytes = 1 + width;
  const raw = new Uint8Array(height * rowBytes);
  let prev: Uint8Array | undefined;
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    raw[rowStart] = 0;
    const row = raw.subarray(rowStart + 1, rowStart + 1 + width);
    row.set(gray.subarray(y * width, (y + 1) * width));
    applyPngFilter(0, row, prev, 1);
    prev = row.slice();
  }

  const deflated = deflateSync(raw);
  const parts = [PNG_SIG, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflated), pngChunk('IEND', new Uint8Array(0))];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function luminanceAt(data: Uint8Array, width: number, x: number, y: number): number {
  const i = (y * width + x) * 4;
  const r = data[i]!;
  const g = data[i + 1]!;
  const b = data[i + 2]!;
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function toGrayGrid(img: RgbaImage, targetW: number, targetH: number): Float32Array {
  const { width, height, data } = img;
  const out = new Float32Array(targetW * targetH);
  for (let y = 0; y < targetH; y++) {
    const sy = height <= 1 ? 0 : (y / (targetH - 1)) * (height - 1);
    for (let x = 0; x < targetW; x++) {
      const sx = width <= 1 ? 0 : (x / (targetW - 1)) * (width - 1);
      if (targetW === width && targetH === height) {
        out[y * targetW + x] = luminanceAt(data, width, Math.round(sx), Math.round(sy));
      } else {
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const x1 = Math.min(width - 1, x0 + 1);
        const y1 = Math.min(height - 1, y0 + 1);
        const tx = sx - x0;
        const ty = sy - y0;
        const l = (xx: number, yy: number) => luminanceAt(data, width, xx, yy);
        out[y * targetW + x] =
          (1 - ty) * ((1 - tx) * l(x0, y0) + tx * l(x1, y0)) + ty * ((1 - tx) * l(x0, y1) + tx * l(x1, y1));
      }
    }
  }
  return out;
}

const SSIM_K1 = 0.01;
const SSIM_K2 = 0.03;
const SSIM_L = 255;
const SSIM_C1 = (SSIM_K1 * SSIM_L) ** 2;
const SSIM_C2 = (SSIM_K2 * SSIM_L) ** 2;
const WINDOW = 8;

function windowSsim(a: Float32Array, b: Float32Array, width: number, height: number, x0: number, y0: number): number {
  let sumA = 0;
  let sumB = 0;
  for (let dy = 0; dy < WINDOW; dy++) {
    for (let dx = 0; dx < WINDOW; dx++) {
      const vA = a[(y0 + dy) * width + (x0 + dx)]!;
      const vB = b[(y0 + dy) * width + (x0 + dx)]!;
      sumA += vA;
      sumB += vB;
    }
  }
  const n = WINDOW * WINDOW;
  const meanA = sumA / n;
  const meanB = sumB / n;

  let varA = 0;
  let varB = 0;
  let cov = 0;
  for (let dy = 0; dy < WINDOW; dy++) {
    for (let dx = 0; dx < WINDOW; dx++) {
      const vA = a[(y0 + dy) * width + (x0 + dx)]! - meanA;
      const vB = b[(y0 + dy) * width + (x0 + dx)]! - meanB;
      varA += vA * vA;
      varB += vB * vB;
      cov += vA * vB;
    }
  }
  varA /= n - 1;
  varB /= n - 1;
  cov /= n - 1;

  const num = (2 * meanA * meanB + SSIM_C1) * (2 * cov + SSIM_C2);
  const den = (meanA * meanA + meanB * meanB + SSIM_C1) * (varA + varB + SSIM_C2);
  return den === 0 ? 1 : num / den;
}

/** Structural similarity and perceptual pixel-diff metrics between two RGBA images. */
export function computeImageSsim(imgA: RgbaImage, imgB: RgbaImage): SsimResult {
  const areaA = imgA.width * imgA.height;
  const areaB = imgB.width * imgB.height;
  const dimensionRatio = Math.min(areaA, areaB) / Math.max(areaA, areaB);

  const targetW = Math.max(imgA.width, imgB.width);
  const targetH = Math.max(imgA.height, imgB.height);

  const grayA = toGrayGrid(imgA, targetW, targetH);
  const grayB = toGrayGrid(imgB, targetW, targetH);

  let diffCount = 0;
  let absSum = 0;
  const pixels = targetW * targetH;
  for (let i = 0; i < pixels; i++) {
    const d = Math.abs(grayA[i]! - grayB[i]!);
    absSum += d;
    if (d > 12) diffCount += 1;
  }
  const pixelDiffRatio = diffCount / pixels;
  const mae = absSum / pixels / 255;

  if (targetW < WINDOW || targetH < WINDOW) {
    const meanA = grayA.reduce((s, v) => s + v, 0) / pixels;
    const meanB = grayB.reduce((s, v) => s + v, 0) / pixels;
    let varA = 0;
    let varB = 0;
    let cov = 0;
    for (let i = 0; i < pixels; i++) {
      const a = grayA[i]! - meanA;
      const b = grayB[i]! - meanB;
      varA += a * a;
      varB += b * b;
      cov += a * b;
    }
    varA /= Math.max(1, pixels - 1);
    varB /= Math.max(1, pixels - 1);
    cov /= Math.max(1, pixels - 1);
    const num = (2 * meanA * meanB + SSIM_C1) * (2 * cov + SSIM_C2);
    const den = (meanA * meanA + meanB * meanB + SSIM_C1) * (varA + varB + SSIM_C2);
    const meanSsim = den === 0 ? 1 : num / den;
    return { meanSsim, pixelDiffRatio, mae, dimensionRatio };
  }

  let ssimSum = 0;
  let windows = 0;
  for (let y = 0; y <= targetH - WINDOW; y++) {
    for (let x = 0; x <= targetW - WINDOW; x++) {
      ssimSum += windowSsim(grayA, grayB, targetW, targetH, x, y);
      windows += 1;
    }
  }
  const meanSsim = windows === 0 ? 1 : ssimSum / windows;
  return { meanSsim, pixelDiffRatio, mae, dimensionRatio };
}

/** Crimson-on-dim mismatch heatmap PNG for visual inspection. */
export function renderDiffHeatmapPng(imgA: RgbaImage, imgB: RgbaImage): Uint8Array {
  const targetW = Math.max(imgA.width, imgB.width);
  const targetH = Math.max(imgA.height, imgB.height);
  const grayA = toGrayGrid(imgA, targetW, targetH);
  const grayB = toGrayGrid(imgB, targetW, targetH);
  const data = new Uint8Array(targetW * targetH * 4);
  for (let i = 0; i < targetW * targetH; i++) {
    const lum = Math.round((grayA[i]! + grayB[i]!) * 0.25);
    const mismatch = Math.abs(grayA[i]! - grayB[i]!) > 12;
    const o = i * 4;
    if (mismatch) {
      data[o] = 220;
      data[o + 1] = 20;
      data[o + 2] = 60;
      data[o + 3] = 255;
    } else {
      data[o] = lum;
      data[o + 1] = lum;
      data[o + 2] = lum;
      data[o + 3] = 255;
    }
  }
  return encodeRgbaToPng({ width: targetW, height: targetH, data });
}

export function roundSsim(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

/** Per-page SSIM scores; length is min(loPages, odvPages). */
export function computePageSsimScores(
  loPngs: readonly Uint8Array[],
  odvPngs: readonly Uint8Array[],
): readonly number[] {
  const n = Math.min(loPngs.length, odvPngs.length);
  const scores: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = decodePngToRgba(loPngs[i]!);
    const b = decodePngToRgba(odvPngs[i]!);
    scores.push(roundSsim(computeImageSsim(a, b).meanSsim));
  }
  return scores;
}

export function summarizePageSsim(pageSsim: readonly number[]): { meanSsim: number; minSsim: number } | undefined {
  if (pageSsim.length === 0) return undefined;
  const meanSsim = roundSsim(pageSsim.reduce((s, v) => s + v, 0) / pageSsim.length);
  const minSsim = roundSsim(Math.min(...pageSsim));
  return { meanSsim, minSsim };
}