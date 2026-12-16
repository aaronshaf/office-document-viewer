import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants, gzipSync, inflateSync } from 'node:zlib';

import { beforeAll, describe, expect, it } from 'vitest';

import {
  decodeJpxToPng,
  isJpxBytes,
  loadWasmJpx,
  loadWasmJpxSync,
  probeJpxHeader,
  WasmJpxError,
  type WasmJpxModule,
} from '../src/index.js';

const wasmPath = fileURLToPath(new URL('../wasm/odv_wasm_jpx.wasm', import.meta.url));
const wasmBytes = readFileSync(wasmPath);

const corpusDir = fileURLToPath(new URL('../../../tools/validation/corpus/pdfjs/', import.meta.url));

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// OpenJPEG 2.5.0 8x8 9/7 irreversible ICT (mct=1) RGB gradient (340 B)
const JP2_97_8X8_RGB = Uint8Array.from(
  Buffer.from(
    'AAAADGpQICANCocKAAAAFGZ0eXBqcDIgAAAAAGpwMiAAAAAtanAyaAAAABZpaGRyAAAACAAAAAgAAwcHAAAAAAAPY29scgEAAAAAABAAAAEHanAyY/9P/1EALwAAAAAACAAAAAgAAAAAAAAAAAAAAAgAAAAIAAAAAAAAAAAAAwcBAQcBAQcBAf9SAAwAAAABAQMEBAAA/1wAF0JnOGdQZ1BnaFAFUAVQR1fTV9NXYv9kACUAAUNyZWF0ZWQgYnkgT3BlbkpQRUcgdmVyc2lvbiAyLjUuMP+QAAoAAAAAAHwAAf+Tw/ICCHuAgMH3gUPvAgAC7wQTwH0goD6QQAQPBr/B9gFB9gEAAVsIE8EMPjBgDAs9fcB8YKA+MGANAQwXv8H0hIPpCAz2+X8MFQNfwHBwPiDAIhljA3/TGGutgMB8YaA+MMAiGCOKnO8Azh7Cx4X/2Q==',
    'base64',
  ),
);

interface DecodedPng {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  pixels: Uint8Array;
}

function parsePng(png: Uint8Array): DecodedPng {
  expect([...png.subarray(0, 8)]).toEqual(PNG_SIG);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatParts: Uint8Array[] = [];

  while (pos + 8 <= png.length) {
    const len = view.getUint32(pos);
    const kind = String.fromCharCode(png[pos + 4]!, png[pos + 5]!, png[pos + 6]!, png[pos + 7]!);
    const data = png.subarray(pos + 8, pos + 8 + len);
    if (kind === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (kind === 'IDAT') {
      idatParts.push(data);
    } else if (kind === 'IEND') {
      break;
    }
    pos += 12 + len;
  }

  const totalIdat = idatParts.reduce((s, p) => s + p.length, 0);
  const zlib = new Uint8Array(totalIdat);
  let off = 0;
  for (const part of idatParts) {
    zlib.set(part, off);
    off += part.length;
  }
  const raw = inflateSync(zlib);
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const stride = width * channels;
  expect(raw.length).toBe(height * (1 + stride));
  const pixels = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    expect(raw[y * (1 + stride)]).toBe(0);
    pixels.set(raw.subarray(y * (1 + stride) + 1, (y + 1) * (1 + stride)), y * stride);
  }
  return { width, height, bitDepth, colorType, pixels };
}

