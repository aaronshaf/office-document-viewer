import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument, type ChartNode, type FlowDocumentIR } from '@office-document-viewer/core';
import { renderChartToSvg } from '../src/chart.js';
import { renderDocumentToHtml } from '../src/index.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');
const SEP = '\u001f';

function node(overrides: Partial<ChartNode> & Pick<ChartNode, 'chartKind' | 'series'>): ChartNode {
  return { kind: 'chart', categories: [], alt: 'Chart', widthPt: 432, heightPt: 252, ...overrides };
}

function expectCleanSvg(svg: string): void {
  expect(svg).not.toMatch(/NaN|Infinity|undefined/);
  expect(svg.startsWith('<span class="odv-chart"')).toBe(true);
  expect(svg.endsWith('</span>')).toBe(true);
}

/** Splits the legend group out of a chart SVG. */
function legendOf(svg: string): string {
  return /<g class="odv-chart-legend">([\s\S]*?)<\/g>/.exec(svg)?.[1] ?? '';
}

describe('line charts: c:marker/c:symbol="none" and line legend keys', () => {
  const base = (sym: 'none' | undefined): ChartNode =>
    node({
      chartKind: 'line',
      categories: ['A', 'B', 'C'],
      series: [
        { name: 'S1', values: [1, 3, 2], ...(sym !== undefined ? { markerSymbol: sym } : {}) },
        { name: 'S2', values: [2, 1, 3], ...(sym !== undefined ? { markerSymbol: sym } : {}) },
      ],
    });

  it('draws no point markers when markerSymbol is none, and keeps the default dots otherwise', () => {
    const none = renderChartToSvg(base('none'));
    const plot = none.replace(legendOf(none), '');
    expect(plot).not.toContain('<circle');
    expect(plot).toContain('<polyline');
    expectCleanSvg(none);
    const dots = renderChartToSvg(base(undefined));
    expect(dots.replace(legendOf(dots), '')).toContain('<circle');
  });

  it('shapes non-circular symbols (square / diamond / triangle / x / plus / dash / dot)', () => {
    for (const symbol of ['square', 'diamond', 'triangle', 'x', 'plus', 'dash', 'dot'] as const) {
      const svg = renderChartToSvg(
        node({ chartKind: 'line', categories: ['A', 'B'], series: [{ name: 'S', values: [1, 2], markerSymbol: symbol }] }),
      );
      expectCleanSvg(svg);
      expect(svg).toContain('<polyline');
    }
  });

  it('uses horizontal line swatches (not filled squares) in the legend of a line chart', () => {
    const legend = legendOf(renderChartToSvg(base('none')));
    expect(legend).toContain('<line ');
    expect(legend).not.toContain('<rect');
    expect(legend).not.toContain('<circle'); // symbol none → bare line key
    const withDots = legendOf(renderChartToSvg(base(undefined)));
    expect(withDots).toContain('<line ');
    expect(withDots).toContain('<circle'); // visible markers → dot centred on the key
  });

  it('keeps the square legend key for column charts', () => {
    const legend = legendOf(
      renderChartToSvg(node({ chartKind: 'column', categories: ['A'], series: [{ name: 'S1', values: [1] }, { name: 'S2', values: [2] }] })),
    );
    expect(legend).toContain('<rect');
    expect(legend).not.toContain('<line ');
  });

  it('draws an unfilled line-only radar when a symbol is set, and a translucent fill when it is not (filled radar)', () => {
    const lineRadar = renderChartToSvg(
      node({ chartKind: 'radar', categories: ['a', 'b', 'c'], series: [{ name: 'S', values: [1, 2, 3], markerSymbol: 'none' }] }),
    );
    expect(lineRadar).not.toContain('fill-opacity="0.22"');
    expect(lineRadar.replace(legendOf(lineRadar), '')).not.toContain('<circle');
    expect(legendOf(lineRadar)).toContain('<line ');
    const filled = renderChartToSvg(node({ chartKind: 'radar', categories: ['a', 'b', 'c'], series: [{ name: 'S', values: [1, 2, 3] }] }));
    expect(filled).toContain('fill-opacity="0.22"');
  });
});

