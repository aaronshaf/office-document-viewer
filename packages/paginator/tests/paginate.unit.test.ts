import { describe, expect, it } from 'vitest';
import type { BlockNode, FlowDocumentIR, PageSetup, ParagraphBlock, TableRow } from '@office-document-viewer/core';
import {
  createHeuristicMeasureAdapter,
  paginateDocument,
  paragraphPlainText,
  planParagraphSplit,
  type MeasureAdapter,
} from '../src/index.js';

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

const fixed: MeasureAdapter = {
  measureBlockHeightPt: (b) =>
    b.kind === 'paragraph' ? 20 : b.kind === 'table' ? b.rows.length * 20 : 0,
  measureParagraphLineHeightsPt: () => [10, 10],
  measureTableRowHeightPt: () => 20,
};

const para = (t: string, hints: ParagraphBlock['pagination'] = {}): ParagraphBlock => ({
  kind: 'paragraph',
  style: {},
  pagination: hints,
  children: [{ kind: 'text', text: t, style: {} }],
});

const row = (t: string, isHeader = false): TableRow => ({
  isHeader,
  cantSplit: false,
  cells: [{ colSpan: 1, rowSpan: 1, blocks: [para(t)] }],
});

function doc(blocks: BlockNode[], heightPt = 172, footnotes: FlowDocumentIR['footnotes'] = {}): FlowDocumentIR {
  return {
    kind: 'flow', format: 'docx', metadata: {}, fonts: [], detectedScripts: [], assets: {}, diagnostics: [],
    sections: [{ id: 's', pageSetup: setup(heightPt), blocks }],
    footnotes,
  };
}

const texts = (blocks: readonly BlockNode[]) =>
  blocks.map((b) => (b.kind === 'paragraph' ? (b.children[0] as { text: string }).text : b.kind));

