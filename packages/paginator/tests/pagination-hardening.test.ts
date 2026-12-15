import { describe, expect, it } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  ImageNode,
  InlineNode,
  PageSetup,
  ParagraphBlock,
  TableBlock,
  TableRow,
} from '@office-document-viewer/core';
import {
  computeContentBox,
  createHeuristicMeasureAdapter,
  MIN_CONTENT_HEIGHT_PT,
  paginateDocument,
  paragraphPlainText,
  planParagraphSplit,
  resolveOrphanWidowLimits,
  type MeasureAdapter,
  type PaginatedDocumentIR,
} from '../src/index.js';

const PAGE_H = 172;

const fixed: MeasureAdapter = {
  measureBlockHeightPt: (b) =>
    b.kind === 'paragraph' ? 20 : b.kind === 'table' ? Math.max(0, b.rows.length) * 20 : 0,
  measureParagraphLineHeightsPt: (p) => {
    const n = Math.max(1, Math.ceil(paragraphPlainText(p).length / 8));
    return Array.from({ length: n }, () => 10);
  },
  measureTableRowHeightPt: () => 20,
};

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

const para = (t: string, pagination: ParagraphBlock['pagination'] = {}, style: ParagraphBlock['style'] = {}): ParagraphBlock => ({
  kind: 'paragraph',
  style,
  pagination,
  children: [{ kind: 'text', text: t, style: {} }],
});

const row = (t: string, isHeader = false, rowH = 20): TableRow => ({
  isHeader,
  cantSplit: false,
  cells: [{ colSpan: 1, rowSpan: 1, blocks: [para(t)] }],
});

function doc(
  blocks: BlockNode[],
  heightPt = PAGE_H,
  opts: {
    footnotes?: FlowDocumentIR['footnotes'];
    pageSetup?: Partial<PageSetup>;
    sections?: FlowDocumentIR['sections'];
  } = {},
): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    footnotes: opts.footnotes ?? {},
    sections: opts.sections ?? [
      {
        id: 's',
        pageSetup: setup(heightPt, opts.pageSetup ?? {}),
        blocks,
      },
    ],
  };
}

function allBodyParagraphTexts(result: PaginatedDocumentIR): string[] {
  return result.pages.flatMap((p) =>
    p.blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph').map(paragraphPlainText),
  );
}

function footnoteContinuesOnNextPage(
  result: PaginatedDocumentIR,
  pageIndex: number,
  noteId: string,
): boolean {
  const page = result.pages[pageIndex];
  const next = result.pages[pageIndex + 1];
  if (page === undefined || next === undefined) return false;
  const slice = page.footnoteSlices?.[noteId];
  if (slice === undefined || slice.length === 0) return false;
  return next.footnoteIds.includes(noteId);
}

function footnoteContinuedFromPreviousPage(
  result: PaginatedDocumentIR,
  pageIndex: number,
  noteId: string,
): boolean {
  const page = result.pages[pageIndex];
  return page?.footnoteContinuedIds?.includes(noteId) === true;
}

function stableSnapshot(result: PaginatedDocumentIR): unknown {
  return result.pages.map((p) => ({
    pageNumber: p.pageNumber,
    totalPages: p.totalPages,
    sectionId: p.sectionId,
    blocks: p.blocks.map((b) => {
      if (b.kind === 'paragraph') return { kind: 'paragraph', text: paragraphPlainText(b), id: b.id };
      if (b.kind === 'table') {
        return {
          kind: 'table',
          rows: b.rows.map((r) =>
            paragraphPlainText((r.cells[0]?.blocks[0] as ParagraphBlock | undefined) ?? para('')),
          ),
        };
      }
      return { kind: b.kind };
    }),
    footnoteIds: [...p.footnoteIds],
    footnoteContinuedIds: p.footnoteContinuedIds ? [...p.footnoteContinuedIds] : undefined,
    footnoteSlices: p.footnoteSlices
      ? Object.fromEntries(
          Object.entries(p.footnoteSlices).map(([id, blocks]) => [
            id,
            blocks.map((bb) => (bb.kind === 'paragraph' ? paragraphPlainText(bb) : bb.kind)),
          ]),
        )
      : undefined,
    sliceSections: p.slices?.map((s) => ({ sectionId: s.sectionId, columns: s.pageSetup.columns })),
  }));
}

