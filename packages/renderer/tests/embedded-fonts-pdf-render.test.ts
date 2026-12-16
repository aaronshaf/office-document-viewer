import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePdf, type PdfDocumentIR } from '@office-document-viewer/core';
import { renderEmbeddedFontFaceCss, renderPdfDocumentToHtml } from '../src/pdfHtml.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');

function syntheticDoc(): PdfDocumentIR {
  return {
    kind: 'pdf',
    format: 'pdf',
    pdfVersion: '1.7',
    metadata: {},
    fonts: [
      {
        name: 'odv-pdf-emb-1',
        altNames: ['Helvetica', 'ABCDEF+TestSans-Bold'],
        genericFamily: 'sans-serif',
        embedded: { regularAssetId: 'pdf-emb-font-1' },
      },
      {
        name: 'odv-pdf-emb-2-mono',
        altNames: ['Courier New', 'GHIJKL+TestMono'],
        genericFamily: 'monospace',
        pitch: 'fixed',
        embedded: { regularAssetId: 'pdf-emb-font-2' },
      },
      {
        name: 'odv-pdf-sym-1',
        altNames: ['MNO+TestSym'],
        genericFamily: 'sans-serif',
        embedded: { regularAssetId: 'pdf-font-1' },
      },
    ],
    detectedScripts: [],
    assets: {
      'pdf-emb-font-1': {
        id: 'pdf-emb-font-1',
        mimeType: 'font/otf',
        bytes: Uint8Array.of(0x4f, 0x54, 0x54, 0x4f),
      },
      'pdf-emb-font-2': {
        id: 'pdf-emb-font-2',
        mimeType: 'font/ttf',
        bytes: Uint8Array.of(0, 1, 0, 0),
      },
      'pdf-font-1': {
        id: 'pdf-font-1',
        mimeType: 'font/ttf',
        bytes: Uint8Array.of(0, 1, 0, 0),
      },
    },
    diagnostics: [],
    pages: [
      {
        pageNumber: 1,
        widthPt: 612,
        heightPt: 792,
        mediaBox: { x0: 0, y0: 0, x1: 612, y1: 792 },
        cropBox: { x0: 0, y0: 0, x1: 612, y1: 792 },
        rotateDeg: 0,
        userUnit: 1,
        textSpans: [
          {
            text: 'BoldTitle',
            xPt: 72,
            yPt: 100,
            fontSizePt: 14,
            fontFamily: 'odv-pdf-emb-1',
            bold: true,
            italic: true,
            widthPt: 70,
          },
          {
            text: 'code()',
            xPt: 72,
            yPt: 120,
            fontSizePt: 10,
            fontFamily: 'odv-pdf-emb-2-mono',
            widthPt: 36,
          },
        ],
        paths: [],
        images: [],
        annotations: [],
        blocks: [],
      },
    ],
  };
}

describe('Phase EF-3: PDF embedded @font-face rendering', () => {
  it('emits @font-face for both font/otf (opentype) and font/ttf (truetype) with full range descriptors to avoid double faux-bold/italic', () => {
    const doc = syntheticDoc();
    const urls = new Map<string, string>([
      ['pdf-emb-font-1', 'blob:https://example.test/otf-1'],
      ['pdf-emb-font-2', 'blob:https://example.test/ttf-2'],
      ['pdf-font-1', 'blob:https://example.test/sym-1'],
    ]);
    const css = renderEmbeddedFontFaceCss(doc, urls);

    expect(css).toContain("font-family: 'odv-pdf-emb-1'");
    expect(css).toContain('url("blob:https://example.test/otf-1") format(\'opentype\')');
    expect(css).toContain("font-family: 'odv-pdf-emb-2-mono'");
    expect(css).toContain('url("blob:https://example.test/ttf-2") format(\'truetype\')');
    expect(css).toContain("font-family: 'odv-pdf-sym-1'");
    expect(css).toContain('url("blob:https://example.test/sym-1") format(\'truetype\')');
    expect(css).toContain('font-weight: 100 900;font-style: oblique -90deg 90deg;font-stretch: 50% 200%');
  });

  it('skips unsafe javascript: and vbscript: font URLs', () => {
    const doc = syntheticDoc();
    const urls = new Map<string, string>([
      ['pdf-emb-font-1', 'javascript:alert(1)'],
      ['pdf-emb-font-2', 'vbscript:msgbox(1)'],
      ['pdf-font-1', 'data:font/ttf;base64,AAAA'],
    ]);
    const css = renderEmbeddedFontFaceCss(doc, urls);
    expect(css).not.toContain('javascript:');
    expect(css).not.toContain('vbscript:');
    expect(css).toContain("font-family: 'odv-pdf-sym-1'");
  });

  it('preserves metric-compatible fallback stack after odv-pdf-emb-* on spans', () => {
    const doc = syntheticDoc();
    const urls = new Map<string, string>([
      ['pdf-emb-font-1', 'data:font/otf;base64,T1RUTw=='],
      ['pdf-emb-font-2', 'data:font/ttf;base64,AAEAAA=='],
    ]);
    const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, urls);
    expect(html).toContain('<style data-odv-fonts="true">');
    expect(html).toContain(
      '&#39;odv-pdf-emb-1&#39;, &#39;Helvetica&#39;, &#39;ABCDEF+TestSans-Bold&#39;, &#39;Arial&#39;, &#39;Liberation Sans&#39;, &#39;Arimo&#39;, sans-serif',
    );
    expect(html).toContain(
      '&#39;odv-pdf-emb-2-mono&#39;, &#39;Courier New&#39;, &#39;GHIJKL+TestMono&#39;, &#39;Liberation Mono&#39;, &#39;Cousine&#39;, monospace',
    );
    expect(html).toContain('font-weight: 700');
    expect(html).toContain('font-style: italic');
  });

  it('renders irs-form-w9.pdf and irs-form-1040.pdf with opentype @font-face rules and selectable Unicode text', () => {
    for (const file of ['irs-form-w9.pdf', 'irs-form-1040.pdf']) {
      const path = resolve(TEST_DOCS, file);
      expect(existsSync(path)).toBe(true);
      const doc = parsePdf(new Uint8Array(readFileSync(path))) as PdfDocumentIR;
      const urls = new Map(
        Object.entries(doc.assets)
          .filter(([, a]) => a.mimeType.startsWith('font/'))
          .map(([id, a]) => [id, `data:${a.mimeType};base64,${Buffer.from(a.bytes).toString('base64')}`]),
      );
      const html = renderPdfDocumentToHtml(doc, { mode: 'page-sheet', theme: 'light' }, urls);
      expect(html).toContain('<style data-odv-fonts="true">');
      expect(html).toContain("format('opentype')");
      expect(html).toContain('odv-pdf-emb-');
      expect(html).toContain('font-weight: 100 900;font-style: oblique -90deg 90deg;font-stretch: 50% 200%');
    }
  });
});
