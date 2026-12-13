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
import { escapeHtml } from '../src/html.js';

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

function flowDoc(blocks: BlockNode[], footnotes: FlowDocumentIR['footnotes'] = {}): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [{ id: 'main', pageSetup: pageSetup(), blocks }],
    footnotes,
  };
}

function presentationBase(): Omit<PresentationIR, 'slides'> {
  return {
    kind: 'presentation',
    format: 'pptx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    slideWidthPt: 960,
    slideHeightPt: 540,
    slides: [],
  };
}

describe('rendering torture suite', () => {
  it('renders nested tables with header row, spans, borders, and shading', () => {
    const inner: TableBlock = {
      kind: 'table',
      columnWidthsPt: [80, 80],
      borders: {
        top: { style: 'single', widthPt: 1, color: '#333' },
        bottom: { style: 'single', widthPt: 1, color: '#333' },
      },
      rows: [
        {
          isHeader: true,
          cantSplit: false,
          cells: [
            {
              colSpan: 2,
              rowSpan: 1,
              backgroundColor: '#eee',
              borders: { bottom: { style: 'double', widthPt: 2, color: '#000' } },
              blocks: [para('Inner head')],
            },
          ],
        },
        {
          isHeader: false,
          cantSplit: false,
          cells: [
            { colSpan: 1, rowSpan: 2, blocks: [para('A')] },
            { colSpan: 1, rowSpan: 1, blocks: [para('B')] },
          ],
        },
        {
          isHeader: false,
          cantSplit: false,
          cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('C')] }],
        },
      ],
    };

    const outer: TableBlock = {
      kind: 'table',
      columnWidthsPt: [200],
      rows: [
        {
          isHeader: true,
          cantSplit: false,
          cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('Outer head')] }],
        },
        {
          isHeader: false,
          cantSplit: false,
          cells: [{ colSpan: 1, rowSpan: 1, blocks: [inner] }],
        },
      ],
    };

    const { html } = renderDocumentToHtml(flowDoc([outer]));
    expect(html).toContain('<table class="odv-table">');
    expect(html).toContain('<thead>');
    expect(html).toContain('colspan="2"');
    expect(html).toContain('rowspan="2"');
    expect(html).toContain('background-color: #eee');
    expect((html.match(/class="odv-table"/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it('renders four-level mixed ordered/unordered nested lists', () => {
    const mk = (level: number, ordered: boolean, text: string): ParagraphBlock => ({
      ...para(text),
      list: {
        listId: `l${level}`,
        level,
        ordered,
        markerText: ordered ? `${level}.` : '•',
      },
    });

    const blocks: BlockNode[] = [
      mk(0, false, 'L0'),
      mk(1, true, 'L1'),
      mk(2, false, 'L2'),
      mk(3, true, 'L3'),
    ];

    const { html } = renderDocumentToHtml(flowDoc(blocks));
    expect((html.match(/<ul class="odv-list">/g) ?? []).length).toBe(2);
    expect((html.match(/<ol class="odv-list">/g) ?? []).length).toBe(2);
    expect(html).toContain('L3');
  });

  it('renders RTL with embedded LTR isolate spans', () => {
    const { html } = renderDocumentToHtml(
      flowDoc([
        para('مرحبا', { direction: 'rtl' }, [
          { kind: 'text', text: 'مرحبا ', style: { direction: 'rtl' } },
          { kind: 'text', text: 'Hello', style: { direction: 'ltr' } },
        ]),
      ]),
    );
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('dir="ltr"');
    expect(html).toContain('unicode-bidi: isolate');
  });

  it('renders inline decoration edge cases', () => {
    const { html } = renderDocumentToHtml(
      flowDoc([
        para('styled', {}, [
          {
            kind: 'text',
            text: 'wave',
            style: { underline: 'wave', strikethrough: 'double' },
          },
          { kind: 'text', text: 'super', style: { verticalAlign: 'superscript' } },
          { kind: 'text', text: 'sub', style: { verticalAlign: 'subscript' } },
          { kind: 'text', text: 'caps', style: { textTransform: 'small-caps' } },
          {
            kind: 'text',
            text: 'boxed',
            style: { border: { style: 'single', widthPt: 1, color: '#f00' } },
          },
        ]),
      ]),
    );
    expect(html).toContain('text-decoration: underline line-through wavy');
    expect(html).toContain('vertical-align: super');
    expect(html).toContain('vertical-align: sub');
    expect(html).toContain('text-transform: small-caps');
    expect(html).toContain('border:');
  });

  it('resolves PAGE and NUMPAGES fields across paginated pages with page footnotes', () => {
    const paginated: PaginatedDocumentIR = {
      source: flowDoc([], {
        n1: {
          id: 'n1',
          kind: 'footnote',
          blocks: [para('Note body')],
        },
      }),
      pages: [
        {
          pageNumber: 1,
          totalPages: 2,
          sectionId: 'main',
          pageSetup: pageSetup(),
          footnoteIds: [],
          blocks: [
            para('p1', {}, [
              { kind: 'field', fieldType: 'page', fallbackText: '?', style: emptyStyle },
              { kind: 'text', text: '/', style: emptyStyle },
              { kind: 'field', fieldType: 'numpages', fallbackText: '?', style: emptyStyle },
            ]),
          ],
        },
        {
          pageNumber: 2,
          totalPages: 2,
          sectionId: 'main',
          pageSetup: pageSetup(),
          footnoteIds: ['n1'],
          blocks: [
            para('p2', {}, [
              { kind: 'footnoteRef', noteId: 'n1', noteKind: 'footnote', marker: '1' },
            ]),
          ],
        },
      ],
    };

    const doc = flowDoc([para('ignored in paginated path')]);
    const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
    expect(html).toContain('data-page-number="1"');
    expect(html).toContain('data-total-pages="2"');
    expect(html).toContain('width: 612pt');
    expect(html).toContain('min-height: 792pt');
    expect(html).toContain('padding: 72pt');
    expect(html).toContain('<span>1</span>/<span>2</span>');
    expect(html).toContain('odv-page-footnotes');
    expect(html).toContain('Note body');
  });

  it('renders presentation slides with shapes, tables, and speaker notes', () => {
    const table: TableBlock = {
      kind: 'table',
      columnWidthsPt: [100],
      rows: [
        {
          isHeader: false,
          cantSplit: false,
          cells: [{ colSpan: 1, rowSpan: 1, blocks: [para('cell')] }],
        },
      ],
    };

    const pres: PresentationIR = {
      ...presentationBase(),
      slides: [
        {
          index: 0,
          title: 'Intro',
          elements: [
            {
              id: 'shape1',
              xPt: 0,
              yPt: 0,
              widthPt: 200,
              heightPt: 100,
              zIndex: 0,
              content: {
                type: 'shape',
                svgPath: 'M0,0 L100,0 L50,100 Z',
                fill: '#ccc',
              },
            },
            {
              id: 'text1',
              xPt: 10,
              yPt: 10,
              widthPt: 180,
              heightPt: 80,
              zIndex: 1,
              content: { type: 'text', blocks: [para('Selectable title')] },
            },
            {
              id: 'tbl1',
              xPt: 20,
              yPt: 120,
              widthPt: 160,
              heightPt: 60,
              zIndex: 2,
              content: { type: 'table', table },
            },
          ],
          speakerNotes: [para('Remember to pause')],
        },
      ],
    };

    const { html } = renderDocumentToHtml(pres);
    expect(html).toContain('odv-slide-shape');
    expect(html).toContain('odv-slide-number');
    expect(html).toContain('odv-slide-speaker-notes');
    expect(html).toContain('Remember to pause');
    expect(html).toContain('Selectable title');
    expect(html).toContain('<table class="odv-table"');
  });

  it('escapes malicious strings in text and attributes', () => {
    const evil = '<script>alert(1)</script>';
    const attrEvil = '" onclick="alert(1)';
    const { html } = renderDocumentToHtml(
      flowDoc([
        para(evil, {}, [
          { kind: 'text', text: evil, style: emptyStyle },
          {
            kind: 'hyperlink',
            href: 'https://example.com',
            external: true,
            tooltip: attrEvil,
            children: [{ kind: 'text', text: 'link', style: emptyStyle }],
          },
          {
            kind: 'image',
            assetId: 'missing',
            alt: evil,
            title: attrEvil,
          },
          { kind: 'footnoteRef', noteId: 'n<script>', noteKind: 'footnote', marker: evil },
        ]),
      ]),
    );

    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toMatch(/\sonclick="/);
    expect(escapeHtml(evil)).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('base stylesheet separates selectable content from non-content chrome', () => {
    const css = getBaseStylesheet();
    const ruleBlock = (selector: string) => {
      const needle = `${selector} {`;
      const idx = css.indexOf(needle);
      expect(idx).toBeGreaterThanOrEqual(0);
      return css.slice(idx, idx + 500);
    };

    for (const selector of [
      '.odv-root',
      '.odv-section',
      '.odv-page',
      '.odv-slide',
      '.odv-slide-element',
      '.odv-table',
      '.odv-paragraph',
      '.odv-list',
    ]) {
      expect(ruleBlock(selector)).toMatch(/user-select:\s*text/);
    }

    for (const selector of ['.odv-page-break', '.odv-page-footer-label', '.odv-slide-number']) {
      expect(ruleBlock(selector)).toMatch(/user-select:\s*none/);
    }

    expect(css).toContain('.odv-slide-shape');
    expect(css).toMatch(/\.odv-slide-shape[\s\S]*pointer-events:\s*none/);
  });
});