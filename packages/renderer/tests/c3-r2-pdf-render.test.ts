import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR, type PdfImagePlacement } from '@office-document-viewer/core';
import { renderPdfDocumentToHtml } from '../src/pdfHtml.js';

function docWithImages(images: readonly PdfImagePlacement[]): PdfDocumentIR {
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
        paths: [],
        images: [...images],
        annotations: [],
        blocks: [],
      },
    ],
  };
}

describe('Campaign 3 R2 PDF renderer: image blend modes & clip-path', () => {
  it('emits mix-blend-mode on blended images', () => {
    const doc = docWithImages([
      {
        assetId: 'img-a',
        xPt: 10,
        yPt: 10,
        widthPt: 100,
        heightPt: 80,
        blendMode: 'Screen',
      },
    ]);
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, new Map([['img-a', '/a.png']]));
    expect(html).toContain('class="odv-pdf-image"');
    expect(html).toContain('mix-blend-mode: screen');
  });

  it('emits clip-path inset on images clipped to an active clip region', () => {
    const doc = docWithImages([
      {
        assetId: 'img-b',
        xPt: 50,
        yPt: 50,
        widthPt: 200,
        heightPt: 200,
        clipRect: [100, 100, 300, 300],
      },
    ]);
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, new Map([['img-b', '/b.png']]));
    expect(html).toContain('clip-path: inset(50pt 0pt 0pt 50pt)');
  });

  it('parses pdfjs-blendmode and emits mix-blend-mode on image tags', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const path = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents/pdfjs-blendmode.pdf');
    expect(existsSync(path)).toBe(true);
    const parsed = parsePdf(new Uint8Array(readFileSync(path))) as PdfDocumentIR;
    const urls = new Map(Object.keys(parsed.assets).map((id) => [id, `/${id}.png`]));
    const html = renderPdfDocumentToHtml(parsed, { mode: 'page-sheet', theme: 'light' }, urls);
    const blendAttrs = html.match(/mix-blend-mode: [a-z-]+/g) ?? [];
    expect(blendAttrs.length).toBeGreaterThanOrEqual(15);
    expect(parsed.pages[0]!.images).toHaveLength(32);
    expect(blendAttrs.some((s) => s.includes('multiply') || s.includes('screen') || s.includes('overlay'))).toBe(true);
  });
});