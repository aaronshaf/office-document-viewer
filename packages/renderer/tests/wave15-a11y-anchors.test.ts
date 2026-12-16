import { describe, expect, it } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  PageSetup,
  ParagraphBlock,
  PresentationIR,
  TableBlock,
} from '@office-document-viewer/core';
import type { PaginatedDocumentIR } from '@office-document-viewer/paginator';
import { getBaseStylesheet, renderDocumentToHtml } from '../src/index.js';

const pageSetup = (overrides: Partial<PageSetup> = {}): PageSetup => ({
  widthPt: 612,
  heightPt: 792,
  orientation: 'portrait',
  marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
  headerDistancePt: 36,
  footerDistancePt: 36,
  columns: 1,
  differentFirstPage: false,
  evenAndOddHeaders: false,
  ...overrides,
});

const emptyStyle = {} as const;

const para = (
  text: string,
  extra: Partial<ParagraphBlock> = {},
  children?: ParagraphBlock['children'],
): ParagraphBlock => ({
  kind: 'paragraph',
  style: {},
  pagination: {},
  children: children ?? [{ kind: 'text', text, style: emptyStyle }],
  ...extra,
});

describe('Wave 15A a11y anchors', () => {
  it('suppresses empty-named headings while keeping odv-empty-heading spacer paragraphs', () => {
    const doc: FlowDocumentIR = {
      kind: 'flow',
      format: 'docx',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      footnotes: {},
      sections: [
        {
          id: 'main',
          pageSetup: pageSetup(),
          blocks: [
            para('Real title', { headingLevel: 1, id: 'h-real' }),
            para('   ', { headingLevel: 2, id: 'h-empty' }),
            para('Also real', { headingLevel: 2, id: 'h-real-2' }),
          ],
        },
      ],
    };

    const { html } = renderDocumentToHtml(doc, { mode: 'reflow' });
    expect(html).toContain('<h1');
    expect(html).toContain('data-odv-heading-idx="1"');
    expect(html).toContain('data-odv-node-id="h-real"');
    expect(html).toContain('odv-empty-heading');
    expect(html).toContain('data-odv-node-id="h-empty"');
    expect(html).not.toMatch(/<h[1-6]\b[^>]*>\s*<\/h[1-6]>/);
    expect((html.match(/<h[1-6]\b/g) ?? []).length).toBe(2);
  });

  it('stamps deterministic anchors on tables, figures, math, and slides', () => {
    const table: TableBlock = {
      kind: 'table',
      id: 'tbl-main',
      columnWidthsPt: [],
      rows: [
        {
          isHeader: true,
          cells: [{ blocks: [para('H')], colSpan: 1, rowSpan: 1 }],
        },
        {
          isHeader: false,
          cells: [{ blocks: [para('Cell')], colSpan: 1, rowSpan: 1 }],
        },
      ],
    };

    const flow: FlowDocumentIR = {
      kind: 'flow',
      format: 'docx',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: { img: { mimeType: 'image/png', bytes: new Uint8Array() } },
      diagnostics: [],
      footnotes: {},
      sections: [
        {
          id: 'main',
          pageSetup: pageSetup(),
          blocks: [
            para('Figure line', {}, [
              { kind: 'image', assetId: 'img', alt: 'Diagram', widthPt: 48, heightPt: 24 },
            ]),
            table,
            para('Math line', {}, [
              {
                kind: 'math',
                display: 'inline',
                mathml: '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>',
                fallbackText: 'x',
              },
            ]),
          ],
        },
      ],
    };

    const deck: PresentationIR = {
      kind: 'presentation',
      format: 'pptx',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      slideWidthPt: 720,
      slideHeightPt: 405,
      slides: [{ index: 0, title: 'One', elements: [] }],
    };

    const flowHtml = renderDocumentToHtml(flow, {
      mode: 'reflow',
      assetUrls: new Map([['img', 'blob:img']]),
    }).html;
    expect(flowHtml).toContain('<table class="odv-table">');
    expect(flowHtml).toContain('<colgroup id="tbl-main" data-odv-table-idx="1"');
    expect(flowHtml).toContain('data-odv-node-id="tbl-main"');
    expect(flowHtml).toContain('data-odv-figure-idx="1"');
    expect(flowHtml).toMatch(/<math[^>]*data-odv-math-idx="1"/);
    expect(flowHtml).toContain('data-odv-node-id="math-1"');

    const slideHtml = renderDocumentToHtml(deck).html;
    expect(slideHtml).toContain('data-odv-slide-idx="1"');
    expect(slideHtml).toContain('data-odv-node-id="slide-1"');
    expect(slideHtml).toContain('id="odv-slide-1"');
  });

  it('omits content-visibility auto on .odv-page so paginated pages stay in the accessibility tree', () => {
    const css = getBaseStylesheet('light');
    const screenRule = css.match(/\.odv-page\s*\{[^}]+\}/)?.[0] ?? '';
    expect(screenRule).not.toContain('content-visibility');

    const heading = (label: string, level: 1 | 2): ParagraphBlock =>
      para(label, { headingLevel: level, id: `hd-${label}` });
    const source: FlowDocumentIR = {
      kind: 'flow',
      format: 'odt',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      footnotes: {},
      sections: [{ id: 's1', pageSetup: pageSetup(), blocks: [] }],
    };
    const pageBlocks: BlockNode[][] = [
      [heading('Section A', 2)],
      [heading('Section B', 2)],
      [
        heading('Section C', 2),
        {
          kind: 'table',
          id: 't-multi',
          columnWidthsPt: [],
          rows: [
            {
              isHeader: false,
              cells: [{ blocks: [para('in table')], colSpan: 1, rowSpan: 1 }],
            },
          ],
        },
        para('math page', {}, [
          {
            kind: 'math',
            display: 'block',
            mathml: '<math xmlns="http://www.w3.org/1998/Math/MathML"><mn>1</mn></math>',
            fallbackText: '1',
          },
        ]),
      ],
    ];

    const paginated: PaginatedDocumentIR = {
      source,
      pages: [1, 2, 3].map((pageNumber) => ({
        pageNumber,
        totalPages: 3,
        sectionId: 's1',
        pageSetup: pageSetup(),
        footnoteIds: [],
        blocks: pageBlocks[pageNumber - 1]!,
        slices: [{ sectionId: 's1', pageSetup: pageSetup(), blocks: pageBlocks[pageNumber - 1]! }],
      })),
    };

    const { html } = renderDocumentToHtml(source, { mode: 'paginated', paginated });
    expect((html.match(/data-page-number="/g) ?? []).length).toBe(3);
    expect((html.match(/<h2\b/g) ?? []).length).toBe(3);
    expect(html).toContain('<colgroup id="t-multi" data-odv-table-idx="1"');
    expect(html).toMatch(/<math[^>]*data-odv-math-idx="1"/);
    expect(html).toContain('Section A');
    expect(html).toContain('Section B');
    expect(html).toContain('Section C');
  });
});