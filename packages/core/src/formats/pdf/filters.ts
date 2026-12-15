/**
 * Stream filter chains (ISO 32000 §7.4): FlateDecode, LZWDecode, ASCIIHexDecode, ASCII85Decode, RunLengthDecode and the
 * PNG / TIFF predictors. Image codecs (`DCTDecode`, `JPXDecode`, `CCITTFaxDecode`, `JBIG2Decode`) terminate the chain and
 * leave their payload untouched. Every decoder is bounded by `MAX_DECODED_BYTES` (decompression-bomb defence).
 */
import { Unzlib } from 'fflate';
import { isDict, isName, type PdfDict, type PdfObj, type PdfStream } from './lexer.js';
import {
  isValidPdfPredictor,
  pngPaethPredictor,
  predictorPixelBytes,
  predictorRowBytes,
} from './specHelpers.js';

export const MAX_DECODED_BYTES = 32 * 1024 * 1024;

export class PdfLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PdfLimitError';
  }
}

export type ImageCodec = 'DCTDecode' | 'JPXDecode' | 'CCITTFaxDecode' | 'JBIG2Decode';

export interface DecodedStream {
  readonly bytes: Uint8Array;
  /** Set when the chain ended in an image codec; `bytes` is then the still-encoded codec payload. */
  readonly imageCodec?: ImageCodec;
  /** Decode parameters of the terminal image codec, when any. */
  readonly codecParms?: PdfDict;
  readonly warnings: readonly string[];
}

const ABBREVIATIONS: Readonly<Record<string, string>> = {
  AHx: 'ASCIIHexDecode',
  A85: 'ASCII85Decode',
  LZW: 'LZWDecode',
  Fl: 'FlateDecode',
  RL: 'RunLengthDecode',
  CCF: 'CCITTFaxDecode',
  DCT: 'DCTDecode',
};

const IMAGE_CODECS: ReadonlySet<string> = new Set(['DCTDecode', 'JPXDecode', 'CCITTFaxDecode', 'JBIG2Decode']);

export type Resolver = (o: PdfObj) => PdfObj;

/** Decodes a stream through its `/Filter` chain with `/DecodeParms`. Never throws on malformed data: partial output + warnings. */
export function decodeStream(stream: PdfStream, resolve: Resolver, dictOverride?: PdfDict): DecodedStream {
  const dict = dictOverride ?? stream.dict;
  const filtersObj = resolve(dict.m.get('Filter') ?? dict.m.get('F') ?? null);
  const parmsObj = resolve(dict.m.get('DecodeParms') ?? dict.m.get('DP') ?? null);
  const filters: string[] = [];
  if (isName(filtersObj)) filters.push(filtersObj.v);
  else if (Array.isArray(filtersObj)) for (const f of filtersObj) {
    const r = resolve(f);
    if (isName(r)) filters.push(r.v);
  }
  const parms: (PdfDict | undefined)[] = [];
  if (isDict(parmsObj)) parms.push(parmsObj);
  else if (Array.isArray(parmsObj)) for (const p of parmsObj) {
    const r = resolve(p);
    parms.push(isDict(r) ? r : undefined);
  }
  return runChain(stream.raw, filters, parms, resolve);
}

export function runChain(
  input: Uint8Array,
  filters: readonly string[],
  parms: readonly (PdfDict | undefined)[],
  resolve: Resolver,
): DecodedStream {
  const warnings: string[] = [];
  let data = input;
  for (let i = 0; i < filters.length; i += 1) {
    const raw = filters[i] as string;
    const f = ABBREVIATIONS[raw] ?? raw;
    const parm = parms[i];
    if (IMAGE_CODECS.has(f)) {
      return { bytes: data, imageCodec: f as ImageCodec, ...(parm !== undefined ? { codecParms: parm } : {}), warnings };
    }
    try {
      switch (f) {
        case 'FlateDecode':
          data = applyPredictor(inflate(data, warnings), parm, resolve, warnings);
          break;
        case 'LZWDecode':
          data = applyPredictor(lzwDecode(data, earlyChange(parm, resolve)), parm, resolve, warnings);
          break;
        case 'ASCIIHexDecode':
          data = asciiHexDecode(data);
          break;
        case 'ASCII85Decode':
          data = ascii85Decode(data);
          break;
        case 'RunLengthDecode':
          data = runLengthDecode(data);
          break;
        case 'Crypt':
          break;
        default:
          warnings.push(`unsupported filter ${f}`);
          return { bytes: data, warnings };
      }
    } catch (e) {
      warnings.push(`${f}: ${e instanceof Error ? e.message : String(e)}`);
      if (e instanceof PdfLimitError) return { bytes: new Uint8Array(0), warnings };
      return { bytes: data, warnings };
    }
  }
  return { bytes: data, warnings };
}

