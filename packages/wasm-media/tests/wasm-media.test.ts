import { readFileSync } from 'node:fs';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { beforeAll, describe, expect, it } from 'vitest';

import {
  hasEmfPlusRecords,
  isTiffBytes,
  loadWasmMedia,
  WasmMediaError,
  type WasmMediaModule,
} from '../src/index.js';

const wasmPath = fileURLToPath(new URL('../wasm/odv_wasm_media.wasm', import.meta.url));
const wasmBytes = ((): Uint8Array | undefined => {
  try {
    return readFileSync(wasmPath);
  } catch {
    return undefined;
  }
})();

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

interface TiffOpts {
  le?: boolean;
  w: number;
  h: number;
  comp?: number;
  photo: number;
  bps?: number;
  spp: number;
  strip: number[];
  cmap?: number[];
}

function buildTiff(o: TiffOpts): Uint8Array {
  const le = o.le ?? true;
  const bps = o.bps ?? 8;
  const bytes: number[] = [];
  const p16 = (v: number) => (le ? [v & 255, v >> 8] : [v >> 8, v & 255]);
  const p32 = (v: number) =>
    le ? [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255] : [(v >>> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
  const cmap = o.cmap;
  const entries: Array<[number, number, number, number[]?]> = [
    [256, 4, o.w],
    [257, 4, o.h],
    [258, 3, bps],
    [259, 3, o.comp ?? 1],
    [262, 3, o.photo],
    [273, 4, 0],
    [277, 3, o.spp],
    [278, 4, o.h],
    [279, 4, o.strip.length],
  ];
  if (cmap) entries.push([320, 3, cmap.length]);
  const ifdSize = 2 + entries.length * 12 + 4;
  const cmapOff = 8 + ifdSize;
  const stripOff = cmapOff + (cmap ? cmap.length * 2 : 0);
  bytes.push(...(le ? [0x49, 0x49, 0x2a, 0] : [0x4d, 0x4d, 0, 0x2a]), ...p32(8), ...p16(entries.length));
  for (const [tag, typ, val] of entries) {
    bytes.push(...p16(tag), ...p16(typ));
    if (tag === 320) {
      bytes.push(...p32(cmap!.length), ...p32(cmapOff));
    } else if (tag === 273) {
      bytes.push(...p32(1), ...p32(stripOff));
    } else if (typ === 3) {
      bytes.push(...p32(1), ...p16(val), 0, 0);
    } else {
      bytes.push(...p32(1), ...p32(val));
    }
  }
  bytes.push(...p32(0));
  if (cmap) for (const c of cmap) bytes.push(...p16(c));
  bytes.push(...o.strip);
  return Uint8Array.from(bytes);
}

function ihdr(png: Uint8Array): { w: number; h: number; colorType: number } {
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { w: v.getUint32(16), h: v.getUint32(20), colorType: png[25]! };
}

function emf(plus: number[]): Uint8Array {
  const h = new Uint8Array(88);
  const v = new DataView(h.buffer);
  v.setUint32(0, 1, true);
  v.setUint32(4, 88, true);
  v.setInt32(16, 199, true);
  v.setInt32(20, 99, true);
  v.setUint32(40, 0x464d4520, true);
  const c = new Uint8Array(16 + plus.length);
  const cv = new DataView(c.buffer);
  cv.setUint32(0, 70, true);
  cv.setUint32(4, c.length, true);
  cv.setUint32(8, 4 + plus.length, true);
  cv.setUint32(12, 0x2b464d45, true);
  c.set(plus, 16);
  const out = new Uint8Array(h.length + c.length);
  out.set(h);
  out.set(c, h.length);
  return out;
}

function plusRec(type: number, flags: number, body: number[]): number[] {
  const b = new Uint8Array(12 + body.length);
  const v = new DataView(b.buffer);
  v.setUint16(0, type, true);
  v.setUint16(2, flags, true);
  v.setUint32(4, b.length, true);
  v.setUint32(8, body.length, true);
  b.set(body, 12);
  return [...b];
}

function u32(v: number): number[] {
  return [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
}
function i16(v: number): number[] {
  return [v & 255, (v >> 8) & 255];
}
function f32(v: number): number[] {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, v, true);
  return [...b];
}

describe.skipIf(wasmBytes === undefined)('@office-document-viewer/wasm-media', () => {
  let mod: WasmMediaModule;
  beforeAll(async () => {
    mod = await loadWasmMedia(wasmBytes!);
  });

  it.each([true, false])('decodes RGB TIFF (le=%s)', (le) => {
    const png = mod.decodeTiffToPng(buildTiff({ le, w: 2, h: 1, photo: 2, spp: 3, strip: [255, 0, 0, 0, 255, 0] }));
    expect([...png.subarray(0, 8)]).toEqual(PNG_SIG);
    expect(ihdr(png)).toEqual({ w: 2, h: 1, colorType: 2 });
  });

  it('decodes PackBits RGB, grayscale and palette TIFFs', () => {
    // 3x1 RGB = 9 bytes: repeat run (-8 → 9 copies) of 0x80.
    const rgb = mod.decodeTiffToPng(buildTiff({ w: 3, h: 1, comp: 32773, photo: 2, spp: 3, strip: [0xf8, 0x80] }));
    expect(ihdr(rgb)).toEqual({ w: 3, h: 1, colorType: 2 });

    const gray = mod.decodeTiffToPng(buildTiff({ le: false, w: 4, h: 2, photo: 1, spp: 1, strip: [0, 1, 2, 3, 4, 5, 6, 7] }));
    expect(ihdr(gray)).toEqual({ w: 4, h: 2, colorType: 0 });

    const cmap = [...Array(768).keys()].map((i) => (i < 256 ? 65535 : 0));
    const pal = mod.decodeTiffToPng(buildTiff({ w: 2, h: 2, photo: 3, spp: 1, strip: [0, 1, 2, 3], cmap }));
    expect(ihdr(pal)).toEqual({ w: 2, h: 2, colorType: 2 });

    const bilevel = mod.decodeTiffToPng(buildTiff({ w: 8, h: 1, photo: 0, bps: 1, spp: 1, strip: [0b10101010] }));
    expect(ihdr(bilevel)).toEqual({ w: 8, h: 1, colorType: 0 });
  });

  it('rejects malformed, truncated and oversized TIFFs with typed errors', () => {
    const good = buildTiff({ w: 2, h: 1, photo: 2, spp: 3, strip: [1, 2, 3, 4, 5, 6] });
    const code = (b: Uint8Array) => {
      try {
        mod.decodeTiffToPng(b);
      } catch (e) {
        expect(e).toBeInstanceOf(WasmMediaError);
        return (e as WasmMediaError).code;
      }
      return 'OK';
    };
    expect(code(good.subarray(0, good.length - 4))).toBe('UNSUPPORTED_OR_CORRUPT');
    expect(code(good.subarray(0, 6))).toBe('UNSUPPORTED_OR_CORRUPT');
    expect(code(new Uint8Array(0))).toBe('INVALID_ARGS');
    expect(code(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]))).toBe('UNSUPPORTED_OR_CORRUPT');
    expect(code(buildTiff({ w: 9000, h: 1, photo: 2, spp: 3, strip: [0, 0, 0] }))).toBe('LIMIT_EXCEEDED');
    expect(code(buildTiff({ w: 8192, h: 8192, photo: 2, spp: 4, strip: [0] }))).toBe('LIMIT_EXCEEDED');
    expect(code(buildTiff({ w: 2, h: 1, comp: 8, photo: 2, spp: 3, strip: [9, 9, 9] }))).toBe('UNSUPPORTED_OR_CORRUPT');
    // Module is still usable after errors.
    expect(code(good)).toBe('OK');
  });

  it('converts EMF+ FillRects / DrawEllipse / FillPolygon / DrawString to safe SVG', () => {
    const rects = plusRec(0x400a, 0xc000, [...u32(0xff00ff00), ...u32(1), ...i16(1), ...i16(2), ...i16(30), ...i16(40)]);
    const ellipse = plusRec(0x400e, 0xc000 & 0x4000 | 0x8000, [...u32(0x800000ff), ...i16(0), ...i16(0), ...i16(10), ...i16(20)]);
    const poly = plusRec(0x400c, 0xc000, [...u32(0xffff0000), ...u32(3), ...i16(0), ...i16(0), ...i16(10), ...i16(0), ...i16(5), ...i16(8)]);
    const text = '<script>alert(1)</script>&';
    const utf16 = [...text].flatMap((c) => i16(c.charCodeAt(0)));
    const str = plusRec(0x401c, 0x8000, [...u32(0xff000000), ...u32(0), ...u32(text.length), ...f32(5), ...f32(6), ...f32(100), ...f32(20), ...utf16]);
    const xf = plusRec(0x402a, 0, [...f32(2), ...f32(0), ...f32(0), ...f32(2), ...f32(10), ...f32(10)]);
    const file = emf([...plusRec(0x4001, 0, new Array(16).fill(0)), ...xf, ...rects, ...ellipse, ...poly, ...str]);
    expect(hasEmfPlusRecords(file)).toBe(true);
    const svg = mod.decodeEmfPlusToSvg(file);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 199 99"')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('<rect x="1" y="2" width="30" height="40" fill="#00ff00"');
    expect(svg).toContain('<ellipse cx="5" cy="10" rx="5" ry="10" fill="#0000ff" fill-opacity="0.502"');
    expect(svg).toContain('<polygon points="0,0 10,0 5,8" fill="#ff0000"');
    expect(svg).toContain('transform="matrix(2 0 0 2 10 10)"');
    expect(svg).toContain('&lt;script&gt;alert(1)&lt;/script&gt;&amp;');
    expect(svg).not.toContain('<script');
    expect(svg).not.toMatch(/NaN|Infinity/);
    // Minimal well-formedness check: balanced tags, every attribute value quoted, no stray `<` in text.
    const stack: string[] = [];
    for (const m of svg.matchAll(/<(\/?)([a-z]+)((?:\s+[A-Za-z-]+="[^"<]*")*)\s*(\/?)>/g)) {
      if (m[4]) continue;
      if (m[1]) expect(stack.pop()).toBe(m[2]);
      else stack.push(m[2]!);
    }
    expect(stack).toEqual([]);
    expect(svg.replace(/<[^>]*>/g, '')).not.toContain('<');
  });

  it('rejects non-EMF+ input cleanly', () => {
    expect(() => mod.decodeEmfPlusToSvg(new Uint8Array(100))).toThrow(WasmMediaError);
    expect(() => mod.decodeEmfPlusToSvg(emf([]))).toThrow(WasmMediaError);
    expect(hasEmfPlusRecords(emf([]).subarray(0, 88))).toBe(false);
  });

  it('sniffs magic bytes in pure JS', () => {
    expect(isTiffBytes(buildTiff({ w: 1, h: 1, photo: 1, spp: 1, strip: [0] }))).toBe(true);
    expect(isTiffBytes(buildTiff({ le: false, w: 1, h: 1, photo: 1, spp: 1, strip: [0] }))).toBe(true);
    expect(isTiffBytes(new Uint8Array(16))).toBe(false);
  });

  it('keeps the wasm binary tiny', () => {
    const raw = wasmBytes!.length;
    const gzip = gzipSync(wasmBytes!, { level: 9 }).length;
    const brotli = brotliCompressSync(wasmBytes!, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
    console.log(`odv_wasm_media.wasm raw=${raw} gzip=${gzip} brotli=${brotli}`);
    expect(raw).toBeLessThan(300 * 1024);
    expect(brotli).toBeLessThanOrEqual(120 * 1024);
  });
});
