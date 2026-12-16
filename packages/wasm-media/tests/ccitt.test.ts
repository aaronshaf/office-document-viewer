import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

import { beforeAll, describe, expect, it } from 'vitest';

import { decodeCcittToPng, loadWasmMedia, WasmMediaError, type WasmMediaModule } from '../src/index.js';

const wasmPath = fileURLToPath(new URL('../wasm/odv_wasm_media.wasm', import.meta.url));
const wasmBytes = readFileSync(wasmPath);

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

class BitWriter {
  private readonly out: number[] = [];
  private cur = 0;
  private used = 0;

  writeBits(val: number, len: number): void {
    for (let i = len - 1; i >= 0; i -= 1) {
      this.cur = (this.cur << 1) | ((val >>> i) & 1);
      this.used += 1;
      if (this.used === 8) {
        this.out.push(this.cur);
        this.cur = 0;
        this.used = 0;
      }
    }
  }

  alignByte(): void {
    if (this.used > 0) {
      this.cur <<= 8 - this.used;
      this.out.push(this.cur);
      this.cur = 0;
      this.used = 0;
    }
  }

  finish(): Uint8Array {
    this.alignByte();
    return Uint8Array.from(this.out);
  }
}

const WHITE_TERM: ReadonlyMap<number, readonly [number, number]> = new Map([
  [0, [0x35, 8]],
  [1, [0x07, 6]],
  [2, [0x07, 4]],
  [3, [0x08, 4]],
  [4, [0x0b, 4]],
  [5, [0x0c, 4]],
  [6, [0x0e, 4]],
  [7, [0x0f, 4]],
  [8, [0x13, 5]],
]);

const BLACK_TERM: ReadonlyMap<number, readonly [number, number]> = new Map([
  [0, [0x37, 10]],
  [1, [0x02, 3]],
  [2, [0x03, 2]],
  [3, [0x02, 2]],
  [4, [0x03, 3]],
  [5, [0x03, 4]],
  [6, [0x02, 4]],
  [7, [0x03, 5]],
  [8, [0x05, 6]],
]);

function writeRun(bw: BitWriter, color: 0 | 1, len: number): void {
  const entry = (color === 0 ? WHITE_TERM : BLACK_TERM).get(len);
  if (!entry) throw new Error(`missing test Huffman entry for color=${color} len=${len}`);
  bw.writeBits(entry[0], entry[1]);
}

function decodePngGray(png: Uint8Array): { w: number; h: number; pixels: number[] } {
  expect([...png.subarray(0, 8)]).toEqual(PNG_SIG);
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const w = v.getUint32(16);
  const h = v.getUint32(20);
  expect(png[25]).toBe(0);
  let pos = 8;
  const idat: number[] = [];
  while (pos + 12 <= png.length) {
    const len = v.getUint32(pos);
    const kind = String.fromCharCode(png[pos + 4]!, png[pos + 5]!, png[pos + 6]!, png[pos + 7]!);
    if (kind === 'IDAT') {
      for (let i = 0; i < len; i += 1) idat.push(png[pos + 8 + i]!);
    }
    pos += 12 + len;
  }
  const raw = inflateSync(Uint8Array.from(idat));
  const stride = 1 + w;
  const pixels: number[] = [];
  for (let r = 0; r < h; r += 1) {
    for (let x = 0; x < w; x += 1) pixels.push(raw[r * stride + 1 + x]!);
  }
  return { w, h, pixels };
}

function emf(plus: number[]): Uint8Array {
  const h = new Uint8Array(88);
  const v = new DataView(h.buffer);
  v.setUint32(0, 1, true);
  v.setUint32(4, 88, true);
  v.setInt32(16, 200, true);
  v.setInt32(20, 200, true);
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
function f32(v: number): number[] {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, v, true);
  return [...b];
}

