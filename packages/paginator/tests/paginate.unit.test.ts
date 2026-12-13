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
});
