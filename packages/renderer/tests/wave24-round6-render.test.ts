import { describe, expect, it } from 'vitest';
import type { BlockNode, FlowDocumentIR, PageSetup, ParagraphBlock } from '@office-document-viewer/core';
import { getBaseStylesheet, renderChartToSvg, renderDocumentToHtml } from '../src/index.js';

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

function flowDoc(blocks: BlockNode[], setup: PageSetup = pageSetup()): FlowDocumentIR {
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
  };
}

function wellFormedSvg(svg: string): void {
  expect(svg).toContain('<svg');
  expect(svg).toContain('</svg>');
  expect(svg).not.toMatch(/NaN|Infinity/);
}

describe('Wave 24 Round 6 renderer', () => {
  it('uses flex tab spacer for right/center tab stops from paragraph tabStops', () => {
    const doc = flowDoc([
      {
        ...para(''),
        style: {
          tabStops: [{ positionPt: 400, alignment: 'right' }],
        },
        children: [
          { kind: 'text', text: 'E = mc²', style: emptyStyle },
          { kind: 'tab' },
          { kind: 'text', text: '(1)', style: emptyStyle },
        ],
      },
    ]);
    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('odv-tab-spacer');
    expect(html).toContain('odv-has-tab-leader');
  });

  it('renders margin line numbers with countBy, start, and suppressLineNumbers', () => {
    const doc = flowDoc(
      [
        para('Line one'),
        para('Line two'),
        para('Line three'),
        para('Line four'),
        para('Line five'),
        { ...para('Suppressed'), style: { suppressLineNumbers: true } },
      ],
      pageSetup({
        lineNumbering: { countBy: 2, start: 1, restart: 'newSection' },
      }),
    );
    const { html, css } = renderDocumentToHtml(doc);
    expect(html).not.toContain('data-line-number="1"');
    expect(html).toContain('data-line-number="2"');
    expect(html).toContain('data-line-number="4"');
    expect(html).not.toContain('data-line-number="5"');
    expect(html).not.toContain('data-line-number="6"');
    expect(html).toContain('odv-line-numbered');
    expect(css).toContain('.odv-line-numbered::before');
    expect(css).toContain('content: attr(data-line-number)');
  });

  it('binds emphasisMark variants in run CSS', () => {
    const marks: Array<{ mark: 'dot' | 'circle' | 'comma' | 'underDot'; needle: string }> = [
      { mark: 'dot', needle: 'text-emphasis-style: filled dot' },
      { mark: 'circle', needle: 'text-emphasis-style: filled circle' },
      { mark: 'comma', needle: 'text-emphasis-style: filled sesame' },
      { mark: 'underDot', needle: 'text-emphasis-position: under right' },
    ];
    for (const { mark, needle } of marks) {
      const doc = flowDoc([para('x', {}, [{ kind: 'text', text: 'x', style: { emphasisMark: mark } }])]);
      const { html } = renderDocumentToHtml(doc);
      expect(html).toContain(needle);
    }
  });

  it('binds kerningPt disable and threshold enable', () => {
    const off = flowDoc([para('a', {}, [{ kind: 'text', text: 'a', style: { kerningPt: 0 } }])]);
    expect(renderDocumentToHtml(off).html).toContain('font-kerning: none');

    const on = flowDoc([
      para('b', {}, [{ kind: 'text', text: 'b', style: { kerningPt: 8, fontSizePt: 12 } }]),
    ]);
    expect(renderDocumentToHtml(on).html).toContain('font-kerning: normal');
  });

  it('applies word-break break-all when wordWrap is false', () => {
    const doc = flowDoc([{ ...para('long'), style: { wordWrap: false } }]);
    expect(renderDocumentToHtml(doc).html).toContain('word-break: break-all');
  });

  it('collapses hideMark empty table cells and applies cell class', () => {
    const emptyPara: ParagraphBlock = {
      kind: 'paragraph',
      style: emptyStyle,
      pagination: {},
      children: [{ kind: 'text', text: '', style: emptyStyle }],
    };
    const doc = flowDoc([
      {
        kind: 'table',
        columnWidthsPt: [100],
        rows: [
          {
            isHeader: false,
            cantSplit: false,
            cells: [
              {
                colSpan: 1,
                rowSpan: 1,
                hideMark: true,
                blocks: [emptyPara],
              },
            ],
          },
        ],
      },
    ]);
    const { html, css } = renderDocumentToHtml(doc);
    expect(html).toContain('odv-cell-hide-mark');
    expect(html).not.toContain('<p class="odv-paragraph"><br /></p>');
    expect(css).toContain('.odv-cell-hide-mark');
  });

  it('renders chart data labels for column, bar, line, and pie', () => {
    const base = {
      alt: 'Q',
      title: 'Q',
      categories: ['A', 'B'],
      series: [{ name: 'S', values: [12, 3.5] }],
      showDataLabels: true as const,
    };
    const column = renderChartToSvg({ kind: 'chart', chartKind: 'column', ...base });
    wellFormedSvg(column);
    expect(column).toContain('odv-chart-data-label');
    expect(column).toContain('>12<');

    const bar = renderChartToSvg({ kind: 'chart', chartKind: 'bar', ...base });
    wellFormedSvg(bar);
    expect(bar).toContain('odv-chart-data-label');

    const line = renderChartToSvg({ kind: 'chart', chartKind: 'line', ...base });
    wellFormedSvg(line);
    expect(line).toContain('odv-chart-data-label');

    const pie = renderChartToSvg({
      kind: 'chart',
      chartKind: 'pie',
      alt: 'P',
      categories: ['X', 'Y'],
      series: [{ name: 'S', values: [40, 60] }],
      showDataLabels: true,
    });
    wellFormedSvg(pie);
    expect(pie).toContain('odv-chart-data-label');
    expect(pie).toContain('var(--odv-text-color, #1f2937)');
  });

  it('includes MathML border-box CSS and renders boxed mrow with mphantom', () => {
    const mathml =
      '<math xmlns="http://www.w3.org/1998/Math/MathML"><mrow class="odv-math-box odv-math-box-notop"><mi>x</mi><mphantom><mi>gap</mi></mphantom></mrow></math>';
    const doc = flowDoc([
      para('', {}, [{ kind: 'math', display: 'inline', mathml, fallbackText: 'x' }]),
    ]);
    const { html, css } = renderDocumentToHtml(doc);
    expect(css).toContain('.odv-math-box {');
    expect(css).toContain('.odv-math-box-notop');
    expect(css).toContain('.odv-math-box-nobot');
    expect(css).toContain('.odv-math-box-noleft');
    expect(css).toContain('.odv-math-box-noright');
    expect(html).toContain('<mrow class="odv-math-box odv-math-box-notop">');
    expect(html).toContain('<mphantom><mi>gap</mi></mphantom>');
  });
});