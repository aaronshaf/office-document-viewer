import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectIRViolations } from '../src/ir/validate.js';
import { parsePdf, type PdfDocumentIR } from '../src/index.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');
const PUA_CHECK_RE = /[\uE000-\uF8FF]/;

const BENCH_PDFS = [
  'irs-form-1040.pdf',
  'irs-form-w9.pdf',
  'pdfjs-tracemonkey.pdf',
  'rfc9457-problem-details.pdf',
  'arxiv-2411-12035-dns-parsing.pdf',
] as const;

function load(name: string): PdfDocumentIR {
  const path = resolve(TEST_DOCS, name);
  expect(existsSync(path)).toBe(true);
  return parsePdf(readFileSync(path)) as PdfDocumentIR;
}

function blockTexts(doc: PdfDocumentIR, pageIndex: number): string[] {
  const page = doc.pages[pageIndex];
  if (page === undefined) return [];
  return page.blocks
    .filter((b) => b.kind === 'paragraph')
    .map((b) =>
      b.children
        .filter((c) => c.kind === 'text')
        .map((c) => (c.kind === 'text' ? c.text : ''))
        .join('')
        .trim(),
    )
    .filter((t) => t !== '');
}

function plainBlockText(doc: PdfDocumentIR, pageIndex: number): string {
  return blockTexts(doc, pageIndex).join('\n');
}

describe('PDF a11y inference', () => {
  it('irs-form-1040: phrase-assembled widget labels (not single-letter false positives)', () => {
    const doc = load('irs-form-1040.pdf');
    const widget = doc.pages
      .flatMap((p) => p.annotations)
      .find((a) => a.fieldName === 'topmostSubform[0].Page1[0].f1_01[0]');
    const phrase =
      'For the year Jan. 1–Dec. 31, 2026, or other tax year beginning';
    expect(widget?.inferredLabel).toBe(phrase);
    expect(widget?.inferredLabel).not.toBe('g');
    expect((doc.a11yInference?.formLabelsInferred ?? 0)).toBeGreaterThan(50);
  });

  it('pdfjs-tracemonkey: multi-column reading order and PUA-free figure summaries', () => {
    const doc = load('pdfjs-tracemonkey.pdf');
    expect(doc.a11yInference).toBeDefined();
    expect((doc.a11yInference?.multiColumnPages ?? 0)).toBeGreaterThanOrEqual(1);
    for (const page of doc.pages) {
      if (page.spanOrder !== undefined) {
        expect(new Set(page.spanOrder).size).toBe(page.textSpans.length);
        expect(page.spanOrder.length).toBe(page.textSpans.length);
      }
    }
    const figures = doc.pages.flatMap((p) => p.inferredFigures ?? []);
    expect(figures.length).toBeGreaterThan(0);
    for (const fig of figures) {
      expect(fig.summary).not.toMatch(PUA_CHECK_RE);
      if (fig.caption !== undefined) expect(fig.caption).not.toMatch(PUA_CHECK_RE);
    }
  });

  it('rfc9457-problem-details: filters running artifacts and infers lists, headings, and code blocks', () => {
    const doc = load('rfc9457-problem-details.pdf');
    const all = doc.pages.flatMap((_, i) => blockTexts(doc, i));
    expect(all.some((t) => /RFC 9457 Problem Details for HTTP APIs July 2023/i.test(t))).toBe(false);
    expect(all.some((t) => /Nottingham, et al\. Standards Track Page/i.test(t))).toBe(false);
    expect((doc.a11yInference?.artifactsFiltered ?? 0)).toBeGreaterThan(0);
    expect((doc.a11yInference?.listsInferred ?? 0)).toBeGreaterThan(0);
    expect((doc.a11yInference?.codeBlocksInferred ?? 0)).toBeGreaterThan(0);
    const codeParas = doc.pages.flatMap((p) =>
      p.blocks.filter((b) => b.kind === 'paragraph' && b.styleId === 'Code'),
    );
    expect(codeParas.some((b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && c.text.includes('\n')))).toBe(
      true,
    );
  });

  it('arxiv-2411-12035: multi-column page 2 and margin stamp not promoted to H1', () => {
    const doc = load('arxiv-2411-12035-dns-parsing.pdf');
    const texts = blockTexts(doc, 1);
    expect(texts.length).toBeGreaterThanOrEqual(8);
    expect((doc.a11yInference?.multiColumnPages ?? 0)).toBeGreaterThanOrEqual(1);
    const h1s = doc.pages.flatMap((p) =>
      p.blocks.filter((b) => b.kind === 'paragraph' && b.headingLevel === 1),
    );
    for (const h of h1s) {
      const text = h.children
        .filter((c) => c.kind === 'text')
        .map((c) => (c.kind === 'text' ? c.text : ''))
        .join('');
      expect(text.toLowerCase()).not.toMatch(/arxiv/);
    }
    expect(plainBlockText(doc, 1).length).toBeGreaterThan(200);
  });

  it('irs-form-w9 infers spatial labels when /TU is absent', () => {
    const doc = load('irs-form-w9.pdf');
    const labeled = doc.pages.flatMap((p) => p.annotations).filter((a) => a.inferredLabel !== undefined);
    expect(labeled.length).toBeGreaterThan(0);
    for (const a of labeled.slice(0, 15)) {
      expect((a.inferredLabel ?? '').length).toBeGreaterThan(1);
    }
  });
});

describe('PDF a11y IR invariants (bench PDFs)', () => {
  it.each(BENCH_PDFS)('%s has zero IR invariant violations', (name) => {
    const doc = load(name);
    expect(collectIRViolations(doc)).toEqual([]);
  });
});