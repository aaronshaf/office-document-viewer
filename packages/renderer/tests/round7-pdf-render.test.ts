import { describe, expect, it } from 'vitest';
import type { PdfDocumentIR, PdfTextSpan } from '@office-document-viewer/core';
import { renderPdfDocumentToHtml } from '../src/pdfHtml.js';

function makeDoc(
  spans: readonly PdfTextSpan[],
  fonts: PdfDocumentIR['fonts'],
): PdfDocumentIR {
  const box = { x0: 0, y0: 0, x1: 612, y1: 792 };
  return {
    kind: 'pdf',
    format: 'pdf',
    pdfVersion: '1.7',
    metadata: {},
    fonts,
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    pages: [
      {
        pageNumber: 1,
        widthPt: 612,
        heightPt: 792,
        mediaBox: box,
        cropBox: box,
        rotateDeg: 0,
        userUnit: 1,
        textSpans: [...spans],
        paths: [],
        images: [],
        annotations: [],
        blocks: [],
      },
    ],
  };
}

describe('Round 7 PDF renderer parity: font weight, stretch, and fallback stacks', () => {
  it('emits weight 600 for Demi-only sans fonts and weight 900 + condensed for BlkCn-only fonts', () => {
    const doc = makeDoc(
      [
        { text: 'DemiTitle', xPt: 72, yPt: 100, fontSizePt: 14, fontFamily: 'Franklin Gothic', bold: true },
        { text: 'BlackCond', xPt: 72, yPt: 140, fontSizePt: 24, fontFamily: 'DisplayCond', bold: true },
      ],
      [
        { name: 'Franklin Gothic', altNames: ['MCXSQA+FranklinGothic-Demi'], genericFamily: 'sans-serif' },
        { name: 'DisplayCond', altNames: ['ZKUMQA+Display-BlkCn'], genericFamily: 'sans-serif' },
      ],
    );
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, new Map());
    expect(html).toContain('font-weight: 600');
    expect(html).toContain('font-weight: 900');
    expect(html).toContain('font-stretch: condensed');
    expect(html).toContain('&#39;Liberation Sans&#39;');
  });

  it('uses Liberation Mono fallback for fixed-pitch PDF fonts', () => {
    const doc = makeDoc(
      [{ text: 'www.example.com', xPt: 72, yPt: 100, fontSizePt: 8, fontFamily: 'SFTT0800' }],
      [{ name: 'SFTT0800', altNames: ['PCFSJK+SFTT0800'], pitch: 'fixed', genericFamily: 'monospace' }],
    );
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, new Map());
    expect(html).toContain('&#39;SFTT0800&#39;, &#39;Liberation Mono&#39;, &#39;DejaVu Sans Mono&#39;, monospace');
  });

  it('positions per-glyph tracked spans at exact left coordinates without combined tracking target width', () => {
    const doc = makeDoc(
      [
        { text: 'O', xPt: 40.535, yPt: 82.865, fontSizePt: 8.966, fontFamily: 'Lato', bold: true, widthPt: 6.97 },
        { text: 'R', xPt: 49.3, yPt: 82.865, fontSizePt: 8.966, fontFamily: 'Lato', bold: true, widthPt: 5.56 },
        { text: 'I', xPt: 56.65, yPt: 82.865, fontSizePt: 8.966, fontFamily: 'Lato', bold: true, widthPt: 2.72 },
        { text: 'G', xPt: 61.16, yPt: 82.865, fontSizePt: 8.966, fontFamily: 'Lato', bold: true, widthPt: 6.45 },
      ],
      [{ name: 'Lato', genericFamily: 'sans-serif' }],
    );
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, new Map());
    expect(html).toContain('left: 40.535pt');
    expect(html).toContain('left: 49.3pt');
    expect(html).toContain('data-pdf-target-w="6.97"');
    expect(html).toContain('data-pdf-target-w="5.56"');
    expect(html).not.toContain('data-pdf-target-w="27.69"');
  });
});