describe('paginateDocument', () => {
  it('overflows to a new page (content height 100pt = 5 paragraphs)', () => {
    const r = paginateDocument(doc(Array.from({ length: 7 }, (_, i) => para(`p${i}`))), fixed);
    expect(r.pages.map((p) => p.blocks.length)).toEqual([5, 2]);
    expect(r.pages.map((p) => [p.pageNumber, p.totalPages])).toEqual([[1, 2], [2, 2]]);
  });

  it('clamps content height to the 72pt floor', () => {
    const r = paginateDocument(doc(Array.from({ length: 5 }, (_, i) => para(`p${i}`)), 40), fixed);
    expect(r.pages.map((p) => p.blocks.length)).toEqual([3, 2]);
  });

  it('splits a paragraph at an inline page break', () => {
    const p: ParagraphBlock = {
      ...para('a'),
      children: [
        { kind: 'text', text: 'a', style: {} },
        { kind: 'break', breakType: 'page' },
        { kind: 'text', text: 'b', style: {} },
      ],
    };
    const r = paginateDocument(doc([p]), fixed);
    expect(r.pages.map((pg) => texts(pg.blocks))).toEqual([['a'], ['b']]);
  });

  it('honours pageBreakBefore and PageBreakBlock without emitting empty pages', () => {
    const r = paginateDocument(
      doc([{ kind: 'pageBreak' }, para('a'), { kind: 'pageBreak' }, { kind: 'pageBreak' }, para('b', { pageBreakBefore: true }), { kind: 'pageBreak' }]),
      fixed,
    );
    expect(r.pages.map((pg) => texts(pg.blocks))).toEqual([['a'], ['b']]);
  });

  it('pushes a keepNext chain that fits a fresh page to the next page', () => {
    const blocks = [para('a'), para('b'), para('c'), para('d'), para('h', { keepNext: true }), para('anchor')];
    const r = paginateDocument(doc(blocks), fixed);
    expect(r.pages.map((pg) => texts(pg.blocks))).toEqual([['a', 'b', 'c', 'd'], ['h', 'anchor']]);
  });

  it('does not loop on a keepNext chain longer than a page', () => {
    const blocks = Array.from({ length: 12 }, (_, i) => para(`k${i}`, { keepNext: true }));
    const r = paginateDocument(doc(blocks), fixed);
    expect(r.pages.flatMap((pg) => texts(pg.blocks))).toHaveLength(12);
  });

  it('repeats header rows on continuation slices and never drops rows', () => {
    const table: BlockNode = { kind: 'table', id: 't', columnWidthsPt: [100], rows: [row('H', true), ...Array.from({ length: 9 }, (_, i) => row(`r${i}`))] };
    const r = paginateDocument(doc([table]), fixed);
    expect(r.pages.length).toBeGreaterThan(1);
    const bodies: string[] = [];
    for (const pg of r.pages) {
      const t = pg.blocks[0]!;
      if (t.kind !== 'table') throw new Error('table expected');
      expect(t.rows[0]!.isHeader).toBe(true);
      bodies.push(...t.rows.filter((x) => !x.isHeader).map((x) => (x.cells[0]!.blocks[0] as ParagraphBlock).children[0] as never as string).map(String));
    }
    expect(bodies).toHaveLength(9);
  });

  it('guarantees one body row per page for oversized rows', () => {
    const tall: MeasureAdapter = { ...fixed, measureTableRowHeightPt: () => 500, measureBlockHeightPt: (b) => (b.kind === 'table' ? b.rows.length * 500 : 20) };
    const table: BlockNode = { kind: 'table', columnWidthsPt: [100], rows: [row('a'), row('b'), row('c')] };
    const r = paginateDocument(doc([table]), tall);
    expect(r.pages).toHaveLength(3);
  });

  it('attaches footnotes to the page of their reference and reserves their height', () => {
    const withNote = (id: string): ParagraphBlock => ({
      ...para(id),
      children: [{ kind: 'text', text: id, style: {} }, { kind: 'footnoteRef', noteId: id, noteKind: 'footnote', marker: '1' }],
    });
    const fn = (id: string) => ({ id, kind: 'footnote' as const, blocks: [para('note')] });
    const r = paginateDocument(
      doc([para('a'), para('b'), para('c'), para('d'), withNote('n1')], 172, { n1: fn('n1') }),
      fixed,
    );
    // 4 paragraphs (80) + paragraph (20) + footnote (20) = 120 > 100 → the noted paragraph moves.
    expect(r.pages.map((p) => p.blocks.length)).toEqual([4, 1]);
    expect(r.pages.map((p) => p.footnoteIds)).toEqual([[], ['n1']]);
  });

  it('places IEEE-style continuous two-column body on page 1 with slices', () => {
    const title = para('Title');
    const abstract = para('Abstract text');
    const bodyParas = Array.from({ length: 4 }, (_, i) => para(`body${i}`));
    const d: FlowDocumentIR = {
      ...doc([title, abstract]),
      sections: [
        {
          id: 's1',
          pageSetup: setup(792, { columns: 1 }),
          blocks: [title, abstract],
        },
        {
          id: 's2',
          pageSetup: setup(792, {
            continuous: true,
            columns: 2,
            columnGapPt: 18,
            columnRule: true,
          }),
          blocks: bodyParas,
        },
      ],
    };
    const r = paginateDocument(d, fixed);
    expect(r.pages).toHaveLength(1);
    const p0 = r.pages[0]!;
    expect(p0.slices).toHaveLength(2);
    expect(p0.slices![0]!.pageSetup.columns).toBe(1);
    expect(p0.slices![1]!.pageSetup.columns).toBe(2);
    expect(p0.slices![1]!.pageSetup.columnGapPt).toBe(18);
    expect(p0.slices![1]!.pageSetup.columnRule).toBe(true);
    expect(texts(p0.blocks)).toEqual(['Title', 'Abstract text', 'body0', 'body1', 'body2', 'body3']);
    expect(texts(p0.slices![0]!.blocks)).toEqual(['Title', 'Abstract text']);
    expect(texts(p0.slices![1]!.blocks)).toEqual(['body0', 'body1', 'body2', 'body3']);
  });

  it('overflows a continuous two-column section onto its own pages', () => {
    const intro = [para('h1'), para('h2')];
    const many = Array.from({ length: 40 }, (_, i) => para(`b${i}`));
    const d: FlowDocumentIR = {
      kind: 'flow',
      format: 'docx',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      footnotes: {},
      sections: [
        { id: 's1', pageSetup: setup(172, { columns: 1 }), blocks: intro },
        {
          id: 's2',
          pageSetup: setup(172, { continuous: true, columns: 2, columnGapPt: 12 }),
          blocks: many,
        },
      ],
    };
    const r = paginateDocument(d, fixed);
    expect(r.pages.length).toBeGreaterThan(1);
    expect(r.pages[0]!.slices?.length).toBe(2);
    const tail = r.pages.slice(1);
    expect(tail.every((p) => p.sectionId === 's2' && p.pageSetup.columns === 2)).toBe(true);
    const all = r.pages.flatMap((p) => texts(p.blocks));
    expect(all).toEqual([...texts(intro), ...many.map((_, i) => `b${i}`)]);
  });

  it('merges continuous section with matching pageNumberStart onto page 1 (IEEE Transactions pattern)', () => {
    const title = para('IEEE Paper Title');
    const abstract = para('Abstract text');
    const bodyParas = Array.from({ length: 14 }, (_, i) => para(`body${i}`));
    const d: FlowDocumentIR = {
      ...doc([]),
      sections: [
        {
          id: 's1',
          pageSetup: setup(172, { columns: 1, pageNumberStart: 1 }),
          blocks: [title, abstract],
        },
        {
          id: 's2',
          pageSetup: setup(172, {
            continuous: true,
            columns: 2,
            columnGapPt: 18,
            pageNumberStart: 1,
          }),
          blocks: bodyParas,
        },
      ],
    };
    const r = paginateDocument(d, fixed);
    expect(r.pages.length).toBeGreaterThanOrEqual(2);
    const p0 = r.pages[0]!;
    expect(p0.pageNumber).toBe(1);
    expect(p0.slices).toHaveLength(2);
    expect(p0.slices![0]!.sectionId).toBe('s1');
    expect(p0.slices![1]!.sectionId).toBe('s2');
    expect(r.pages[1]!.pageNumber).toBe(2);
    expect(r.pages[1]!.sectionId).toBe('s2');
    expect(r.pages.flatMap((p) => texts(p.blocks))).toEqual([
      'IEEE Paper Title',
      'Abstract text',
      ...bodyParas.map((_, i) => `body${i}`),
    ]);
  });

  it('forces a new page when continuous section has a discontinuous pageNumberStart', () => {
    const d: FlowDocumentIR = {
      ...doc([]),
      sections: [
        {
          id: 's1',
          pageSetup: setup(792, { columns: 1, pageNumberStart: 1 }),
          blocks: [para('Cover')],
        },
        {
          id: 's2',
          pageSetup: setup(792, {
            continuous: true,
            columns: 2,
            pageNumberStart: 5,
          }),
          blocks: [para('Body')],
        },
      ],
    };
    const r = paginateDocument(d, fixed);
    expect(r.pages).toHaveLength(2);
    expect(r.pages[0]!.pageNumber).toBe(1);
    expect(r.pages[0]!.sectionId).toBe('s1');
    expect(r.pages[0]!.slices).toBeUndefined();
    expect(r.pages[1]!.pageNumber).toBe(5);
    expect(r.pages[1]!.sectionId).toBe('s2');
    expect(r.pages[1]!.totalPages).toBe(2);
  });

  it('starts a new page when continuous section changes orientation', () => {
    const d: FlowDocumentIR = {
      kind: 'flow',
      format: 'docx',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: {},
      footnotes: {},
      sections: [
        { id: 's1', pageSetup: setup(172, { columns: 1 }), blocks: [para('a')] },
        {
          id: 's2',
          pageSetup: setup(792, {
            continuous: true,
            columns: 2,
            orientation: 'landscape',
            widthPt: 792,
            heightPt: 612,
          }),
          blocks: [para('b')],
        },
      ],
    };
    const r = paginateDocument(d, fixed);
    expect(r.pages).toHaveLength(2);
    expect(r.pages[0]!.blocks).toHaveLength(1);
    expect(r.pages[1]!.sectionId).toBe('s2');
    expect(r.pages[1]!.pageSetup.orientation).toBe('landscape');
  });

  it('fits more short paragraphs per page in two-column mode with conservation', () => {
    const oneCol = paginateDocument(
      doc(Array.from({ length: 20 }, (_, i) => para(`p${i}`)), 172),
      fixed,
    );
    const twoColDoc: FlowDocumentIR = {
      ...doc([]),
      sections: [
        {
          id: 's',
          pageSetup: setup(172, { columns: 2, columnGapPt: 24 }),
          blocks: Array.from({ length: 20 }, (_, i) => para(`p${i}`)),
        },
      ],
    };
    const twoCol = paginateDocument(twoColDoc, fixed);
    const oneFirst = oneCol.pages[0]!.blocks.length;
    const twoFirst = twoCol.pages[0]!.blocks.length;
    expect(twoFirst).toBeGreaterThan(oneFirst);
    expect(oneCol.pages.flatMap((p) => texts(p.blocks))).toEqual(
      twoCol.pages.flatMap((p) => texts(p.blocks)),
    );
  });

  it('starts every section on a fresh page and honours pageNumberStart', () => {
    const d = doc([para('a')]);
    const two: FlowDocumentIR = {
      ...d,
      sections: [
        { id: 's1', pageSetup: setup(172, { pageNumberStart: 7 }), blocks: [para('a')] },
        { id: 's2', pageSetup: setup(172), blocks: [para('b')] },
      ],
    };
    const r = paginateDocument(two, fixed);
    expect(r.pages.map((p) => [p.sectionId, p.pageNumber, p.totalPages])).toEqual([['s1', 7, 2], ['s2', 8, 2]]);
  });

  it('oddPage section break skips an even page after a one-page prior section', () => {
    const two: FlowDocumentIR = {
      ...doc([]),
      sections: [
        { id: 's1', pageSetup: setup(172), blocks: [para('a')] },
        { id: 's2', pageSetup: setup(172, { sectionType: 'oddPage' }), blocks: [para('b')] },
      ],
    };
    const r = paginateDocument(two, fixed);
    expect(r.pages).toHaveLength(3);
    expect(r.pages.map((p) => [p.pageNumber, p.totalPages, texts(p.blocks)])).toEqual([
      [1, 3, ['a']],
      [2, 3, []],
      [3, 3, ['b']],
    ]);
  });

  it('oddPage section break needs no skip when the next page is already odd', () => {
    const two: FlowDocumentIR = {
      ...doc([]),
      sections: [
        { id: 's1', pageSetup: setup(172), blocks: Array.from({ length: 6 }, (_, i) => para(`p${i}`)) },
        { id: 's2', pageSetup: setup(172, { sectionType: 'oddPage' }), blocks: [para('b')] },
      ],
    };
    const r = paginateDocument(two, fixed);
    expect(r.pages).toHaveLength(3);
    const s2Start = r.pages.find((p) => texts(p.blocks).includes('b'));
    expect(s2Start?.pageNumber).toBe(3);
    expect(r.pages.every((p) => p.totalPages === 3)).toBe(true);
  });

  it('evenPage section break skips an odd page after a two-page prior section', () => {
    const two: FlowDocumentIR = {
      ...doc([]),
      sections: [
        { id: 's1', pageSetup: setup(172), blocks: Array.from({ length: 6 }, (_, i) => para(`p${i}`)) },
        { id: 's2', pageSetup: setup(172, { sectionType: 'evenPage' }), blocks: [para('b')] },
      ],
    };
    const r = paginateDocument(two, fixed);
    expect(r.pages).toHaveLength(4);
    const s2Start = r.pages.find((p) => texts(p.blocks).includes('b'));
    expect(s2Start?.pageNumber).toBe(4);
    expect(r.pages[2]).toMatchObject({ pageNumber: 3, blocks: [] });
    expect(r.pages.every((p) => p.totalPages === 4)).toBe(true);
  });

  it('pageNumberStart overrides oddPage parity adjustment', () => {
    const two: FlowDocumentIR = {
      ...doc([]),
      sections: [
        { id: 's1', pageSetup: setup(172), blocks: [para('a')] },
        {
          id: 's2',
          pageSetup: setup(172, { sectionType: 'oddPage', pageNumberStart: 1 }),
          blocks: [para('b')],
        },
      ],
    };
    const r = paginateDocument(two, fixed);
    expect(r.pages.map((p) => [p.pageNumber, texts(p.blocks)])).toEqual([
      [1, ['a']],
      [1, ['b']],
    ]);
  });
});

