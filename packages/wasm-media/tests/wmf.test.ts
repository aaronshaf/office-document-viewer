import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

import { beforeAll, describe, expect, it } from 'vitest';

import {
  decodeJbig2ToPng,
  decodeWmfToSvg,
  isJpxBytes,
  isWmfBytes,
  loadWasmMedia,
  probeJpxHeader,
  WasmMediaError,
  type WasmMediaModule,
} from '../src/index.js';

const wasmPath = fileURLToPath(new URL('../wasm/odv_wasm_media.wasm', import.meta.url));
const wasmBytes = readFileSync(wasmPath);
const ieeeDocxPath = fileURLToPath(
  new URL('../../../apps/viewer/public/test-documents/ieee-transactions-two-column.docx', import.meta.url),
);

function extractZipEntry(zip: Uint8Array, targetName: string): Uint8Array {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let p = 0;
  while (p + 30 <= zip.length) {
    if (v.getUint32(p, true) !== 0x04034b50) break;
    const flags = v.getUint16(p + 6, true);
    const method = v.getUint16(p + 8, true);
    let compSize = v.getUint32(p + 18, true);
    const nameLen = v.getUint16(p + 26, true);
    const extraLen = v.getUint16(p + 28, true);
    const name = new TextDecoder().decode(zip.subarray(p + 30, p + 30 + nameLen));
    const dataStart = p + 30 + nameLen + extraLen;
    if ((flags & 0x08) !== 0 && compSize === 0) {
      // Find central directory entry if data descriptor is used.
      throw new Error('data descriptor unsupported in test zip helper');
    }
    const payload = zip.subarray(dataStart, dataStart + compSize);
    if (name === targetName) {
      if (method === 0) return payload;
      if (method === 8) return new Uint8Array(inflateRawSync(payload));
      throw new Error(`unsupported zip method ${method}`);
    }
    p = dataStart + compSize;
  }
  throw new Error(`entry not found: ${targetName}`);
}

const i16 = (v: number) => [v & 255, (v >> 8) & 255];
const u16 = (v: number) => [v & 255, (v >> 8) & 255];
const u32 = (v: number) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];

function wmfRec(func: number, params: number[]): number[] {
  const words = 3 + params.length / 2;
  return [...u32(words), ...u16(func), ...params];
}

function buildWmf(aldus: [number, number, number, number, number] | null, records: number[]): Uint8Array {
  const out: number[] = [];
  if (aldus) {
    const [l, t, r, b, inch] = aldus;
    out.push(...u32(0x9ac6cdd7), ...u16(0), ...i16(l), ...i16(t), ...i16(r), ...i16(b), ...u16(inch), ...u32(0), ...u16(0));
  }
  const body = [...records, ...wmfRec(0x0000, [])];
  const totalWords = 9 + body.length / 2;
  out.push(...u16(1), ...u16(9), ...u16(0x0300), ...u32(totalWords), ...u16(16), ...u32(64), ...u16(0), ...body);
  return Uint8Array.from(out);
}

