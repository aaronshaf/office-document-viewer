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
  it('getBaseStylesheet(dark) emits dark tokens, contrast extras, and print reset', () => {
    const css = getBaseStylesheet('dark');
    expect(css).toContain('--odv-page-bg: #1a1d24');
    expect(css).toContain('--odv-text-color: #ebe9e4');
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
    const plainBlackCount = (html.match(/color: #000000/g) ?? []).length;
    expect(plainBlackCount).toBe(2);
    expect(html).toContain('On yellow highlight');
    expect(html).toContain('Cell text');
    expect(html).not.toMatch(/Default black<\/span>/);
    expect(html).toContain('Default black');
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