// ---------------------------------------------------------------- Flate

const FLATE_STEP = 2048;

/** Inflates zlib data in small input steps so a bomb is cut off long before it exhausts memory. */
export function inflate(data: Uint8Array, warnings: string[] = [], limit = MAX_DECODED_BYTES): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let overflow = false;
  const z = new Unzlib((chunk) => {
    if (overflow) return;
    total += chunk.length;
    if (total > limit) {
      overflow = true;
      return;
    }
    chunks.push(chunk);
  });
  try {
    for (let i = 0; i < data.length && !overflow; i += FLATE_STEP) {
      z.push(data.subarray(i, Math.min(data.length, i + FLATE_STEP)), i + FLATE_STEP >= data.length);
    }
  } catch (e) {
    if (!overflow) warnings.push(`FlateDecode: ${e instanceof Error ? e.message : 'corrupt data'} (partial output kept)`);
  }
  if (overflow) throw new PdfLimitError(`decoded stream exceeds ${limit} bytes`);
  return concat(chunks, total);
}

function concat(chunks: readonly Uint8Array[], total: number): Uint8Array {
  if (chunks.length === 1) return chunks[0] as Uint8Array;
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

// ---------------------------------------------------------------- predictors (§7.4.4.4)

function intParm(parm: PdfDict | undefined, key: string, def: number, resolve: Resolver): number {
  const v = parm === undefined ? undefined : resolve(parm.m.get(key) ?? null);
  return typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : def;
}

function earlyChange(parm: PdfDict | undefined, resolve: Resolver): number {
  return intParm(parm, 'EarlyChange', 1, resolve);
}

export function applyPredictor(data: Uint8Array, parm: PdfDict | undefined, resolve: Resolver, warnings: string[] = []): Uint8Array {
  const predictor = intParm(parm, 'Predictor', 1, resolve);
  if (predictor <= 1) return data;
  const colors = Math.max(1, intParm(parm, 'Colors', 1, resolve));
  const bpc = intParm(parm, 'BitsPerComponent', 8, resolve);
  const columns = Math.max(1, intParm(parm, 'Columns', 1, resolve));
  if (colors > 32 || ![1, 2, 4, 8, 16].includes(bpc) || columns > 1 << 24) {
    warnings.push('predictor parameters out of range; data left as is');
    return data;
  }
  if (!isValidPdfPredictor(predictor)) {
    warnings.push(`unknown predictor ${predictor}`);
    return data;
  }
  if (predictor === 2) return tiffPredictor(data, colors, bpc, columns, warnings);
  if (predictor >= 10) return pngPredictor(data, colors, bpc, columns);
  return data;
}

/** PNG row filters (None, Sub, Up, Average, Paeth) per row, each row led by its filter-type byte. */
export function pngPredictor(data: Uint8Array, colors: number, bpc: number, columns: number): Uint8Array {
  const rowBytes = predictorRowBytes(columns, colors, bpc);
  const bpp = Math.max(1, predictorPixelBytes(colors, bpc));
  const stride = rowBytes + 1;
  const rows = Math.ceil(data.length / stride);
  if (rows * rowBytes > MAX_DECODED_BYTES) throw new PdfLimitError('predictor output too large');
  const out = new Uint8Array(rows * rowBytes);
  for (let r = 0; r < rows; r += 1) {
    const ft = data[r * stride] ?? 0;
    const src = r * stride + 1;
    const dst = r * rowBytes;
    const prev = dst - rowBytes;
    const n = Math.min(rowBytes, data.length - src);
    for (let i = 0; i < n; i += 1) {
      const x = data[src + i] as number;
      const a = i >= bpp ? (out[dst + i - bpp] as number) : 0;
      const b = r > 0 ? (out[prev + i] as number) : 0;
      const c = r > 0 && i >= bpp ? (out[prev + i - bpp] as number) : 0;
      let v: number;
      switch (ft) {
        case 1: v = x + a; break;
        case 2: v = x + b; break;
        case 3: v = x + ((a + b) >> 1); break;
        case 4: v = x + pngPaethPredictor(a, b, c); break;
        default: v = x;
      }
      out[dst + i] = v & 0xff;
    }
  }
  return out;
}

function tiffPredictor(data: Uint8Array, colors: number, bpc: number, columns: number, warnings: string[]): Uint8Array {
  if (bpc !== 8 && bpc !== 16) {
    warnings.push(`TIFF predictor with ${bpc} bits per component is not supported`);
    return data;
  }
  const out = Uint8Array.from(data);
  const bytesPer = bpc / 8;
  const rowBytes = columns * colors * bytesPer;
  for (let r = 0; r * rowBytes < out.length; r += 1) {
    const base = r * rowBytes;
    for (let x = 1; x < columns; x += 1) {
      for (let c = 0; c < colors; c += 1) {
        const i = base + (x * colors + c) * bytesPer;
        const j = i - colors * bytesPer;
        if (i + bytesPer > out.length) break;
        if (bytesPer === 1) out[i] = ((out[i] as number) + (out[j] as number)) & 0xff;
        else {
          const v = (((out[i] as number) << 8) | (out[i + 1] as number)) + (((out[j] as number) << 8) | (out[j + 1] as number));
          out[i] = (v >> 8) & 0xff;
          out[i + 1] = v & 0xff;
        }
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- ASCII filters

export function asciiHexDecode(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let hi = -1;
  for (const c of data) {
    if (c === 0x3e) break;
    const h = c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1;
    if (h < 0) continue;
    if (hi < 0) hi = h;
    else {
      out.push(hi * 16 + h);
      hi = -1;
    }
  }
  if (hi >= 0) out.push(hi * 16);
  return Uint8Array.from(out);
}

export function ascii85Decode(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  if (data[0] === 0x3c && data[1] === 0x7e) i = 2;
  const group: number[] = [];
  const flush = (n: number): void => {
    let v = 0;
    for (let k = 0; k < 5; k += 1) v = v * 85 + (k < n ? (group[k] as number) : 84);
    const bytes = [(v / 16777216) & 0xff, (v / 65536) & 0xff, (v / 256) & 0xff, v & 0xff];
    for (let k = 0; k < n - 1; k += 1) out.push(bytes[k] as number);
  };
  for (; i < data.length; i += 1) {
    const c = data[i] as number;
    if (c === 0x7e) break;
    if (c === 0x7a && group.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    if (c < 0x21 || c > 0x75) continue;
    group.push(c - 33);
    if (group.length === 5) {
      flush(5);
      group.length = 0;
    }
    if (out.length > MAX_DECODED_BYTES) throw new PdfLimitError('ASCII85 output too large');
  }
  if (group.length > 1) flush(group.length);
  return Uint8Array.from(out);
}

export function runLengthDecode(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < data.length) {
    const n = data[i] as number;
    i += 1;
    if (n === 128) break;
    if (n < 128) {
      for (let k = 0; k <= n && i < data.length; k += 1, i += 1) out.push(data[i] as number);
    } else {
      const v = data[i] ?? 0;
      i += 1;
      for (let k = 0; k < 257 - n; k += 1) out.push(v);
    }
    if (out.length > MAX_DECODED_BYTES) throw new PdfLimitError('RunLength output too large');
  }
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------- LZW (§7.4.4.2)

export function lzwDecode(data: Uint8Array, early = 1): Uint8Array {
  const out: number[] = [];
  const table: number[][] = [];
  const reset = (): void => {
    table.length = 0;
    for (let i = 0; i < 256; i += 1) table.push([i]);
    table.push([], []); // 256 clear, 257 EOD
  };
  reset();
  let bits = 9;
  let bitBuf = 0;
  let bitCount = 0;
  let pos = 0;
  let prev: number[] | undefined;
  for (;;) {
    while (bitCount < bits && pos < data.length) {
      bitBuf = ((bitBuf << 8) | (data[pos] as number)) >>> 0;
      bitCount += 8;
      pos += 1;
    }
    if (bitCount < bits) break;
    const code = (bitBuf >>> (bitCount - bits)) & ((1 << bits) - 1);
    bitCount -= bits;
    bitBuf &= (1 << bitCount) - 1;
    if (code === 256) {
      reset();
      bits = 9;
      prev = undefined;
      continue;
    }
    if (code === 257) break;
    let entry: number[];
    if (code < table.length) entry = table[code] as number[];
    else if (prev !== undefined) entry = [...prev, prev[0] as number];
    else break;
    for (const b of entry) out.push(b);
    if (out.length > MAX_DECODED_BYTES) throw new PdfLimitError('LZW output too large');
    if (prev !== undefined && table.length < 4096) table.push([...prev, entry[0] as number]);
    prev = entry;
    const size = table.length + early;
    bits = size >= 2048 ? 12 : size >= 1024 ? 11 : size >= 512 ? 10 : 9;
  }
  return Uint8Array.from(out);
}