describe('pagination hardening: oversized keepNext chains', () => {
  it('terminates and preserves every paragraph in a 20-block keepNext chain taller than one page', () => {
    const chain = Array.from({ length: 20 }, (_, i) => para(`kn-${i}`, { keepNext: true }));
    const started = Date.now();
    const r = paginateDocument(doc(chain), fixed);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.pages.length).toBeGreaterThanOrEqual(4);
    expect(allBodyParagraphTexts(r)).toHaveLength(20);
    expect(allBodyParagraphTexts(r)).toEqual(chain.map((p) => paragraphPlainText(p)));
    for (const p of r.pages) {
      expect(Number.isFinite(p.pageNumber)).toBe(true);
      expect(p.blocks.length).toBeGreaterThan(0);
    }
  });
});

describe('pagination hardening: oversized atomic blocks', () => {
  it('places a paragraph taller than the content area once without looping', () => {
    const giant: MeasureAdapter = {
      ...fixed,
      measureBlockHeightPt: (b) => (b.kind === 'paragraph' ? 50_000 : 0),
      measureParagraphLineHeightsPt: () => [50_000],
    };
    const started = Date.now();
    const r = paginateDocument(doc([para('giant')]), giant);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(r.pages).toHaveLength(1);
    expect(allBodyParagraphTexts(r)).toEqual(['giant']);
  });

  it('advances one oversized table body row per page', () => {
    const tall: MeasureAdapter = {
      ...fixed,
      measureTableRowHeightPt: () => 800,
      measureBlockHeightPt: (b) => (b.kind === 'table' ? b.rows.length * 800 : 20),
    };
    const table: TableBlock = {
      kind: 'table',
      columnWidthsPt: [120],
      rows: [row('r0'), row('r1'), row('r2')],
    };
    const r = paginateDocument(doc([table]), tall);
    expect(r.pages).toHaveLength(3);
    const labels = r.pages.flatMap((pg) => {
      const t = pg.blocks[0];
      if (t?.kind !== 'table') return [];
      return t.rows.map((rr) => paragraphPlainText(rr.cells[0]!.blocks[0] as ParagraphBlock));
    });
    expect(labels).toEqual(['r0', 'r1', 'r2']);
  });
});

describe('pagination hardening: multi-page footnote continuation', () => {
  const fnMeasure: MeasureAdapter = {
    measureBlockHeightPt: (b) => {
      if (b.kind !== 'paragraph') return 0;
      return b.id?.startsWith('fn-') ? 70 : 30;
    },
    measureParagraphLineHeightsPt: (b) => (b.id?.startsWith('fn-') ? [70] : [15, 15]),
    measureTableRowHeightPt: () => 20,
  };

  const makeFootnoteDoc = (fnParagraphCount: number, bodyCount: number) => {
    const fnBlocksFixed = Array.from({ length: fnParagraphCount }, (_, i) => ({
      ...para(`FN line ${i + 1}.`),
      id: `fn-${i + 1}`,
    }));
    const bodies: ParagraphBlock[] = [];
    for (let i = 0; i < bodyCount; i++) {
      const children: InlineNode[] = [{ kind: 'text', text: `Body ${i + 1}. `, style: {} }];
      if (i === 0) {
        children.push({ kind: 'footnoteRef', noteId: 'fn1', noteKind: 'footnote', marker: '1' });
      }
      bodies.push({ kind: 'paragraph', style: {}, pagination: {}, children });
    }
    return doc(bodies, 272, {
      footnotes: { fn1: { id: 'fn1', kind: 'footnote', blocks: fnBlocksFixed } },
    });
  };

  it('splits an 8-paragraph footnote across 3+ pages with continuation flags and no text loss', () => {
    const d = makeFootnoteDoc(8, 6);
    const r = paginateDocument(d, fnMeasure);
    expect(r.pages.length).toBeGreaterThanOrEqual(3);

    const fnTexts = r.pages
      .flatMap((p) => p.footnoteSlices?.fn1 ?? [])
      .map((b) => paragraphPlainText(b as ParagraphBlock));
    expect(fnTexts).toHaveLength(8);
    expect(fnTexts.join(' ')).toContain('FN line 8.');

    expect(footnoteContinuedFromPreviousPage(r, 0, 'fn1')).toBe(false);
    expect(footnoteContinuesOnNextPage(r, 0, 'fn1')).toBe(true);
    const midIdx = r.pages.findIndex((_, i) => footnoteContinuedFromPreviousPage(r, i, 'fn1'));
    expect(midIdx).toBeGreaterThanOrEqual(1);
    const lastFnPage = r.pages.findLastIndex((p) => p.footnoteIds.includes('fn1'));
    expect(footnoteContinuesOnNextPage(r, lastFnPage, 'fn1')).toBe(false);

    const totalBody = allBodyParagraphTexts(r);
    expect(totalBody.length).toBe(6);
    expect(totalBody.some((t) => t.startsWith('Body 6'))).toBe(true);
  });
});

