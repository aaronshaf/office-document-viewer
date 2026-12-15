import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR, type PdfImagePlacement, type PdfPathOp } from '@office-document-viewer/core';
import { renderPdfDocumentToHtml } from '../src/pdfHtml.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');

function docWithGraphics(
  paths: readonly (PdfPathOp & { _z?: number })[],
  images: readonly (PdfImagePlacement & { _z?: number })[],
): PdfDocumentIR {
  const box = { x0: 0, y0: 0, x1: 612, y1: 792 };
  return {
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
        paths: [...paths],
        images: [...images],
        annotations: [],
        blocks: [],
      },
    ],
  };
}

describe('Campaign 3 R3 PDF deep renderer parity', () => {
  it('preserves ISO 32000-1 §8.2 painter order by interleaving SVG runs and images when paths paint after images', () => {
    const doc = docWithGraphics(
      [
        { d: 'M0 0L100 0L100 100L0 100Z', fill: '#ffffff', _z: 0 },
        { d: 'M20 20L80 20L80 80L20 80Z', fill: '#ebebeb', _z: 2 },
      ],
      [{ assetId: 'shadow', xPt: 10, yPt: 10, widthPt: 80, heightPt: 80, _z: 1 }],
    );
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, new Map([['shadow', '/s.png']]));
    const firstSvg = html.indexOf('M0 0L100 0');
    const imgPos = html.indexOf('class="odv-pdf-image"');
    const secondSvg = html.indexOf('M20 20L80 20');
    expect(firstSvg).toBeGreaterThan(-1);
    expect(imgPos).toBeGreaterThan(firstSvg);
    expect(secondSvg).toBeGreaterThan(imgPos);
    expect(html).toContain('z-index: 1');
  });

  it('renders pdfjs-tracemonkey page 2 drop-shadow images before the pill-box vector SVG layer', () => {
    const path = resolve(TEST_DOCS, 'pdfjs-tracemonkey.pdf');
    expect(existsSync(path)).toBe(true);
    const doc = parsePdf(new Uint8Array(readFileSync(path))) as PdfDocumentIR;
    const urls = new Map(Object.keys(doc.assets).map((id) => [id, `/${id}.png`]));
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, urls);
    const page2 = html.split('data-page-number="2"')[1]?.split('data-page-number=')[0] ?? '';
    const firstImg = page2.indexOf('class="odv-pdf-image"');
    const pillBox = page2.indexOf('#ebebeb');
    expect(firstImg).toBeGreaterThan(-1);
    expect(pillBox).toBeGreaterThan(firstImg);
  });

  it('renders pdfjs-colorkeymask as an image without a neutral-grey fallback rectangle', () => {
    const path = resolve(TEST_DOCS, 'pdfjs-colorkeymask.pdf');
    expect(existsSync(path)).toBe(true);
    const doc = parsePdf(new Uint8Array(readFileSync(path))) as PdfDocumentIR;
    const urls = new Map(Object.keys(doc.assets).map((id) => [id, `/${id}.png`]));
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, urls);
    expect(html).toContain('class="odv-pdf-image"');
    expect(html).not.toContain('#808080');
  });

  it('renders irs-form-1040 black, condensed, and outline variants and canvas-vectors Noto Sans + bold/italic', () => {
    const irsPath = resolve(TEST_DOCS, 'irs-form-1040.pdf');
    if (existsSync(irsPath)) {
      const irs = parsePdf(new Uint8Array(readFileSync(irsPath))) as PdfDocumentIR;
      const html = renderPdfDocumentToHtml(irs, { mode: 'page-sheet', theme: 'light' }, new Map());
      expect(html).toContain('font-weight: 900');
      expect(html).toContain('font-stretch: condensed');
      // With WASM CFF->OTF embedded fonts active, the hollow "1040" uses its real embedded outline glyphs
      // (odv-pdf-emb-*); when embedded fonts are unavailable, it falls back to -webkit-text-stroke.
      expect(html.includes('odv-pdf-emb-') || html.includes('-webkit-text-stroke:')).toBe(true);
    }
    const cvPath = resolve(TEST_DOCS, 'pdfjs-canvas-vectors.pdf');
    if (existsSync(cvPath)) {
      const cv = parsePdf(new Uint8Array(readFileSync(cvPath))) as PdfDocumentIR;
      const html = renderPdfDocumentToHtml(cv, { mode: 'page-sheet', theme: 'light' }, new Map());
      expect(html).toContain('&#39;Noto Sans&#39;');
      expect(html).toContain('font-weight: 700');
      expect(html).toContain('font-style: italic');
    }
  });
});
