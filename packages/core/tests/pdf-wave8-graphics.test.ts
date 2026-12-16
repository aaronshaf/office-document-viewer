import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR } from '../src/index.js';

const PDFJS = resolve(import.meta.dirname, '../../../tools/validation/corpus/pdfjs');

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

describe('PDF Wave 8A graphics (core)', () => {
  it('records /Interpolate default false and intrinsic pixel size on image placements', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(PDFJS, 'jpx_subsampling.pdf')))) as PdfDocumentIR;
    const img = doc.pages[0]!.images[0];
    expect(img?.pixelWidth).toBe(32);
    expect(img?.pixelHeight).toBe(32);
    expect(img?.interpolate).toBeUndefined();
  });


  it('applies PatternType 2 shading pattern matrix against the page base CTM (not path CTM)', () => {
    const pageStream = 'q 1 0 0 -1 0 300 cm 1 0 0 1 0 -29700 cm /Pattern cs /P1 scn 0 0 1 1 re f Q';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << /Pattern << /P1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${pageStream.length} >>\nstream\n${pageStream}\nendstream`,
      5: '<< /Type /Pattern /PatternType 2 /Matrix [400 0 0 -100 0 300] /Shading << /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 1 0] /Function << /FunctionType 2 /Domain [0 1] /C0 [0 0 1] /C1 [1 1 0] /N 1 >> >> >>',
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const grad = doc.pages[0]!.paths.find((p) => p.fillGradient)?.fillGradient;
    expect(grad).toBeDefined();
    expect(Math.abs((grad!.y1 as number))).toBeLessThan(50);
    expect(Math.abs((grad!.y2 as number))).toBeLessThan(50);
  });

  it('rasterizes Type 1 function-based shadings for the sh operator', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(PDFJS, 'function_based_shading.pdf')))) as PdfDocumentIR;
    expect(doc.pages[0]!.images.length).toBeGreaterThanOrEqual(9);
    for (const img of doc.pages[0]!.images) {
      expect(img.pixelWidth).toBeGreaterThan(0);
      expect(img.pixelHeight).toBeGreaterThan(0);
    }
  });


  it('records Tr=7 vector text clip metadata on painted paths', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(PDFJS, 'text_clip_cff_cid.pdf')))) as PdfDocumentIR;
    const path = doc.pages[0]!.paths.find((p) => p.clipText !== undefined);
    expect(path?.clipText?.text.length).toBeGreaterThan(0);
    expect(path?.clipText?.fontSizePt).toBeGreaterThan(10);
    expect(path?.clipRect).toBeUndefined();
  });
});