import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument, type FlowDocumentIR, type PageSetup, type ParagraphBlock } from '@office-document-viewer/core';
import { createHeuristicMeasureAdapter, paginateDocument } from '../src/index.js';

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
  children: text.length === 0 ? [] : [{ kind: 'text', text, style: {} }],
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

const pageStartOf = (page: { readonly pageStart?: unknown } | undefined): 'soft' | 'hard' | undefined =>
  page?.pageStart === 'soft' || page?.pageStart === 'hard' ? page.pageStart : undefined;

const sectionStartOf = (page: { readonly sectionStart?: unknown } | undefined): boolean =>
  page?.sectionStart === true;

const ROOT = resolve(import.meta.dirname, '../../..');
const PUBLIC_DOCS = resolve(ROOT, 'apps/viewer/public/test-documents');

describe('ECMA-376 §17.3.1.33 section-start spaceBefore', () => {
  const m = createHeuristicMeasureAdapter();

  it('keeps spaceBefore on a new section page so the heading consumes extra flow', () => {
    const fillers = Array.from({ length: 5 }, (_, i) =>
      para(`F${i}`, { style: { lineHeightRule: 'exact', lineHeightPt: 20 } }),
    );
    const heading = para('CHAPTER', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 30, spaceAfterPt: 0 },
    });
    const extra = para('MORE', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 0, spaceAfterPt: 0 },
    });
    const bulky = para('BULK', {
      style: { lineHeightRule: 'exact', lineHeightPt: 50, spaceBeforePt: 0, spaceAfterPt: 0 },
    });
    // Kept 30pt before: 50 + 20 + 50 = 120pt > 100pt → BULK moves to the next page.
    const res = paginateDocument(
      docOf([
        { id: 's0', pageSetup: setup(), blocks: fillers },
        { id: 's1', pageSetup: setup(), blocks: [heading, extra, bulky] },
      ]),
      m,
    );
    expect(res.pages.length).toBeGreaterThanOrEqual(3);
    expect(pageStartOf(res.pages[1])).toBe('hard');
    const chapterPage = res.pages.find((p) => p.sectionId === 's1' && p.blocks.length > 0);
    expect(chapterPage).toBeDefined();
    expect(pageStartOf(chapterPage)).toBe('hard');
    expect(sectionStartOf(chapterPage)).toBe(true);
    expect(chapterPage!.blocks).toHaveLength(2);
  });

  it('keeps spaceBefore after an oddPage blank verso (UCL chapter pattern)', () => {
    const title = para('TITLE', { style: { lineHeightRule: 'exact', lineHeightPt: 20 } });
    const heading = para('PREFACE', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 30, spaceAfterPt: 0 },
    });
    const extra = para('MORE', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 0, spaceAfterPt: 0 },
    });
    const bulky = para('BULK', {
      style: { lineHeightRule: 'exact', lineHeightPt: 50, spaceBeforePt: 0, spaceAfterPt: 0 },
    });
    const res = paginateDocument(
      docOf([
        { id: 's0', pageSetup: setup(), blocks: [title] },
        {
          id: 's1',
          pageSetup: setup(172, { sectionType: 'oddPage' }),
          blocks: [heading, extra, bulky],
        },
      ]),
      m,
    );
    const blank = res.pages.find((p) => p.sectionId === 's1' && p.blocks.length === 0);
    expect(blank).toBeDefined();
    const preface = res.pages.find((p) => p.sectionId === 's1' && p.blocks.length > 0);
    expect(preface).toBeDefined();
    expect(pageStartOf(preface)).toBe('hard');
    expect(sectionStartOf(preface)).toBe(true);
    expect(sectionStartOf(blank)).toBe(false);
    // Kept 30pt before still pushes BULK off the section-start page.
    expect(preface!.blocks).toHaveLength(2);
  });

  it('drops spaceBefore only after a soft overflow continuation', () => {
    const fillers = Array.from({ length: 4 }, (_, i) =>
      para(`F${i}`, { style: { lineHeightRule: 'exact', lineHeightPt: 20 } }),
    );
    const tall = para('NEXT', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 30, spaceAfterPt: 0 },
    });
    const extra = para('MORE', {
      style: { lineHeightRule: 'exact', lineHeightPt: 20, spaceBeforePt: 0, spaceAfterPt: 0 },
    });
    const res = paginateDocument(
      docOf([{ id: 's0', pageSetup: setup(), blocks: [...fillers, tall, extra] }]),
      m,
    );
    expect(res.pages).toHaveLength(2);
    expect(pageStartOf(res.pages[1])).toBe('soft');
    expect(sectionStartOf(res.pages[0])).toBe(true);
    expect(sectionStartOf(res.pages[1])).toBe(false);
    expect(res.pages[1]!.blocks).toHaveLength(2);
  });

  it('does not treat an in-section pageBreakBefore page as a section start', () => {
    const res = paginateDocument(
      docOf([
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
      ]),
      m,
    );
    expect(res.pages).toHaveLength(2);
    expect(sectionStartOf(res.pages[0])).toBe(true);
    expect(sectionStartOf(res.pages[1])).toBe(false);
    expect(pageStartOf(res.pages[1])).toBe('hard');
  });

  it('marks UCL chapter openers as hard section starts, not soft continuations', () => {
    const path = resolve(PUBLIC_DOCS, 'ucl-thesis-template.docx');
    if (!existsSync(path)) return;
    const ir = parseDocument(new Uint8Array(readFileSync(path)));
    if (ir.kind !== 'flow') return;
    const res = paginateDocument(ir, m);
    const openers = ['Introduction', 'Methods', 'Chapter 2', 'Discussion'];
    for (const title of openers) {
      const page = res.pages.find((p) => {
        const first = p.blocks[0];
        if (first?.kind !== 'paragraph') return false;
        const text = first.children
          .filter((c) => c.kind === 'text')
          .map((c) => c.text)
          .join('');
        return text === title;
      });
      expect(page, title).toBeDefined();
      expect(pageStartOf(page), title).toBe('hard');
      expect(sectionStartOf(page), title).toBe(true);
    }
  });
});