function paragraphLineCount(p: ParagraphBlock): number {
  const t = paragraphPlainText(p);
  if (t.startsWith('fill') || /^f\d+$/.test(t) || t.startsWith('pre')) return 2;
  if (t.startsWith('keep ')) return 6;
  return Math.max(1, Math.ceil(t.length / 12));
}

const adaptiveMeasure = (linePt = 10): MeasureAdapter => ({
  measureParagraphLineHeightsPt: (p) =>
    Array.from({ length: paragraphLineCount(p) }, () => linePt),
  measureBlockHeightPt: (p) => {
    if (p.kind !== 'paragraph') return p.kind === 'table' ? p.rows.length * 20 : 0;
    return (p.style.spaceBeforePt ?? 0) + paragraphLineCount(p) * linePt + (p.style.spaceAfterPt ?? 0);
  },
  measureTableRowHeightPt: () => 20,
});

describe('paragraph line splitting', () => {
  it('splits across pages with widowControl (>=2 lines per side)', () => {
    const longText = 'word '.repeat(40).trim();
    const long = para(longText, { widowControl: true });
    const blocks = [...Array.from({ length: 4 }, (_, i) => para(`fill${i}`)), long];
    const m = adaptiveMeasure();
    const r = paginateDocument(doc(blocks, 172), m);
    expect(r.pages.length).toBeGreaterThanOrEqual(2);
    const longParts = r.pages.flatMap((pg) => pg.blocks).filter(
      (b): b is ParagraphBlock => b.kind === 'paragraph' && paragraphPlainText(b).startsWith('word'),
    );
    expect(longParts.length).toBeGreaterThanOrEqual(2);
    const firstLines = m.measureParagraphLineHeightsPt(longParts[0]!, 400).length;
    const secondLines = m.measureParagraphLineHeightsPt(longParts[1]!, 400).length;
    expect(firstLines).toBeGreaterThanOrEqual(2);
    expect(secondLines).toBeGreaterThanOrEqual(2);
    expect(longParts.map(paragraphPlainText).join('')).toBe(paragraphPlainText(long));
  });

  it('moves a 6-line paragraph intact when keepLines is true', () => {
    const tall = para('keep '.repeat(50), { keepLines: true });
    const blocks = [...Array.from({ length: 4 }, (_, i) => para(`f${i}`)), tall];
    const m = adaptiveMeasure();
    const r = paginateDocument(doc(blocks, 172), m);
    expect(r.pages[0]!.blocks.length).toBe(4);
    expect(r.pages[1]!.blocks.length).toBe(1);
    expect(paragraphPlainText(r.pages[1]!.blocks[0] as ParagraphBlock)).toBe(paragraphPlainText(tall));
  });

  it('splits a paragraph taller than one page across multiple pages without looping', () => {
    const long = para('x '.repeat(500));
    const m = adaptiveMeasure(10);
    const r = paginateDocument(doc([long], 172), m);
    expect(r.pages.length).toBeGreaterThanOrEqual(2);
    expect(r.pages.length).toBeLessThanOrEqual(80);
    const out = r.pages.flatMap((pg) => pg.blocks).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
    expect(out.map(paragraphPlainText).join('')).toBe(paragraphPlainText(long));
  });

  it('continuation fragment has no id, list, or heading and conserves text', () => {
    const text = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda '.repeat(3).trim();
    const heading: ParagraphBlock = {
      kind: 'paragraph',
      id: 'h1',
      headingLevel: 2,
      list: { listId: 'l1', level: 0, ordered: false, markerText: '•' },
      style: { spaceBeforePt: 6, spaceAfterPt: 6, firstLineIndentPt: 12 },
      pagination: { widowControl: true },
      children: [{ kind: 'text', text, style: {} }],
    };
    const blocks = [...Array.from({ length: 3 }, (_, i) => para(`pre${i}`)), heading];
    const m = adaptiveMeasure();
    const r = paginateDocument(doc(blocks, 172), m);
    const preTexts = new Set(blocks.slice(0, 3).map((b) => paragraphPlainText(b as ParagraphBlock)));
    const headingParts = r.pages
      .flatMap((pg) => pg.blocks)
      .filter((b): b is ParagraphBlock => b.kind === 'paragraph' && !preTexts.has(paragraphPlainText(b)));
    expect(headingParts.length).toBeGreaterThanOrEqual(2);
    const cont = headingParts.find((p) => p.id === undefined);
    expect(cont).toBeDefined();
    expect(cont!.list).toBeUndefined();
    expect(cont!.headingLevel).toBeUndefined();
    expect(headingParts.map(paragraphPlainText).join('')).toBe(text);
    const withId = headingParts.filter((p) => p.id !== undefined);
    expect(withId).toHaveLength(1);
    expect(withId[0]!.id).toBe('h1');
  });
});