describe('ChartEx native SVG', () => {
  it('boxWhisker draws boxes, medians, mean markers, whiskers and outliers with finite coordinates', () => {
    const svg = renderChartToSvg(
      node({
        chartKind: 'boxWhisker',
        title: 'Box',
        categories: ['A', 'B'],
        series: [
          { name: 'S1', values: [1, 2, 3, 4, 5, 100, 10, 11, 12, 13], observationCategories: ['A', 'A', 'A', 'A', 'A', 'A', 'B', 'B', 'B', 'B'], color: '#5b9bd5' },
          { name: 'S2', values: [3, 4, 5], observationCategories: ['A', 'A', 'A'] },
        ],
      }),
    );
    expectCleanSvg(svg);
    expect(svg.match(/class="odv-chart-box"/g)).toHaveLength(3);
    expect(svg).toContain('r="1.6"'); // the 100 outlier of S1/A
  });

  it('boxWhisker survives empty, single-value and all-equal data', () => {
    for (const values of [[], [7], [5, 5, 5, 5]]) {
      const svg = renderChartToSvg(node({ chartKind: 'boxWhisker', series: [{ name: 'S', values, observationCategories: values.map(() => 'A') }] }));
      expectCleanSvg(svg);
    }
    expectCleanSvg(renderChartToSvg(node({ chartKind: 'boxWhisker', series: [] })));
  });

  it('waterfall floats increases and decreases off the running total and draws totals from zero', () => {
    const svg = renderChartToSvg(
      node({
        chartKind: 'waterfall',
        showDataLabels: true,
        legendPosition: 'bottom',
        categories: ['Start', 'Up', 'Down', 'End'],
        series: [{ name: 'W', values: [100, 30, -20, 110], pointLabels: ['subtotal', undefined, undefined, 'subtotal'] }],
      }),
    );
    expectCleanSvg(svg);
    expect(svg.match(/<rect /g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(svg).toContain('Increase');
    expect(svg).toContain('Decrease');
    expect(svg).toContain('Total');
    expect(svg).toContain('class="odv-chart-data-label"');
    expectCleanSvg(renderChartToSvg(node({ chartKind: 'waterfall', series: [] })));
  });

  it('funnel scales bar widths to the largest stage and tolerates zero / empty data', () => {
    const svg = renderChartToSvg(
      node({ chartKind: 'funnel', categories: ['Visit', 'Cart', 'Buy'], series: [{ name: 'F', values: [100, 50, 10] }] }),
    );
    expectCleanSvg(svg);
    const widths = [...svg.matchAll(/<rect x="[\d.-]+" y="[\d.-]+" width="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(widths[0]).toBeGreaterThan(widths[1] as number);
    expect(widths[1]).toBeGreaterThan(widths[2] as number);
    expectCleanSvg(renderChartToSvg(node({ chartKind: 'funnel', categories: ['a'], series: [{ name: 'F', values: [0] }] })));
    expectCleanSvg(renderChartToSvg(node({ chartKind: 'funnel', series: [] })));
  });

  const hierarchy: Pick<ChartNode, 'categories' | 'series'> = {
    categories: ['Leaf 1', 'Leaf 2', 'Leaf 3', 'Leaf 4'],
    series: [
      {
        name: 'H',
        values: [22, 12, 87, 25],
        observationCategories: [`B1${SEP}S1${SEP}Leaf 1`, `B1${SEP}S1${SEP}Leaf 2`, `B1${SEP}S2${SEP}Leaf 3`, `B2${SEP}Leaf 4`],
      },
    ],
  };

  it('treemap tiles every leaf inside the plot with finite geometry', () => {
    const svg = renderChartToSvg(node({ chartKind: 'treemap', title: 'Tree', ...hierarchy }));
    expectCleanSvg(svg);
    for (const leaf of hierarchy.categories) expect(svg).toContain(`${leaf}:`);
    const rects = [...svg.matchAll(/<rect x="(-?[\d.]+)" y="(-?[\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)];
    expect(rects.length).toBeGreaterThan(4);
    for (const m of rects) {
      expect(Number(m[3])).toBeGreaterThanOrEqual(0);
      expect(Number(m[4])).toBeGreaterThanOrEqual(0);
    }
  });

  it('sunburst draws one annular sector per node and survives a single 100% branch', () => {
    const svg = renderChartToSvg(node({ chartKind: 'sunburst', title: 'Sun', ...hierarchy }));
    expectCleanSvg(svg);
    // 2 branches + 3 stems/leaves-with-parents + 4 leaves = 8 nodes with sizes.
    expect(svg.match(/<path d="M /g)?.length ?? 0).toBeGreaterThanOrEqual(8);
    const single = renderChartToSvg(
      node({ chartKind: 'sunburst', categories: ['x'], series: [{ name: 'H', values: [5], observationCategories: [`Only${SEP}x`] }] }),
    );
    expectCleanSvg(single);
    expectCleanSvg(renderChartToSvg(node({ chartKind: 'sunburst', series: [] })));
    expectCleanSvg(renderChartToSvg(node({ chartKind: 'treemap', series: [{ name: 'H', values: [-1, Number.NaN, 0] }] })));
  });

  it('hierarchical charts show a branch legend only when the part has a cx:legend', () => {
    const none = renderChartToSvg(node({ chartKind: 'treemap', legendPosition: 'none', ...hierarchy }));
    expect(legendOf(none)).toBe('');
    const shown = renderChartToSvg(node({ chartKind: 'sunburst', legendPosition: 'bottom', ...hierarchy }));
    expect(legendOf(shown)).toContain('B1');
    expect(legendOf(shown)).toContain('B2');
  });

  it('escapes document-supplied labels in every ChartEx layout', () => {
    const evil = '<img src=x onerror=alert(1)>';
    const svgs = [
      renderChartToSvg(node({ chartKind: 'funnel', categories: [evil], series: [{ name: evil, values: [1] }] })),
      renderChartToSvg(node({ chartKind: 'waterfall', categories: [evil], series: [{ name: evil, values: [1] }] })),
      renderChartToSvg(node({ chartKind: 'treemap', series: [{ name: evil, values: [1], observationCategories: [evil] }] })),
      renderChartToSvg(node({ chartKind: 'sunburst', series: [{ name: evil, values: [1], observationCategories: [evil] }] })),
      renderChartToSvg(node({ chartKind: 'boxWhisker', title: evil, series: [{ name: evil, values: [1, 2, 3], observationCategories: [evil, evil, evil] }] })),
    ];
    for (const svg of svgs) expect(svg).not.toContain('<img');
  });
});

describe('bullet-before-block-chart layout', () => {
  function flow(blocks: FlowDocumentIR['sections'][number]['blocks']): FlowDocumentIR {
    return {
      kind: 'flow',
      format: 'docx',
      metadata: {},
      fonts: [],
      assets: {},
      diagnostics: [],
      detectedScripts: ['Latin'],
      comments: {},
      footnotes: {},
      sections: [
        {
          id: 'sec-1',
          pageSetup: {
            widthPt: 612,
            heightPt: 792,
            marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
            headerDistancePt: 36,
            footerDistancePt: 36,
            orientation: 'portrait',
            columns: 1,
            differentFirstPage: false,
            evenAndOddHeaders: false,
          },
          blocks,
        },
      ],
    };
  }
  const list = { listId: '1', level: 0, ordered: false, markerText: '•' } as const;
  const chart: ChartNode = node({ chartKind: 'column', categories: ['A'], series: [{ name: 'S', values: [1] }] });

  it('a bullet paragraph whose only content is a chart wraps the chart beneath its marker (marker first in DOM order)', () => {
    const { html } = renderDocumentToHtml(
      flow([
        {
          kind: 'paragraph',
          style: { indentLeftPt: 36, firstLineIndentPt: -18 },
          pagination: {},
          list,
          children: [chart, { kind: 'text', text: ' ', style: {} }],
        },
      ]),
      { mode: 'reflow' },
    );
    const row = /<div class="odv-list-row"[^>]*>/.exec(html)?.[0] ?? '';
    expect(row).toContain('flex-wrap: wrap');
    expect(row).toContain('align-items: flex-start');
    expect(html.indexOf('odv-list-marker')).toBeLessThan(html.indexOf('odv-chart"'));
  });

  it('does not touch ordinary bullet paragraphs, nor bullets mixing text with a chart', () => {
    const text = renderDocumentToHtml(
      flow([{ kind: 'paragraph', style: { indentLeftPt: 36, firstLineIndentPt: -18 }, pagination: {}, list, children: [{ kind: 'text', text: 'Plain bullet text', style: {} }] }]),
      { mode: 'reflow' },
    ).html;
    expect(/<div class="odv-list-row"[^>]*>/.exec(text)?.[0]).not.toContain('flex-wrap');
    const mixed = renderDocumentToHtml(
      flow([{ kind: 'paragraph', style: { indentLeftPt: 36, firstLineIndentPt: -18 }, pagination: {}, list, children: [{ kind: 'text', text: 'See chart:', style: {} }, chart] }]),
      { mode: 'reflow' },
    ).html;
    expect(/<div class="odv-list-row"[^>]*>/.exec(mixed)?.[0]).not.toContain('flex-wrap');
  });

  it('poi-chartex-modern.docx: the third bullet holds the bar chart and wraps it under the marker', async () => {
    const bytes = new Uint8Array(readFileSync(resolve(TEST_DOCS, 'poi-chartex-modern.docx')));
    const doc = (await parseDocument(bytes, { fileName: 'poi-chartex-modern.docx' })) as FlowDocumentIR;
    const { html } = renderDocumentToHtml(doc, { mode: 'reflow' });
    const rows = html.match(/<div class="odv-list-row"[^>]*>/g) ?? [];
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.includes('flex-wrap: wrap'))).toHaveLength(1);
  });
});
