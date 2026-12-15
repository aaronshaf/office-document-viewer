import { describe, expect, it } from 'vitest';
import type { BlockNode, FlowDocumentIR, InlineNode, TableBlock } from '@office-document-viewer/core';
import { getBaseStylesheet, renderChartToSvg, renderDocumentToHtml } from '../src/index.js';

const emptyStyle = {} as const;

function flowDoc(blocks: BlockNode[]): FlowDocumentIR {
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
        id: 'main',
        pageSetup: {
          widthPt: 612,
          heightPt: 792,
          orientation: 'portrait',
          marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
          headerDistancePt: 36,
          footerDistancePt: 36,
          columns: 1,
          differentFirstPage: false,
          evenAndOddHeaders: false,
        },
        blocks,
      },
    ],
    footnotes: {},
  };
}

function paragraph(children: InlineNode[]): BlockNode {
  return { kind: 'paragraph', style: {}, pagination: {}, children };
}

describe('Archival dark theme (wave 19)', () => {
  it('getBaseStylesheet(dark) emits elevated paper, obsidian surface, contrast extras, and print reset', () => {
    const css = getBaseStylesheet('dark');
    expect(css).toContain('--odv-page-bg: #1e222c');
    expect(css).toContain('--odv-surface-bg: #0f1117');
    expect(css).toContain('--odv-text-color: #eceae4');
    expect(css).toContain('.odv-root a {');
    expect(css).toContain('color: #8ab4f8');
    expect(css).toContain('.odv-comment-anchor {');
    expect(css).toContain('background-color: rgba(217, 155, 38, 0.28)');
    expect(css).toContain('.odv-comment-ref {');
    expect(css).toContain('color: #fef3c7');
    expect(css).toContain('.odv-ins {');
    expect(css).toContain('.odv-del {');
    expect(css).toMatch(/@media print[\s\S]*--odv-page-bg: #ffffff/);
    expect(css).toMatch(/@media print[\s\S]*--odv-text-color: #000000/);
    expect(css).toMatch(/@media print[\s\S]*background: #fff/);
  });

  it('renderDocumentToHtml with theme dark drops invisible black ink on unshaded runs', () => {
    const doc = flowDoc([
      paragraph([{ kind: 'text', text: 'Default black', style: { color: '#000000' } }]),
      paragraph([
        {
          kind: 'text',
          text: 'On yellow highlight',
          style: { color: '#000000', highlight: '#ffff00' },
        },
      ]),
      paragraph([
        {
          kind: 'text',
          text: 'On light gray cell',
          style: { color: '#000000' },
        },
      ]),
    ]);

    const tableBlock: TableBlock = {
      kind: 'table',
      columnWidthsPt: [200],
      rows: [
        {
          isHeader: false,
          cells: [
            {
              colSpan: 1,
              rowSpan: 1,
              blocks: [
                {
                  kind: 'paragraph',
                  style: {},
                  pagination: {},
                  children: [
                    {
                      kind: 'text',
                      text: 'Cell text',
                      style: { color: '#000000' },
                    },
                  ],
                },
              ],
              backgroundColor: '#f3f4f6',
            },
          ],
        },
      ],
    };

    doc.sections[0]!.blocks.push(tableBlock);

    const { html } = renderDocumentToHtml(doc, { theme: 'dark' });
    // Cell text inside a light-shaded (#f3f4f6) table cell keeps black ink,
    // while yellow highlight derives a calm dark-mode highlight paired with light ink
    // and preserves the original highlight in `--odv-hl-print` for printing.
    const plainBlackCount = (html.match(/color: #000000/g) ?? []).length;
    expect(plainBlackCount).toBe(1);
    expect(html).toContain('--odv-hl-print: #ffff00');
    expect(html).not.toContain('background-color: #ffff00');
    expect(html).toContain('On yellow highlight');
    expect(html).toContain('Cell text');
    expect(html).not.toMatch(/Default black<\/span>/);
    expect(html).toContain('Default black');
  });

  it('getBaseStylesheet(high-contrast-light) uses white paper and black ink', () => {
    const css = getBaseStylesheet('high-contrast-light');
    expect(css).toContain('--odv-page-bg: #ffffff');
    expect(css).toContain('--odv-text-color: #000000');
    expect(css).toContain('color: #0000b3');
    expect(css).toContain('text-decoration: underline');
  });

  it('getBaseStylesheet(high-contrast-dark) uses black paper, white ink, and bright links', () => {
    const css = getBaseStylesheet('high-contrast-dark');
    expect(css).toContain('--odv-page-bg: #000000');
    expect(css).toContain('--odv-text-color: #ffffff');
    expect(css).toContain('color: #7cc4ff');
    expect(css).toContain('text-decoration: underline');
  });

  it('getBaseStylesheet includes dyslexia-friendly reading rules', () => {
    const css = getBaseStylesheet('light');
    expect(css).toContain("OpenDyslexic");
    expect(css).toContain('line-height: 1.8 !important');
    expect(css).toContain('--odv-page-bg: #faf4e6');
  });

  it('renderDocumentToHtml with theme high-contrast-dark drops invisible black ink on unshaded runs', () => {
    const doc = flowDoc([
      paragraph([{ kind: 'text', text: 'Default black', style: { color: '#000000' } }]),
      paragraph([
        {
          kind: 'text',
          text: 'On yellow highlight',
          style: { color: '#000000', highlight: '#ffff00' },
        },
      ]),
    ]);
    const { html } = renderDocumentToHtml(doc, { theme: 'high-contrast-dark' });
    expect(html).not.toMatch(/Default black<\/span> style="[^"]*color: #000000/);
    expect(html).toContain('Default black');
    expect(html).toContain('On yellow highlight');
    expect(html).toContain('--odv-hl-print: #ffff00');
    expect(html).not.toContain('background-color: #ffff00');
    const plainBlackCount = (html.match(/color: #000000/g) ?? []).length;
    expect(plainBlackCount).toBe(0);
  });

  it('renderChartToSvg uses theme CSS variables and valid XML', () => {
    const svg = renderChartToSvg({
      kind: 'chart',
      chartKind: 'column',
      categories: ['A'],
      series: [{ name: 'S', values: [1] }],
      alt: 'Chart',
    });
    expect(svg).toContain('var(--odv-text-color');
    expect(svg).toContain('var(--odv-border-color');
    expect(svg).not.toMatch(/NaN|Infinity|undefined/);
    expect(svg.endsWith('</svg></span>')).toBe(true);
    expect((svg.match(/<svg\b/g) ?? []).length).toBe(1);
  });
});