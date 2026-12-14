import { describe, expect, it } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  InlineNode,
  ParagraphBlock,
  TableBlock,
} from '@office-document-viewer/core';
import {
  paginateDocument,
  paragraphPlainText,
  type MeasureAdapter,
} from '../src/index.js';

function makeDoc(
  blocks: BlockNode[],
  footnotes: FlowDocumentIR['footnotes'],
  opts: { heightPt?: number; footnoteRestart?: 'continuous' | 'eachPage' } = {},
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
        id: 's1',
        pageSetup: {
          widthPt: 612,
          heightPt: opts.heightPt ?? 272, // contentH = 272 - 72 = 200pt
          orientation: 'portrait',
          marginsPt: { top: 36, right: 72, bottom: 36, left: 72 },
          headerDistancePt: 18,
          footerDistancePt: 18,
          columns: 1,
          differentFirstPage: false,
          evenAndOddHeaders: false,
          ...(opts.footnoteRestart !== undefined ? { footnoteRestart: opts.footnoteRestart } : {}),
        },
        blocks,
      },
    ],
  };
}

const para = (children: InlineNode[], id?: string): ParagraphBlock => ({
  kind: 'paragraph',
  ...(id !== undefined ? { id } : {}),
  style: {},
  pagination: {},
  children,
});

const textPara = (text: string, id?: string): ParagraphBlock =>
  para([{ kind: 'text', text, style: {} }], id);

