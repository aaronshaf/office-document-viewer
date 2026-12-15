import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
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
  return new TextEncoder().encode(parts.join(''));
}

describe('Round 7 PDF parity: font style & clipping (ISO 32000-1)', () => {
  it('detects bold and italic from abbreviated PostScript font suffixes (-Bd, -BdIt, -It, -BlkCn)', () => {
    const stream = [
      'BT /F1 10 Tf 72 700 Td (Bold) Tj ET',
      'BT /F2 10 Tf 72 680 Td (BoldItalic) Tj ET',
      'BT /F3 10 Tf 72 660 Td (Italic) Tj ET',
      'BT /F4 10 Tf 72 640 Td (BlackCond) Tj ET',
      'BT /F5 10 Tf 72 620 Td (Demi) Tj ET',
    ].join('\n');
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F2 6 0 R /F3 7 0 R /F4 8 0 R /F5 9 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+SansStd-Bd /Encoding /WinAnsiEncoding >>',
      6: '<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+SansStd-BdIt /Encoding /WinAnsiEncoding >>',
      7: '<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+SansStd-It /Encoding /WinAnsiEncoding >>',
      8: '<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+SansStd-BlkCn /Encoding /WinAnsiEncoding >>',
      9: '<< /Type /Font /Subtype /Type1 /BaseFont /ABCDEF+SansStd-Regular /FontDescriptor 10 0 R /Encoding /WinAnsiEncoding >>',
      10: '<< /Type /FontDescriptor /FontName /ABCDEF+SansStd-Regular /Flags 32 /FontWeight 600 >>',
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const spans = doc.pages[0]!.textSpans;
    expect(spans.find((s) => s.text === 'Bold')).toMatchObject({ bold: true });
    expect(spans.find((s) => s.text === 'BoldItalic')).toMatchObject({ bold: true, italic: true });
    expect(spans.find((s) => s.text === 'Italic')).toMatchObject({ italic: true });
    expect(spans.find((s) => s.text === 'BlackCond')).toMatchObject({ bold: true });
    expect(spans.find((s) => s.text === 'Demi')).toMatchObject({ bold: true });
  });

  it('applies W/W* rectangular clipping with q/Q isolation and clamps filled rectangles', () => {
    const stream = [
      'q',
      '100 100 100 100 re W n',
      '0 0 50 50 re f',
      '50 50 200 200 re f',
      'Q',
      '0 0 20 20 re f',
    ].join('\n');
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const paths = doc.pages[0]!.paths;
    // First rect (0..50) is culled; second rect (50..250) is clamped to clip [100..200]; third rect is after Q so unclipped.
    expect(paths).toHaveLength(2);
    expect(paths[0]!.d).toBe('M100 592L200 592L200 692L100 692Z');
    expect(paths[1]!.d).toBe('M0 792L20 792L20 772L0 772Z');
  });

  it('clips Form XObject content to its /BBox', () => {
    const pageStream = 'q 1 0 0 1 50 50 cm /Fm1 Do Q';
    const formStream = '0 0 40 40 re f\n100 100 20 20 re f';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Fm1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${pageStream.length} >>\nstream\n${pageStream}\nendstream`,
      5: `<< /Type /XObject /Subtype /Form /BBox [0 0 50 50] /Length ${formStream.length} >>\nstream\n${formStream}\nendstream`,
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const paths = doc.pages[0]!.paths;
    expect(paths).toHaveLength(1);
    expect(paths[0]!.d).toContain('M50 742');
  });

  it('splits tracked TJ runs into per-glyph spans without inflating widthPt while keeping the word joined in blocks', () => {
    const stream = 'BT /F1 10 Tf 72 700 Td [(O)-200(R)-200(I)-200(G)] TJ ET';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const spans = doc.pages[0]!.textSpans;
    expect(spans.map((s) => s.text)).toEqual(['O', 'R', 'I', 'G']);
    // Each glyph is positioned at its exact xPt (strictly increasing) with single-glyph widthPt (no -200 tracking baked in).
    for (let i = 1; i < spans.length; i += 1) {
      expect(spans[i]!.xPt).toBeGreaterThan(spans[i - 1]!.xPt + (spans[i - 1]!.widthPt ?? 0));
    }
    const blockText = doc.pages[0]!.blocks
      .flatMap((b) => (b.kind === 'paragraph' ? b.children : []))
      .map((c) => (c.kind === 'text' ? c.text : ''))
      .join('');
    expect(blockText).toBe('ORIG');
  });

  it('attach clipRect to compound header/footer border fills clipped to horizontal strips (rfc9457 page 4)', () => {
    const path = resolve(TEST_DOCS, 'rfc9457-problem-details.pdf');
    expect(existsSync(path)).toBe(true);
    const doc = parsePdf(new Uint8Array(readFileSync(path))) as PdfDocumentIR;
    const page = doc.pages[3]!;
    const clippedGray = page.paths.filter(
      (p) => p.fill === '#cccccc' && p.clipRect !== undefined,
    );
    expect(clippedGray).toHaveLength(2);
    for (const p of clippedGray) {
      const [, y0, , y1] = p.clipRect!;
      expect(y1 - y0).toBeLessThanOrEqual(1);
      expect(p.d.length).toBeGreaterThan(50);
    }
  });

  it('attach clipRect to clipped stroked paths and curves that extend outside the clip region', () => {
    const stream = [
      'q',
      '50 50 200 200 re W n',
      '0 0 300 300 re S',
      '40 40 60 40 80 80 100 40 c f',
      'Q',
    ].join('\n');
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>',
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const paths = doc.pages[0]!.paths;
    expect(paths).toHaveLength(2);
    expect(paths[0]!.clipRect).toEqual([50, 542, 250, 742]);
    expect(paths[0]!.stroke).toBeDefined();
    expect(paths[1]!.clipRect).toEqual([50, 542, 250, 742]);
    expect(paths[1]!.d).toMatch(/^M.*C/);
  });
});
