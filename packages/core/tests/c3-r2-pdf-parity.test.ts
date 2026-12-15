import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR } from '../src/index.js';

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

describe('Campaign 3 R2 PDF parity: image blend modes & clipping (ISO 32000-1 §8.5.4, §11.3.5)', () => {
  it('propagates ExtGState /BM to image placements and culls images fully outside the clip path', () => {
    const rgb = Uint8Array.of(255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255);
    const stream = [
      '/G1 gs',
      'q 100 0 0 100 10 10 cm /Im1 Do Q',
      'q 50 50 200 200 re W n 100 0 0 100 0 0 cm /Im2 Do 100 0 0 100 300 300 cm /Im3 Do Q',
    ].join('\n');
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /ExtGState << /G1 << /BM /Multiply >> >> /XObject << /Im1 10 0 R /Im2 11 0 R /Im3 12 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      10: `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgb.length} >>\nstream\n${String.fromCharCode(...rgb)}\nendstream`,
      11: `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgb.length} >>\nstream\n${String.fromCharCode(...rgb)}\nendstream`,
      12: `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgb.length} >>\nstream\n${String.fromCharCode(...rgb)}\nendstream`,
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const images = doc.pages[0]!.images;
    expect(images).toHaveLength(2);
    expect(images[0]).toMatchObject({ blendMode: 'Multiply', widthPt: 100, heightPt: 100 });
    expect(images[1]).toMatchObject({ blendMode: 'Multiply', clipRect: [50, 542, 250, 742] });
  });

  it('maps Nimbus Roman No9 L and Computer Modern BaseFonts to metric-compatible families', () => {
    const stream = 'BT /F1 10 Tf 72 700 Td (Body) Tj ET BT /F2 8 Tf 72 680 Td (Math) Tj ET';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      5: '<< /Type /Font /Subtype /Type1 /BaseFont /NimbusRomNo9L-Regu /Encoding /WinAnsiEncoding >>',
      6: '<< /Type /Font /Subtype /Type1 /BaseFont /CMR8 /Encoding /WinAnsiEncoding >>',
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const body = doc.pages[0]!.textSpans.find((s) => s.text === 'Body');
    const math = doc.pages[0]!.textSpans.find((s) => s.text === 'Math');
    expect(body).toMatchObject({ fontFamily: 'Times New Roman' });
    expect(math).toMatchObject({ fontFamily: 'Times New Roman' });
  });

  it('pdfjs-blendmode.pdf carries blend modes on many image placements', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const path = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents/pdfjs-blendmode.pdf');
    expect(existsSync(path)).toBe(true);
    const doc = parsePdf(new Uint8Array(readFileSync(path))) as PdfDocumentIR;
    const page = doc.pages[0]!;
    expect(page.images).toHaveLength(32);
    const blendedImages = page.images.filter((i) => i.blendMode !== undefined && i.blendMode !== 'Normal');
    expect(blendedImages.length).toBeGreaterThanOrEqual(15);
  });
});