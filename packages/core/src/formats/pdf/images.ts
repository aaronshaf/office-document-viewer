/**
 * Image XObject extraction (ISO 32000 §8.9): JPEG payloads are preserved as-is; raw / Flate / LZW pixel data is
 * converted to a minimal valid PNG (8-bit gray, gray+alpha, RGB or RGBA) so any browser can paint it.
 */
import { getLoadedWasmJpx, loadWasmJpxSync } from '@office-document-viewer/wasm-jpx';
import { getLoadedWasmMedia, loadWasmMediaSync } from '@office-document-viewer/wasm-media';
import { unzlibSync, zlibSync } from 'fflate';
import { packCcittPdfAsset, packJbig2PdfAsset, type PackedCcittParams } from '../media/wasmMedia.js';
import { GRAY, RGB, resolveColorSpace, type ColorSpace } from './colors.js';
import { decodeStream, type DecodedStream } from './filters.js';
import { isName, type PdfDict, type PdfObj, type PdfStream } from './lexer.js';
import { isColorKeyMasked, jpxSmaskMode } from './specHelpers.js';
import type { PdfReader } from './xref.js';

const MAX_PIXELS = 50_000_000;

// ---------------------------------------------------------------- PNG

let crcTable: Uint32Array | undefined;
export function crc32(data: Uint8Array, seed = 0): number {
  if (crcTable === undefined) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = ~seed >>> 0;
  for (let i = 0; i < data.length; i += 1) c = (crcTable[(c ^ (data[i] as number)) & 0xff] as number) ^ (c >>> 8);
  return ~c >>> 0;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, body.length);
  for (let i = 0; i < 4; i += 1) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  dv.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
  return out;
}

