import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { unzlibSync, zlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR } from '../src/index.js';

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

function buildMinimalSfnt(macStyle: number, weightClass = 400): Uint8Array {
  // SFNT header (12) + 2 table records (32) + head (54) + OS/2 (78) = 176 bytes.
  const buf = new Uint8Array(176);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x00010000);
  dv.setUint16(4, 2);
  // Table 0: 'head' at offset 44, len 54
  dv.setUint32(12, 0x68656164);
  dv.setUint32(20, 44);
  dv.setUint32(24, 54);
  // Table 1: 'OS/2' at offset 98, len 78
  dv.setUint32(28, 0x4f532f32);
  dv.setUint32(36, 98);
  dv.setUint32(40, 78);
  // head.macStyle at 44 + 44 = 88
  dv.setUint16(88, macStyle);
  // OS/2.usWeightClass at 98 + 4 = 102
  dv.setUint16(102, weightClass);
  return buf;
}

function pngColorType(png: Uint8Array): number {
  return png[25] ?? -1;
}

function readPngPixelAlpha(png: Uint8Array): number[] {
  // Locate IDAT chunk (for single-IDAT PNGs produced by encodePng).
  let off = 8;
  while (off + 8 <= png.length) {
    const dv = new DataView(png.buffer, png.byteOffset + off, 8);
    const len = dv.getUint32(0);
    const type = String.fromCharCode(png[off + 4]!, png[off + 5]!, png[off + 6]!, png[off + 7]!);
    if (type === 'IDAT') {
      const idat = png.subarray(off + 8, off + 8 + len);
      // Extract via zlib: in test, compare with inflateSync? We can import inflateSync from fflate.
      return Array.from(idat);
    }
    off += 12 + len;
  }
  return [];
}

