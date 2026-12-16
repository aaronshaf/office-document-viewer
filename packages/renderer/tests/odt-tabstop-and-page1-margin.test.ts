import { describe, expect, it } from 'vitest';
import type { BlockNode, FlowDocumentIR, PageSetup, ParagraphBlock } from '@office-document-viewer/core';
import { createHeuristicMeasureAdapter, paginateDocument } from '@office-document-viewer/paginator';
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
  style: ParagraphBlock['style'],
  children: ParagraphBlock['children'],
): ParagraphBlock => ({
  kind: 'paragraph',
  style,
  pagination: {},
  children,
});

function flowDoc(
  blocks: BlockNode[],
  format: FlowDocumentIR['format'] = 'odt',
  setup: PageSetup = pageSetup(),
): FlowDocumentIR {
  return {
    kind: 'flow',
    format,
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [{ id: 'main', pageSetup: setup, blocks }],
    footnotes: {},
  };
}

describe('ODT paginated page-1 spaceBefore', () => {
  it('preserves first-block margin-top on ODT page 1 only', () => {
    const css = getBaseStylesheet('light');
    expect(css).toContain(
      '.odv-root[data-format=\'odt\'] .odv-mode-paginated .odv-page:not([data-page-number="1"]) .odv-page-body > .odv-section-body:first-child > :first-child',
    );
    expect(css).not.toContain(".odv-page:not([data-page-number='1'])");
  });

  it('still renders spaceBeforePt on the first block of paginated ODT page 1', () => {
    const m = createHeuristicMeasureAdapter();
    const doc = flowDoc([
      para(
        { spaceBeforePt: 12, lineHeightRule: 'exact', lineHeightPt: 14 },
        [{ kind: 'text', text: 'Title line', style: emptyStyle }],
      ),
    ]);
    const paginated = paginateDocument(doc, m);
    const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
    expect(html).toContain('data-page-number="1"');
    expect(html).not.toContain('data-collapse-page1-top="true"');
    expect(html).toMatch(/margin-top:\s*12pt/);
  });

  it('collapses ODT page-1 margin-top when settings.xml AddParaTableSpacingAtStart is false', () => {
    const m = createHeuristicMeasureAdapter();
    const doc: FlowDocumentIR = {
      ...flowDoc([
        para(
          { spaceBeforePt: 56.69, lineHeightRule: 'exact', lineHeightPt: 14 },
          [{ kind: 'text', text: 'Contextual section heading', style: emptyStyle }],
        ),
      ]),
      compat: { addParaTableSpacingAtStart: false },
    };
    const paginated = paginateDocument(doc, m);
    const { html, css } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
    expect(html).toContain('data-collapse-page1-top="true"');
    expect(css).toContain(
      ".odv-root[data-format='odt'] .odv-mode-paginated[data-collapse-page1-top='true'] .odv-page .odv-page-body > .odv-section-body:first-child > :first-child",
    );
  });
});

describe('explicit left tab stops', () => {
  it('positions text after a left tab stop at positionPt via odv-tab-left-lead', () => {
    const stopPt = 255.204;
    const doc = flowDoc([
      para(
        { tabStops: [{ positionPt: stopPt, alignment: 'left' }] },
        [
          { kind: 'text', text: 'Fabio Balli', style: emptyStyle },
          { kind: 'tab' },
          { kind: 'text', text: 'Concordia University, Canada', style: emptyStyle },
        ],
      ),
    ]);
    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('odv-tab-left-lead');
    expect(html).toContain('min-width: 255.2pt');
    expect(html).toContain('odv-tab-left-anchor');
    expect(html).not.toMatch(/odv-tab-left-lead[\s\S]*odv-inline-tab[^>]*>\s*<\/span>\s*<\/span>/);
  });

  it('resets left-tab anchors after hard line breaks', () => {
    const stopPt = 180;
    const doc = flowDoc([
      para(
        { tabStops: [{ positionPt: stopPt, alignment: 'left' }] },
        [
          { kind: 'text', text: 'Row A', style: emptyStyle },
          { kind: 'tab' },
          { kind: 'text', text: 'Col A', style: emptyStyle },
          { kind: 'break', breakType: 'line' },
          { kind: 'text', text: 'Row B', style: emptyStyle },
          { kind: 'tab' },
          { kind: 'text', text: 'Col B', style: emptyStyle },
        ],
      ),
    ]);
    const { html } = renderDocumentToHtml(doc);
    const leads = html.match(/odv-tab-left-lead/g) ?? [];
    expect(leads.length).toBe(2);
    expect(html).toContain('<br />');
  });
});