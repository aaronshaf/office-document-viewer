/**
 * Wave 10 Track 10C — multi-column caption/table keepNext and wrapPolygon shape-outside.
 *
 * Spec anchors:
 * - ECMA-376 Part 1 §17.3.1.14 `w:keepNext`: a caption stays with the following table
 *   (or figure) so CSS/paginator column breaks cannot strand `TABLE I` at the bottom of
 *   column 1 while the table starts column 2.
 * - ECMA-376 §20.4.2.18 / §20.4.2.19 `wp:wrapPolygon` on `wp:wrapTight` / `wp:wrapThrough`:
 *   text hugs the polygon contour via CSS `shape-outside: polygon(...)` (percent coords).
 */
import { describe, expect, it } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  ImageNode,
  PageSetup,
  ParagraphBlock,
  TableRow,
} from '@office-document-viewer/core';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';
import {
  isCaptionLabelParagraph,
  paginateDocument,
  paragraphPlainText,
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

const para = (t: string, hints: ParagraphBlock['pagination'] = {}, extra: Partial<ParagraphBlock> = {}): ParagraphBlock => ({
  kind: 'paragraph',
  style: extra.style ?? {},
  pagination: hints,
  children: extra.children ?? [{ kind: 'text', text: t, style: {} }],
  ...extra,
});

const row = (t: string, isHeader = false): TableRow => ({
  isHeader,
  cantSplit: false,
  cells: [{ colSpan: 1, rowSpan: 1, blocks: [para(t)] }],
});

const table = (rows: number): BlockNode => ({
  kind: 'table',
  id: 't',
  columnWidthsPt: [120],
  rows: Array.from({ length: rows }, (_, i) => row(`r${i}`)),
});

function doc(
  blocks: BlockNode[],
  heightPt = 252,
  extra: { columns?: number; footnotes?: FlowDocumentIR['footnotes'] } = {},
): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [
      {
        id: 's',
        pageSetup: setup(heightPt, {
          columns: extra.columns ?? 1,
          columnGapPt: 18,
        }),
        blocks,
      },
    ],
    footnotes: extra.footnotes ?? {},
  };
}

describe('Wave 10C caption label detection', () => {
  it('recognizes TABLE / Fig labels used as captions', () => {
    expect(isCaptionLabelParagraph(para('TABLE I'))).toBe(true);
    expect(isCaptionLabelParagraph(para('Fig. 1. A sample caption'))).toBe(true);
    expect(isCaptionLabelParagraph(para('Figure 2'))).toBe(true);
    expect(isCaptionLabelParagraph(para('Introduction'))).toBe(false);
  });
});

describe('Wave 10C multi-column caption-to-table keepNext', () => {
  it('moves a keepNext caption with its table to the next page when the pair does not fit', () => {
    const blocks: BlockNode[] = [
      para('a'),
      para('b'),
      para('c'),
      para('d'),
      para('TABLE I', { keepNext: true }),
      table(3),
    ];
    const r = paginateDocument(doc(blocks, 172), fixed);
    const pages = r.pages.map((p) =>
      p.blocks.map((b) => (b.kind === 'paragraph' ? paragraphPlainText(b) : b.kind)),
    );
    expect(pages[0]).toEqual(['a', 'b', 'c', 'd']);
    expect(pages[1]?.[0]).toBe('TABLE I');
    expect(pages[1]?.[1]).toBe('table');
  });

  it('does not strand a keepNext caption in column 1 away from its table at the footnote split', () => {
    const caption = para('TABLE I', { keepNext: true });
    const tbl = table(3);
    const blocks: BlockNode[] = [
      para('lead-fn'),
      para('f1'),
      para('f2'),
      para('f3'),
      para('f4'),
      caption,
      tbl,
      para('after-a'),
      para('after-b'),
      para('after-c'),
    ];
    blocks[0] = {
      ...para('lead-fn'),
      children: [
        { kind: 'text', text: 'lead-fn', style: {} },
        { kind: 'footnoteRef', noteId: 'n1', noteKind: 'footnote', marker: '1' },
      ],
    };
    const r = paginateDocument(
      doc(blocks, 252, {
        columns: 2,
        footnotes: {
          n1: { id: 'n1', kind: 'footnote', blocks: [para('Footnote occupying column 1.')] },
        },
      }),
      fixed,
    );
    const page = r.pages[0]!;
    const slice = page.slices?.find((s) => s.columnFootnoteSplitIndex !== undefined);
    expect(slice).toBeDefined();
    const splitAt = slice!.columnFootnoteSplitIndex!;
    const capIdx = slice!.blocks.findIndex(
      (b) => b.kind === 'paragraph' && paragraphPlainText(b) === 'TABLE I',
    );
    const tblIdx = slice!.blocks.findIndex((b) => b.kind === 'table');
    expect(capIdx).toBeGreaterThanOrEqual(0);
    expect(tblIdx).toBe(capIdx + 1);
    expect(capIdx < splitAt).toBe(tblIdx < splitAt);
  });
});

describe('Wave 10C wrapPolygon shape-outside', () => {
  it('emits percent polygon coords for IR tuple wrapPolygon on a tight float', () => {
    const img: ImageNode = {
      kind: 'image',
      assetId: 'x',
      alt: 'tight',
      widthPt: 80,
      heightPt: 60,
      layout: {
        wrap: 'tight',
        align: 'left',
        wrapPolygon: [
          [0, 0],
          [1, 0.5],
          [0, 1],
        ],
        wrapDistancePt: 4,
      },
    };
    const { html } = renderDocumentToHtml(
      doc([para('wrap', {}, { children: [img, { kind: 'text', text: 'body text beside the float.', style: {} }] })]),
    );
    expect(html).toContain('shape-outside: polygon(0% 0%, 100% 50%, 0% 100%)');
    expect(html).toContain('shape-margin: 4pt');
  });

  it('emits shape-outside for wrapThrough polygons as well as wrapTight', () => {
    const img: ImageNode = {
      kind: 'image',
      assetId: 'x',
      alt: 'through',
      widthPt: 80,
      heightPt: 60,
      layout: {
        wrap: 'through',
        align: 'right',
        wrapPolygon: [
          [0, 0],
          [1, 0],
          [1, 1],
          [0, 1],
        ],
      },
    };
    const { html } = renderDocumentToHtml(doc([para('t', {}, { children: [img] })]));
    expect(html).toContain('shape-outside: polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%)');
  });

  it('wraps a TABLE I caption cluster with the following figure in a keep-together group', () => {
    const img: ImageNode = {
      kind: 'image',
      assetId: 'tbl',
      alt: 'table-image',
      widthPt: 240,
      heightPt: 74,
    };
    const { html } = renderDocumentToHtml(
      doc([
        para('TABLE I', {}, { style: { alignment: 'center' } }),
        para('This is a Sample of a Table Title', {}, { style: { alignment: 'center' } }),
        para('', {}, { style: { alignment: 'center' } }),
        para('fig', {}, { children: [img] }),
        para('Following body text that may start column 2.'),
      ]),
    );
    expect(html).toContain('odv-caption-group');
    expect(html).toContain('break-inside: avoid');
    const group = html.slice(html.indexOf('odv-caption-group'), html.indexOf('Following body'));
    expect(group).toContain('TABLE I');
    expect(group).toContain('table-image');
    expect(group).not.toContain('Following body');
  });
});