/** Encodes 8-bit pixel rows (`channels` = 1 gray, 2 gray+alpha, 3 RGB, 4 RGBA; no row filter bytes) as a PNG. */
export function encodePng(width: number, height: number, channels: 1 | 2 | 3 | 4, pixels: Uint8Array): Uint8Array {
  const rowBytes = width * channels;
  const raw = new Uint8Array((rowBytes + 1) * height);
  for (let y = 0; y < height; y += 1) raw.set(pixels.subarray(y * rowBytes, (y + 1) * rowBytes), y * (rowBytes + 1) + 1);
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = channels === 1 ? 0 : channels === 2 ? 4 : channels === 3 ? 2 : 6;
  const parts = [
    Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlibSync(raw, { level: 6 })),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---------------------------------------------------------------- decoding

export interface ImageAsset {
  readonly mimeType: 'image/png' | 'image/jpeg' | 'image/x-jbig2' | 'image/x-ccitt' | 'image/jp2';
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
}

interface Samples {
  readonly width: number;
  readonly height: number;
  /** Samples normalised to 0..maxVal for each component, row-padded layout unpacked. */
  readonly get: (x: number, y: number, c: number) => number;
  readonly maxVal: number;
}

function unpack(data: Uint8Array, width: number, height: number, n: number, bpc: number): Samples {
  const rowBytes = Math.ceil((width * n * bpc) / 8);
  const maxVal = 2 ** bpc - 1;
  return {
    width,
    height,
    maxVal,
    get: (x, y, c) => {
      const idx = x * n + c;
      const base = y * rowBytes;
      switch (bpc) {
        case 8: return data[base + idx] ?? 0;
        case 16: return (((data[base + idx * 2] ?? 0) << 8) | (data[base + idx * 2 + 1] ?? 0));
        default: {
          const bit = idx * bpc;
          const byte = data[base + (bit >> 3)] ?? 0;
          return (byte >> (8 - bpc - (bit & 7))) & maxVal;
        }
      }
    },
  };
}

function decodeArray(reader: PdfReader, dict: PdfDict, n: number): number[] | undefined {
  const d = reader.numbers(dict.m.get('Decode') ?? dict.m.get('D'));
  return d.length >= n * 2 ? d : undefined;
}

/** ISO 32000-1 §8.9.5.2: map a raw sample through `/Decode` (`D_min + x * (D_max - D_min) / (2^bpc - 1)`). */
function mapDecodeSample(raw: number, maxVal: number, decode: readonly number[], c: number): number {
  const t = raw / maxVal;
  return (decode[c * 2] as number) + t * ((decode[c * 2 + 1] as number) - (decode[c * 2] as number));
}

function jbig2GlobalsBytes(reader: PdfReader, parms: PdfDict | undefined): Uint8Array | undefined {
  if (parms === undefined) return undefined;
  const gStream = reader.stream(parms.m.get('JBIG2Globals'));
  if (gStream === undefined) return undefined;
  const gDec = decodeStream(gStream, reader.resolver);
  for (const w of gDec.warnings) reader.diag.warn('PDF_STREAM_DECODE', 'pdf', w);
  return gDec.bytes.length > 0 ? gDec.bytes : undefined;
}

function decodeJbig2Asset(
  reader: PdfReader,
  dec: DecodedStream,
  width: number,
  height: number,
): ImageAsset | undefined {
  const globals = jbig2GlobalsBytes(reader, dec.codecParms);
  const wasm = getLoadedWasmMedia() ?? loadWasmMediaSync();
  const decodeFn = wasm?.decodeJbig2ToPng;
  if (decodeFn !== undefined) {
    try {
      const png = decodeFn(dec.bytes, globals);
      return { mimeType: 'image/png', bytes: png, width, height };
    } catch (e) {
      reader.diag.warn(
        'PDF_IMAGE_CODEC',
        'pdf',
        `JBIG2Decode failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return undefined;
    }
  }
  return {
    mimeType: 'image/x-jbig2',
    bytes: packJbig2PdfAsset(dec.bytes, globals),
    width,
    height,
  };
}

function decodePng8(png: Uint8Array): { width: number; height: number; channels: 1 | 2 | 3 | 4; pixels: Uint8Array } | undefined {
  if (png.length < 24) return undefined;
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat: Uint8Array[] = [];
  while (pos + 12 <= png.length) {
    const len = (png[pos]! << 24) | (png[pos + 1]! << 16) | (png[pos + 2]! << 8) | png[pos + 3]!;
    const type = String.fromCharCode(png[pos + 4]!, png[pos + 5]!, png[pos + 6]!, png[pos + 7]!);
    if (type === 'IHDR') {
      width = (png[pos + 8]! << 24) | (png[pos + 9]! << 16) | (png[pos + 10]! << 8) | png[pos + 11]!;
      height = (png[pos + 12]! << 24) | (png[pos + 13]! << 16) | (png[pos + 14]! << 8) | png[pos + 15]!;
      colorType = png[pos + 17]!;
    } else if (type === 'IDAT') idat.push(png.subarray(pos + 8, pos + 8 + len));
    if (type === 'IEND') break;
    pos += 12 + len;
  }
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 6 ? 4 : 0;
  if (!channels || width < 1 || height < 1) return undefined;
  const rowBytes = width * channels;
  const cat = new Uint8Array(idat.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of idat) {
    cat.set(p, o);
    o += p.length;
  }
  const inflated = unzlibSync(cat);
  const pixels = new Uint8Array(width * height * channels);
  let src = 0;
  for (let y = 0; y < height; y += 1) {
    src += 1;
    pixels.set(inflated.subarray(src, src + rowBytes), y * rowBytes);
    src += rowBytes;
  }
  return { width, height, channels, pixels };
}

export function unPremultiplyJpxPng(png: Uint8Array, matte: readonly [number, number, number]): Uint8Array {
  const decoded = decodePng8(png);
  if (decoded === undefined || (decoded.channels !== 4 && decoded.channels !== 2)) return png;
  const { width, height, channels, pixels } = decoded;
  const [mr, mg, mb] = matte.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255)) as [number, number, number];
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    const a = (channels === 4 ? pixels[i * 4 + 3] : pixels[i * 2 + 1]) as number;
    if (a === 0) continue;
    const af = a / 255;
    const un = (c: number, m: number): number => Math.round(Math.min(255, Math.max(0, m + (c - m) / af)));
    if (channels === 4) {
      out[o] = un(pixels[i * 4] as number, mr);
      out[o + 1] = un(pixels[i * 4 + 1] as number, mg);
      out[o + 2] = un(pixels[i * 4 + 2] as number, mb);
    } else {
      const g = pixels[i * 2] as number;
      out[o] = un(g, mr);
      out[o + 1] = un(g, mg);
      out[o + 2] = un(g, mb);
    }
    out[o + 3] = a;
  }
  return encodePng(width, height, 4, out);
}

function postProcessJpxPng(reader: PdfReader, dict: PdfDict, png: Uint8Array): Uint8Array {
  if (jpxSmaskMode(reader.num(dict.m.get('SMaskInData')) ?? 0) === 'premultiplied') {
    const matte = reader.numbers(dict.m.get('Matte'));
    const rgb: [number, number, number] =
      matte.length >= 3 ? [matte[0] as number, matte[1] as number, matte[2] as number] : [0, 0, 0];
    return unPremultiplyJpxPng(png, rgb);
  }
  return png;
}

function decodeJpxAsset(
  reader: PdfReader,
  dec: DecodedStream,
  width: number,
  height: number,
  dict: PdfDict,
): ImageAsset | undefined {
  const wasm = getLoadedWasmJpx() ?? loadWasmJpxSync();
  const decodeFn = wasm?.decodeJpxToPng;
  if (decodeFn !== undefined) {
    try {
      const png = postProcessJpxPng(reader, dict, decodeFn(dec.bytes));
      return { mimeType: 'image/png', bytes: png, width, height };
    } catch (e) {
      reader.diag.warn(
        'PDF_IMAGE_CODEC',
        'pdf',
        `JPXDecode failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return undefined;
    }
  }
  return { mimeType: 'image/jp2', bytes: dec.bytes, width, height };
}

function readCcittParams(reader: PdfReader, parms: PdfDict | undefined, width: number, height: number): PackedCcittParams {
  const num = (key: string): number | undefined => (parms !== undefined ? reader.num(parms.m.get(key)) : undefined);
  const bool = (key: string, def: boolean): boolean => {
    if (parms === undefined) return def;
    const v = reader.resolve(parms.m.get(key) ?? null);
    return typeof v === 'boolean' ? v : def;
  };
  return {
    columns: Math.trunc(num('Columns') ?? width),
    rows: Math.trunc(num('Rows') ?? height),
    k: Math.trunc(num('K') ?? 0),
    blackIs1: bool('BlackIs1', false),
    encodedByteAlign: bool('EncodedByteAlign', false),
    endOfLine: bool('EndOfLine', false),
    endOfBlock: bool('EndOfBlock', true),
  };
}

function decodeCcittAsset(
  reader: PdfReader,
  dec: DecodedStream,
  width: number,
  height: number,
): ImageAsset | undefined {
  const params = readCcittParams(reader, dec.codecParms, width, height);
  const wasm = getLoadedWasmMedia() ?? loadWasmMediaSync();
  const decodeFn = wasm?.decodeCcittToPng;
  if (decodeFn !== undefined) {
    try {
      const png = decodeFn(dec.bytes, params);
      return { mimeType: 'image/png', bytes: png, width, height };
    } catch (e) {
      reader.diag.warn(
        'PDF_IMAGE_CODEC',
        'pdf',
        `CCITTFaxDecode failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return undefined;
    }
  }
  return {
    mimeType: 'image/x-ccitt',
    bytes: packCcittPdfAsset(dec.bytes, params),
    width,
    height,
  };
}

function get(dict: PdfDict, ...keys: string[]): PdfObj | undefined {
  for (const k of keys) {
    const v = dict.m.get(k);
    if (v !== undefined) return v;
  }
  return undefined;
}

/** ISO 32000-1 §8.9.5.3 `/Interpolate` flag on image XObjects (default `false`). */
export function readImageInterpolate(reader: PdfReader, dict: PdfDict): boolean {
  return reader.resolve(get(dict, 'Interpolate', 'I') ?? null) === true;
}

/** Grey 8-bit alpha plane from a soft-mask / stencil-mask image stream, nearest-resampled to `w × h`. */
function alphaPlane(reader: PdfReader, mask: PdfStream, w: number, h: number, isStencil: boolean): Uint8Array | undefined {
  const mw = reader.num(get(mask.dict, 'Width', 'W'));
  const mh = reader.num(get(mask.dict, 'Height', 'H'));
  if (mw === undefined || mh === undefined || mw < 1 || mh < 1 || mw * mh > MAX_PIXELS) return undefined;
  const dec = decodeStream(mask, reader.resolver);
  if (dec.imageCodec !== undefined) return undefined;
  const bpc = isStencil ? 1 : (reader.num(get(mask.dict, 'BitsPerComponent', 'BPC')) ?? 8);
  if (![1, 2, 4, 8, 16].includes(bpc)) return undefined;
  const s = unpack(dec.bytes, mw, mh, 1, bpc);
  const decode = decodeArray(reader, mask.dict, 1);
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y += 1) {
    const sy = Math.min(mh - 1, Math.floor((y * mh) / h));
    for (let x = 0; x < w; x += 1) {
      const sx = Math.min(mw - 1, Math.floor((x * mw) / w));
      const raw = s.get(sx, sy, 0);
      let v = decode !== undefined ? mapDecodeSample(raw, s.maxVal, decode, 0) : raw / s.maxVal;
      if (isStencil) v = v >= 0.5 ? 0 : 1; // explicit mask stream: 0 = painted, 1 = masked out
      out[y * w + x] = Math.round(Math.min(1, Math.max(0, v)) * 255);
    }
  }
  return out;
}

/**
 * Converts an image XObject (or inline image) into a browser-displayable asset. Returns `undefined` for codecs that cannot be
 * displayed without a dedicated decoder (JPX / CCITT) and for oversized images; `JBIG2Decode` uses WASM when loaded.
 */
export function extractImage(
  reader: PdfReader,
  stream: PdfStream,
  options: { readonly fillRgb?: readonly [number, number, number]; readonly resourceCs?: (name: string) => PdfObj | undefined } = {},
): ImageAsset | undefined {
  const d = stream.dict;
  const width = Math.trunc(reader.num(get(d, 'Width', 'W')) ?? 0);
  const height = Math.trunc(reader.num(get(d, 'Height', 'H')) ?? 0);
  if (width < 1 || height < 1 || width * height > MAX_PIXELS) {
    reader.diag.warn('PDF_IMAGE_SIZE', 'pdf', 'Image has invalid or oversized dimensions and was skipped');
    return undefined;
  }
  const dec = decodeStream(stream, reader.resolver);
  for (const w of dec.warnings) reader.diag.warn('PDF_STREAM_DECODE', 'pdf', w);
  if (dec.imageCodec === 'DCTDecode') return { mimeType: 'image/jpeg', bytes: dec.bytes, width, height };
  if (dec.imageCodec === 'JBIG2Decode') return decodeJbig2Asset(reader, dec, width, height);
  if (dec.imageCodec === 'JPXDecode') return decodeJpxAsset(reader, dec, width, height, d);
  if (dec.imageCodec === 'CCITTFaxDecode') return decodeCcittAsset(reader, dec, width, height);
  if (dec.imageCodec !== undefined) {
    reader.diag.info('PDF_IMAGE_CODEC', 'pdf', `Image codec ${dec.imageCodec} is not displayable; placeholder omitted`);
    return undefined;
  }
  const isMask = reader.resolve(get(d, 'ImageMask', 'IM') ?? null) === true;
  const bpc = isMask ? 1 : Math.trunc(reader.num(get(d, 'BitsPerComponent', 'BPC')) ?? 8);
  if (![1, 2, 4, 8, 16].includes(bpc)) return undefined;

  if (isMask) {
    const s = unpack(dec.bytes, width, height, 1, 1);
    const decode = decodeArray(reader, d, 1);
    const [fr, fg, fb] = options.fillRgb ?? [0, 0, 0];
    const px = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const raw = s.get(x, y, 0);
        const v = decode !== undefined ? mapDecodeSample(raw, s.maxVal, decode, 0) : raw / s.maxVal;
        const paint = v < 0.5;
        const o = (y * width + x) * 4;
        px[o] = fr;
        px[o + 1] = fg;
        px[o + 2] = fb;
        px[o + 3] = paint ? 255 : 0;
      }
    }
    return { mimeType: 'image/png', bytes: encodePng(width, height, 4, px), width, height };
  }

  const csObj = get(d, 'ColorSpace', 'CS');
  const cs: ColorSpace = csObj === undefined ? GRAY : resolveColorSpace(reader, csObj, options.resourceCs);
  const n = Math.max(1, cs.n);
  const s = unpack(dec.bytes, width, height, n, bpc);
  const decode = decodeArray(reader, d, n);

  const smask = reader.stream(d.m.get('SMask'));
  const maskStream = smask ?? (() => { const m = reader.resolve(d.m.get('Mask') ?? null); return m !== null && typeof m === 'object' && !Array.isArray(m) && m.t === 'stream' ? m : undefined; })();
  const alpha = maskStream !== undefined ? alphaPlane(reader, maskStream, width, height, smask === undefined) : undefined;
  // ISO 32000-1 §8.9.6.4: colour-key `/Mask [min0 max0 ...]` tests raw integer samples before `/Decode`.
  const maskRange = smask === undefined && maskStream === undefined ? reader.numbers(d.m.get('Mask')) : [];
  const hasColorKeyMask = maskRange.length >= n * 2;

  // Fast paths: 8-bit gray / RGB with default decode and no mask.
  if (alpha === undefined && !hasColorKeyMask && decode === undefined && bpc === 8 && (cs === GRAY || cs === RGB) && dec.bytes.length >= width * height * n) {
    return { mimeType: 'image/png', bytes: encodePng(width, height, n === 1 ? 1 : 3, dec.bytes.subarray(0, width * height * n)), width, height };
  }

  const channels = alpha !== undefined || hasColorKeyMask ? 4 : 3;
  const px = new Uint8Array(width * height * channels);
  const comps = new Array<number>(n).fill(0);
  const indexed = cs.name === 'Indexed';
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let colorKeyMatch = hasColorKeyMask;
      for (let c = 0; c < n; c += 1) {
        const raw = s.get(x, y, c);
        if (colorKeyMatch && !isColorKeyMasked(raw, maskRange[c * 2] as number, maskRange[c * 2 + 1] as number)) {
          colorKeyMatch = false;
        }
        if (indexed) comps[c] = decode !== undefined ? mapDecodeSample(raw, s.maxVal, decode, 0) : raw;
        else {
          const v = decode !== undefined ? mapDecodeSample(raw, s.maxVal, decode, c) : raw / s.maxVal;
          comps[c] = cs.name === 'Lab' ? (c === 0 ? v * 100 : (v - 0.5) * 255) : v;
        }
      }
      const [r, g, b] = cs.toRgb(comps);
      const o = (y * width + x) * channels;
      px[o] = r;
      px[o + 1] = g;
      px[o + 2] = b;
      if (alpha !== undefined) px[o + 3] = alpha[y * width + x] as number;
      else if (hasColorKeyMask) px[o + 3] = colorKeyMatch ? 0 : 255;
    }
  }
  return { mimeType: 'image/png', bytes: encodePng(width, height, channels, px), width, height };
}

export function isImageSubtype(reader: PdfReader, s: PdfStream): boolean {
  const t = reader.resolve(s.dict.m.get('Subtype') ?? null);
  return isName(t, 'Image');
}