describe('pagination hardening: multi-column sections', () => {
  it('flows 2- and 3-column sections without losing blocks', () => {
    for (const cols of [2, 3] as const) {
      const blocks: ParagraphBlock[] = [
        { ...para('Heading'), headingLevel: 1 },
        ...Array.from({ length: 24 }, (_, i) =>
          i === 0 ? { ...para(`col${cols}-para-${i}`), headingLevel: 2 } : para(`col${cols}-para-${i}`),
        ),
      ];
      const d = doc(blocks, PAGE_H, { pageSetup: { columns: cols, columnGapPt: 18 } });
      const r = paginateDocument(d, fixed);
      expect(r.pages.length).toBeGreaterThan(1);
      const texts = allBodyParagraphTexts(r);
      expect(texts).toHaveLength(25);
      expect(texts[0]).toBe('Heading');
      for (const p of r.pages) {
        expect(p.pageSetup.columns).toBe(cols);
      }
    }
  });

  it('paginates floated images with footnotes in two columns using heuristic measure', () => {
    const m = createHeuristicMeasureAdapter();
    const img: ImageNode = {
      kind: 'image',
      assetId: 'fig',
      alt: 'Figure',
      widthPt: 72,
      heightPt: 72,
      layout: { wrap: 'square', align: 'left' },
    };
    const floatPara: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [
        img,
        { kind: 'text', text: 'Caption with a footnote marker.', style: {} },
        { kind: 'footnoteRef', noteId: 'n1', noteKind: 'footnote', marker: '1' },
      ],
    };
    const body = Array.from({ length: 18 }, (_, i) => para(`Body paragraph ${i} in two columns.`));
    const d = doc([floatPara, ...body], 792, {
      pageSetup: { columns: 2, columnGapPt: 14 },
      footnotes: {
        n1: { id: 'n1', kind: 'footnote', blocks: [para('Footnote explaining the figure in detail.')] },
      },
    });
    const r = paginateDocument(d, m);
    expect(r.pages.length).toBeGreaterThanOrEqual(1);
    const combined = allBodyParagraphTexts(r);
    expect(combined.length).toBe(19);
    expect(r.pages.some((p) => p.footnoteIds.includes('n1'))).toBe(true);
    const box = computeContentBox(d.sections[0]!.pageSetup);
    expect(box.heightPt).toBeGreaterThan(0);
    expect(Number.isFinite(box.heightPt)).toBe(true);
  });
});

