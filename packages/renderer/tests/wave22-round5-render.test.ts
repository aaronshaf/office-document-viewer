import { describe, expect, it } from 'vitest';
import type {
  BlockNode,
  FlowDocumentIR,
  PageSetup,
  ParagraphBlock,
  TableBlock,
  TableRow,
} from '@office-document-viewer/core';
import { renderDocumentToHtml } from '../src/index.js';
import type { PaginatedDocumentIR, PaginatedPage } from '@office-document-viewer/paginator';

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

const para = (children: ParagraphBlock['children'], style: ParagraphBlock['style'] = {}): ParagraphBlock => ({
  kind: 'paragraph',
  style,
  pagination: {},
  children,
});

const textNode = (text: string, style: Record<string, unknown> = {}) =>
  ({ kind: 'text', text, style }) as const;

const minimalFlowDoc = (overrides: Partial<FlowDocumentIR> = {}, blocks: readonly BlockNode[] = []): FlowDocumentIR => ({
  kind: 'flow',
  format: 'docx',
  metadata: {},
  fonts: [],
  detectedScripts: [],
  assets: {},
  diagnostics: [],
  footnotes: {},
  sections: [{ id: 'main', pageSetup: pageSetup(), blocks }],
  ...overrides,
});

const row = (text: string, revision?: TableRow['revision']): TableRow => ({
  isHeader: false,
  cantSplit: false,
  cells: [{ colSpan: 1, rowSpan: 1, blocks: [para([textNode(text)])] }],
  ...(revision !== undefined ? { revision } : {}),
});

const table = (rows: readonly TableRow[], overrides: Partial<TableBlock> = {}): TableBlock => ({
  kind: 'table',
  columnWidthsPt: [200],
  rows,
  ...overrides,
});

describe('Wave 22 Round 5 rendering bindings', () => {
  it('§17.6.12 formats PAGE and NUMPAGES with the section page-number format (lowerRoman → ii / iii)', () => {
    const fieldPara = para([
      { kind: 'field', fieldType: 'page', fallbackText: '1', style: {} },
      textNode(' of '),
      { kind: 'field', fieldType: 'numpages', fallbackText: '1', style: {} },
    ]);
    const frontMatterSetup = pageSetup({ pageNumberFormat: 'lowerRoman' });
    const source = minimalFlowDoc(
      { sections: [{ id: 'main', pageSetup: frontMatterSetup, blocks: [fieldPara] }] },
      [fieldPara],
    );
    const page: PaginatedPage = {
      pageNumber: 2,
      totalPages: 3,
      sectionId: 'main',
      pageSetup: frontMatterSetup,
      blocks: [fieldPara],
      footnoteIds: [],
    };
    const paginated: PaginatedDocumentIR = { source, pages: [page] };

    const { html } = renderDocumentToHtml(source, { mode: 'paginated', paginated });

    expect(html).toContain('<span>ii</span> of <span>iii</span>');
    expect(html).not.toMatch(/>2</);
  });

  it('§17.3.2.20 emits lang on text runs and the document root, and omits invalid tags', () => {
    const body = para([textNode('Hallo', { language: 'de-DE' }), textNode('bad', { language: 'not a tag!' })]);
    const doc = minimalFlowDoc({ metadata: { language: 'de-DE' } }, [body]);

    const { html } = renderDocumentToHtml(doc, { mode: 'reflow' });

    expect(html).toMatch(/<div class="odv-mode-reflow" lang="de-DE">/);
    expect(html).toContain('<span lang="de-DE">Hallo</span>');
    expect(html).not.toContain('not a tag');
    expect(html).not.toMatch(/lang="not a tag!"/);
  });

  it('§17.16.22 emits a title tooltip on hyperlinks and skips blank tooltips', () => {
    const link = para([
      {
        kind: 'hyperlink',
        href: 'https://example.com',
        external: true,
        tooltip: 'More info',
        children: [textNode('Read more')],
      },
      {
        kind: 'hyperlink',
        href: 'https://example.com/blank',
        external: true,
        tooltip: '   ',
        children: [textNode('Blank')],
      },
    ]);
    const doc = minimalFlowDoc({}, [link]);

    const { html } = renderDocumentToHtml(doc, { mode: 'reflow' });

    expect(html).toMatch(/<a [^>]*title="More info"[^>]*>Read more<\/a>/);
    expect(html).toMatch(/<a [^>]*>Blank<\/a>/);
  });

  it('§17.4.6 emits dir="rtl" on a bidiVisual table', () => {
    const doc = minimalFlowDoc({}, [table([row('cell')], { bidiVisual: true })]);
    const { html } = renderDocumentToHtml(doc, { mode: 'reflow' });
    expect(html).toMatch(/<table class="odv-table" dir="rtl"/);
  });

  it('§17.13.5 hides deleted rows in Final view and marks inserted/deleted rows in Markup view', () => {
    const rows = [
      row('kept'),
      row('removed-row', { kind: 'del' }),
      row('added-row', { kind: 'ins' }),
    ];
    const doc = minimalFlowDoc({}, [table(rows)]);

    const finalHtml = renderDocumentToHtml(doc, { mode: 'reflow', showMarkup: false }).html;
    expect(finalHtml).toContain('kept');
    expect(finalHtml).toContain('added-row');
    expect(finalHtml).not.toContain('removed-row');
    expect(finalHtml).not.toContain('odv-tr-del');
    expect(finalHtml).not.toContain('odv-tr-ins');

    const markupHtml = renderDocumentToHtml(doc, { mode: 'reflow', showMarkup: true }).html;
    expect(markupHtml).toContain('removed-row');
    expect(markupHtml).toMatch(/<tr class="odv-tr-del"[^>]*>/);
    expect(markupHtml).toMatch(/<tr class="odv-tr-ins"[^>]*>/);
  });

  it('§17.3.1.2 adds border w:space as padding (merged with indent) and w:shadow as box-shadow', () => {
    const callout = para([textNode('Callout text')], {
      indentLeftPt: 10,
      borders: {
        left: { style: 'single', widthPt: 2, color: '#000000', spacePt: 6, shadow: true },
      },
    });
    const doc = minimalFlowDoc({}, [callout]);

    const { html } = renderDocumentToHtml(doc, { mode: 'reflow' });

    expect(html).toContain('padding-left: 16pt');
    expect(html).toContain('box-shadow: 2pt 2pt 0 rgba(0, 0, 0, 0.25)');
  });

  it('ships .odv-tr-ins / .odv-tr-del styles in every theme', () => {
    const doc = minimalFlowDoc({}, []);
    for (const theme of ['light', 'dark', 'high-contrast-light', 'high-contrast-dark'] as const) {
      const { css } = renderDocumentToHtml(doc, { mode: 'reflow', theme });
      expect(css, theme).toContain('.odv-tr-ins');
      expect(css, theme).toContain('.odv-tr-del');
    }
  });
});
