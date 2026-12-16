import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR, type PdfImagePlacement } from '@office-document-viewer/core';
import { renderPdfDocumentToHtml } from '../src/pdfHtml.js';

const PDFJS = resolve(import.meta.dirname, '../../../tools/validation/corpus/pdfjs');

function assetMapFor(doc: PdfDocumentIR): Map<string, string> {
  const m = new Map<string, string>();
  for (const id of Object.keys(doc.assets)) {
    m.set(id, `data:image/png;base64,${id}`);
  }
  return m;
}

function docWithImages(images: readonly PdfImagePlacement[]): PdfDocumentIR {
  const box = { x0: 0, y0: 0, x1: 220, y1: 220 };
  return {
    kind: 'pdf',
    format: 'pdf',
    pdfVersion: '1.7',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: { img: { id: 'img', mimeType: 'image/png', bytes: new Uint8Array([0]) } },
    diagnostics: [],
    pages: [
      {
        pageNumber: 1,
        widthPt: 220,
        heightPt: 220,
        mediaBox: box,
        cropBox: box,
        rotateDeg: 0,
        userUnit: 1,
        textSpans: [],
        paths: [],
        images: [...images],
        annotations: [],
        blocks: [],
      },
    ],
  };
}

describe('PDF Wave 8A graphics (renderer)', () => {
  it('emits SVG text clip paths for Tr=7 clips instead of bounding-box rects only', () => {
    const bytes = new Uint8Array(readFileSync(resolve(PDFJS, 'text_clip_cff_cid.pdf')));
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, assetMapFor(doc));
    expect(html).toContain('<clipPath');
    expect(html).toContain('<text ');
    expect(html).not.toMatch(/clipPath[^>]*><rect[^>]*><\/clipPath>/);
  });

  it('emits pixelated SVG images for heavily upscaled non-interpolated rasters', () => {
    const doc = docWithImages([
      {
        assetId: 'img',
        xPt: 10,
        yPt: 10,
        widthPt: 100,
        heightPt: 100,
        pixelWidth: 32,
        pixelHeight: 32,
      },
    ]);
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, assetMapFor(doc));
    expect(html).toContain('image-rendering="pixelated"');
    expect(html).toContain('image-rendering: pixelated');
    expect(html).toContain('class="odv-pdf-image"');
  });

  it('renders function-based shading pages with raster figure images', () => {
    const bytes = new Uint8Array(readFileSync(resolve(PDFJS, 'function_based_shading.pdf')));
    const doc = parsePdf(bytes) as PdfDocumentIR;
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, assetMapFor(doc));
    expect((html.match(/class="odv-pdf-image"/g) ?? []).length).toBeGreaterThanOrEqual(9);
  }, 20_000);
});