describe('pagination hardening: empty and degenerate input', () => {
  it('handles empty documents and empty paragraphs without NaN or crashes', () => {
    const empty = paginateDocument(doc([]), fixed);
    expect(empty.pages).toHaveLength(0);

    const onlyEmpty = paginateDocument(doc([para(''), para('   ')]), fixed);
    expect(onlyEmpty.pages.length).toBeGreaterThanOrEqual(0);
    for (const p of onlyEmpty.pages) {
      expect(Number.isFinite(p.pageNumber)).toBe(true);
    }
  });

  it('places a zero-row table and clamps extreme margins safely', () => {
    const zeroTable: TableBlock = { kind: 'table', columnWidthsPt: [90], rows: [] };
    const z = paginateDocument(doc([zeroTable]), fixed);
    expect(z.pages).toHaveLength(1);
    expect(z.pages[0]!.blocks[0]?.kind).toBe('table');

    const extreme = setup(120, { marginsPt: { top: 60, bottom: 60, left: 72, right: 72 } });
    const box = computeContentBox(extreme);
    expect(box.heightPt).toBe(MIN_CONTENT_HEIGHT_PT);
    expect(Number.isNaN(box.heightPt)).toBe(false);
    expect(Number.isNaN(box.widthPt)).toBe(false);

    const r = paginateDocument(
      doc([para('x')], 120, { pageSetup: { marginsPt: { top: 60, bottom: 60, left: 72, right: 72 } } }),
      fixed,
    );
    expect(r.pages.length).toBeGreaterThanOrEqual(1);
  });

  it('tolerates non-finite margin values in computeContentBox', () => {
    const box = computeContentBox({
      ...setup(200),
      widthPt: Number.NaN,
      marginsPt: { top: Number.NaN, bottom: Number.POSITIVE_INFINITY, left: 72, right: 72 },
    });
    expect(Number.isFinite(box.widthPt)).toBe(true);
    expect(Number.isFinite(box.heightPt)).toBe(true);
    expect(box.heightPt).toBeGreaterThanOrEqual(MIN_CONTENT_HEIGHT_PT);
  });
});

describe('pagination hardening: orphans, widows, and pageBreakBefore', () => {
  it('clamps numeric orphans and widows to 1..16', () => {
    expect(resolveOrphanWidowLimits({ orphans: 0, widows: 99 })).toMatchObject({
      orphanMin: 1,
      widowMin: 16,
      unconstrained: false,
    });
    expect(resolveOrphanWidowLimits({ orphans: 3.9, widows: -5 })).toMatchObject({
      orphanMin: 3,
      widowMin: 1,
    });
    const shortPara = Array.from({ length: 12 }, () => 10);
    expect(planParagraphSplit(shortPara, 55, { orphans: 99, widows: 99 })).toBe(0);
    const longPara = Array.from({ length: 40 }, () => 10);
    expect(planParagraphSplit(longPara, 160, { orphans: 16, widows: 1 })).toBe(16);
  });

  it('honours pageBreakBefore without a leading phantom content page in a new section', () => {
    const d: FlowDocumentIR = {
      ...doc([]),
      sections: [
        { id: 's1', pageSetup: setup(PAGE_H), blocks: [para('first section')] },
        {
          id: 's2',
          pageSetup: setup(PAGE_H),
          blocks: [para('section two opener', { pageBreakBefore: true }), para('follower')],
        },
      ],
    };
    const r = paginateDocument(d, fixed);
    expect(r.pages.map((p) => allBodyParagraphTexts({ ...r, pages: [p] })).flat()).toEqual([
      'first section',
      'section two opener',
      'follower',
    ]);
    expect(r.pages[0]!.blocks.some((b) => b.kind === 'paragraph' && paragraphPlainText(b) === 'section two opener')).toBe(
      false,
    );
  });
});

describe('pagination hardening: deterministic invariance', () => {
  it('produces deeply identical output for repeated pagination', () => {
    const withNote: ParagraphBlock = {
      ...para('with note'),
      children: [
        { kind: 'text', text: 'with note ', style: {} },
        { kind: 'footnoteRef', noteId: 'n1', noteKind: 'footnote', marker: '1' },
      ],
    };
    const complex = doc(
      [
        para('intro', { keepNext: true }),
        para('mate', { keepNext: true }),
        ...Array.from({ length: 8 }, (_, i) => para(`body-${i}`, { widowControl: true })),
        withNote,
        {
          kind: 'table',
          columnWidthsPt: [80],
          rows: [row('hdr', true), row('a'), row('b')],
        } as TableBlock,
      ],
      PAGE_H,
      {
        footnotes: {
          n1: {
            id: 'n1',
            kind: 'footnote',
            blocks: Array.from({ length: 4 }, (_, i) => ({ ...para(`note-${i}`), id: `fn-${i}` })),
          },
        },
      },
    );

    const a = paginateDocument(complex, fixed);
    const b = paginateDocument(complex, fixed);
    expect(stableSnapshot(a)).toEqual(stableSnapshot(b));
    expect(a.pages.length).toBe(b.pages.length);
    expect(a.contentPageCount).toBe(b.contentPageCount);
  });
});