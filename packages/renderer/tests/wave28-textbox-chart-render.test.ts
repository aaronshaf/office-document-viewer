import { describe, expect, it } from 'vitest';
import type { BlockNode, ChartNode, FlowDocumentIR, ImageNode, InlineNode } from '@office-document-viewer/core';
import { getBaseStylesheet, renderChartToSvg, renderDocumentToHtml } from '../src/index.js';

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

function para(children: InlineNode[], extra: Partial<BlockNode & { kind: 'paragraph' }> = {}): BlockNode {
  return {
    kind: 'paragraph',
    style: {},
    pagination: {},
    children,
    ...extra,
  };
}

function chart(overrides: Partial<ChartNode> = {}): ChartNode {
  return {
    kind: 'chart',
    chartKind: 'column',
    categories: ['A', 'B'],
    series: [
      { name: 'S1', values: [40, 60] },
      { name: 'S2', values: [30, 20] },
    ],
    alt: 'Chart',
    ...overrides,
  };
}

function assertWellFormedSvg(wrapped: string): void {
  const m = wrapped.match(/<svg[\s\S]*<\/svg>/);
  expect(m).not.toBeNull();
  const xml = m?.[0] ?? '';
  expect(xml).not.toMatch(/NaN|Infinity|undefined/);
  const markupOnly = xml
    .replace(/>([^<]*)</g, '><')
    .replace(/"[^"]*"/g, '""')
    .replace(/'[^']*'/g, "''");
  const tags = [...markupOnly.matchAll(/<\/?([a-zA-Z][\w:-]*)(?:\s[^>/]*?)?\s*\/?>/g)];
  const stack: string[] = [];
  const voidish = new Set(['line', 'circle', 'path', 'polyline', 'polygon']);
  for (const tag of tags) {
    const full = tag[0];
    const name = tag[1] as string;
    if (full.startsWith('</')) {
      expect(stack.pop()).toBe(name);
    } else if (!full.endsWith('/>') && !voidish.has(name)) {
      stack.push(name);
    }
  }
  expect(stack).toEqual([]);
}

describe('wave 28 — textbox grouping & tight floats', () => {
  it('groups consecutive paragraphs sharing textboxFrame.id into one aside', () => {
    const frame = {
      id: 'tb-1',
      backgroundColor: '#fff7ed',
      borders: { top: { style: 'single', widthPt: 1, color: '#f97316' } },
      paddingPt: { top: 8, right: 12, bottom: 8, left: 12 },
      widthPt: 240,
      align: 'center' as const,
      borderRadiusPt: 6,
    };
    const doc = flowDoc([
      para([{ kind: 'text', text: 'One', style: {} }], { textboxFrame: frame }),
      para([{ kind: 'text', text: 'Two', style: {} }], { textboxFrame: { ...frame, id: 'tb-1' } }),
      para([{ kind: 'text', text: 'Outside', style: {} }]),
    ]);
    const { html, css } = renderDocumentToHtml(doc);
    expect(html.match(/<aside class="odv-textbox"/g)?.length).toBe(1);
    expect(html).toContain('background-color: #fff7ed');
    expect(html).toContain('border-top: 1pt solid #f97316');
    expect(html).toContain('padding: 8pt 12pt 8pt 12pt');
    expect(html).toContain('max-width: 240pt');
    expect(html).toContain('border-radius: 6pt');
    expect(html).toContain('margin-left: auto');
    expect(html).toContain('margin-right: auto');
    expect(html).toContain('>One<');
    expect(html).toContain('>Two<');
    for (const theme of ['light', 'dark', 'high-contrast-light', 'high-contrast-dark'] as const) {
      const sheet = getBaseStylesheet(theme);
      expect(sheet).toContain('.odv-textbox');
      expect(sheet).toContain('.odv-image-tight');
    }
    expect(css).toContain('.odv-textbox');
  });

  it('applies tight float classes on images', () => {
    const img: ImageNode = {
      kind: 'image',
      assetId: 'x',
      alt: 'tight',
      layout: { wrap: 'tight', align: 'left' },
    };
    const { html } = renderDocumentToHtml(flowDoc([para([img])]));
    expect(html).toContain('odv-image-float-left odv-image-tight');
  });
});

describe('wave 28 — publication-grade SVG charts', () => {
  it('renders stacked and 100% stacked column/bar/area charts as well-formed SVG', () => {
    const kinds = ['column', 'bar', 'area'] as const;
    for (const chartKind of kinds) {
      const stacked = renderChartToSvg(
        chart({
          chartKind,
          grouping: 'stacked',
          categories: ['X', 'Y'],
          series: [
            { name: 'A', values: [10, -5] },
            { name: 'B', values: [15, 8] },
          ],
        }),
      );
      assertWellFormedSvg(stacked);
      expect(stacked).not.toMatch(/NaN|Infinity/);

      const pct = renderChartToSvg(
        chart({
          chartKind,
          grouping: 'percentStacked',
          categories: ['X', 'Y'],
          series: [
            { name: 'A', values: [25, 50] },
            { name: 'B', values: [75, 50] },
          ],
        }),
      );
      assertWellFormedSvg(pct);
      expect(pct).toContain('>0%<');
      expect(pct).toContain('>100%<');
    }
  });

  it('renders axis titles, legend positions, and value formats', () => {
    const titled = renderChartToSvg(
      chart({ xAxisTitle: 'Quarter', yAxisTitle: 'Revenue', valueFormat: '$#,##0' }),
    );
    assertWellFormedSvg(titled);
    expect(titled).toContain('class="odv-chart-axis-title"');
    expect(titled).toContain('>Quarter<');
    expect(titled).toContain('>Revenue<');
    expect(titled).toMatch(/rotate\(-90/);
    expect(titled).toContain('fill="var(--odv-text-color, #1f2937)"');
    expect(titled).toMatch(/\$[\d.]+/);

    const pctFmt = renderChartToSvg(chart({ valueFormat: '0%', grouping: 'clustered' }));
    expect(pctFmt).toMatch(/>[\d.]+%</);

    const top = renderChartToSvg(chart({ legendPosition: 'top' }));
    assertWellFormedSvg(top);
    expect(top).toContain('class="odv-chart-legend"');

    const right = renderChartToSvg(chart({ legendPosition: 'right' }));
    assertWellFormedSvg(right);
    expect(right).toContain('class="odv-chart-legend"');

    const hidden = renderChartToSvg(chart({ legendPosition: 'none' }));
    expect(hidden).not.toContain('class="odv-chart-legend"');
  });

  it('draws symmetric error bars and combo bar+line overlay', () => {
    const col = renderChartToSvg(
      chart({
        chartKind: 'column',
        categories: ['T1'],
        series: [{ name: 'M', values: [50], errorBars: [5] }],
      }),
    );
    assertWellFormedSvg(col);
    expect(col).toContain('class="odv-chart-error-bar"');

    const combo = renderChartToSvg(
      chart({
        chartKind: 'bar',
        categories: ['A', 'B'],
        series: [{ name: 'Bars', values: [10, 20] }],
        secondarySeries: [{ name: 'Trend', values: [12, 18] }],
        secondaryChartKind: 'line',
      }),
    );
    assertWellFormedSvg(combo);
    expect(combo).toContain('<polyline ');
    expect(combo).toContain('>Trend<');
    expect(combo).toContain('>Bars<');
  });
});