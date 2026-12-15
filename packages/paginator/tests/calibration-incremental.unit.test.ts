import { describe, expect, it } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  ImageNode,
  PageSetup,
  ParagraphBlock,
  TableBlock,
  TableRow,
} from '@office-document-viewer/core';
import {
  createHeuristicMeasureAdapter,
  paginateDocument,
  paginateDocumentIncremental,
  type PaginatedPage,
} from '../src/index.js';

const setup = (heightPt = 792, extra: Partial<PageSetup> = {}): PageSetup => ({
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
    fontFamily?: string;
    fontSizePt?: number;
    styleId?: string;
  } = {},
): ParagraphBlock => ({
  kind: 'paragraph',
  ...(opts.styleId !== undefined ? { styleId: opts.styleId } : {}),
  style: opts.style ?? {},
  pagination: opts.pagination ?? {},
  children:
    text.length === 0
      ? []
      : [
          {
            kind: 'text',
            text,
            style: {
              ...(opts.fontFamily !== undefined ? { fontFamily: opts.fontFamily } : {}),
              ...(opts.fontSizePt !== undefined ? { fontSizePt: opts.fontSizePt } : {}),
            },
          },
        ],
});

const makeDoc = (sections: FlowDocumentIR['sections']): FlowDocumentIR => ({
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

describe('table measurement calibration', () => {
  const m = createHeuristicMeasureAdapter();

  it('honors row.heightRule exact, atLeast, and auto', () => {
    const tallPara = para('word '.repeat(35).trim());
    const cell = { colSpan: 1, rowSpan: 1, blocks: [tallPara] };

    const autoRow: TableRow = { isHeader: false, cantSplit: false, heightPt: 15, heightRule: 'auto', cells: [cell] };
    const exactRow: TableRow = { isHeader: false, cantSplit: false, heightPt: 22, heightRule: 'exact', cells: [cell] };
    const atLeastTallRow: TableRow = { isHeader: false, cantSplit: false, heightPt: 15, heightRule: 'atLeast', cells: [cell] };
    const atLeastShortRow: TableRow = {
      isHeader: false,
      cantSplit: false,
      heightPt: 80,
      heightRule: 'atLeast',
      cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('short')] }],
    };

    const autoH = m.measureTableRowHeightPt(autoRow, [120]);
    expect(autoH).toBeGreaterThan(40);
    expect(m.measureTableRowHeightPt(exactRow, [120])).toBe(22);
    expect(m.measureTableRowHeightPt(atLeastTallRow, [120])).toBe(autoH);
    expect(m.measureTableRowHeightPt(atLeastShortRow, [120])).toBe(80);
  });

  it('falls back to available content width when columnWidthsPt is empty', () => {
    const cellText = 'word '.repeat(18).trim();
    const table: TableBlock = {
      kind: 'table',
      columnWidthsPt: [],
      rows: [
        {
          isHeader: false,
          cantSplit: false,
          cells: [
            { colSpan: 1, rowSpan: 1, blocks: [para(cellText)] },
            { colSpan: 1, rowSpan: 1, blocks: [para(cellText)] },
          ],
        },
      ],
    };
    // At 468pt content width (234pt/col), text wraps far fewer lines than at 100pt/col.
    const wideH = m.measureBlockHeightPt(table, 468);
    const narrowH = m.measureBlockHeightPt(table, 140);
    expect(wideH).toBeLessThan(narrowH);
  });

  it('respects hideMark empty cells and collapses consecutive cell paragraph spacing', () => {
    const hideMarkRow: TableRow = {
      isHeader: false,
      cantSplit: false,
      cells: [
        {
          colSpan: 1,
          rowSpan: 1,
          hideMark: true,
          paddingPt: { top: 0, right: 4, bottom: 0, left: 4 },
          blocks: [para('')],
        },
      ],
    };
    expect(m.measureTableRowHeightPt(hideMarkRow, [100])).toBe(0);

    const multiParaRow: TableRow = {
      isHeader: false,
      cantSplit: false,
      cells: [
        {
          colSpan: 1,
          rowSpan: 1,
          paddingPt: { top: 0, right: 4, bottom: 0, left: 4 },
          blocks: [
            para('line one', { style: { spaceAfterPt: 10 } }),
            para('line two', { style: { spaceBeforePt: 10 } }),
          ],
        },
      ],
    };
    // Collapsed gap between the two paragraphs is max(10, 10) = 10pt, not 20pt.
    const twoLineH = 2 * 11 * 1.15 + 10;
    expect(m.measureTableRowHeightPt(multiParaRow, [200])).toBeCloseTo(twoLineH, 5);
  });
});

