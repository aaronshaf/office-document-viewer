import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR, type PdfPathOp } from '@office-document-viewer/core';
import { renderPdfDocumentToHtml, renderEmbeddedFontFaceCss } from '../src/pdfHtml.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');

describe('Campaign 3 R8 PDF charts render parity', () => {
  it('emits @font-face for odv-pdf-sym families and linearGradient fills in SVG', () => {
    const path = resolve(TEST_DOCS, 'pdfjs-tracemonkey.pdf');
    expect(existsSync(path)).toBe(true);
    const doc = parsePdf(new Uint8Array(readFileSync(path))) as PdfDocumentIR;
    const sym = doc.fonts.find((f) => /^odv-pdf-sym-\d+$/i.test(f.name));
    expect(sym).toBeDefined();
    const assetId = sym!.embedded?.regularAssetId;
    expect(assetId).toBeDefined();
    const urls = new Map(
      Object.entries(doc.assets).map(([id, a]) => [
        id,
        id === assetId ? `data:font/ttf;base64,${Buffer.from(a.bytes).toString('base64')}` : `/${id}`,
      ]),
    );
    const css = renderEmbeddedFontFaceCss(doc, urls);
    expect(css).toContain(sym!.name);
    expect(css).toContain('font/ttf');
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, urls);
    expect(html).toContain('<style data-odv-fonts="true">');
    expect(html).toContain('linearGradient');
    expect(html).toContain('gradientUnits="userSpaceOnUse"');
    expect(html).toContain(sym!.name);
  });

  it('renders synthetic axial shading paths with url(#...) gradient fills', () => {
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
          widthPt: 200,
          heightPt: 200,
          mediaBox: { x0: 0, y0: 0, x1: 200, y1: 200 },
          cropBox: { x0: 0, y0: 0, x1: 200, y1: 200 },
          rotateDeg: 0,
          userUnit: 1,
          textSpans: [],
          paths: [
            {
              d: 'M0 0L200 0L200 200L0 200Z',
              fillGradient: {
                x1: 0,
                y1: 100,
                x2: 200,
                y2: 100,
                stops: [
                  { offset: 0, color: '#0000ff' },
                  { offset: 1, color: '#ff0000' },
                ],
              },
            } satisfies PdfPathOp,
          ],
          images: [],
          annotations: [],
          blocks: [],
        },
      ],
    };
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, new Map());
    expect(html).toContain('odv-pg-1-');
    expect(html).toContain('fill="url(#odv-pg-1-');
    expect(html).toContain('stop-color="#0000ff"');
  });
});