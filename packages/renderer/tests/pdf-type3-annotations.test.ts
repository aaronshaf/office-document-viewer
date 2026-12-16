import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR } from '@office-document-viewer/core';
import { renderDocumentToHtml } from '../src/index.js';

function renderPdf(doc: PdfDocumentIR): string {
  return renderDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }).html;
}

const PDFJS = resolve(import.meta.dirname, '../../../tools/validation/corpus/pdfjs');

describe('PDF annotation & pattern HTML (Wave 3B/3C)', () => {
  it('renders blocked file links with a visible green border', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(PDFJS, 'file_url_link.pdf')))) as PdfDocumentIR;
    const html = renderPdf(doc);
    expect(html).toContain('odv-pdf-annot-link');
    expect(html).toContain('border: 1pt solid #00ff00');
  });

  it('renders pages that include stamp annotations in the annot layer', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(PDFJS, 'red_stamp.pdf')))) as PdfDocumentIR;
    const html = renderPdf(doc);
    expect(html).toContain('odv-pdf-annot-stamp');
  });

  it('emits radial gradient defs for shadings without breaking tiling pattern fills', () => {
    const doc = parsePdf(new Uint8Array(readFileSync(resolve(PDFJS, 'tiling-pattern-fold-order.pdf')))) as PdfDocumentIR;
    const html = renderPdf(doc);
    expect(html).toContain('#ff0000');
    expect(html).toContain('#0000ff');
  });
});