describe('floating-image wrap reservation', () => {
  const m = createHeuristicMeasureAdapter();

  it('models side-by-side text wrapping for square/tight floating images < 70% content width', () => {
    const img: ImageNode = {
      kind: 'image',
      assetId: 'img-1',
      alt: 'Author photo',
      widthPt: 80,
      heightPt: 100,
      layout: { wrap: 'square', align: 'left' },
    };

    const shortTextWithFloat: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [img, { kind: 'text', text: 'Short bio caption.', style: {} }],
    };
    // Short text wraps beside float; height is max(100, textHeight) = 100.
    expect(m.measureBlockHeightPt(shortTextWithFloat, 300)).toBeCloseTo(100, 5);

    const longBioText = 'Academic biography sentence covering research interests and publications. '.repeat(8).trim();
    const bioWithFloat: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [img, { kind: 'text', text: longBioText, style: {} }],
    };
    const inlineImg: ImageNode = { ...img, layout: { wrap: 'inline' } };
    const bioWithInline: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [inlineImg, { kind: 'text', text: longBioText, style: {} }],
    };

    // Wrapped side-by-side text must NOT blindly stack full 100pt image height above all lines.
    const floatTotal = m.measureBlockHeightPt(bioWithFloat, 300);
    const inlineTotal = m.measureBlockHeightPt(bioWithInline, 300);
    expect(floatTotal).toBeGreaterThanOrEqual(100);
    expect(floatTotal).toBeLessThan(inlineTotal);
  });

  it('does not side-wrap floating images >= 70% of content width', () => {
    const wideImg: ImageNode = {
      kind: 'image',
      assetId: 'img-wide',
      alt: 'Wide figure',
      widthPt: 240,
      heightPt: 100,
      layout: { wrap: 'square' },
    };
    const p: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [wideImg, { kind: 'text', text: 'Trailing caption line.', style: {} }],
    };
    // 240 >= 0.7 * 300 (210), so image occupies its own 100pt line and caption wraps below.
    expect(m.measureBlockHeightPt(p, 300)).toBeGreaterThan(100);
  });
});

describe('paragraph, empty-line, and keepNext lookahead calibration', () => {
  const m = createHeuristicMeasureAdapter();

  it('measures empty paragraphs accurately with lineHeightPt and spacing without double-counting', () => {
    const emptyDefault = para('');
    expect(m.measureParagraphLineHeightsPt(emptyDefault, 400)).toEqual([11 * 1.15]);
    expect(m.measureBlockHeightPt(emptyDefault, 400)).toBeCloseTo(11 * 1.15, 5);

    const emptyExact = para('', {
      style: { lineHeightRule: 'exact', lineHeightPt: 18, spaceBeforePt: 4, spaceAfterPt: 6 },
    });
    expect(m.measureParagraphLineHeightsPt(emptyExact, 400)).toEqual([18]);
    expect(m.measureBlockHeightPt(emptyExact, 400)).toBeCloseTo(28, 5);
  });

  it('calibrates serif vs sans-serif vs CJK character widths', () => {
    const sample = 'The theoretical framework demonstrates consistent empirical convergence across domains.';
    const serif = para(sample, { fontFamily: 'Times New Roman', fontSizePt: 12 });
    const sans = para(sample, { fontFamily: 'Arial', fontSizePt: 12 });
    const cjk = para('東京大学大学院情報理工学系研究科修士論文の本文サンプルです。'.repeat(3), {
      fontSizePt: 10.5,
    });

    expect(m.measureParagraphLineHeightsPt(serif, 240).length).toBeLessThanOrEqual(
      m.measureParagraphLineHeightsPt(sans, 240).length,
    );
    expect(m.measureParagraphLineHeightsPt(cjk, 200).length).toBeGreaterThan(2);
  });

  it('keepNext keeps heading with at least 2 lines of a long follower instead of leaving large trailing gaps', () => {
    // Content height = 172 - 72 = 100pt.
    // 3 fillers * 20pt = 60pt used; 40pt remains.
    // Heading (20pt) + 2 lines of follower (2 * 10pt = 20pt) = 40pt <= 40pt,
    // whereas whole follower is 60pt (would have pushed unnecessarily before lookahead).
    const linesFor = (b: ParagraphBlock): number[] => {
      const txt = b.children[0]?.kind === 'text' ? b.children[0].text : '';
      if (txt.startsWith('long ')) {
        const count = Math.max(1, Math.ceil(txt.length / 20));
        return Array.from({ length: count }, () => 10);
      }
      return [10, 10];
    };
    const adapter = {
      measureBlockHeightPt: (b: BlockNode) =>
        b.kind === 'paragraph' ? linesFor(b).reduce((a, x) => a + x, 0) : 0,
      measureParagraphLineHeightsPt: (b: ParagraphBlock) => linesFor(b),
      measureTableRowHeightPt: () => 20,
    };

    const longBody = 'long word '.repeat(12).trim(); // 119 chars -> 6 lines (60pt)
    const d = makeDoc([
      {
        id: 's1',
        pageSetup: setup(172),
        blocks: [
          para('f1'),
          para('f2'),
          para('f3'),
          para('Heading', { pagination: { keepNext: true } }),
          para(longBody),
        ],
      },
    ]);

    const res = paginateDocument(d, adapter);
    // Heading lands on page 1 alongside the first 2 lines of longBody (no trailing 40pt gap).
    expect(res.pages).toHaveLength(2);
    expect(res.pages[0]!.blocks).toHaveLength(5);
    expect(res.pages[1]!.blocks).toHaveLength(1);

    // When 4 fillers (80pt) leave only 20pt, Heading (20pt) + 2 lines (20pt) = 40pt > 20pt,
    // so Heading + longBody move together to page 2.
    const dTight = makeDoc([
      {
        id: 's1',
        pageSetup: setup(172),
        blocks: [
          para('f1'),
          para('f2'),
          para('f3'),
          para('f4'),
          para('Heading', { pagination: { keepNext: true } }),
          para(longBody),
        ],
      },
    ]);
    const resTight = paginateDocument(dTight, adapter);
    expect(resTight.pages).toHaveLength(2);
    expect(resTight.pages[0]!.blocks).toHaveLength(4);
    expect(resTight.pages[1]!.blocks).toHaveLength(2);
  });
});

