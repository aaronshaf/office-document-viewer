import { describe, expect, it } from 'vitest';
import type { BlockNode, FlowDocumentIR, PageSetup, ParagraphBlock } from '@office-document-viewer/core';
import { paginateDocument, type MeasureAdapter } from '../src/index.js';

// Round 4 section-break parity. Spec anchors: ECMA-376 Part 1 §17.6.22 (w:type), §17.6.12
// (w:pgNumType/@w:start), §17.6.11 (w:pgMar), §17.6.13 (w:pgSz).

const setup = (heightPt: number, extra: Partial<PageSetup> = {}): PageSetup => ({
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

/** Content height 100pt: five 20pt paragraphs fill one page. */
const fixed: MeasureAdapter = {
  measureBlockHeightPt: (b) => (b.kind === 'paragraph' ? 20 : 0),
  measureParagraphLineHeightsPt: () => [10, 10],
  measureTableRowHeightPt: () => 20,
};

const PAGE_H = 172;

const para = (t: string): ParagraphBlock => ({
  kind: 'paragraph',
  style: {},
  pagination: {},
  children: [{ kind: 'text', text: t, style: {} }],
});

const docOf = (sections: FlowDocumentIR['sections']): FlowDocumentIR => ({
  kind: 'flow',
  format: 'docx',
  metadata: {},
  fonts: [],
  detectedScripts: [],
  assets: {},
  diagnostics: {},
  footnotes: {},
  sections,
});

const textsOf = (blocks: readonly BlockNode[]): string[] =>
  blocks.map((b) => (b.kind === 'paragraph' ? (b.children[0] as { text: string }).text : b.kind));

describe('continuous section breaks (§17.6.22 continuous)', () => {
  it('keeps a continuous section on the same page when only left/right margins change (cover pattern)', () => {
    const r = paginateDocument(
      docOf([
        { id: 'cover', pageSetup: setup(PAGE_H), blocks: [para('Title'), para('Institution')] },
        {
          id: 'authors',
          pageSetup: setup(PAGE_H, {
            continuous: true,
            columns: 2,
            columnGapPt: 24,
            marginsPt: { top: 36, right: 100, bottom: 36, left: 100 },
          }),
          blocks: [para('Author A'), para('Supervisor B')],
        },
      ]),
      fixed,
    );
    expect(r.pages).toHaveLength(1);
    expect(textsOf(r.pages[0]!.blocks)).toEqual(['Title', 'Institution', 'Author A', 'Supervisor B']);
    expect(r.pages[0]!.slices?.map((s) => s.sectionId)).toEqual(['cover', 'authors']);
    expect(r.pages[0]!.slices?.[1]!.blocks.map((b) => (b.kind === 'paragraph' ? (b.children[0] as { text: string }).text : ''))).toEqual([
      'Author A',
      'Supervisor B',
    ]);
  });

  it('still starts a new page when the continuous section changes sheet width', () => {
    const r = paginateDocument(
      docOf([
        { id: 's1', pageSetup: setup(PAGE_H), blocks: [para('a')] },
        { id: 's2', pageSetup: setup(PAGE_H, { continuous: true, widthPt: 500 }), blocks: [para('b')] },
      ]),
      fixed,
    );
    expect(r.pages).toHaveLength(2);
    expect(r.pages[1]!.sectionId).toBe('s2');
    expect(r.pages[1]!.slices).toBeUndefined();
  });

  it('still starts a new page when the continuous section changes sheet height', () => {
    const r = paginateDocument(
      docOf([
        { id: 's1', pageSetup: setup(PAGE_H), blocks: [para('a')] },
        { id: 's2', pageSetup: setup(260, { continuous: true }), blocks: [para('b')] },
      ]),
      fixed,
    );
    expect(r.pages).toHaveLength(2);
    expect(r.pages[1]!.sectionId).toBe('s2');
  });
});

describe('oddPage / evenPage parity with page numbering (§17.6.22)', () => {
  it('a restarted oddPage section starting on numbered page 1 needs no parity blank', () => {
    const r = paginateDocument(
      docOf([
        { id: 's1', pageSetup: setup(PAGE_H, { pageNumberStart: 1 }), blocks: [para('front')] },
        {
          id: 's2',
          pageSetup: setup(PAGE_H, { sectionType: 'oddPage', pageNumberStart: 1 }),
          blocks: [para('body')],
        },
      ]),
      fixed,
    );
    expect(r.pages.map((p) => p.pageNumber)).toEqual([1, 1]);
    expect(r.pages.map((p) => p.blocks.length)).toEqual([1, 1]);
  });

  it('an oddPage section after a page that ends on odd number inserts one blank verso page', () => {
    const r = paginateDocument(
      docOf([
        { id: 's1', pageSetup: setup(PAGE_H), blocks: [para('a')] },
        { id: 's2', pageSetup: setup(PAGE_H, { sectionType: 'oddPage' }), blocks: [para('b')] },
      ]),
      fixed,
    );
    expect(r.pages.map((p) => p.pageNumber)).toEqual([1, 2, 3]);
    expect(r.pages[1]!.blocks).toHaveLength(0);
    expect(r.pages[2]!.blocks.map((b) => (b.kind === 'paragraph' ? (b.children[0] as { text: string }).text : ''))).toEqual(['b']);
    expect(r.contentPageCount).toBe(2);
  });

  it('an oddPage section after a page that ends on even number needs no blank', () => {
    const r = paginateDocument(
      docOf([
        { id: 's1', pageSetup: setup(PAGE_H), blocks: Array.from({ length: 6 }, (_, i) => para(`a${i}`)) },
        { id: 's2', pageSetup: setup(PAGE_H, { sectionType: 'oddPage' }), blocks: [para('b')] },
      ]),
      fixed,
    );
    expect(r.pages.map((p) => p.pageNumber)).toEqual([1, 2, 3]);
    expect(r.pages.every((p) => p.blocks.length > 0)).toBe(true);
    expect(r.contentPageCount).toBe(3);
  });

  it('an evenPage section after a one-page section starts on the even page without a blank', () => {
    const r = paginateDocument(
      docOf([
        { id: 's1', pageSetup: setup(PAGE_H), blocks: [para('a')] },
        { id: 's2', pageSetup: setup(PAGE_H, { sectionType: 'evenPage' }), blocks: [para('b')] },
      ]),
      fixed,
    );
    expect(r.pages.map((p) => p.pageNumber)).toEqual([1, 2]);
    expect(r.pages.every((p) => p.blocks.length > 0)).toBe(true);
  });

  it('a second evenPage section after an odd-ending page inserts one blank before its even start', () => {
    const r = paginateDocument(
      docOf([
        { id: 's1', pageSetup: setup(PAGE_H), blocks: [para('a')] },
        { id: 's2', pageSetup: setup(PAGE_H, { sectionType: 'evenPage' }), blocks: [para('b')] },
        { id: 's3', pageSetup: setup(PAGE_H, { sectionType: 'evenPage' }), blocks: [para('c')] },
      ]),
      fixed,
    );
    expect(r.pages.map((p) => p.pageNumber)).toEqual([1, 2, 3, 4]);
    expect(r.pages.map((p) => p.blocks.length)).toEqual([1, 1, 0, 1]);
    expect(r.contentPageCount).toBe(3);
  });
});