describe('WMF → SVG & JBIG2/JPX decoders', () => {
  let mod: WasmMediaModule;
  beforeAll(async () => {
    mod = await loadWasmMedia(wasmBytes);
  });

  it('decodes the real word/media/image4.wmf from ieee-transactions-two-column.docx', () => {
    const docx = readFileSync(ieeeDocxPath);
    const wmf = extractZipEntry(docx, 'word/media/image4.wmf');
    expect(isWmfBytes(wmf)).toBe(true);
    const svg = decodeWmfToSvg(wmf);
    console.log('image4.wmf decoded SVG:', svg);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 161 193"')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain('<text ');
    expect(svg).toContain('font-size="256"');
    expect(svg).toContain('\u22c5');
    expect(svg).not.toContain('<script');
    expect(svg).not.toContain('javascript:');
  });

  it('decodes synthetic Aldus and standard non-placeable WMFs with shapes, text, and inline DIB', () => {
    const recs: number[] = [
      ...wmfRec(0x020b, [...i16(0), ...i16(0)]), // SetWindowOrg
      ...wmfRec(0x020c, [...i16(200), ...i16(300)]), // SetWindowExt(300,200)
      ...wmfRec(0x0106, u16(1)), // SetPolyFillMode(ALTERNATE)
      ...wmfRec(0x001e, []), // SaveDC
      ...wmfRec(0x02fa, [...u16(0), ...i16(3), ...i16(0), 0xff, 0x00, 0x00, 0]), // CreatePenIndirect red w=3
      ...wmfRec(0x02fc, [...u16(0), 0x00, 0x80, 0xff, 0, ...u16(0)]), // CreateBrushIndirect orange
      ...wmfRec(0x012d, u16(0)), // SelectObject pen
      ...wmfRec(0x012d, u16(1)), // SelectObject brush
      ...wmfRec(0x0214, [...i16(10), ...i16(10)]), // MoveTo(10,10)
      ...wmfRec(0x0213, [...i16(40), ...i16(60)]), // LineTo(60,40)
      ...wmfRec(0x041b, [...i16(90), ...i16(100), ...i16(20), ...i16(20)]), // Rectangle
      ...wmfRec(0x061c, [...i16(8), ...i16(8), ...i16(90), ...i16(180), ...i16(20), ...i16(120)]), // RoundRect
      ...wmfRec(0x0418, [...i16(180), ...i16(90), ...i16(110), ...i16(20)]), // Ellipse
      ...wmfRec(0x0324, [...u16(3), ...i16(200), ...i16(20), ...i16(250), ...i16(20), ...i16(225), ...i16(60)]), // Polygon
      ...wmfRec(0x081a, [...i16(110), ...i16(260), ...i16(150), ...i16(280), ...i16(180), ...i16(290), ...i16(110), ...i16(210)]), // Pie
      ...wmfRec(0x0127, i16(-1)), // RestoreDC
      ...wmfRec(0x01f0, u16(0)), // DeleteObject
    ];
    // ExtTextOut with ETO_OPAQUE and XSS payload
    const text = '<script>alert(1)</script>&';
    const textBytes = [...Buffer.from(text, 'latin1')];
    if (textBytes.length % 2 === 1) textBytes.push(0);
    recs.push(
      ...wmfRec(0x0a32, [
        ...i16(150),
        ...i16(20),
        ...i16(text.length),
        ...u16(0x0002),
        ...i16(15),
        ...i16(145),
        ...i16(180),
        ...i16(175),
        ...textBytes,
      ]),
    );
    // StretchDIBits 1x1 24bpp
    const dib = [
      ...u32(40), ...u32(1), ...u32(1), ...u16(1), ...u16(24), ...u32(0), ...u32(4), ...u32(0), ...u32(0), ...u32(0), ...u32(0),
      0x11, 0x22, 0x33, 0x00,
    ];
    recs.push(...wmfRec(0x0f43, [...u32(0x00cc0020), ...u16(0), ...i16(1), ...i16(1), ...i16(0), ...i16(0), ...i16(16), ...i16(16), ...i16(120), ...i16(120), ...dib]));

    const aldusWmf = buildWmf([0, 0, 300, 200, 96], recs);
    const stdWmf = buildWmf(null, recs);
    expect(isWmfBytes(aldusWmf)).toBe(true);
    expect(isWmfBytes(stdWmf)).toBe(true);

    for (const svg of [mod.decodeWmfToSvg(aldusWmf), decodeWmfToSvg(stdWmf)]) {
      expect(svg).toContain('viewBox="0 0 300 200"');
      expect(svg).toContain('<line ');
      expect(svg).toContain('<rect ');
      expect(svg).toContain(' rx="4" ry="4"');
      expect(svg).toContain('<ellipse ');
      expect(svg).toContain('<polygon ');
      expect(svg).toContain('<path d="M250 145 L289.');
      expect(svg).toContain(' A40 35 0 0 0 ');
      expect(svg).toContain('href="data:image/png;base64,iVBORw0KGgo');
      expect(svg).toContain('&lt;script&gt;alert(1)&lt;/script&gt;&amp;');
      expect(svg).not.toContain('<script');
      expect(svg).not.toContain('javascript:');
    }
  });

  it('rejects malformed or empty WMFs', () => {
    expect(() => decodeWmfToSvg(new Uint8Array(0))).toThrow(WasmMediaError);
    expect(() => decodeWmfToSvg(new Uint8Array(32))).toThrow(WasmMediaError);
    expect(isWmfBytes(new Uint8Array(32))).toBe(false);
  });

  it('decodes JBIG2 MMR stream with optional JBIG2Globals to 8-bit grayscale PNG', () => {
    const segHdr = (num: number, typ: number, refs: number[], page: number, len: number) => [
      (num >>> 24) & 255, (num >>> 16) & 255, (num >>> 8) & 255, num & 255,
      typ & 0x3f,
      ((refs.length & 7) << 5) | 1,
      ...refs,
      page,
      (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255,
    ];
    // Globals stream carrying a custom Huffman table segment (type 53)
    const globals = Uint8Array.from([...segHdr(0, 53, [], 0, 10), 0x00, 0, 0, 0, 0, 0, 0, 0, 1, 0]);
    const pageInfo = [0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0, 72, 0, 0, 0, 72, 0, 0, 0];
    const mmr = [0, 0, 0, 4, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 4, 1, 0x91, 0xf8, 0x00, 0x10];
    const stream = Uint8Array.from([
      ...segHdr(1, 48, [], 1, pageInfo.length),
      ...pageInfo,
      ...segHdr(2, 38, [], 1, mmr.length),
      ...mmr,
      ...segHdr(3, 49, [], 1, 0),
    ]);

    const png = decodeJbig2ToPng(stream, globals);
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
    expect(dv.getUint32(16)).toBe(4);
    expect(dv.getUint32(20)).toBe(2);
    expect(png[25]).toBe(0);
    expect(() => mod.decodeJbig2ToPng(new Uint8Array(10))).toThrow(WasmMediaError);
  });

  it('probes JP2 and J2K headers cleanly', () => {
    const j2k = Uint8Array.from([
      0xff, 0x4f, 0xff, 0x51, 0, 47, 0, 0,
      0, 0, 1, 0x40, 0, 0, 0, 0xf0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 0, 1, 0x40, 0, 0, 0, 0xf0,
      0, 0, 0, 0, 0, 0, 0, 0,
      0, 3,
      7, 1, 1, 7, 1, 1, 7, 1, 1,
      0xff, 0x52, 0, 12, 0, 0, 0, 1, 1, 2, 2, 2, 0, 1,
      0xff, 0xd9,
    ]);
    expect(isJpxBytes(j2k)).toBe(true);
    expect(probeJpxHeader(j2k)).toEqual({
      width: 320,
      height: 240,
      components: 3,
      bitDepth: 8,
      signed: false,
      reversible: true,
      mct: true,
      codestreamOffset: 0,
      isJp2Container: false,
    });
  });
});
