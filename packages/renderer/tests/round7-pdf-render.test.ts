import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR, type PdfTextSpan } from '@office-document-viewer/core';
import { renderPdfDocumentToHtml } from '../src/pdfHtml.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');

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

  it('emits SVG clipPath defs and clip-path on compound clipped border paths (rfc9457 page 4)', () => {
    const path = resolve(TEST_DOCS, 'rfc9457-problem-details.pdf');
    expect(existsSync(path)).toBe(true);
    const doc = parsePdf(new Uint8Array(readFileSync(path))) as PdfDocumentIR;
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, new Map());
    const pageChunk = html.split('data-page-number="4"')[1]?.split('data-page-number=')[0] ?? '';
    expect(pageChunk).toContain('<defs><clipPath id="odv-pc-4-0"');
    expect(pageChunk).toContain('clip-path="url(#odv-pc-4-0)"');
    expect((pageChunk.match(/clip-path="url\(#odv-pc-4-/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('emits clipPath for paths carrying clipRect in IR', () => {
    const box = { x0: 0, y0: 0, x1: 612, y1: 792 };
    const doc: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      pdfVersion: '1.7',
      metadata: {},
      fonts: [],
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
          textSpans: [],
          paths: [
            {
              d: 'M0 0L300 0L300 300L0 300Z',
              stroke: '#000000',
              strokeWidthPt: 1,
              clipRect: [50, 50, 250, 250],
            },
          ],
          images: [],
          annotations: [],
          blocks: [],
        },
      ],
    };
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, new Map());
    expect(html).toContain('<defs><clipPath id="odv-pc-1-0"');
    expect(html).toContain('clip-path="url(#odv-pc-1-0)"');
  });
});