describe('@office-document-viewer/wasm-media CCITT & EMF+ clip', () => {
  let mod: WasmMediaModule;

  beforeAll(async () => {
    mod = await loadWasmMedia(wasmBytes);
  });

  it('decodes Group 4 (k=-1) MMR stream with row inference and BlackIs1', () => {
    const bw = new BitWriter();
    // Row 0: H(4W, 4B)
    bw.writeBits(0b001, 3);
    writeRun(bw, 0, 4);
    writeRun(bw, 1, 4);
    // Row 1: VL(1) -> 3W, 5B; V(0) -> end
    bw.writeBits(0b010, 3);
    bw.writeBits(0b1, 1);
    // EOFB
    bw.writeBits(0x001, 12);
    bw.writeBits(0x001, 12);
    const stream = bw.finish();

    const png = decodeCcittToPng(stream, { columns: 8, k: -1 });
    const dec = decodePngGray(png);
    expect(dec.w).toBe(8);
    expect(dec.h).toBe(2);
    expect(dec.pixels).toEqual([
      255, 255, 255, 255, 0, 0, 0, 0,
      255, 255, 255, 0, 0, 0, 0, 0,
    ]);

    const inv = decodePngGray(mod.decodeCcittToPng(stream, { columns: 8, rows: 2, k: -1, blackIs1: true }));
    expect(inv.pixels).toEqual(dec.pixels.map((p) => 255 - p));
  });

  it('decodes Group 3 1D (k=0) with EndOfLine and EncodedByteAlign', () => {
    const bw = new BitWriter();
    bw.writeBits(0x001, 12);
    writeRun(bw, 0, 2);
    writeRun(bw, 1, 4);
    writeRun(bw, 0, 2);
    bw.writeBits(0x001, 12);
    writeRun(bw, 0, 0);
    writeRun(bw, 1, 8);
    for (let i = 0; i < 6; i += 1) bw.writeBits(0x001, 12);
    const eolStream = bw.finish();

    const decEol = decodePngGray(mod.decodeCcittToPng(eolStream, { columns: 8, k: 0, endOfLine: true }));
    expect({ w: decEol.w, h: decEol.h }).toEqual({ w: 8, h: 2 });
    expect(decEol.pixels).toEqual([
      255, 255, 0, 0, 0, 0, 255, 255,
      0, 0, 0, 0, 0, 0, 0, 0,
    ]);

    const bwAlign = new BitWriter();
    writeRun(bwAlign, 0, 2);
    writeRun(bwAlign, 1, 4);
    writeRun(bwAlign, 0, 2);
    bwAlign.alignByte();
    writeRun(bwAlign, 0, 0);
    writeRun(bwAlign, 1, 8);
    const alignStream = bwAlign.finish();

    const decAlign = decodePngGray(
      mod.decodeCcittToPng(alignStream, {
        columns: 8,
        rows: 2,
        k: 0,
        encodedByteAlign: true,
        endOfBlock: false,
      }),
    );
    expect(decAlign.pixels).toEqual(decEol.pixels);
  });

  it('decodes Group 3 2D (k>0) stream', () => {
    const bw = new BitWriter();
    // Line 0: EOL + tag=1 (1D) -> 4W 4B
    bw.writeBits(0x001, 12);
    bw.writeBits(1, 1);
    writeRun(bw, 0, 4);
    writeRun(bw, 1, 4);
    // Line 1: EOL + tag=0 (2D) -> VR(1) (5W), V(0) (3B)
    bw.writeBits(0x001, 12);
    bw.writeBits(0, 1);
    bw.writeBits(0b011, 3);
    bw.writeBits(0b1, 1);
    // RTC
    for (let i = 0; i < 6; i += 1) {
      bw.writeBits(0x001, 12);
      bw.writeBits(1, 1);
    }

    const dec = decodePngGray(mod.decodeCcittToPng(bw.finish(), { columns: 8, k: 2, endOfLine: true }));
    expect(dec.h).toBe(2);
    expect(dec.pixels).toEqual([
      255, 255, 255, 255, 0, 0, 0, 0,
      255, 255, 255, 255, 255, 0, 0, 0,
    ]);
  });

  it('rejects empty, corrupt, and oversized CCITT inputs', () => {
    const code = (fn: () => unknown): string => {
      try {
        fn();
      } catch (e) {
        expect(e).toBeInstanceOf(WasmMediaError);
        return (e as WasmMediaError).code;
      }
      return 'OK';
    };
    expect(code(() => mod.decodeCcittToPng(new Uint8Array(0), { columns: 8 }))).toBe('INVALID_ARGS');
    expect(code(() => mod.decodeCcittToPng(new Uint8Array([0xff]), { columns: 16385, rows: 1, k: -1 }))).toBe(
      'LIMIT_EXCEEDED',
    );
    expect(code(() => mod.decodeCcittToPng(new Uint8Array([0xff]), { columns: 2000, rows: 20000, k: -1 }))).toBe(
      'LIMIT_EXCEEDED',
    );
    expect(code(() => mod.decodeCcittToPng(new Uint8Array([0x00, 0x00]), { columns: 8, rows: 1, k: 0 }))).toBe(
      'UNSUPPORTED_OR_CORRUPT',
    );
  });

  it('converts EMF+ Save/Restore, SetPageTransform, SetClipRect, SetClipPath, and ResetClip to safe SVG', () => {
    const hdr = new Array<number>(16).fill(0);
    // LogicalDpiX = 96, LogicalDpiY = 96
    hdr.splice(8, 4, ...u32(96));
    hdr.splice(12, 4, ...u32(96));

    // Path object id=1: 3 points
    const pathObj = [
      ...u32(1),
      ...u32(3),
      0,
      0,
      0,
      0,
      ...f32(0),
      ...f32(0),
      ...f32(20),
      ...f32(0),
      ...f32(10),
      ...f32(20),
      0x00,
      0x01,
      0x81,
    ];
    const fillRect = (argb: number, x: number, y: number, w: number, h: number) =>
      plusRec(0x400a, 0x8000, [...u32(argb), ...u32(1), ...f32(x), ...f32(y), ...f32(w), ...f32(h)]);

    const stream = emf([
      ...plusRec(0x4001, 0, hdr),
      ...plusRec(0x4008, 0x0301, pathObj),
      // SetPageTransform(Point=3, scale=1.5) -> matrix(2 0 0 2 0 0)
      ...plusRec(0x4030, 3, [...f32(1.5)]),
      // SetClipRect(Replace=0) [0, 0, 50, 50]
      ...plusRec(0x4032, 0x0000, [...f32(0), ...f32(0), ...f32(50), ...f32(50)]),
      ...plusRec(0x4025, 0, u32(7)), // Save(7)
      // SetClipPath(Intersect=1, id=1)
      ...plusRec(0x4033, 0x0101, []),
      ...fillRect(0xffff0000, 1, 2, 10, 10),
      ...plusRec(0x4026, 0, u32(7)), // Restore(7)
      ...fillRect(0xff00ff00, 3, 4, 10, 10),
      ...plusRec(0x4031, 0, []), // ResetClip
      ...fillRect(0xff0000ff, 5, 6, 10, 10),
    ]);

    const svg = mod.decodeEmfPlusToSvg(stream);
    expect(svg).toContain('<defs>');
    expect(svg).toContain('<clipPath id="c1"><rect x="0" y="0" width="50" height="50" transform="matrix(2 0 0 2 0 0)"/></clipPath>');
    expect(svg).toContain('<clipPath id="c2"><path d="M0 0L20 0L10 20Z" clip-rule="evenodd" transform="matrix(2 0 0 2 0 0)"/></clipPath>');
    expect(svg).toContain('</defs>');
    expect(svg).toContain('<g clip-path="url(#c1)"><g clip-path="url(#c2)"><rect x="1" y="2" width="10" height="10" fill="#ff0000" transform="matrix(2 0 0 2 0 0)"/></g><rect x="3" y="4" width="10" height="10" fill="#00ff00" transform="matrix(2 0 0 2 0 0)"/></g><rect x="5" y="6" width="10" height="10" fill="#0000ff" transform="matrix(2 0 0 2 0 0)"/>');

    // Balanced XML tag check (case-preserving for clipPath)
    const stack: string[] = [];
    for (const m of svg.matchAll(/<(\/?)([A-Za-z]+)((?:\s+[A-Za-z-]+="[^"<]*")*)\s*(\/?)>/g)) {
      if (m[4]) continue;
      if (m[1]) expect(stack.pop()).toBe(m[2]);
      else stack.push(m[2]!);
    }
    expect(stack).toEqual([]);
  });
});
