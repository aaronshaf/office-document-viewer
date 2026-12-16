import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR } from '@office-document-viewer/core';
import { renderDocumentToHtml } from '../src/index.js';

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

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
  return enc(parts.join(''));
}

function renderPdf(doc: PdfDocumentIR): string {
  return renderDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }).html;
}

describe('PDF shadings and patterns HTML (Wave 3A)', () => {
  it('renders Type 3 radial sh fills as SVG radialGradient defs', () => {
    const pageStream = 'q 20 20 160 160 re W n /R1 sh Q';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Shading << /R1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${pageStream.length} >>\nstream\n${pageStream}\nendstream`,
      5:
        '<< /ShadingType 3 /ColorSpace /DeviceRGB /Coords [50 50 10 100 100 60] /Domain [0 1] /Extend [true true] /Function << /FunctionType 2 /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >> >>',
    });
    const html = renderPdf(parsePdf(bytes) as PdfDocumentIR);
    expect(html).toContain('<radialGradient');
    expect(html).toContain('gradientUnits="userSpaceOnUse"');
    expect(html).toContain('fill="url(#');
  });

  it('renders non-rectangular PDF clip paths as SVG clipPath path elements', () => {
    const pageStream = '50 100 m 150 100 100 160 c h W n 0 0 200 200 re f';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>',
      4: `<< /Length ${pageStream.length} >>\nstream\n${pageStream}\nendstream`,
    });
    const html = renderPdf(parsePdf(bytes) as PdfDocumentIR);
    expect(html).toContain('<clipPath');
    expect(html).toContain('clip-rule="nonzero"');
    expect(html).toContain('clip-path="url(#');
  });

  it('maps PDF ExtGState /BM to CSS mix-blend-mode on paths', () => {
    const pageStream = '/Gs1 gs 20 20 80 80 re f';
    const bytes = buildMinimalPdf({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /ExtGState << /Gs1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${pageStream.length} >>\nstream\n${pageStream}\nendstream`,
      5: '<< /Type /ExtGState /BM /Multiply >>',
    });
    const html = renderPdf(parsePdf(bytes) as PdfDocumentIR);
    expect(html).toContain('mix-blend-mode: multiply');
  });
});