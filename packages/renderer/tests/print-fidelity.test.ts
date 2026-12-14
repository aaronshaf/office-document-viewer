import type {
  FlowDocumentIR,
  PageSetup,
  PresentationDocumentIR,
} from '@office-document-viewer/core';
import { describe, expect, it } from 'vitest';
import { getBaseStylesheet, type OdvTheme } from '../src/css.js';
import { exportSelfContainedHtml } from '../src/exportHtml.js';
import { buildPrintPageCss, renderDocumentToHtml } from '../src/html.js';

function makePageSetup(overrides: Partial<PageSetup> = {}): PageSetup {
  return {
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
  };
}

function makeFlowDoc(sections: FlowDocumentIR['sections'], title = 'Print Test'): FlowDocumentIR {
  return {
    kind: 'flow',
    sourceFormat: 'docx',
    metadata: { title },
    fonts: [],
    styles: {},
    numbering: {},
    footnotes: {},
    assets: {},
    sections,
  };
}

function makeSection(id: string, text: string, pageSetup: PageSetup): FlowDocumentIR['sections'][number] {
  return {
    id,
    pageSetup,
    blocks: [
      {
        kind: 'paragraph',
        style: { spaceBeforePt: 0, spaceAfterPt: 0 },
        pagination: { widowControl: true },
        children: [{ kind: 'text', text, style: {} }],
      },
    ],
  };
}

describe('Print & PDF-export fidelity', () => {
  it('emits @media print @page rule for a single-section portrait document', () => {
    const doc = makeFlowDoc([makeSection('sec-1', 'Portrait body', makePageSetup())]);
    const pageCss = buildPrintPageCss(doc);

    expect(pageCss).toContain('@media print');
    expect(pageCss).toContain('@page { size: 612pt 792pt; margin: 72pt 72pt 72pt 72pt; }');
    expect(pageCss).toContain('@page odv-sec-0 { size: 612pt 792pt; margin: 72pt 72pt 72pt 72pt; }');
    expect(pageCss).toContain('.odv-section[data-section-index="0"], .odv-page[data-section-index="0"] { page: odv-sec-0; }');

    const { html, css } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(css).toContain('@page odv-sec-0');
    expect(html).toContain('data-section-index="0"');
  });

  it('emits distinct named @page rules for mixed portrait + landscape multi-section documents', () => {
    const portrait = makePageSetup({ widthPt: 612, heightPt: 792, orientation: 'portrait' });
    const landscape = makePageSetup({
      widthPt: 792,
      heightPt: 612,
      orientation: 'landscape',
      marginsPt: { top: 36, right: 54, bottom: 36, left: 54 },
    });
    const doc = makeFlowDoc([
      makeSection('sec-p', 'Portrait section', portrait),
      makeSection('sec-l', 'Landscape section', landscape),
      makeSection('sec-p2', 'Second portrait section', portrait),
    ]);

    const pageCss = buildPrintPageCss(doc);
    expect(pageCss).toContain('@page odv-sec-0 { size: 612pt 792pt; margin: 72pt 72pt 72pt 72pt; }');
    expect(pageCss).toContain('@page odv-sec-1 { size: 792pt 612pt; margin: 36pt 54pt 36pt 54pt; }');
    // Section 2 shares section 0's geometry and reuses odv-sec-0
    expect(pageCss).not.toContain('@page odv-sec-2');
    expect(pageCss).toContain('.odv-section[data-section-index="0"], .odv-page[data-section-index="0"] { page: odv-sec-0; }');
    expect(pageCss).toContain('.odv-section[data-section-index="1"], .odv-page[data-section-index="1"] { page: odv-sec-1; }');
    expect(pageCss).toContain('.odv-section[data-section-index="2"], .odv-page[data-section-index="2"] { page: odv-sec-0; }');

    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html).toContain('data-section-index="0"');
    expect(html).toContain('data-section-index="1"');
    expect(html).toContain('data-section-index="2"');

    const paginatedHtml = renderDocumentToHtml(doc, {
      mode: 'paginated',
      paginated: {
        kind: 'paginated',
        source: doc,
        pages: [
          {
            pageNumber: 1,
            totalPages: 2,
            sectionId: 'sec-p',
            pageSetup: portrait,
            blocks: doc.sections[0]!.blocks,
            footnoteIds: [],
          },
          {
            pageNumber: 2,
            totalPages: 2,
            sectionId: 'sec-l',
            pageSetup: landscape,
            blocks: doc.sections[1]!.blocks,
            footnoteIds: [],
          },
        ],
      },
    });
    expect(paginatedHtml.html).toContain('data-page-number="1" data-total-pages="2" data-section-index="0"');
    expect(paginatedHtml.html).toContain('data-page-number="2" data-total-pages="2" data-section-index="1"');
  });

  it('emits landscape slide @page sizing for presentation documents', () => {
    const pres: PresentationDocumentIR = {
      kind: 'presentation',
      sourceFormat: 'pptx',
      metadata: { title: 'Deck' },
      fonts: [],
      assets: {},
      slideWidthPt: 720,
      slideHeightPt: 540,
      slides: [
        {
          id: 'slide-1',
          index: 0,
          title: 'Title',
          elements: [],
        },
      ],
    };

    const pageCss = buildPrintPageCss(pres);
    expect(pageCss).toContain('@media print');
    expect(pageCss).toContain('@page { size: 720pt 540pt; margin: 0; }');

    const { css } = renderDocumentToHtml(pres);
    expect(css).toContain('@page { size: 720pt 540pt; margin: 0; }');
  });

  it.each<OdvTheme>(['light', 'dark', 'high-contrast', 'high-contrast-light', 'high-contrast-dark'])(
    'resets %s theme to crisp print-safe white background and black ink in @media print',
    (theme) => {
      const css = getBaseStylesheet(theme);
      const printSection = css.slice(css.indexOf('@media print'));
      expect(printSection).toContain('--odv-page-bg: #ffffff');
      expect(printSection).toContain('--odv-text-color: #000000');
      expect(printSection).toContain('background: #ffffff');
      expect(printSection).toContain('color: #000000');
      expect(printSection).toContain('box-shadow: none');
      expect(printSection).toContain('border-radius: 0');
      expect(printSection).toContain(":root[data-dyslexia='true'] .odv-root");
      expect(printSection).toContain('thead');
      expect(printSection).toContain('display: table-header-group');
      expect(printSection).toContain('break-inside: avoid');
      expect(printSection).toContain('break-after: avoid');
      expect(printSection).toContain('.odv-page-footnotes');
      expect(printSection).toContain('break-after: auto');
    },
  );

  it('exports CSP-safe HTML with embedded print @page rules and no unescaped injection', () => {
    const doc = makeFlowDoc(
      [makeSection('sec-1', 'Exported text', makePageSetup())],
      '</style><script>alert(1)</script>',
    );
    const out = exportSelfContainedHtml(doc, { theme: 'dark', mode: 'page-sheet' });

    expect(out).toContain('http-equiv="Content-Security-Policy"');
    expect(out).toContain("default-src 'none'");
    expect(out).toContain('@page odv-sec-0 { size: 612pt 792pt; margin: 72pt 72pt 72pt 72pt; }');
    expect(out).not.toContain('<script>alert(1)</script>');
    expect(out).toContain('&lt;/style&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});
