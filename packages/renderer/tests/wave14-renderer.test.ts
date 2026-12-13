import { describe, expect, it } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  PageSetup,
  ParagraphBlock,
  TableBlock,
} from '@office-document-viewer/core';
import type { PaginatedDocumentIR } from '@office-document-viewer/paginator';
import { renderDocumentToHtml } from '../src/index.js';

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
  style: ParagraphBlock['style'] = {},
  children?: ParagraphBlock['children'],
): ParagraphBlock => ({
  kind: 'paragraph',
  style,
  pagination: {},
  children: children ?? [{ kind: 'text', text, style: emptyStyle }],
});

describe('Wave 14B renderer', () => {
  it('groups IEEE continuous sections into one page-sheet with separate column bodies', () => {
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
          id: 'title',
          pageSetup: pageSetup({ columns: 1 }),
          blocks: [para('Paper Title'), para('Abstract')],
        },
        {
          id: 'body',
          pageSetup: pageSetup({
            continuous: true,
            columns: 2,
            columnGapPt: 18,
            columnRule: true,
          }),
          blocks: [para('Column one'), para('Column two')],
        },
      ],
    };

    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect((html.match(/class="odv-page"/g) ?? []).length).toBe(1);
    expect((html.match(/class="odv-section-body"/g) ?? []).length).toBe(2);
    expect(html).toContain('column-count: 2');
    expect(html).toContain('column-rule: 1pt solid var(--odv-border-color)');
    const firstBody = html.indexOf('<div class="odv-section-body">');
    const secondBody = html.indexOf('column-count: 2');
    expect(firstBody).toBeGreaterThan(-1);
    expect(secondBody).toBeGreaterThan(firstBody);
  });

  it('renders paginated pages with per-slice section bodies', () => {
    const setup = pageSetup({ columns: 1 });
    const setup2 = pageSetup({
      continuous: true,
      columns: 2,
      columnGapPt: 12,
      columnRule: true,
    });
    const source: FlowDocumentIR = {
      kind: 'flow',
      format: 'docx',
      metadata: {},
      fonts: [],
      detectedScripts: [],
      assets: {},
      diagnostics: [],
      footnotes: {},
      sections: [
        { id: 's1', pageSetup: setup, blocks: [para('Intro')] },
        { id: 's2', pageSetup: setup2, blocks: [para('Body')] },
      ],
    };
    const paginated: PaginatedDocumentIR = {
      source,
      pages: [
        {
          pageNumber: 1,
          totalPages: 1,
          sectionId: 's1',
          pageSetup: setup,
          footnoteIds: [],
          blocks: [para('Intro'), para('Body')],
          slices: [
            { sectionId: 's1', pageSetup: setup, blocks: [para('Intro')] },
            { sectionId: 's2', pageSetup: setup2, blocks: [para('Body')] },
          ],
        },
      ],
    };

    const { html } = renderDocumentToHtml(source, { mode: 'paginated', paginated });
    expect((html.match(/class="odv-section-body"/g) ?? []).length).toBe(2);
    expect(html).toContain('column-count: 2');
    expect(html).toContain('Intro');
    expect(html).toContain('Body');
  });

  it('renders positional tab dot leader and right-aligned spacer from TabNode', () => {
    const doc: FlowDocumentIR = flowDoc([
      {
        ...para(''),
        children: [
          { kind: 'text', text: 'TOC', style: emptyStyle },
          { kind: 'tab', leader: 'dot' },
          { kind: 'text', text: '1', style: emptyStyle },
        ],
      },
      {
        ...para(''),
        children: [
          { kind: 'text', text: 'Page', style: emptyStyle },
          { kind: 'tab', alignment: 'right' },
          { kind: 'text', text: '9', style: emptyStyle },
        ],
      },
    ]);

    const { html, css } = renderDocumentToHtml(doc);
    expect(html).toContain('odv-tab-leader-dot');
    expect(html).toContain('odv-tab-spacer');
    expect(css).toContain('.odv-tab-spacer');
    expect(html).toContain('odv-has-tab-leader');
  });

  it('composes image rotation and flip transforms', () => {
    const doc: FlowDocumentIR = flowDoc([
      para('x', {}, [
        {
          kind: 'image',
          assetId: 'a',
          alt: 'x',
          rotationDeg: 45,
          flipH: true,
          flipV: true,
        },
      ]),
    ]);
    const { html } = renderDocumentToHtml(doc, { assetUrls: new Map([['a', 'blob:x']]) });
    expect(html).toContain('transform: rotate(45deg) scaleX(-1) scaleY(-1)');
  });

  it('renders list markerStyle and ol start', () => {
    const blocks: BlockNode[] = [
      {
        ...para('Fifth item'),
        list: {
          listId: 'n',
          level: 0,
          ordered: true,
          markerText: '',
          start: 5,
          markerStyle: { bold: true, fontSizePt: 14 },
        },
      },
    ];
    const doc: FlowDocumentIR = {
      ...flowDoc([]),
      sections: [{ id: 'main', pageSetup: pageSetup(), blocks }],
    };
    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('<ol class="odv-list odv-list-custom" start="5">');
    expect(html).toContain('odv-list-marker');
    expect(html).toContain('font-weight: bold');
    expect(html).toContain('font-size: 14pt');
  });

  it('renders table cell spacing and diagonal cell borders', () => {
    const table: TableBlock = {
      kind: 'table',
      cellSpacingPt: 6,
      columnWidthsPt: [100, 100],
      rows: [
        {
          isHeader: false,
          cantSplit: false,
          cells: [
            {
              colSpan: 1,
              rowSpan: 1,
              diagonalDown: { style: 'single', widthPt: 1, color: '#c00' },
              diagonalUp: { style: 'single', widthPt: 1, color: '#00c' },
              blocks: [para('Cell')],
            },
            { colSpan: 1, rowSpan: 1, blocks: [para('B')] },
          ],
        },
      ],
    };
    const { html } = renderDocumentToHtml(flowDoc([table]));
    expect(html).toContain('border-collapse: separate');
    expect(html).toContain('border-spacing: 6pt');
    expect(html).toContain('background-image:');
    expect(html).toContain('linear-gradient(to bottom right');
    expect(html).toContain('linear-gradient(to top right');
  });
});

function flowDoc(blocks: BlockNode[]): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [{ id: 'main', pageSetup: pageSetup(), blocks }],
    footnotes: {},
  };
}