import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadWasmMediaSync } from '@office-document-viewer/wasm-media';
import { parsePdf, type PdfDocumentIR } from '@office-document-viewer/core';
import { renderEmbeddedFontFaceCss, renderPdfDocumentToHtml } from '../src/pdfHtml.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');

beforeAll(() => {
  expect(loadWasmMediaSync()).toBeDefined();
});

function load(name: string): PdfDocumentIR {
  return parsePdf(new Uint8Array(readFileSync(resolve(TEST_DOCS, name)))) as PdfDocumentIR;
}

describe('PDF Type 1 OTF and horizontalScale rendering', () => {
  it('emits scaleX, data-pdf-sx, data-pdf-embedded, and @font-face for corpus fonts', () => {
    const w9Path = resolve(TEST_DOCS, 'irs-form-w9.pdf');
    const arxivPath = resolve(TEST_DOCS, 'arxiv-2411-12035-dns-parsing.pdf');
    expect(existsSync(w9Path)).toBe(true);
    expect(existsSync(arxivPath)).toBe(true);

    const w9 = load('irs-form-w9.pdf');
    const scaled = w9.pages.flatMap((p) => p.textSpans).find((s) => s.text.includes('Certification instructions.'));
    expect(scaled?.horizontalScale).toBeCloseTo(0.96, 2);

    const htmlW9 = renderPdfDocumentToHtml(w9, { mode: 'page-sheet', theme: 'light' }, new Map());
    expect(htmlW9).toContain('transform: scaleX(0.96)');
    expect(htmlW9).toContain('data-pdf-sx="0.96"');

    const arxiv = load('arxiv-2411-12035-dns-parsing.pdf');
    const embSpan = arxiv.pages.flatMap((p) => p.textSpans).find((s) => /^odv-pdf-emb-/i.test(s.fontFamily ?? ''));
    expect(embSpan).toBeDefined();

    const assetUrls = new Map(
      Object.entries(arxiv.assets).map(([id, a]) => [id, `data:${a.mimeType};base64,AA==`]),
    );
    const faceCss = renderEmbeddedFontFaceCss(arxiv, assetUrls);
    expect(faceCss).toMatch(/@font-face\{font-family: 'odv-pdf-emb-\d+'/);
    expect(faceCss).toContain("format('opentype')");

    const htmlArxiv = renderPdfDocumentToHtml(arxiv, { mode: 'page-sheet', theme: 'light' }, assetUrls);
    expect(htmlArxiv).toContain('data-pdf-embedded="1"');
    expect(htmlArxiv).toContain('odv-pdf-emb-');
  });
});