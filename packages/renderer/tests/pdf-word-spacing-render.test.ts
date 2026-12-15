import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadWasmMediaSync } from '@office-document-viewer/wasm-media';
import { parsePdf, type PdfDocumentIR, type PdfTextSpan } from '@office-document-viewer/core';
import { fitPdfTextLayerWidths } from '../src/index.js';
import { renderPdfDocumentToHtml } from '../src/pdfHtml.js';

/** ISO 32000-1 §9.3.3 / §9.4.3: `PdfTextSpan.wordSpacingPt` -> CSS `word-spacing` on `.odv-pdf-span`. */

const DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');
const PT_TO_PX = 96 / 72;

beforeAll(() => {
  expect(loadWasmMediaSync()).toBeDefined();
});

function pdfDoc(spans: readonly PdfTextSpan[]): PdfDocumentIR {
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
        textSpans: spans,
        paths: [],
        images: [],
        annotations: [],
        blocks: [],
      },
    ],
  };
}

function spanTag(spans: readonly PdfTextSpan[]): string {
  const html = renderPdfDocumentToHtml(pdfDoc(spans), { mode: 'page-sheet', theme: 'light' }, new Map());
  const match = /<span class="odv-pdf-span[^"]*"[^>]*>/.exec(html);
  expect(match).not.toBeNull();
  return match![0]!;
}

function base(extra: Partial<PdfTextSpan> = {}): PdfTextSpan {
  return { text: 'one two three four', xPt: 72, yPt: 700, fontSizePt: 10, widthPt: 90, ...extra };
}

describe('PDF word-spacing rendering', () => {
  it('emits word-spacing in pt on .odv-pdf-span when wordSpacingPt is set', () => {
    expect(spanTag([base({ wordSpacingPt: 1.22 })])).toContain('word-spacing: 1.22pt');
    expect(spanTag([base({ wordSpacingPt: -0.368 })])).toContain('word-spacing: -0.368pt');
  });

  it('omits word-spacing when wordSpacingPt is undefined', () => {
    expect(spanTag([base()])).not.toContain('word-spacing');
  });

  it('divides out horizontalScale because CSS word-spacing precedes the scaleX transform', () => {
    // 2pt on the page under scaleX(0.5) needs 4pt of pre-transform CSS word-spacing.
    const tag = spanTag([base({ wordSpacingPt: 2, horizontalScale: 0.5 })]);
    expect(tag).toContain('word-spacing: 4pt');
    expect(tag).toContain('transform: scaleX(0.5)');
  });

  it('lets fitPdfTextLayerWidths leave scaleX untouched when word-spacing already lands within the tolerance', () => {
    const spaces = 3;
    const targetPx = 90 * PT_TO_PX;
    const shortfallPx = 8; // glyph run + the fallback font's own spaces fall 8px (~6.7%) short of the PDF /Widths run
    /** Natural laid-out width of the rendered span: the short run plus whatever CSS word-spacing the tag carries. */
    const naturalPx = (tag: string): number => {
      const m = /word-spacing:\s*(-?[\d.]+)pt/.exec(tag);
      return targetPx - shortfallPx + (m ? spaces * Number(m[1]) * PT_TO_PX : 0);
    };
    const fit = (tag: string): string => {
      const el = {
        className: 'odv-pdf-span',
        textContent: 'one two three four',
        style: { transform: '' },
        dataset: { pdfTargetW: '90', pdfFs: '10' } as Record<string, string | undefined>,
        getBoundingClientRect: () => ({ width: naturalPx(tag) }),
      };
      const page = {
        className: 'odv-pdf-page',
        style: { width: '612pt' },
        getBoundingClientRect: () => ({ width: 612 * PT_TO_PX }),
        querySelectorAll: () => [el],
      };
      const root = { querySelectorAll: () => [page], className: '' };
      fitPdfTextLayerWidths(root as unknown as HTMLElement);
      return el.style.transform;
    };
    // No word-spacing: the whole run is stretched, distorting every glyph.
    expect(fit(spanTag([base()]))).toMatch(/^scaleX\(1\.0\d+\)$/);
    // With the recorded per-space stretch the natural width matches the target: scaleX stays at identity.
    const wsPt = shortfallPx / PT_TO_PX / spaces;
    expect(fit(spanTag([base({ wordSpacingPt: wsPt })]))).toBe('');
  });
});

describe('PDF word-spacing rendering on corpus PDFs', () => {
  const have = (name: string): boolean => existsSync(resolve(DOCS, name));
  const load = (name: string): PdfDocumentIR =>
    parsePdf(new Uint8Array(readFileSync(resolve(DOCS, name)))) as PdfDocumentIR;

  it.skipIf(!have('pdfjs-tracemonkey.pdf'))('tracemonkey p2 body lines carry word-spacing', () => {
    const doc = load('pdfjs-tracemonkey.pdf');
    const one: PdfDocumentIR = { ...doc, pages: [doc.pages[1]!] };
    const html = renderPdfDocumentToHtml(one, { mode: 'page-sheet', theme: 'light' }, new Map());
    const count = (html.match(/word-spacing: -?[\d.]+pt/g) ?? []).length;
    expect(count).toBeGreaterThan(40);
  });

  it.skipIf(!have('irs-form-w9.pdf'))('fixed-pitch forms stay free of word-spacing noise on single-word spans', () => {
    const doc = load('irs-form-w9.pdf');
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, new Map());
    for (const m of html.matchAll(/<span class="odv-pdf-span[^"]*"[^>]*style="([^"]*word-spacing[^"]*)"[^>]*>([^<]*)</g)) {
      expect(m[2]).toContain(' ');
    }
  });
});
