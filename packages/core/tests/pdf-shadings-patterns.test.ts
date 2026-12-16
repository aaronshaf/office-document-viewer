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

describe('PDF shadings and patterns (Wave 3A)', () => {
  it('emits Type 3 radial sh fills as radial gradients (§8.7.4.5.5)', () => {
    const pageStream = 'q 20 20 160 160 re W n /R1 sh Q';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Shading << /R1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${pageStream.length} >>\nstream\n${pageStream}\nendstream`,
      5:
        '<< /ShadingType 3 /ColorSpace /DeviceRGB /Coords [50 50 10 100 100 60] /Domain [0 1] /Extend [true true] /Function << /FunctionType 2 /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >> >>',
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const gradPath = doc.pages[0]!.paths.find((p) => p.fillRadialGradient !== undefined);
    expect(gradPath).toBeDefined();
    expect(gradPath!.fillRadialGradient!.stops.length).toBeGreaterThanOrEqual(2);
    expect(gradPath!.fillRadialGradient!.r).toBeGreaterThan(0);
  });

  it('applies PatternType 2 radial pattern paints via scn (§8.7.4.3)', () => {
    const pageStream = '20 20 120 120 re f';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Pattern << /P1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${pageStream.length + 22} >>\nstream\n/Pattern cs /P1 scn\n${pageStream}\nendstream`,
      5: '<< /Type /Pattern /PatternType 2 /Matrix [1 0 0 1 0 0] /Shading << /ShadingType 3 /ColorSpace /DeviceRGB /Coords [0 0 0 60 60 50] /Function << /FunctionType 2 /Domain [0 1] /C0 [0 1 0] /C1 [0 0 0] /N 1 >> >> >>',
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const path = doc.pages[0]!.paths.find((p) => p.fillRadialGradient !== undefined);
    expect(path).toBeDefined();
    expect(path!.fillRadialGradient!.stops[0]!.color).toBe('#00ff00');
  });

  it('preserves non-rectangular clip paths on painted paths (§8.5.4)', () => {
    const pageStream = '50 100 m 150 100 100 160 c h W n 0 0 200 200 re f';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>',
      4: `<< /Length ${pageStream.length} >>\nstream\n${pageStream}\nendstream`,
    });
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const path = doc.pages[0]!.paths.find((p) => p.clipPathD !== undefined);
    expect(path).toBeDefined();
    expect(path!.clipPathD).toMatch(/^M/);
    expect(path!.clipRule).toBe('nonzero');
  });

  it('parses pdfjs issue7847 radial pattern fixture into radial gradient IR', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(PDFJS, 'issue7847_radial.pdf')))) as PdfDocumentIR;
    expect(doc.pages[0]!.paths.some((p) => p.fillRadialGradient !== undefined)).toBe(true);
  });

  it('parses pdfjs radial_gradients into multiple radial gradient paths', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(PDFJS, 'radial_gradients.pdf')))) as PdfDocumentIR;
    const radial = doc.pages.flatMap((p) => p.paths.filter((x) => x.fillRadialGradient !== undefined));
    expect(radial.length).toBeGreaterThanOrEqual(8);
  });
});