describe('planParagraphSplit', () => {
  it('returns all lines when it fits, 0 for keepLines, respects widow/orphan', () => {
    const lines = [10, 10, 10, 10, 10, 10];
    expect(planParagraphSplit(lines, 100, {})).toBe(6);
    expect(planParagraphSplit(lines, 35, { keepLines: true })).toBe(0);
    expect(planParagraphSplit(lines, 35, {})).toBe(3);
    expect(planParagraphSplit(lines, 55, {})).toBe(4); // leaves 2 on the next page
    expect(planParagraphSplit(lines, 15, {})).toBe(0); // orphan
    expect(planParagraphSplit([10, 10, 10], 15, {})).toBe(0);
  });
});

describe('createHeuristicMeasureAdapter', () => {
  const m = createHeuristicMeasureAdapter();
  it('is deterministic and grows with text length', () => {
    const short = para('hello world');
    const long = para('lorem ipsum dolor sit amet '.repeat(40));
    expect(m.measureBlockHeightPt(short, 400)).toBe(m.measureBlockHeightPt(short, 400));
    expect(m.measureBlockHeightPt(long, 400)).toBeGreaterThan(m.measureBlockHeightPt(short, 400) * 5);
    expect(m.measureParagraphLineHeightsPt(long, 400).length).toBeGreaterThan(5);
  });
  it('paginates a realistic document into several pages', () => {
    const blocks = Array.from({ length: 60 }, (_, i) => para(`Paragraph ${i} `.repeat(30)));
    const r = paginateDocument(doc(blocks, 792), m);
    expect(r.pages.length).toBeGreaterThan(3);
  });

  it('measures inline and display math nodes with width, height, and clean display breaks', () => {
    const plain = para('x');
    const inlineMath: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [
        { kind: 'text', text: 'Let ', style: {} },
        { kind: 'math', display: 'inline', mathml: '<math><mi>x</mi></math>', fallbackText: 'x' },
        { kind: 'text', text: ' be real.', style: {} },
      ],
    };
    const inlineLines = m.measureParagraphLineHeightsPt(inlineMath, 400);
    expect(inlineLines).toHaveLength(1);
    expect(inlineLines[0]!).toBeCloseTo(11 * 1.35, 5);
    expect(m.measureBlockHeightPt(inlineMath, 400)).toBeGreaterThan(m.measureBlockHeightPt(plain, 400));

    // Inline math respects minimum width (~36pt) and wraps when repeated.
    const manyInlineMath: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: Array.from({ length: 6 }, () => ({
        kind: 'math' as const,
        display: 'inline' as const,
        mathml: '<math><mi>x</mi></math>',
        fallbackText: 'x',
      })),
    };
    expect(m.measureParagraphLineHeightsPt(manyInlineMath, 100).length).toBeGreaterThanOrEqual(3);

    // Standalone display math occupies a single tall line without trailing blank line.
    const soloDisplayMath: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [
        { kind: 'math', display: 'block', mathml: '<math display="block"><mi>E</mi></math>', fallbackText: 'E = mc^2' },
      ],
    };
    const soloLines = m.measureParagraphLineHeightsPt(soloDisplayMath, 400);
    expect(soloLines).toHaveLength(1);
    expect(soloLines[0]!).toBeCloseTo(Math.max(11 * 2.2, 24), 5);

    // Display math surrounded by text breaks cleanly onto its own line.
    const surroundedDisplayMath: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [
        { kind: 'text', text: 'Before ', style: {} },
        { kind: 'math', display: 'block', mathml: '<math display="block"><mi>E</mi></math>', fallbackText: 'E = mc^2' },
        { kind: 'text', text: ' After', style: {} },
      ],
    };
    const surroundedLines = m.measureParagraphLineHeightsPt(surroundedDisplayMath, 400);
    expect(surroundedLines).toHaveLength(3);
    expect(surroundedLines[0]!).toBeCloseTo(11 * 1.15, 5);
    expect(surroundedLines[1]!).toBeCloseTo(Math.max(11 * 2.2, 24), 5);
    expect(surroundedLines[2]!).toBeCloseTo(11 * 1.15, 5);
  });

  it('measures ruby base text so CJK ruby runs wrap instead of having zero width', () => {
    const rubyPara: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: Array.from({ length: 6 }, () => ({
        kind: 'ruby' as const,
        base: [{ kind: 'text' as const, text: '日本語漢字', style: {} }],
        annotation: 'にほんごかんじ',
      })),
    };
    const equivalentPlain: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: Array.from({ length: 6 }, () => ({
        kind: 'text' as const,
        text: '日本語漢字',
        style: {},
      })),
    };
    const rubyLines = m.measureParagraphLineHeightsPt(rubyPara, 100);
    expect(rubyLines.length).toBeGreaterThan(2);
    expect(m.measureBlockHeightPt(rubyPara, 100)).toBeCloseTo(
      m.measureBlockHeightPt(equivalentPlain, 100),
      5,
    );
  });

  it('reserves default and explicit dimensions for chart nodes', () => {
    const defaultChart: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [
        {
          kind: 'chart',
          chartKind: 'column',
          categories: ['Q1', 'Q2'],
          series: [{ name: 'Sales', values: [10, 20] }],
          alt: 'Sales chart',
        },
      ],
    };
    expect(m.measureBlockHeightPt(defaultChart, 400)).toBe(220);

    const sizedChart: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [
        {
          kind: 'chart',
          chartKind: 'line',
          categories: ['A', 'B'],
          series: [{ name: 'Metric', values: [1, 2] }],
          widthPt: 260,
          heightPt: 180,
          alt: 'Metric chart',
        },
      ],
    };
    expect(m.measureBlockHeightPt(sizedChart, 400)).toBe(180);

    // Chart wraps to a new line when preceding text leaves insufficient horizontal room.
    const textThenChart: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [
        { kind: 'text', text: 'Figure 1 shows the quarterly trend: ', style: {} },
        {
          kind: 'chart',
          chartKind: 'bar',
          categories: ['Q1'],
          series: [{ name: 'Rev', values: [5] }],
          alt: 'Quarterly trend',
        },
      ],
    };
    const chartLines = m.measureParagraphLineHeightsPt(textThenChart, 360);
    expect(chartLines).toHaveLength(2);
    expect(chartLines[1]!).toBe(220);
  });

  it('skips deleted revision runs while still measuring inserted runs', () => {
    const base = para('Keep this text.');
    const withDel: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [
        { kind: 'text', text: 'Keep this text.', style: {} },
        {
          kind: 'text',
          text: 'Deleted words that would otherwise wrap onto many extra lines. '.repeat(30),
          style: {},
          revision: { kind: 'del', author: 'Reviewer' },
        },
      ],
    };
    expect(m.measureParagraphLineHeightsPt(withDel, 300)).toEqual(
      m.measureParagraphLineHeightsPt(base, 300),
    );
    expect(m.measureBlockHeightPt(withDel, 300)).toBe(m.measureBlockHeightPt(base, 300));

    const withIns: ParagraphBlock = {
      kind: 'paragraph',
      style: {},
      pagination: {},
      children: [
        { kind: 'text', text: 'Keep this text. ', style: {} },
        {
          kind: 'text',
          text: 'Inserted words that should wrap onto extra lines. '.repeat(20),
          style: {},
          revision: { kind: 'ins', author: 'Author' },
        },
      ],
    };
    expect(m.measureParagraphLineHeightsPt(withIns, 300).length).toBeGreaterThan(3);
  });
});