describe('Campaign 3 R3 PDF deep parity (ISO 32000-1)', () => {
  it('applies colour-key /Mask [min max ...] to emit RGBA PNG with transparent masked samples (§8.9.6.4)', () => {
    // 2x1 RGB image: pixel 0 is (255, 10, 20) -> matches [255 255 0 255 0 255]; pixel 1 is (0, 255, 0) -> opaque.
    const rgb = Uint8Array.of(255, 10, 20, 0, 255, 0);
    const stream = '100 0 0 50 10 10 cm /Im1 Do';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << /Im1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      5: `<< /Type /XObject /Subtype /Image /Width 2 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Mask [255 255 0 255 0 255] /Length ${rgb.length} >>\nstream\n${String.fromCharCode(...rgb)}\nendstream`,
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    expect(doc.pages[0]!.images).toHaveLength(1);
    const asset = doc.assets[doc.pages[0]!.images[0]!.assetId]!;
    expect(asset.mimeType).toBe('image/png');
    expect(pngColorType(asset.bytes)).toBe(6); // RGBA
    const raw = unzlibSync(new Uint8Array(readPngPixelAlpha(asset.bytes)));
    // Row filter byte (0) + 2 RGBA pixels: pixel 0 alpha=0, pixel 1 alpha=255.
    expect(raw[4]).toBe(0);
    expect(raw[8]).toBe(255);
  });

  it('executes PatternType 1 tiling patterns (colored and uncolored) without falling back to grey (§8.7.3)', () => {
    const pageStream = [
      '/Pattern cs /P1 scn 0 0 40 20 re f',
      '[/Pattern /DeviceRGB] cs 0 0 1 /P2 scn 50 0 20 20 re f',
    ].join('\n');
    const p1Stream = '1 0 0 rg 0 0 10 10 re f';
    const p2Stream = '0 0 10 10 re f';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Pattern << /P1 5 0 R /P2 6 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${pageStream.length} >>\nstream\n${pageStream}\nendstream`,
      5: `<< /Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 10 10] /XStep 20 /YStep 20 /Length ${p1Stream.length} >>\nstream\n${p1Stream}\nendstream`,
      6: `<< /Type /Pattern /PatternType 1 /PaintType 2 /TilingType 1 /BBox [0 0 10 10] /XStep 20 /YStep 20 /Length ${p2Stream.length} >>\nstream\n${p2Stream}\nendstream`,
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const fills = doc.pages[0]!.paths.map((p) => p.fill);
    expect(fills).toContain('#ff0000');
    expect(fills).toContain('#0000ff');
    expect(fills).not.toContain('#808080');
    expect(fills.filter((c) => c === '#ff0000')).toHaveLength(2);
  });

  it('extracts pdfjs-colorkeymask.pdf via PatternType 1 + colour-key /Mask into 1 transparent PNG figure', () => {
    const path = resolve(TEST_DOCS, 'pdfjs-colorkeymask.pdf');
    expect(existsSync(path)).toBe(true);
    const doc = parsePdf(new Uint8Array(readFileSync(path))) as PdfDocumentIR;
    const page = doc.pages[0]!;
    expect(page.images).toHaveLength(1);
    expect(page.paths).toHaveLength(0);
    const asset = doc.assets[page.images[0]!.assetId]!;
    expect(asset.mimeType).toBe('image/png');
    expect(pngColorType(asset.bytes)).toBe(6);
  });

  it('detects bold/italic from embedded TrueType FontFile2 head.macStyle and OS/2 tables', () => {
    const ttfBold = zlibSync(buildMinimalSfnt(1, 700));
    const ttfItalic = zlibSync(buildMinimalSfnt(2, 400));
    const stream = 'BT /F1 12 Tf 72 700 Td (BoldTT) Tj /F2 12 Tf 72 680 Td (ItalicTT) Tj ET';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      5: '<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+CustomSans /FontDescriptor 7 0 R /Encoding /WinAnsiEncoding >>',
      6: '<< /Type /Font /Subtype /TrueType /BaseFont /GHIJKL+CustomSans /FontDescriptor 8 0 R /Encoding /WinAnsiEncoding >>',
      7: '<< /Type /FontDescriptor /FontName /ABCDEF+CustomSans /Flags 4 /FontFile2 9 0 R >>',
      8: '<< /Type /FontDescriptor /FontName /GHIJKL+CustomSans /Flags 4 /FontFile2 10 0 R >>',
      9: `<< /Filter /FlateDecode /Length ${ttfBold.length} >>\nstream\n${Array.from(ttfBold, (b) => String.fromCharCode(b)).join('')}\nendstream`,
      10: `<< /Filter /FlateDecode /Length ${ttfItalic.length} >>\nstream\n${Array.from(ttfItalic, (b) => String.fromCharCode(b)).join('')}\nendstream`,
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const spans = doc.pages[0]!.textSpans;
    expect(spans.find((s) => s.text === 'BoldTT')).toMatchObject({ bold: true });
    expect(spans.find((s) => s.text === 'ItalicTT')).toMatchObject({ italic: true });
  });

  it('detects URW -Medi, NimbusSanL, NimbusMonL, Computer Modern (CMBX/CMTI/CMSL/CMSS), and Tr modes', () => {
    const stream = [
      'BT /F1 12 Tf 72 700 Td (NimbusBold) Tj ET',
      'BT /F2 12 Tf 72 680 Td (NimbusSans) Tj ET',
      'BT /F3 12 Tf 72 660 Td (NimbusMonoObl) Tj ET',
      'BT /F4 12 Tf 72 640 Td (CMBold) Tj ET',
      'BT /F5 12 Tf 72 620 Td (CMItalic) Tj ET',
      'BT /F6 12 Tf 72 600 Td (CMSans) Tj ET',
      'BT /F2 12 Tf 2 Tr 72 580 Td (Tr2Bold) Tj 0 Tr ET',
    ].join('\n');
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R /F4 8 0 R /F5 9 0 R /F6 10 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /NimbusRomNo9L-Medi /Encoding /WinAnsiEncoding >>',
      6: '<< /Type /Font /Subtype /Type1 /BaseFont /NimbusSanL-Regu /Encoding /WinAnsiEncoding >>',
      7: '<< /Type /Font /Subtype /Type1 /BaseFont /NimbusMonL-BoldObli /Encoding /WinAnsiEncoding >>',
      8: '<< /Type /Font /Subtype /Type1 /BaseFont /CMBX10 /Encoding /WinAnsiEncoding >>',
      9: '<< /Type /Font /Subtype /Type1 /BaseFont /CMTI10 /Encoding /WinAnsiEncoding >>',
      10: '<< /Type /Font /Subtype /Type1 /BaseFont /CMSS10 /Encoding /WinAnsiEncoding >>',
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const spans = doc.pages[0]!.textSpans;
    expect(spans.find((s) => s.text === 'NimbusBold')).toMatchObject({ fontFamily: 'Times New Roman', bold: true });
    expect(spans.find((s) => s.text === 'NimbusSans')).toMatchObject({ fontFamily: 'Helvetica' });
    expect(spans.find((s) => s.text === 'NimbusMonoObl')).toMatchObject({ fontFamily: 'Courier New', bold: true, italic: true });
    expect(spans.find((s) => s.text === 'CMBold')).toMatchObject({ fontFamily: 'Times New Roman', bold: true });
    expect(spans.find((s) => s.text === 'CMItalic')).toMatchObject({ fontFamily: 'Times New Roman', italic: true });
    expect(spans.find((s) => s.text === 'CMSans')).toMatchObject({ fontFamily: 'Helvetica' });
    expect(spans.find((s) => s.text === 'Tr2Bold')).toMatchObject({ bold: true });
  });

  it('extracts bold, CMSY glyphs, and painter order in pdfjs-tracemonkey, FontFile2 styles in canvas-vectors, and variants in irs-form-1040', () => {
    const tmPath = resolve(TEST_DOCS, 'pdfjs-tracemonkey.pdf');
    if (existsSync(tmPath)) {
      const tm = parsePdf(new Uint8Array(readFileSync(tmPath))) as PdfDocumentIR;
      const p1 = tm.pages[0]!;
      expect(p1.textSpans.find((s) => s.text.includes('Trace-based'))).toMatchObject({ bold: true });
      expect(p1.textSpans.some((s) => s.text === '*')).toBe(true);
      expect(p1.textSpans.some((s) => s.text === '◯')).toBe(true);
      const p2 = tm.pages[1]!;
      const imgZ = Math.min(...p2.images.map((i) => (i as { _z?: number })._z ?? 0));
      const pathZ = Math.max(...p2.paths.map((p) => (p as { _z?: number })._z ?? 0));
      expect(pathZ).toBeGreaterThan(imgZ);
    }
    const cvPath = resolve(TEST_DOCS, 'pdfjs-canvas-vectors.pdf');
    if (existsSync(cvPath)) {
      const cv = parsePdf(new Uint8Array(readFileSync(cvPath))) as PdfDocumentIR;
      expect(cv.pages[1]!.textSpans.find((s) => s.text === 'strokeStyle')).toMatchObject({ bold: true });
      expect(cv.pages[1]!.textSpans.find((s) => s.text === 'float')).toMatchObject({ italic: true });
    }
    const irsPath = resolve(TEST_DOCS, 'irs-form-1040.pdf');
    if (existsSync(irsPath)) {
      const irs = parsePdf(new Uint8Array(readFileSync(irsPath))) as PdfDocumentIR;
      const names = irs.fonts.flatMap((f) => [f.name, ...(f.altNames ?? [])]);
      expect(names).toContain('Helvetica Condensed');
      expect(names).toContain('Helvetica Black Condensed');
      expect(names).toContain('Helvetica Outline');
    }
  });
});