describe('contentPageCount and paginateDocumentIncremental', () => {
  const m = createHeuristicMeasureAdapter();

  it('computes contentPageCount excluding synthetic oddPage/evenPage blank pages', () => {
    const d = makeDoc([
      { id: 's1', pageSetup: setup(172), blocks: [para('Cover')] },
      { id: 's2', pageSetup: setup(172, { sectionType: 'oddPage' }), blocks: [para('Chapter 1')] },
      { id: 's3', pageSetup: setup(172, { sectionType: 'oddPage' }), blocks: [para('Chapter 2')] },
    ]);

    const res = paginateDocument(d, m);
    // p1: Cover, p2: blank parity, p3: Chapter 1, p4: blank parity, p5: Chapter 2
    expect(res.pages).toHaveLength(5);
    expect(res.contentPageCount).toBe(3);
    expect(res.pages.filter((p) => p.blocks.length > 0)).toHaveLength(3);
  });

  it('streams pages in deterministic order and returns exact same PaginatedDocumentIR as paginateDocument', () => {
    const d = makeDoc([
      {
        id: 's1',
        pageSetup: setup(200, { columns: 1 }),
        blocks: [para('Paper Title'), para('Abstract paragraph '.repeat(6))],
      },
      {
        id: 's2',
        pageSetup: setup(200, { continuous: true, columns: 2, columnGapPt: 18 }),
        blocks: Array.from({ length: 16 }, (_, i) => para(`Two-column paragraph ${i} with enough words.`)),
      },
      {
        id: 's3',
        pageSetup: setup(200, { sectionType: 'oddPage' }),
        blocks: [para('Appendix section')],
      },
    ]);

    const batch = paginateDocument(d, m);
    const streamedPages: PaginatedPage[] = [];
    const inc = paginateDocumentIncremental(d, m, {
      onPage: (page) => streamedPages.push(page),
    });

    expect(inc).toEqual(batch);
    expect(streamedPages).toHaveLength(batch.pages.length);
    expect(streamedPages.map((p) => p.pageNumber)).toEqual(batch.pages.map((p) => p.pageNumber));
    expect(streamedPages.map((p) => p.sectionId)).toEqual(batch.pages.map((p) => p.sectionId));
    expect(streamedPages.map((p) => p.blocks)).toEqual(batch.pages.map((p) => p.blocks));
    expect(streamedPages.map((p) => p.slices)).toEqual(batch.pages.map((p) => p.slices));
    // Continuous merged page 1 must be emitted only once (with both slices intact).
    expect(streamedPages[0]!.slices).toHaveLength(2);

    // Also verify paginateDocument accepts options.onPage directly.
    const directStreamed: PaginatedPage[] = [];
    const direct = paginateDocument(d, m, { onPage: (p) => directStreamed.push(p) });
    expect(direct).toEqual(batch);
    expect(directStreamed).toEqual(streamedPages);
  });
});
