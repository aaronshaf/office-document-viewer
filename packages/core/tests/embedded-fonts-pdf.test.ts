import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { zlibSync } from 'fflate';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadWasmMediaSync } from '@office-document-viewer/wasm-media';
import { parsePdf, type PdfDocumentIR } from '../src/index.js';
import {
  extractUnicodeCmap,
  parseSfntTables,
  repairNonSymbolicTtfSubset,
  resetSymbolicFontIdCounter,
  TAG,
} from '../src/formats/pdf/embeddedTtf.js';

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
  return Uint8Array.from(parts.join(''), (ch) => ch.charCodeAt(0) & 0xff);
}

const toLatin1Stream = (bytes: Uint8Array): string =>
  Array.from(bytes, (b) => String.fromCharCode(b)).join('');

const concatBytes = (...parts: readonly (readonly number[] | Uint8Array)[]): Uint8Array => {
  const out: number[] = [];
  for (const p of parts) out.push(...p);
  return Uint8Array.from(out);
};

function cffIndex(items: readonly (readonly number[])[]): number[] {
  if (items.length === 0) return [0, 0];
  const out = [items.length >> 8, items.length & 255, 1, 1];
  let off = 1;
  for (const it of items) {
    off += it.length;
    out.push(off);
  }
  for (const it of items) out.push(...it);
  return out;
}