function jp2Box(tag: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  out.set([tag.charCodeAt(0), tag.charCodeAt(1), tag.charCodeAt(2), tag.charCodeAt(3)], 4);
  out.set(body, 8);
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function extractJpxStreamsFromPdf(pdfName: string): Uint8Array[] {
  const pdf = readFileSync(new URL(pdfName, `file://${corpusDir}`));
  const latin = pdf.toString('latin1');
  const out: Uint8Array[] = [];
  const re = /<<([\s\S]*?)>>\s*stream\r?\n/g;
  for (const match of latin.matchAll(re)) {
    const hdr = match[1]!;
    if (!hdr.includes('/JPXDecode')) continue;
    const lenMatch = /\/Length\s+(\d+)/.exec(hdr);
    if (!lenMatch) continue;
    const len = Number(lenMatch[1]);
    const start = match.index! + match[0].length;
    out.push(pdf.subarray(start, start + len));
  }
  return out;
}

describe('@office-document-viewer/wasm-jpx', () => {
  let mod: WasmJpxModule;

  beforeAll(async () => {
    mod = await loadWasmJpx(wasmBytes);
  });

  it('supports synchronous Node/Bun loader and cheap magic byte sniffing', () => {
    const syncMod = loadWasmJpxSync();
    expect(syncMod).toBeDefined();
    expect(isJpxBytes(new Uint8Array([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a]))).toBe(
      true,
    );
    expect(isJpxBytes(new Uint8Array([0xff, 0x4f, 0xff, 0x51, 0x00, 0x2f]))).toBe(true);
    expect(isJpxBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
  });

  it('decodes all 4 SMaskInData JP2 RGBA streams from jpx_smaskindata.pdf with exact pixels and alpha', () => {
    const streams = extractJpxStreamsFromPdf('jpx_smaskindata.pdf');
    expect(streams.length).toBe(4);

    const expectedPixels = [
      [128, 255, 128, 128, 0, 255, 0, 0],
      [128, 0, 0, 128, 0, 0, 200, 255],
      [128, 128, 255, 128, 0, 0, 255, 0],
      [255, 0, 0, 128, 0, 255, 0, 255],
    ];

    for (let i = 0; i < streams.length; i++) {
      const hdr = probeJpxHeader(streams[i]!);
      expect(hdr.width).toBe(2);
      expect(hdr.height).toBe(1);
      expect(hdr.components).toBe(4);
      expect(hdr.isJp2Container).toBe(true);

      const png = decodeJpxToPng(streams[i]!);
      const dec = parsePng(png);
      expect(dec.width).toBe(2);
      expect(dec.height).toBe(1);
      expect(dec.bitDepth).toBe(8);
      expect(dec.colorType).toBe(6); // RGBA
      expect([...dec.pixels]).toEqual(expectedPixels[i]);
    }
  });

  it('decodes subsampled streams from jpx_subsampling.pdf', () => {
    const streams = extractJpxStreamsFromPdf('jpx_subsampling.pdf');
    expect(streams.length).toBe(4);

    // Streams 0 and 1: 32x32 RGB with 4:2:0 subsampling (stream 1 also has XOsiz=1, YOsiz=1)
    const decodedRgb: Uint8Array[] = [];
    for (const idx of [0, 1]) {
      const dec = parsePng(mod.decodeJpxToPng(streams[idx]!));
      decodedRgb.push(dec.pixels);
      expect(dec.width).toBe(32);
      expect(dec.height).toBe(32);
      expect(dec.colorType).toBe(2);
      const px = (x: number, y: number) => {
        const off = (y * 32 + x) * 3;
        return [dec.pixels[off], dec.pixels[off + 1], dec.pixels[off + 2]];
      };
      expect(px(0, 0)).toEqual([0, 0, 0]);
      expect(px(7, 0)).toEqual([57, 0, 0]);
      expect(px(8, 0)).toEqual([65, 0, 255]);
      expect(px(31, 0)).toEqual([255, 0, 255]);
      expect(px(0, 15)).toEqual([0, 119, 255]);
      expect(px(0, 16)).toEqual([0, 136, 0]);
      expect(px(31, 31)).toEqual([255, 255, 0]);
    }
    expect([...decodedRgb[0]!]).toEqual([...decodedRgb[1]!]);

    // Stream 2: 32x32 single-component subsampled (2, 2) — 16x16 upsampled to 32x32 grayscale ramp
    const dec2 = parsePng(mod.decodeJpxToPng(streams[2]!));
    expect(dec2.width).toBe(32);
    expect(dec2.height).toBe(32);
    expect(dec2.colorType).toBe(0);
    for (let x = 0; x < 32; x++) {
      const expected = Math.floor(x / 2) * 17;
      expect(dec2.pixels[x]).toBe(expected);
      expect(dec2.pixels[31 * 32 + x]).toBe(expected);
    }

    // Stream 3: 32x32 2-component (1,1) + (2,1) — horizontal ramp in ch0, vertical ramp in ch1
    const dec3 = parsePng(mod.decodeJpxToPng(streams[3]!));
    expect(dec3.width).toBe(32);
    expect(dec3.height).toBe(32);
    expect(dec3.colorType).toBe(4);
    expect([dec3.pixels[0], dec3.pixels[1]]).toEqual([0, 0]);
    expect([dec3.pixels[31 * 2], dec3.pixels[31 * 2 + 1]]).toEqual([255, 0]);
    expect([dec3.pixels[31 * 32 * 2], dec3.pixels[31 * 32 * 2 + 1]]).toEqual([0, 255]);
    expect([dec3.pixels[(31 * 32 + 31) * 2], dec3.pixels[(31 * 32 + 31) * 2 + 1]]).toEqual([255, 255]);
  });

  it('decodes red_stamp.pdf 100x100 RGB 5-level wavelet stream', () => {
    const streams = extractJpxStreamsFromPdf('red_stamp.pdf');
    expect(streams.length).toBe(1);
    const dec = parsePng(mod.decodeJpxToPng(streams[0]!));
    expect(dec.width).toBe(100);
    expect(dec.height).toBe(100);
    expect(dec.colorType).toBe(2);
    for (let i = 0; i < dec.pixels.length; i += 3) {
      expect([dec.pixels[i], dec.pixels[i + 1], dec.pixels[i + 2]]).toEqual([255, 0, 0]);
    }
  });

  it('decodes 9/7 irreversible ICT RGB image accurately', () => {
    const hdr = mod.probeJpxHeader(JP2_97_8X8_RGB);
    expect(hdr.reversible).toBe(false);
    expect(hdr.mct).toBe(true);
    const dec = parsePng(mod.decodeJpxToPng(JP2_97_8X8_RGB));
    expect(dec.width).toBe(8);
    expect(dec.height).toBe(8);
    expect(dec.colorType).toBe(2);
    expect([...dec.pixels.subarray(0, 12)]).toEqual([2, 2, 2, 30, 0, 13, 63, 1, 32, 94, 0, 46]);
  });

  it('converts 4-comp CMYK to RGB when colr indicates CMYK', () => {
    // Reuse stream 0 codestream from jpx_smaskindata.pdf (pixels [(128,255,128,128), (0,255,0,0)])
    // Wrap in JP2 container with enumerated CMYK colr (enumcs=12) and no cdef opacity channel.
    const smask0 = extractJpxStreamsFromPdf('jpx_smaskindata.pdf')[0]!;
    const csOff = mod.probeJpxHeader(smask0).codestreamOffset;
    const cs = smask0.subarray(csOff);

    const sig = Uint8Array.from([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a]);
    const ftyp = jp2Box('ftyp', Uint8Array.from([0x6a, 0x70, 0x32, 0x20, 0, 0, 0, 0, 0x6a, 0x70, 0x32, 0x20]));
    const ihdr = jp2Box('ihdr', Uint8Array.from([0, 0, 0, 1, 0, 0, 0, 2, 0, 4, 7, 7, 0, 0]));
    const colrCmyk = jp2Box('colr', Uint8Array.from([1, 0, 0, 0, 0, 0, 12]));
    const jp2h = jp2Box('jp2h', concatBytes(ihdr, colrCmyk));
    const jp2c = jp2Box('jp2c', cs);
    const cmykJp2 = concatBytes(sig, ftyp, jp2h, jp2c);

    const dec = parsePng(mod.decodeJpxToPng(cmykJp2));
    expect(dec.width).toBe(2);
    expect(dec.height).toBe(1);
    expect(dec.colorType).toBe(2); // RGB (converted from CMYK)
    // px0 CMYK=(128,255,128,128) -> R=((127*127+127)/255)=63, G=0, B=63
    // px1 CMYK=(0,255,0,0) -> R=255, G=0, B=255
    expect([...dec.pixels]).toEqual([63, 0, 63, 255, 0, 255]);
  });

  it('unpremultiplies RGBA channels when JP2 cdef marks premultiplied opacity (typ=2)', () => {
    const smask0 = extractJpxStreamsFromPdf('jpx_smaskindata.pdf')[0]!;
    const csOff = mod.probeJpxHeader(smask0).codestreamOffset;
    const cs = smask0.subarray(csOff);

    const sig = Uint8Array.from([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a]);
    const ftyp = jp2Box('ftyp', Uint8Array.from([0x6a, 0x70, 0x32, 0x20, 0, 0, 0, 0, 0x6a, 0x70, 0x32, 0x20]));
    const ihdr = jp2Box('ihdr', Uint8Array.from([0, 0, 0, 1, 0, 0, 0, 2, 0, 4, 7, 7, 0, 0]));
    const colrSrgb = jp2Box('colr', Uint8Array.from([1, 0, 0, 0, 0, 0, 16]));
    const cdefPremul = jp2Box(
      'cdef',
      Uint8Array.from([
        0, 4,
        0, 0, 0, 0, 0, 1,
        0, 1, 0, 0, 0, 2,
        0, 2, 0, 0, 0, 3,
        0, 3, 0, 2, 0, 0,
      ]),
    );
    const jp2h = jp2Box('jp2h', concatBytes(ihdr, colrSrgb, cdefPremul));
    const jp2c = jp2Box('jp2c', cs);
    const premulJp2 = concatBytes(sig, ftyp, jp2h, jp2c);

    const dec = parsePng(mod.decodeJpxToPng(premulJp2));
    expect(dec.width).toBe(2);
    expect(dec.height).toBe(1);
    expect(dec.colorType).toBe(6);
    // px0 (128,255,128,128) unpremultiplied -> (255,255,255,128); px1 (0,255,0,0) unchanged
    expect([...dec.pixels]).toEqual([255, 255, 255, 128, 0, 255, 0, 0]);
  });

  it('rejects invalid, empty, corrupt, and oversized inputs with typed errors', () => {
    const code = (bytes: Uint8Array) => {
      try {
        mod.decodeJpxToPng(bytes);
        return 'OK';
      } catch (e) {
        expect(e).toBeInstanceOf(WasmJpxError);
        return (e as WasmJpxError).code;
      }
    };

    expect(code(new Uint8Array(0))).toBe('INVALID_ARGS');
    expect(code(new Uint8Array(16))).toBe('UNSUPPORTED_OR_CORRUPT');

    const valid = extractJpxStreamsFromPdf('jpx_smaskindata.pdf')[0]!;
    expect(code(valid.subarray(0, 40))).toBe('UNSUPPORTED_OR_CORRUPT');
    expect(code(valid.subarray(0, valid.length - 10))).toBe('UNSUPPORTED_OR_CORRUPT');

    const makeOversized = (w: number, h: number): Uint8Array => {
      const buf = new Uint8Array(50);
      const dv = new DataView(buf.buffer);
      buf.set([0xff, 0x4f, 0xff, 0x51]);
      dv.setUint16(4, 41);
      dv.setUint32(8, w);
      dv.setUint32(12, h);
      dv.setUint32(24, w);
      dv.setUint32(28, h);
      dv.setUint16(40, 1);
      buf.set([7, 1, 1], 42);
      buf.set([0xff, 0xd9], 45);
      return buf;
    };
    expect(code(makeOversized(8193, 1))).toBe('LIMIT_EXCEEDED');
    expect(code(makeOversized(8192, 8192))).toBe('LIMIT_EXCEEDED');

    expect(code(valid)).toBe('OK');
  });

  it('upsamples 4:2:0 sYCC JP2 before converting YCbCr to sRGB', () => {
    const stream0 = extractJpxStreamsFromPdf('jpx_subsampling.pdf')[0]!;
    const sig = Uint8Array.from([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a]);
    const ftyp = jp2Box('ftyp', Uint8Array.from([0x6a, 0x70, 0x32, 0x20, 0, 0, 0, 0, 0x6a, 0x70, 0x32, 0x20]));
    const ihdr = jp2Box('ihdr', Uint8Array.from([0, 0, 0, 32, 0, 0, 0, 32, 0, 3, 7, 7, 0, 0]));
    const colrSycc = jp2Box('colr', Uint8Array.from([1, 0, 0, 0, 0, 0, 18]));
    const jp2h = jp2Box('jp2h', concatBytes(ihdr, colrSycc));
    const jp2c = jp2Box('jp2c', stream0);
    const syccJp2 = concatBytes(sig, ftyp, jp2h, jp2c);

    const rawDec = parsePng(mod.decodeJpxToPng(stream0));
    const syccDec = parsePng(mod.decodeJpxToPng(syccJp2));
    expect(syccDec.width).toBe(32);
    expect(syccDec.height).toBe(32);
    expect(syccDec.colorType).toBe(2);
    // At (8, 0), raw codestream values are Y=65, Cb=0, Cr=255 -> sYCC->sRGB = [243, 18, 0]
    const off = 8 * 3;
    expect([rawDec.pixels[off], rawDec.pixels[off + 1], rawDec.pixels[off + 2]]).toEqual([65, 0, 255]);
    expect([syccDec.pixels[off], syccDec.pixels[off + 1], syccDec.pixels[off + 2]]).toEqual([243, 18, 0]);
  });

  it('keeps the wasm binary compact (< 100 KB raw, < 40 KB brotli)', () => {
    const raw = wasmBytes.length;
    const gzip = gzipSync(wasmBytes, { level: 9 }).length;
    const brotli = brotliCompressSync(wasmBytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
    console.log(`odv_wasm_jpx.wasm raw=${raw} gzip=${gzip} brotli=${brotli}`);
    expect(raw).toBeLessThan(100 * 1024);
    expect(brotli).toBeLessThan(40 * 1024);
  });
});
