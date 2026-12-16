import { describe, expect, it } from 'vitest';
import type {
  BlockNode,
  ChartNode,
  FlowDocumentIR,
  InlineNode,
  PageSetup,
  ParagraphBlock,
} from '@office-document-viewer/core';
import { getBaseStylesheet, renderChartToSvg, renderDocumentToHtml } from '../src/index.js';

const emptyStyle = {} as const;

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

const para = (
  textOrChildren: string | InlineNode[],
  style: ParagraphBlock['style'] = {},
  children?: InlineNode[],
): ParagraphBlock => ({
  kind: 'paragraph',
  style,
  pagination: {},
  children:
    typeof textOrChildren === 'string'
      ? children ?? [{ kind: 'text', text: textOrChildren, style: emptyStyle }]
      : textOrChildren,
});

function flowDoc(blocks: BlockNode[], setup: PageSetup = pageSetup(), extra: Partial<FlowDocumentIR> = {}): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [{ id: 'main', pageSetup: setup, blocks }],
    footnotes: {},
    ...extra,
  };
}

describe('Wave 24A rendering fixes', () => {
  it('reflow omits column-count on section bodies and CSS forces single-column flow', () => {
    const doc = flowDoc([para('Body')], pageSetup({ columns: 2, columnGapPt: 36 }));
    const { html, css } = renderDocumentToHtml(doc, { mode: 'reflow' });
    expect(html).not.toMatch(/odv-section-body[^>]*column-count:\s*2/);
    expect(css).toContain('column-count: 1 !important');
    expect(css).toMatch(/\.odv-mode-reflow \.odv-table[\s\S]*max-width:\s*100% !important/);
  });

  it('page-sheet still emits multi-column section bodies', () => {
    const doc = flowDoc([para('Body')], pageSetup({ columns: 2, columnGapPt: 36 }));
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html).toMatch(/column-count:\s*2/);
  });

  it('exact line-height paragraphs tame inline odv-run metrics', () => {
    const doc = flowDoc([
      {
        ...para('mono'),
        style: { lineHeightRule: 'exact', lineHeightPt: 14 },
        children: [
          { kind: 'text', text: 'Plain ', style: emptyStyle },
          {
            kind: 'text',
            text: 'code',
            style: {
              fontFamily: 'Consolas',
              backgroundColor: '#eee',
            },
          },
        ],
      },
    ]);
    const { html, css } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html).toContain('odv-lh-exact');
    expect(html).toContain('font-family');
    expect(css).toMatch(/\.odv-lh-exact \.odv-paragraph span\[style\][\s\S]*line-height:\s*inherit/);
    expect(css).toMatch(/\.odv-lh-exact \.odv-paragraph span\[style\][\s\S]*padding-bottom:\s*0/);
  });

  it('preserves whitespace around PAGE fields and before hyperlinks', () => {
    const doc = flowDoc([], pageSetup(), {
      sections: [
        {
          id: 'main',
          pageSetup: pageSetup(),
          footer: {
            defaultBlocks: [
              para([
                { kind: 'text', text: 'Page ', style: emptyStyle },
                { kind: 'field', fieldType: 'page', fallbackText: '1', style: emptyStyle },
                { kind: 'text', text: ' of ', style: emptyStyle },
                { kind: 'field', fieldType: 'numpages', fallbackText: '9', style: emptyStyle },
              ]),
            ],
          },
          blocks: [
            para([
              { kind: 'text', text: '2', style: emptyStyle },
              { kind: 'text', text: ' ', style: emptyStyle },
              {
                kind: 'hyperlink',
                href: '#a',
                external: false,
                children: [{ kind: 'text', text: 'Accessibility', style: emptyStyle }],
              },
            ]),
          ],
        },
      ],
    });
    const reflow = renderDocumentToHtml(doc, { mode: 'reflow' });
    expect(reflow.html).toMatch(/2 <a class="odv-link"/);

    const { html, css } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html).toMatch(/Page <span[^>]*>1<\/span> of /);
    expect(html).toContain('Accessibility</a>');
    expect(css).toContain('.odv-footer .odv-paragraph');
    expect(css).toContain('white-space: break-spaces');
  });

  it('honors hyperlink child underline:none and explicit ink color', () => {
    const doc = flowDoc([
      para([
        {
          kind: 'hyperlink',
          href: 'https://example.com',
          external: true,
          children: [
            { kind: 'text', text: 'No underline', style: { underline: 'none', color: '#aa0000' } },
          ],
        },
        { kind: 'text', text: ' ', style: emptyStyle },
        {
          kind: 'hyperlink',
          href: 'https://example.org',
          external: true,
          children: [{ kind: 'text', text: 'Default link', style: emptyStyle }],
        },
      ]),
    ]);
    const { html, css } = renderDocumentToHtml(doc, { mode: 'reflow' });
    expect(html).toContain('class="odv-link odv-link-no-underline odv-link-custom-ink"');
    expect(html).toContain('style="color: #aa0000');
    expect(html).toMatch(/class="odv-link"[^>]*>Default link<\/a>/);
    expect(css).toContain('.odv-link.odv-link-no-underline');
    expect(css).toContain('.odv-link.odv-link-custom-ink');
  });

  it('scales chart titles and avoids aggressive single-line truncation', () => {
    const node: ChartNode = {
      kind: 'chart',
      chartType: 'bar',
      title: 'Illustrative On-Demand Runtime Model',
      alt: 'Runtime chart',
      widthPt: 320,
      heightPt: 220,
      categories: ['A'],
      series: [{ name: 'S', values: [1] }],
    };
    const svg = renderChartToSvg(node);
    const titleEls = [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
    const joined = titleEls.join(' ');
    expect(joined).toContain('Illustrative');
    expect(joined).toContain('Runtime');
    expect(svg).toMatch(/font-size="(1[0-3]\.\d+|1[0-3])"/);
    expect(svg).not.toContain('Illustrative On-Demand Runt…');
  });

  it('endnote refs omit trailing padding and endnote items avoid synthetic list gaps', () => {
    const doc = flowDoc(
      [
        para([
          { kind: 'text', text: 'See ', style: emptyStyle },
          { kind: 'footnoteRef', noteId: 'en1', noteKind: 'endnote', marker: 'i' },
          { kind: 'text', text: '. Zero-Egress', style: emptyStyle },
        ]),
      ],
      pageSetup(),
      {
        footnotes: {
          en1: {
            id: 'en1',
            kind: 'endnote',
            blocks: [
              para('First', { spaceAfterPt: 6 }),
              para('Second', { spaceAfterPt: 0 }),
            ],
          },
        },
      },
    );
    const { html, css } = renderDocumentToHtml(doc, { mode: 'reflow' });
    expect(html).toContain('class="odv-fnref odv-endnote-ref"');
    expect(html).toMatch(/odv-endnote-ref"[^>]*>i<\/a>\. Zero-Egress/);
    expect(css).toMatch(/\.odv-endnotes li[\s\S]*margin:\s*0/);
    expect(css).toMatch(/\.odv-fnref\.odv-endnote-ref[\s\S]*padding:\s*0/);
  });
});