const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
const int5 = (v: number): number[] => [29, (v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
const small = (v: number): number[] => [v + 139];

/** Builds a minimal CFF v1 stream with glyphs: `.notdef`, `A`, `glyph_custom` (SID 391), `B`. */
function tinyCff(opts: { cid?: boolean } = {}): Uint8Array {
  const header = [1, 0, 4, 1];
  const names = cffIndex([ascii('ABCDEF+TestSans-Bold')]);
  const strings = cffIndex([ascii('ornament_custom'), ascii('Identity')]);
  const gsubrs = cffIndex([]);
  const charstrings = cffIndex([[14], [14], [14], [14]]);
  // Format 1 charset: glyph 1 = SID 34 ('A' or cid:34), glyph 2 = SID 391, glyph 3 = SID 35 ('B' or cid:35).
  const charset = [1, 0, 34, 0, 1, 135, 0, 0, 35, 0];
  const top = (csOff: number, charsetOff: number): number[] => {
    const d: number[] = [];
    for (const v of [-50, -200, 1000, 900]) {
      d.push(...(v < -107 ? [28, (v >> 8) & 255, v & 255] : v > 107 ? [28, v >> 8, v & 255] : small(v)));
    }
    d.push(5, ...int5(charsetOff), 15, ...int5(csOff), 17);
    if (opts.cid) d.push(...int5(391), ...int5(392), ...small(0), 12, 30);
    return d;
  };
  const topLen = cffIndex([top(0, 0)]).length;
  const csOff = header.length + names.length + topLen + strings.length + gsubrs.length;
  const charsetOff = csOff + charstrings.length;
  return concatBytes(header, names, cffIndex([top(csOff, charsetOff)]), strings, gsubrs, charstrings, charset);
}

function sfntChecksum(bytes: Uint8Array): number {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sum = 0;
  for (let i = 0; i + 4 <= bytes.length; i += 4) sum = (sum + dv.getUint32(i)) >>> 0;
  return sum;
}

function buildMacRomanOnlyTtf(entries: ReadonlyArray<{ code: number; gid: number }>, numGlyphs = 6): Uint8Array {
  const cmap = new Uint8Array(4 + 8 + 262);
  const cdv = new DataView(cmap.buffer);
  cdv.setUint16(2, 1);
  cdv.setUint16(4, 1);
  cdv.setUint16(6, 0);
  cdv.setUint32(8, 12);
  cdv.setUint16(12, 0);
  cdv.setUint16(14, 262);
  for (const { code, gid } of entries) {
    if (code >= 0 && code < 256) cmap[18 + code] = gid;
  }

  const head = new Uint8Array(54);
  const hdv = new DataView(head.buffer);
  hdv.setUint32(0, 0x0001_0000);
  hdv.setUint32(12, 0x5f0f_3cf5);
  hdv.setUint16(18, 1000);
  hdv.setInt16(50, 0);

  const hhea = new Uint8Array(36);
  const hhdv = new DataView(hhea.buffer);
  hhdv.setInt16(4, 800);
  hhdv.setInt16(6, -200);
  hhdv.setUint16(34, numGlyphs);

  const hmtx = new Uint8Array(numGlyphs * 4);
  const hm = new DataView(hmtx.buffer);
  for (let g = 0; g < numGlyphs; g += 1) hm.setUint16(g * 4, 550);

  const loca = new Uint8Array((numGlyphs + 1) * 2);
  const glyf = new Uint8Array(4);
  const maxp = new Uint8Array(6);
  new DataView(maxp.buffer).setUint32(0, 0x0000_5000);
  new DataView(maxp.buffer).setUint16(4, numGlyphs);

  const tables = [
    { tag: 'cmap', data: cmap },
    { tag: 'glyf', data: glyf },
    { tag: 'head', data: head },
    { tag: 'hhea', data: hhea },
    { tag: 'hmtx', data: hmtx },
    { tag: 'loca', data: loca },
    { tag: 'maxp', data: maxp },
  ];
  const numTables = tables.length;
  const es = Math.floor(Math.log2(numTables));
  const sr = 2 ** es * 16;
  const rs = numTables * 16 - sr;
  let off = 12 + numTables * 16;
  const recs = tables.map((t) => {
    const padded = new Uint8Array((t.data.length + 3) & ~3);
    padded.set(t.data);
    const r = { tag: t.tag, rawLen: t.data.length, data: padded, offset: off };
    off += padded.length;
    return r;
  });
  const out = new Uint8Array(off);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x0001_0000);
  dv.setUint16(4, numTables);
  dv.setUint16(6, sr);
  dv.setUint16(8, es);
  dv.setUint16(10, rs);
  let ro = 12;
  for (const r of recs) {
    dv.setUint32(ro, TAG(r.tag));
    dv.setUint32(ro + 8, r.offset);
    dv.setUint32(ro + 12, r.rawLen);
    ro += 16;
    out.set(r.data, r.offset);
  }
  return out;
}

describe('Phase EF-3: PDF embedded CFF & TrueType fonts', () => {
  beforeEach(() => {
    resetSymbolicFontIdCounter();
  });

  it('embeds Type1C fonts into OTS-valid OTTO assets while preserving real Unicode text', () => {
    const cff = tinyCff();
    const flate = zlibSync(cff);
    const content = 'BT /F1 12 Tf 72 700 Td (AB) Tj ET';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+TestSans-Bold /FirstChar 65 /LastChar 66 /Widths [720 680] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>',
      6: '<< /Type /FontDescriptor /FontName /ABCDEF+TestSans-Bold /Flags 32 /Ascent 880 /Descent -210 /FontFile3 7 0 R >>',
      7: `<< /Subtype /Type1C /Filter /FlateDecode /Length ${flate.length} >>\nstream\n${toLatin1Stream(flate)}\nendstream`,
    });

    const doc = parsePdf(bytes) as PdfDocumentIR;
    const span = doc.pages[0]!.textSpans[0]!;
    expect(span.text).toBe('AB');
    expect(span.bold).toBe(true);
    expect(span.fontFamily).toMatch(/^odv-pdf-emb-\d+$/);

    const fontDesc = doc.fonts.find((f) => f.name === span.fontFamily);
    expect(fontDesc).toBeDefined();
    expect(fontDesc!.altNames).toContain('Test Sans');
    const assetId = fontDesc!.embedded?.regularAssetId;
    expect(assetId).toBeDefined();

    const asset = doc.assets[assetId!]!;
    expect(asset.mimeType).toBe('font/otf');
    expect(String.fromCharCode(...asset.bytes.subarray(0, 4))).toBe('OTTO');
    expect(sfntChecksum(asset.bytes)).toBe(0xb1b0afba);

    const cmap = extractUnicodeCmap(asset.bytes);
    expect(cmap?.get(0x41)).toBe(1);
    expect(cmap?.get(0x42)).toBe(3);

    const parsed = parseSfntTables(asset.bytes)!;
    const hmtx = parsed.tables.find((t) => t.tag === TAG('hmtx'))!.data;
    const hdv = new DataView(hmtx.buffer, hmtx.byteOffset, hmtx.byteLength);
    expect(hdv.getUint16(1 * 4)).toBe(720);
    expect(hdv.getUint16(3 * 4)).toBe(680);
  });

  it('deduplicates identical Type1C font streams shared across multiple pages', () => {
    const cff = tinyCff();
    const flate = zlibSync(cff);
    const content = 'BT /F1 12 Tf 72 700 Td (AB) Tj ET';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R 8 0 R] /Count 2 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+TestSans-Bold /FirstChar 65 /LastChar 66 /Widths [720 680] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>',
      6: '<< /Type /FontDescriptor /FontName /ABCDEF+TestSans-Bold /Flags 32 /FontFile3 7 0 R >>',
      7: `<< /Subtype /Type1C /Filter /FlateDecode /Length ${flate.length} >>\nstream\n${toLatin1Stream(flate)}\nendstream`,
      8: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 9 0 R >> >> /Contents 4 0 R >>',
      9: '<< /Type /Font /Subtype /Type1 /BaseFont /GHIJKL+TestSans-Bold /FirstChar 65 /LastChar 66 /Widths [720 680] /Encoding /WinAnsiEncoding /FontDescriptor 10 0 R >>',
      10: '<< /Type /FontDescriptor /FontName /GHIJKL+TestSans-Bold /Flags 32 /FontFile3 7 0 R >>',
    });

    const doc = parsePdf(bytes) as PdfDocumentIR;
    const fontAssets = Object.values(doc.assets).filter((a) => a.mimeType === 'font/otf');
    expect(fontAssets).toHaveLength(1);
    expect(doc.pages[0]!.textSpans[0]!.fontFamily).toBe(doc.pages[1]!.textSpans[0]!.fontFamily);
  });

  it('embeds CIDFontType0C composite fonts via CIDToGID and /ToUnicode without losing Unicode text', () => {
    const cff = tinyCff({ cid: true });
    const flate = zlibSync(cff);
    const content = 'BT /F1 12 Tf 72 700 Td <00220023> Tj ET';
    const toUni = '1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <0022> <0041> <0023> <0042> endbfchar';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      5: '<< /Type /Font /Subtype /Type0 /BaseFont /ABCDEF+TestSerif-Regular /Encoding /Identity-H /DescendantFonts [6 0 R] /ToUnicode 9 0 R >>',
      6: '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /ABCDEF+TestSerif-Regular /DW 500 /W [34 [610 640]] /FontDescriptor 7 0 R >>',
      7: '<< /Type /FontDescriptor /FontName /ABCDEF+TestSerif-Regular /Flags 4 /FontFile3 8 0 R >>',
      8: `<< /Subtype /CIDFontType0C /Filter /FlateDecode /Length ${flate.length} >>\nstream\n${toLatin1Stream(flate)}\nendstream`,
      9: `<< /Length ${toUni.length} >>\nstream\n${toUni}\nendstream`,
    });

    const doc = parsePdf(bytes) as PdfDocumentIR;
    const span = doc.pages[0]!.textSpans[0]!;
    expect(span.text).toBe('AB');
    expect(span.fontFamily).toMatch(/^odv-pdf-emb-\d+$/);

    const fontDesc = doc.fonts.find((f) => f.name === span.fontFamily)!;
    const asset = doc.assets[fontDesc.embedded!.regularAssetId!]!;
    expect(asset.mimeType).toBe('font/otf');
    expect(String.fromCharCode(...asset.bytes.subarray(0, 4))).toBe('OTTO');

    const cmap = extractUnicodeCmap(asset.bytes);
    expect(cmap?.get(0x41)).toBe(1);
    expect(cmap?.get(0x42)).toBe(3);

    const hmtx = parseSfntTables(asset.bytes)!.tables.find((t) => t.tag === TAG('hmtx'))!.data;
    const hdv = new DataView(hmtx.buffer, hmtx.byteOffset, hmtx.byteLength);
    expect(hdv.getUint16(1 * 4)).toBe(610);
    expect(hdv.getUint16(3 * 4)).toBe(640);
  });

  it('handles /FontFile3 /Subtype /OpenType when valid and skips safely when corrupt', () => {
    const wasm = loadWasmMediaSync()!;
    const otf = wasm.wrapCffToOtf({
      cffBytes: tinyCff(),
      mappings: [
        [0x41, 1],
        [0x42, 3],
      ],
      widths: [500, 600, 500, 650],
    });
    const flateOtf = zlibSync(otf);
    const bad = Uint8Array.from([0x4f, 0x54, 0x54, 0x4f, 0, 0, 0, 0, 1, 2, 3, 4]);
    const content = 'BT /F1 12 Tf 72 700 Td (A) Tj /F2 12 Tf (B) Tj ET';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F2 8 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /ValidOT /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>',
      6: '<< /Type /FontDescriptor /FontName /ValidOT /Flags 32 /FontFile3 7 0 R >>',
      7: `<< /Subtype /OpenType /Filter /FlateDecode /Length ${flateOtf.length} >>\nstream\n${toLatin1Stream(flateOtf)}\nendstream`,
      8: '<< /Type /Font /Subtype /Type1 /BaseFont /BrokenOT /Encoding /WinAnsiEncoding /FontDescriptor 9 0 R >>',
      9: '<< /Type /FontDescriptor /FontName /BrokenOT /Flags 32 /FontFile3 10 0 R >>',
      10: `<< /Subtype /OpenType /Length ${bad.length} >>\nstream\n${toLatin1Stream(bad)}\nendstream`,
    });

    const doc = parsePdf(bytes) as PdfDocumentIR;
    expect(doc.pages[0]!.textSpans[0]!.fontFamily).toMatch(/^odv-pdf-emb-\d+$/);
    expect(doc.pages[0]!.textSpans[1]!.fontFamily).toBe('Broken OT');
  });

  it('assigns PUA only for unmapped custom CFF glyphs without emitting U+FFFD', () => {
    const cff = tinyCff();
    const flate = zlibSync(cff);
    // Code 25 maps via /Differences to /ornament_custom (gid 2, not in AGL); /ToUnicode maps 25 -> U+FFFD.
    const toUni = '1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <19> <FFFD> endbfchar';
    const content = 'BT /F1 12 Tf 72 700 Td (A\\031B) Tj ET';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /CustomSym /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [25 /ornament_custom] >> /ToUnicode 8 0 R /FontDescriptor 6 0 R >>',
      6: '<< /Type /FontDescriptor /FontName /CustomSym /Flags 4 /FontFile3 7 0 R >>',
      7: `<< /Subtype /Type1C /Filter /FlateDecode /Length ${flate.length} >>\nstream\n${toLatin1Stream(flate)}\nendstream`,
      8: `<< /Length ${toUni.length} >>\nstream\n${toUni}\nendstream`,
    });

    const doc = parsePdf(bytes) as PdfDocumentIR;
    const text = doc.pages[0]!.textSpans[0]!.text;
    expect(text).not.toContain('\uFFFD');
    expect(text).toBe(`A${String.fromCodePoint(0xe000 + 25)}B`);
    const embAsset = Object.values(doc.assets).find((a) => a.mimeType === 'font/otf')!;
    const cmap = extractUnicodeCmap(embAsset.bytes)!;
    expect(cmap.get(0x41)).toBe(1);
    expect(cmap.get(0xe000 + 25)).toBe(2);
    expect(cmap.get(0x42)).toBe(3);
  });

  it('repairs non-symbolic TrueType /FontFile2 subsets missing (3,1) cmap, OS/2, post, and name', () => {
    const rawTtf = buildMacRomanOnlyTtf([
      { code: 65, gid: 1 },
      { code: 66, gid: 2 },
      { code: 222, gid: 3 }, // MacRoman fi ligature (U+FB01)
    ]);
    const repaired = repairNonSymbolicTtfSubset(
      rawTtf,
      [
        { codepoint: 0x41, gid: 1 },
        { codepoint: 0x42, gid: 2 },
        { codepoint: 0xfb01, gid: 3 },
      ],
      { bold: true, familyName: 'TestSerif' },
    );
    expect(repaired).toBeDefined();
    expect(sfntChecksum(repaired!)).toBe(0xb1b0afba);
    const tables = parseSfntTables(repaired!)!.tables;
    const tags = tables.map((t) => t.tag);
    expect(tags).toContain(TAG('OS/2'));
    expect(tags).toContain(TAG('post'));
    expect(tags).toContain(TAG('name'));
    const cmap = extractUnicodeCmap(repaired!)!;
    expect(cmap.get(0x41)).toBe(1);
    expect(cmap.get(0x42)).toBe(2);
    expect(cmap.get(0xfb01)).toBe(3);

    // End-to-end PDF parse with non-symbolic TrueType MacRoman subset.
    const flate = zlibSync(rawTtf);
    const content = 'BT /F1 12 Tf 72 700 Td (AB\\336) Tj ET';
    const pdfBytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      5: '<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+TestSerif /FirstChar 65 /LastChar 222 /Widths [550 550 ' + '0 '.repeat(155) + '550] /Encoding /MacRomanEncoding /FontDescriptor 6 0 R >>',
      6: '<< /Type /FontDescriptor /FontName /ABCDEF+TestSerif /Flags 34 /FontFile2 7 0 R >>',
      7: `<< /Filter /FlateDecode /Length ${flate.length} >>\nstream\n${toLatin1Stream(flate)}\nendstream`,
    });
    const doc = parsePdf(pdfBytes) as PdfDocumentIR;
    const span = doc.pages[0]!.textSpans[0]!;
    expect(span.text).toBe('ABﬁ');
    expect(span.fontFamily).toMatch(/^odv-pdf-emb-\d+$/);
    const embAsset = Object.values(doc.assets).find((a) => a.mimeType === 'font/ttf')!;
    expect(sfntChecksum(embAsset.bytes)).toBe(0xb1b0afba);
  });

  it('falls back safely when >20% of active non-symbolic TrueType glyphs cannot be mapped', () => {
    // Only 1 out of 5 active glyphs maps to a valid GID.
    const rawTtf = buildMacRomanOnlyTtf([{ code: 65, gid: 1 }], 4);
    const flate = zlibSync(rawTtf);
    const content = 'BT /F1 12 Tf 72 700 Td (ABCDE) Tj ET';
    const pdfBytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
      5: '<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+TestFallback /FirstChar 65 /LastChar 69 /Widths [500 500 500 500 500] /Encoding /WinAnsiEncoding /FontDescriptor 6 0 R >>',
      6: '<< /Type /FontDescriptor /FontName /ABCDEF+TestFallback /Flags 32 /FontFile2 7 0 R >>',
      7: `<< /Filter /FlateDecode /Length ${flate.length} >>\nstream\n${toLatin1Stream(flate)}\nendstream`,
    });
    const doc = parsePdf(pdfBytes) as PdfDocumentIR;
    expect(doc.pages[0]!.textSpans[0]!.fontFamily).toBe('Test Fallback');
    expect(Object.values(doc.assets).filter((a) => a.mimeType.startsWith('font/'))).toHaveLength(0);
  });

  it('embeds real-world Type1C fonts in irs-form-w9.pdf and irs-form-1040.pdf with real Unicode spans', () => {
    const w9Path = resolve(TEST_DOCS, 'irs-form-w9.pdf');
    expect(existsSync(w9Path)).toBe(true);
    const w9 = parsePdf(new Uint8Array(readFileSync(w9Path))) as PdfDocumentIR;
    const w9OtfAssets = Object.values(w9.assets).filter((a) => a.mimeType === 'font/otf');
    expect(w9OtfAssets.length).toBe(6);
    for (const a of w9OtfAssets) {
      expect(String.fromCharCode(...a.bytes.subarray(0, 4))).toBe('OTTO');
      expect(sfntChecksum(a.bytes)).toBe(0xb1b0afba);
    }
    const w9Text = w9.pages[0]!.textSpans.map((s) => s.text).join(' ');
    expect(w9Text).toContain('W-9');
    expect(w9Text).toContain('Request for Taxpayer');

    const f1040Path = resolve(TEST_DOCS, 'irs-form-1040.pdf');
    expect(existsSync(f1040Path)).toBe(true);
    const f1040 = parsePdf(new Uint8Array(readFileSync(f1040Path))) as PdfDocumentIR;
    const f1040OtfAssets = Object.values(f1040.assets).filter((a) => a.mimeType === 'font/otf');
    expect(f1040OtfAssets.length).toBe(12);
    const f1040Text = f1040.pages[0]!.textSpans.map((s) => s.text).join('');
    expect(f1040Text).toContain('1040');
    expect(f1040Text).toContain('U.S. Individual Income Tax Return');
  });

  it('repairs rfc9457-problem-details.pdf FontFile2 subsets and preserves monospace a11y tagging', () => {
    const rfcPath = resolve(TEST_DOCS, 'rfc9457-problem-details.pdf');
    expect(existsSync(rfcPath)).toBe(true);
    const doc = parsePdf(new Uint8Array(readFileSync(rfcPath))) as PdfDocumentIR;
    const ttfAssets = Object.values(doc.assets).filter((a) => a.mimeType === 'font/ttf');
    expect(ttfAssets.length).toBe(3);
    for (const a of ttfAssets) {
      expect(sfntChecksum(a.bytes)).toBe(0xb1b0afba);
      const parsed = parseSfntTables(a.bytes)!;
      // Zero-length tables stripped and directory sorted ascending by tag.
      let prev = -1;
      for (const t of parsed.tables) {
        expect(t.data.length).toBeGreaterThan(0);
        expect(t.tag).toBeGreaterThan(prev);
        prev = t.tag;
      }
    }
    expect(doc.fonts.some((f) => /-mono$/i.test(f.name) && f.pitch === 'fixed')).toBe(true);
    expect(doc.a11yInference?.codeBlocksInferred ?? 0).toBeGreaterThan(0);
  });
});
