import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument, type FlowDocumentIR, type PageSetup, type ParagraphBlock } from '@office-document-viewer/core';
import { createHeuristicMeasureAdapter, paginateDocument } from '@office-document-viewer/paginator';
import { getBaseStylesheet, renderDocumentToHtml } from '../src/index.js';

const setup = (heightPt = 172, extra: Partial<PageSetup> = {}): PageSetup => ({
  widthPt: 612,
  heightPt,
  orientation: 'portrait',
  marginsPt: { top: 36, right: 72, bottom: 36, left: 72 },
  headerDistancePt: 18,
  footerDistancePt: 18,
  columns: 1,
  differentFirstPage: false,
  evenAndOddHeaders: false,
  ...extra,
});

const para = (
  text: string,
  opts: {
    style?: ParagraphBlock['style'];
    pagination?: ParagraphBlock['pagination'];
  } = {},
): ParagraphBlock => ({
  kind: 'paragraph',
  style: opts.style ?? {},
  pagination: opts.pagination ?? {},
  children: [{ kind: 'text', text, style: {} }],
});

const docOf = (sections: FlowDocumentIR['sections']): FlowDocumentIR => ({
  kind: 'flow',
  format: 'docx',
  metadata: {},
  fonts: [],
  detectedScripts: [],
  assets: {},
  diagnostics: [],
  footnotes: {},
  sections,
});

const ROOT = resolve(import.meta.dirname, '../../..');
const PUBLIC_DOCS = resolve(ROOT, 'apps/viewer/public/test-documents');

function pageChunk(html: string, pageNumber: number): string {
  const parts = html.split('class="odv-page"');
  return parts.find((chunk) => chunk.includes(`data-page-number="${pageNumber}"`)) ?? '';
}

describe('ECMA-376 §17.3.1.33 section-start spaceBefore rendering', () => {
  it('suppresses DOCX margin-top on every page except section-start content pages', () => {
    const css = getBaseStylesheet('light');
    expect(css).toContain(
      ".odv-root[data-format='docx'] .odv-mode-paginated .odv-page:not([data-section-start='true']) .odv-page-body > .odv-section-body:first-child > :first-child",
    );
    expect(css).not.toContain(".odv-page:not([data-page-number='1'])");
  });

  it('marks section-start pages and explicit pageBreakBefore as hard, overflow as soft', () => {
    const m = createHeuristicMeasureAdapter();
    const fillers = Array.from({ length: 5 }, (_, i) =>
      para(`F${i}`, { style: { lineHeightRule: 'exact', lineHeightPt: 20 } }),
    );
    const heading = para('CHAPTER', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 30, spaceAfterPt: 0 },
    });
    const extra = para('MORE', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 0, spaceAfterPt: 0 },
    });
    const doc = docOf([
      { id: 's0', pageSetup: setup(), blocks: fillers },
      { id: 's1', pageSetup: setup(), blocks: [heading, extra] },
    ]);
    const paginated = paginateDocument(doc, m);
    const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
    const sec0 = html.split('data-section-index="0"')[1] ?? '';
    const sec1 = html.split('data-section-index="1"')[1]?.split('data-section-index="')[0] ?? '';
    expect(sec1).toContain('data-section-start="true"');
    expect(sec1).toContain('data-hard-page-start="true"');
    expect(sec1).not.toContain('data-soft-continuation="true"');
    expect(sec0).not.toContain('data-soft-continuation="true"');

    const overflowFillers = Array.from({ length: 4 }, (_, i) =>
      para(`F${i}`, { style: { lineHeightRule: 'exact', lineHeightPt: 20 } }),
    );
    const tall = para('NEXT', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 30, spaceAfterPt: 0 },
    });
    const more = para('MORE', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 0, spaceAfterPt: 0 },
    });
    const softDoc = docOf([{ id: 's0', pageSetup: setup(), blocks: [...overflowFillers, tall, more] }]);
    const softPaginated = paginateDocument(softDoc, m);
    expect(softPaginated.pages).toHaveLength(2);
    const softHtml = renderDocumentToHtml(softDoc, { mode: 'paginated', paginated: softPaginated }).html;
    const p2 = pageChunk(softHtml, 2);
    expect(p2).toContain('data-soft-continuation="true"');
    expect(p2).not.toContain('data-section-start="true"');

    const hardDoc = docOf([
      {
        id: 's0',
        pageSetup: setup(),
        blocks: [
          para('A', { style: { lineHeightRule: 'exact', lineHeightPt: 20 } }),
          para('B', {
            style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 30 },
            pagination: { pageBreakBefore: true },
          }),
        ],
      },
    ]);
    const hardPaginated = paginateDocument(hardDoc, m);
    const hardHtml = renderDocumentToHtml(hardDoc, { mode: 'paginated', paginated: hardPaginated }).html;
    const hardP2 = pageChunk(hardHtml, 2);
    expect(hardP2).toContain('data-hard-page-start="true"');
    expect(hardP2).not.toContain('data-section-start="true"');
  });

  it('honors paginator sectionStart when rendering a single page (visual capture)', () => {
    const m = createHeuristicMeasureAdapter();
    const doc = docOf([
      {
        id: 's0',
        pageSetup: setup(),
        blocks: [
          para('A', { style: { lineHeightRule: 'exact', lineHeightPt: 20 } }),
          para('B', {
            style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 30 },
            pagination: { pageBreakBefore: true },
          }),
        ],
      },
    ]);
    const paginated = paginateDocument(doc, m);
    expect(paginated.pages).toHaveLength(2);
    const { html } = renderDocumentToHtml(doc, {
      mode: 'paginated',
      paginated: { ...paginated, pages: [paginated.pages[1]!] },
    });
    expect(html).not.toContain('data-section-start="true"');
    expect(html).toContain('data-hard-page-start="true"');
  });

  it('marks UCL Preface and chapter openers as section-start, not soft continuation', () => {
    const path = resolve(PUBLIC_DOCS, 'ucl-thesis-template.docx');
    if (!existsSync(path)) return;
    const ir = parseDocument(new Uint8Array(readFileSync(path)));
    if (ir.kind !== 'flow') return;
    const paginated = paginateDocument(ir, createHeuristicMeasureAdapter());
    const { html } = renderDocumentToHtml(ir, { mode: 'paginated', paginated });
    const sectionIndex = new Map(ir.sections.map((s, i) => [s.id, i]));
    const openers = new Set(['Preface', 'Introduction', 'Chapter 2', 'Discussion']);
    const seen = new Set<string>();
    for (const page of paginated.pages) {
      const first = page.blocks[0];
      if (first?.kind !== 'paragraph') continue;
      const text = first.children
        .filter((c) => c.kind === 'text')
        .map((c) => c.text)
        .join('');
      if (!openers.has(text) || seen.has(text)) continue;
      seen.add(text);
      const idx = sectionIndex.get(page.sectionId);
      const marker = `data-section-index="${idx}"`;
      const chunks = html.split('class="odv-page"').filter((chunk) => chunk.includes(marker));
      const contentChunk = chunks.find((chunk) => chunk.includes(`>${text}<`) || chunk.includes(text)) ?? '';
      expect(contentChunk, text).toContain('data-section-start="true"');
      expect(contentChunk, text).not.toContain('data-soft-continuation="true"');
    }
    expect(seen.size).toBe(openers.size);
  });
});