describe('weird & exotic footnotes in paginator', () => {
  it('splits a giant multi-paragraph footnote across multiple pages and conserves 100% of blocks', () => {
    // contentH = 200pt, body = 40pt, separator = 12pt => 148pt available on page 1.
    // Footnote has 5 paragraphs * 80pt = 400pt total -> spans 3 pages!
    const fnBlocks = Array.from({ length: 5 }, (_, idx) =>
      textPara(`Footnote paragraph ${idx + 1}.`, `fn-p${idx + 1}`),
    );
    const bodyPara = para([
      { kind: 'text', text: 'Main body text.', style: {} },
      { kind: 'footnoteRef', noteId: 'fn1', noteKind: 'footnote', marker: '1' },
    ]);

    const measure: MeasureAdapter = {
      measureBlockHeightPt: (b) => {
        if (b.kind !== 'paragraph') return 0;
        return b.id?.startsWith('fn-p') ? 80 : 40;
      },
      measureParagraphLineHeightsPt: (b) =>
        b.id?.startsWith('fn-p') ? [80] : [20, 20],
      measureTableRowHeightPt: () => 20,
    };

    const result = paginateDocument(makeDoc([bodyPara], { fn1: { id: 'fn1', kind: 'footnote', blocks: fnBlocks } }), measure);
    expect(result.pages.length).toBe(3);

    // Page 1: 148pt budget fits 1 fn paragraph (80pt)
    expect(result.pages[0]!.footnoteIds).toEqual(['fn1']);
    expect(result.pages[0]!.footnoteContinuedIds).toBeUndefined();
    expect(result.pages[0]!.footnoteSlices?.['fn1']?.map((b) => (b as ParagraphBlock).id)).toEqual(['fn-p1']);

    // Page 2: 188pt budget fits 2 fn paragraphs (160pt)
    expect(result.pages[1]!.footnoteIds).toEqual(['fn1']);
    expect(result.pages[1]!.footnoteContinuedIds).toEqual(['fn1']);
    expect(result.pages[1]!.footnoteSlices?.['fn1']?.map((b) => (b as ParagraphBlock).id)).toEqual([
      'fn-p2',
      'fn-p3',
    ]);

    // Page 3: remaining 2 fn paragraphs (160pt)
    expect(result.pages[2]!.footnoteIds).toEqual(['fn1']);
    expect(result.pages[2]!.footnoteContinuedIds).toEqual(['fn1']);
    expect(result.pages[2]!.footnoteSlices?.['fn1']?.map((b) => (b as ParagraphBlock).id)).toEqual([
      'fn-p4',
      'fn-p5',
    ]);

    const allText = result.pages
      .flatMap((p) => p.footnoteSlices?.['fn1'] ?? [])
      .map((b) => paragraphPlainText(b as ParagraphBlock))
      .join(' ');
    expect(allText).toBe(
      'Footnote paragraph 1. Footnote paragraph 2. Footnote paragraph 3. Footnote paragraph 4. Footnote paragraph 5.',
    );
  });

  it('splits a huge single-paragraph footnote across pages at line boundaries', () => {
    const words = Array.from({ length: 20 }, (_, i) => `word${i + 1}`).join(' ');
    const fnPara = textPara(words, 'huge-fn');
    const bodyPara = para([
      { kind: 'text', text: 'Body', style: {} },
      { kind: 'footnoteRef', noteId: 'fn1', noteKind: 'footnote', marker: '1' },
    ]);

    const measure: MeasureAdapter = {
      measureBlockHeightPt: (b) => {
        if (b.kind !== 'paragraph') return 0;
        const len = paragraphPlainText(b).length;
        return b.id === undefined && len < 20 ? 40 : Math.ceil(len / 20) * 40;
      },
      measureParagraphLineHeightsPt: (b) => {
        const lines = Math.max(2, Math.ceil(paragraphPlainText(b).length / 10));
        return Array.from({ length: lines }, () => 20);
      },
      measureTableRowHeightPt: () => 20,
    };

    const result = paginateDocument(
      makeDoc([bodyPara], { fn1: { id: 'fn1', kind: 'footnote', blocks: [fnPara] } }),
      measure,
    );

    expect(result.pages.length).toBeGreaterThanOrEqual(2);
    expect(result.pages[0]!.footnoteSlices?.['fn1']).toBeDefined();
    expect(result.pages[1]!.footnoteContinuedIds).toEqual(['fn1']);

    const reconstructed = result.pages
      .flatMap((p) => p.footnoteSlices?.['fn1'] ?? [])
      .map((b) => paragraphPlainText(b as ParagraphBlock))
      .join('');
    expect(reconstructed).toBe(words);
  });

  it('does not populate footnoteSlices or footnoteContinuedIds on normal pages', () => {
    const bodyPara = para([
      { kind: 'text', text: 'Normal body', style: {} },
      { kind: 'footnoteRef', noteId: 'fn1', noteKind: 'footnote', marker: '1' },
    ]);
    const measure: MeasureAdapter = {
      measureBlockHeightPt: () => 20,
      measureParagraphLineHeightsPt: () => [20],
      measureTableRowHeightPt: () => 20,
    };
    const result = paginateDocument(
      makeDoc([bodyPara], { fn1: { id: 'fn1', kind: 'footnote', blocks: [textPara('Short note')] } }),
      measure,
    );
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.footnoteSlices).toBeUndefined();
    expect(result.pages[0]!.footnoteContinuedIds).toBeUndefined();
  });

  it('discovers footnotes inside ruby annotations and nested tables', () => {
    const rubyPara = para([
      {
        kind: 'ruby',
        annotation: 'ruby',
        base: [{ kind: 'footnoteRef', noteId: 'fnRuby', noteKind: 'footnote', marker: '1' }],
      },
    ]);
    const nestedTable: TableBlock = {
      kind: 'table',
      style: {},
      columnWidthsPt: [200],
      rows: [
        {
          isHeader: false,
          cantSplit: false,
          cells: [
            {
              colSpan: 1,
              rowSpan: 1,
              blocks: [
                para([{ kind: 'footnoteRef', noteId: 'fnNested', noteKind: 'footnote', marker: '2' }]),
              ],
            },
          ],
        },
      ],
    };
    const outerTable: TableBlock = {
      kind: 'table',
      style: {},
      columnWidthsPt: [200],
      rows: [
        {
          isHeader: false,
          cantSplit: false,
          cells: [{ colSpan: 1, rowSpan: 1, blocks: [nestedTable] }],
        },
      ],
    };

    const measure: MeasureAdapter = {
      measureBlockHeightPt: () => 20,
      measureParagraphLineHeightsPt: () => [20],
      measureTableRowHeightPt: () => 20,
    };

    const result = paginateDocument(
      makeDoc([rubyPara, outerTable], {
        fnRuby: { id: 'fnRuby', kind: 'footnote', blocks: [textPara('Ruby fn')] },
        fnNested: { id: 'fnNested', kind: 'footnote', blocks: [textPara('Nested fn')] },
      }),
      measure,
    );
    expect(result.pages[0]!.footnoteIds).toEqual(['fnRuby', 'fnNested']);
  });

  it('preserves custom marks and unmarked notes on eachPage restart without bumping numeric sequence', () => {
    const p1 = para([
      { kind: 'footnoteRef', noteId: 'fnStar', noteKind: 'footnote', marker: '*', customMark: true },
      { kind: 'footnoteRef', noteId: 'fnNum1', noteKind: 'footnote', marker: '1' },
      { kind: 'footnoteRef', noteId: 'fnEmpty', noteKind: 'footnote', marker: '', customMark: true },
      { kind: 'footnoteRef', noteId: 'fnNum2', noteKind: 'footnote', marker: '2' },
    ]);
    const measure: MeasureAdapter = {
      measureBlockHeightPt: () => 20,
      measureParagraphLineHeightsPt: () => [20],
      measureTableRowHeightPt: () => 20,
    };
    const result = paginateDocument(
      makeDoc(
        [p1],
        {
          fnStar: { id: 'fnStar', kind: 'footnote', blocks: [textPara('Star')] },
          fnNum1: { id: 'fnNum1', kind: 'footnote', blocks: [textPara('First')] },
          fnEmpty: { id: 'fnEmpty', kind: 'footnote', blocks: [textPara('Unmarked')] },
          fnNum2: { id: 'fnNum2', kind: 'footnote', blocks: [textPara('Second')] },
        },
        { footnoteRestart: 'eachPage' },
      ),
      measure,
    );
    expect(result.pages[0]!.footnoteMarkers).toEqual({
      fnNum1: '1',
      fnNum2: '2',
    });
  });
});
