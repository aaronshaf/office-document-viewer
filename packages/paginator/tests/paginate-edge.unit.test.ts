import { describe, expect, it } from 'vitest';
import type { BlockNode, FlowDocumentIR, ParagraphBlock, TableRow } from '@office-document-viewer/core';
import {
  paginateDocument,
  paragraphPlainText,
  planParagraphSplit,
  splitParagraphAtLines,
  type MeasureAdapter,
} from '../src/index.js';

const fixed: MeasureAdapter = {
  measureBlockHeightPt: (b) =>
    b.kind === 'paragraph' ? 20 : b.kind === 'table' ? b.rows.length * 20 : 0,
  measureParagraphLineHeightsPt: () => [10, 10, 10, 10, 10, 10],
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

function doc(
  blocks: BlockNode[],
  heightPt = 172,
  footnotes: FlowDocumentIR['footnotes'] = {},
): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    footnotes,
    sections: [
      {
        id: 's',
        pageSetup: {
          widthPt: 612,
          heightPt,
          orientation: 'portrait',
          marginsPt: { top: 36, right: 72, bottom: 36, left: 72 },
          headerDistancePt: 18,
          footerDistancePt: 18,
          columns: 1,
          differentFirstPage: false,
          evenAndOddHeaders: false,
        },
        blocks,
      },
    ],
  };
}

describe('planParagraphSplit edge cases', () => {
  it('returns greedy fit when widowControl is false', () => {
    const lines = [10, 10, 10, 10, 10, 10];
    expect(planParagraphSplit(lines, 35, { widowControl: false })).toBe(3);
    expect(planParagraphSplit(lines, 55, { widowControl: false })).toBe(5);
  });
});

describe('splitParagraphAtLines inlines', () => {
  it('conserves field and hyperlink text across a split', () => {
    const p: ParagraphBlock = {
      kind: 'paragraph',
      id: 'p1',
      style: { spaceBeforePt: 6, spaceAfterPt: 6, firstLineIndentPt: 10 },
      pagination: {},
      children: [
        { kind: 'text', text: 'intro words ', style: {} },
        { kind: 'field', fieldType: 'page', fallbackText: 'PAGE-NUM', style: {} },
        { kind: 'text', text: ' tail ', style: {} },
        {
          kind: 'hyperlink',
          href: 'https://example.test',
          children: [{ kind: 'text', text: 'linked phrase', style: {} }],
        },
      ],
    };
    const full = paragraphPlainText(p);
    const parts = splitParagraphAtLines(p, 3, 6);
    expect(parts).not.toBeNull();
    const [head, tail] = parts!;
    expect(paragraphPlainText(head) + paragraphPlainText(tail)).toBe(full);
    expect(tail.id).toBeUndefined();
    expect(tail.style.spaceBeforePt).toBeUndefined();
    expect(head.style.spaceAfterPt).toBeUndefined();
  });
});

describe('paginateDocument edge cases', () => {
  it('repeats table headers across three or more pages', () => {
    const table: BlockNode = {
      kind: 'table',
      id: 'wide',
      columnWidthsPt: [100],
      rows: [row('H', true), ...Array.from({ length: 11 }, (_, i) => row(`r${i}`))],
    };
    const r = paginateDocument(doc([table]), fixed);
    expect(r.pages.length).toBeGreaterThanOrEqual(3);
    for (const pg of r.pages) {
      const t = pg.blocks[0];
      expect(t?.kind).toBe('table');
      if (t?.kind === 'table') expect(t.rows[0]?.isHeader).toBe(true);
    }
    const bodyRows = r.pages.flatMap((pg) => {
      const t = pg.blocks[0];
      return t?.kind === 'table' ? t.rows.filter((x) => !x.isHeader) : [];
    });
    expect(bodyRows).toHaveLength(11);
  });

  it('collects footnote refs nested inside hyperlinks', () => {
    const withLinkNote: ParagraphBlock = {
      ...para('anchor'),
      children: [
        { kind: 'text', text: 'see ', style: {} },
        {
          kind: 'hyperlink',
          href: 'https://example.test/note',
          children: [
            { kind: 'text', text: 'source', style: {} },
            { kind: 'footnoteRef', noteId: 'n1', noteKind: 'footnote', marker: '1' },
          ],
        },
      ],
    };
    const d = doc([para('a'), para('b'), para('c'), para('d'), withLinkNote], 172, {
      n1: { id: 'n1', kind: 'footnote', blocks: [para('note body')] },
    });
    const r = paginateDocument(d, fixed);
    expect(r.pages.flatMap((p) => p.footnoteIds)).toEqual(['n1']);
  });
});