import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { zlibSync } from 'fflate';
import { describe, expect, it, beforeEach } from 'vitest';
import { parsePdf, type PdfDocumentIR } from '../src/index.js';
import { resetSymbolicFontIdCounter } from '../src/formats/pdf/embeddedTtf.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');

function buildMinimalPdf(objects: Record<number, string>, root = 1): Uint8Array {
  const parts: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  const ids = Object.keys(objects)
    .map(Number)
    .sort((a, b) => a - b);
  for (const id of ids) {
    offsets[id] = parts.join('').length;
    parts.push(`${id} 0 obj\n${objects[id]}\nendobj\n`);
  }
  const xrefStart = parts.join('').length;
  const maxId = ids[ids.length - 1] ?? 0;
  parts.push(`xref\n0 ${maxId + 1}\n0000000000 65535 f \n`);
  for (let i = 1; i <= maxId; i += 1) {
    const off = offsets[i] ?? 0;
    parts.push(`${String(off).padStart(10, '0')} 00000 n \n`);
  }
  parts.push(`trailer\n<< /Size ${maxId + 1} /Root ${root} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  const raw = parts.join('');
  return Uint8Array.from(raw, (ch) => ch.charCodeAt(0) & 0xff);
}

function buildFormat6CmapTtf(glyphs: ReadonlyArray<{ code: number; gid: number }>): Uint8Array {
  const first = Math.min(...glyphs.map((g) => g.code));
  const last = Math.max(...glyphs.map((g) => g.code));
  const count = last - first + 1;
  const glyphArr = new Uint16Array(count);
  for (const { code, gid } of glyphs) glyphArr[code - first] = gid;

  const cmapSubLen = 10 + count * 2;
  const cmapLen = 4 + 8 + cmapSubLen;
  const cmap = new Uint8Array(cmapLen);
  const cdv = new DataView(cmap.buffer);
  cdv.setUint16(0, 0);
  cdv.setUint16(2, 1);
  cdv.setUint16(4, 1);
  cdv.setUint16(6, 0);
  cdv.setUint32(8, 12);
  cdv.setUint16(12, 6);
  cdv.setUint16(14, cmapSubLen);
  cdv.setUint16(16, 0);
  cdv.setUint16(18, first);
  cdv.setUint16(20, count);
  for (let i = 0; i < count; i += 1) cdv.setUint16(22 + i * 2, glyphArr[i]!);

  const head = new Uint8Array(54);
  const hdv = new DataView(head.buffer);
  hdv.setUint32(0, 0x0001_0000);
  hdv.setUint16(18, 1000);
  hdv.setInt16(4, 750);
  hdv.setInt16(6, -250);

  const hhea = new Uint8Array(36);
  const hh = new DataView(hhea.buffer);
  hh.setInt16(4, 750);
  hh.setInt16(6, -250);

  const tables = [
    { tag: 'cmap', data: cmap },
    { tag: 'head', data: head },
    { tag: 'hhea', data: hhea },
    { tag: 'glyf', data: new Uint8Array([0, 0, 0, 1]) },
    { tag: 'hmtx', data: new Uint8Array([0, 0, 0, 0]) },
    { tag: 'loca', data: new Uint8Array([0, 0, 0, 4]) },
    { tag: 'maxp', data: (() => { const b = new Uint8Array(6); new DataView(b.buffer).setUint16(4, 2); return b; })() },
  ];
  const tags = tables.map((t) => t.tag).sort();
  const numTables = tags.length;
  const entrySelector = Math.floor(Math.log2(numTables));
  const searchRange = (2 ** entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;
  let off = 12 + numTables * 16;
  const recs = tags.map((tag) => {
    const data = tables.find((t) => t.tag === tag)!.data;
    const padded = new Uint8Array((data.length + 3) & ~3);
    padded.set(data);
    const r = { tag, data: padded, offset: off };
    off += padded.length;
    return r;
  });
  const out = new Uint8Array(off);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x0001_0000);
  dv.setUint16(4, numTables);
  dv.setUint16(6, searchRange);
  dv.setUint16(8, entrySelector);
  dv.setUint16(10, rangeShift);
  let ro = 12;
  for (const r of recs) {
    const tagNum =
      (r.tag.charCodeAt(0) << 24) | (r.tag.charCodeAt(1) << 16) | (r.tag.charCodeAt(2) << 8) | r.tag.charCodeAt(3);
    dv.setUint32(ro, tagNum);
    dv.setUint32(ro + 8, r.offset);
    dv.setUint32(ro + 12, r.data.length);
    ro += 16;
    out.set(r.data, r.offset);
  }
  return out;
}

describe('Campaign 3 R8 PDF charts parity', () => {
  beforeEach(() => {
    resetSymbolicFontIdCounter();
  });

  it('maps symbolic TrueType bytes through PUA and registers font/ttf assets (§9.6.6.4)', () => {
    const ttf = buildFormat6CmapTtf([
      { code: 0x21, gid: 5 },
      { code: 0x23, gid: 7 },
    ]);
    const flate = zlibSync(ttf);
    const stream = 'BT /F1 12 Tf 72 700 Td (!#) Tj ET';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      5: '<< /Type /Font /Subtype /TrueType /BaseFont /BTMOLE+Calibri /FirstChar 33 /LastChar 35 /Widths [500 500 500] /FontDescriptor 6 0 R >>',
      6: '<< /Type /FontDescriptor /FontName /BTMOLE+Calibri /Flags 4 /FontFile2 7 0 R >>',
      7: `<< /Filter /FlateDecode /Length ${flate.length} >>\nstream\n${Array.from(flate, (b) => String.fromCharCode(b)).join('')}\nendstream`,
      8: '<< /Length 0 >>\nstream\n\nendstream',
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const span = doc.pages[0]!.textSpans[0]!;
    expect(span.fontFamily).toMatch(/^odv-pdf-sym-\d+$/);
    expect(span.text).toBe(String.fromCodePoint(0xe021) + String.fromCodePoint(0xe023));
    const assetId = Object.keys(doc.assets).find((id) => id.startsWith('pdf-font-'));
    expect(assetId).toBeDefined();
    expect(doc.assets[assetId!]!.mimeType).toBe('font/ttf');
    expect(doc.fonts.some((f) => f.embedded?.regularAssetId === assetId)).toBe(true);
  });

  it('emits axial Type 2 sh fills as linear gradients (§8.7.4.5.4)', () => {
    const pageStream = '/Sh1 sh';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Shading << /Sh1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${pageStream.length} >>\nstream\n${pageStream}\nendstream`,
      5: '<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 100 200 100] /Domain [0 1] /Extend [true true] /Function << /FunctionType 2 /Domain [0 1] /C0 [0 0 1] /C1 [1 0 0] /N 1 >> >>',
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const gradPath = doc.pages[0]!.paths.find((p) => p.fillGradient !== undefined);
    expect(gradPath).toBeDefined();
    expect(gradPath!.fillGradient!.stops.length).toBeGreaterThanOrEqual(2);
    expect(gradPath!.fillGradient!.stops[0]!.color).toBe('#0000ff');
    expect(gradPath!.fillGradient!.stops.at(-1)!.color).toBe('#ff0000');
  });

  it('pdfjs-tracemonkey chart pages use symbolic Calibri and gradient chart bars', () => {
    const path = resolve(TEST_DOCS, 'pdfjs-tracemonkey.pdf');
    expect(existsSync(path)).toBe(true);
    const doc = parsePdf(new Uint8Array(readFileSync(path))) as PdfDocumentIR;
    const symFonts = doc.fonts.filter((f) => /^odv-pdf-sym-\d+$/i.test(f.name));
    expect(symFonts.length).toBeGreaterThan(0);
    const p11 = doc.pages[10]!;
    expect(p11.paths.some((p) => p.fillGradient !== undefined)).toBe(true);
    const chartPageSpans = [doc.pages[9], doc.pages[10], doc.pages[12]]
      .flatMap((p) => p?.textSpans ?? [])
      .filter((s) => s.fontFamily?.startsWith('odv-pdf-sym-'));
    expect(chartPageSpans.length).toBeGreaterThan(0);
  });
});