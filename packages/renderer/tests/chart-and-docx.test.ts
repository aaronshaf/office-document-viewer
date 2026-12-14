import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  type BlockNode,
  type ChartKind,
  type ChartNode,
  type FlowDocumentIR,
  type InlineNode,
  type TableBlock,
} from '@office-document-viewer/core';
import { renderChartToSvg, renderDocumentToHtml } from '../src/index.js';

const CORPUS_DIR = resolve(
  fileURLToPath(new URL('.', import.meta.url)),
  '../../../tools/validation/corpus/academic',
);

const KINDS: readonly ChartKind[] = ['column', 'bar', 'line', 'area', 'pie', 'doughnut', 'scatter'];

function chart(overrides: Partial<ChartNode> = {}): ChartNode {
  return {
    kind: 'chart',
    chartKind: 'column',
    title: 'Quarterly revenue',
    categories: ['Q1', 'Q2', 'Q3', 'Q4'],
    series: [
      { name: 'North', values: [10, 20, 15, 30] },
      { name: 'South', values: [5, -8, 12, 25], xValues: [1, 2, 3, 4] },
    ],
    alt: 'Revenue chart',
    ...overrides,
  };
}

function expectClean(svg: string): void {
  expect(svg).not.toMatch(/NaN|Infinity|undefined/);
  expect(svg.startsWith('<span class="odv-chart" role="img" aria-label="')).toBe(true);
  expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 300" width="520" height="300" class="odv-chart-svg">');
  expect(svg.endsWith('</svg></span>')).toBe(true);
  expect((svg.match(/<svg\b/g) ?? []).length).toBe(1);
}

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

describe('renderChartToSvg', () => {
  for (const kind of KINDS) {
    it(`renders a valid finite ${kind} chart with title and legend`, () => {
      const svg = renderChartToSvg(chart({ chartKind: kind }));
      expectClean(svg);
      expect(svg).toContain('Quarterly revenue');
      expect(svg).toContain('<title>Revenue chart</title>');
      if (kind === 'pie' || kind === 'doughnut') {
        // legend lists categories with percentages (first series: 10/20/15/30 => 13.3%…)
        expect(svg).toContain('Q1 (13.3%)');
        expect(svg).toContain('Q4 (40%)');
        expect(svg).toContain('<path');
      } else {
        expect(svg).toContain('North');
        expect(svg).toContain('South');
        expect(svg).toContain('class="odv-chart-legend"');
      }
    });
  }

  it('column: grouped rects, gridlines and negative-aware ticks', () => {
    const svg = renderChartToSvg(chart());
    // 8 bars + 2 legend swatches
    expect((svg.match(/<rect /g) ?? []).length).toBe(10);
    expect(svg).toContain('#e2e8f0');
    expect(svg).toContain('>-10<');
    expect(svg).toContain('>30<');
    expect(svg).toContain('>Q3<');
    expect(svg).toContain('#2563eb');
    expect(svg).toContain('#d97706');
  });

  it('bar: horizontal bars with category labels on the left', () => {
    const svg = renderChartToSvg(chart({ chartKind: 'bar' }));
    expect(svg).toContain('text-anchor="end"');
    expect((svg.match(/<rect /g) ?? []).length).toBe(10);
    expect(svg).toContain('>Q1<');
  });

  it('line: polyline + 3.5px markers; area adds translucent polygon', () => {
    const line = renderChartToSvg(chart({ chartKind: 'line' }));
    expect((line.match(/<polyline /g) ?? []).length).toBe(2);
    expect((line.match(/<circle [^>]*r="3.5"/g) ?? []).length).toBe(8);
    expect(line).not.toContain('<polygon');
    const area = renderChartToSvg(chart({ chartKind: 'area' }));
    expect((area.match(/<polygon /g) ?? []).length).toBe(2);
    expect(area).toContain('fill-opacity="0.18"');
  });

  it('pie: wedge paths per category; doughnut uses ring wedges', () => {
    const pie = renderChartToSvg(chart({ chartKind: 'pie' }));
    expect((pie.match(/<path /g) ?? []).length).toBe(4);
    const donut = renderChartToSvg(chart({ chartKind: 'doughnut' }));
    expect((donut.match(/<path /g) ?? []).length).toBe(4);
    expect(donut).not.toBe(pie);
  });

  it('pie: a single 100% slice is a circle, doughnut a full evenodd ring', () => {
    const base = { categories: ['Only'], series: [{ name: 'S', values: [42] }] };
    const pie = renderChartToSvg(chart({ ...base, chartKind: 'pie' }));
    expectClean(pie);
    expect(pie).toMatch(/<circle [^>]*r="\d/);
    expect(pie).toContain('Only (100%)');
    const donut = renderChartToSvg(chart({ ...base, chartKind: 'doughnut' }));
    expectClean(donut);
    expect(donut).toContain('fill-rule="evenodd"');
  });

  it('scatter: markers use xValues, falling back to the 1-based index', () => {
    const svg = renderChartToSvg(
      chart({
        chartKind: 'scatter',
        series: [
          { name: 'A', values: [1, 4, 9], xValues: [10, 20, 30] },
          { name: 'B', values: [2, 3, 5] },
        ],
      }),
    );
    expectClean(svg);
    expect((svg.match(/<circle [^>]*r="4"/g) ?? []).length).toBe(6);
    expect(svg).toContain('A: (10, 1)');
    expect(svg).toContain('B: (1, 2)');
  });

  it('honours series colors and rejects invalid ones', () => {
    const svg = renderChartToSvg(
      chart({
        series: [
          { name: 'A', values: [1, 2], color: '#112233' },
          { name: 'B', values: [1, 2], color: 'red;"><script>' },
        ],
      }),
    );
    expect(svg).toContain('#112233');
    expect(svg).not.toContain('<script');
    expect(svg).toContain('#d97706');
  });

  it('sizes from widthPt/heightPt with clamping', () => {
    const svg = renderChartToSvg(chart({ widthPt: 400, heightPt: 200 }));
    expect(svg).toContain('viewBox="0 0 500 250"');
    const big = renderChartToSvg(chart({ widthPt: 5000, heightPt: 5000 }));
    expect(big).toContain('viewBox="0 0 680 440"');
    const small = renderChartToSvg(chart({ widthPt: 10, heightPt: 10 }));
    expect(small).toContain('viewBox="0 0 320 220"');
    const bad = renderChartToSvg(chart({ widthPt: Number.NaN, heightPt: Number.POSITIVE_INFINITY }));
    expect(bad).toContain('viewBox="0 0 520 300"');
  });

  for (const kind of KINDS) {
    it(`${kind}: empty series render gracefully`, () => {
      const svg = renderChartToSvg(chart({ chartKind: kind, categories: [], series: [] }));
      expectClean(svg);
      expect(svg).toContain('No data');
    });

    it(`${kind}: zero, NaN and Infinity values never leak into coordinates`, () => {
      const zero = renderChartToSvg(
        chart({ chartKind: kind, series: [{ name: 'Z', values: [0, 0, 0, 0] }] }),
      );
      expectClean(zero);
      const weird = renderChartToSvg(
        chart({
          chartKind: kind,
          series: [
            { name: 'W', values: [Number.NaN, Number.POSITIVE_INFINITY, 5, Number.NEGATIVE_INFINITY] },
          ],
        }),
      );
      expectClean(weird);
      const one = renderChartToSvg(chart({ chartKind: kind, categories: ['x'], series: [{ name: 'One', values: [7] }] }));
      expectClean(one);
    });
  }

  it('pie with all-zero values shows an empty state', () => {
    const svg = renderChartToSvg(chart({ chartKind: 'pie', series: [{ name: 'Z', values: [0, 0, 0, 0] }] }));
    expect(svg).toContain('No data');
  });

  it('uses a small-width layout (bottom legend) for pies under 440px', () => {
    const svg = renderChartToSvg(chart({ chartKind: 'pie', widthPt: 100 }));
    expect(svg).toContain('viewBox="0 0 320 300"');
    expect(svg).toContain('Q2 (26.7%)');
    expect(svg).not.toMatch(/NaN|Infinity/);
  });

  it('escapes title, categories, series names and alt text', () => {
    const evil = '<script>alert(1)</script>"\'&<img src=x onerror=alert(2)>';
    for (const kind of KINDS) {
      const svg = renderChartToSvg(
        chart({
          chartKind: kind,
          title: evil,
          alt: evil,
          categories: [evil, evil],
          series: [{ name: evil, values: [1, 2], xValues: [1, 2] }],
        }),
      );
      expect(svg).not.toContain('<script');
      expect(svg).not.toContain('<img');
      expect(svg).toContain('&lt;script&gt;');
      // the only attribute values allowed to contain user text are escaped
      expect(svg).not.toMatch(/aria-label="[^"]*[<>][^"]*"/);
      expect(svg).toContain('aria-label="&lt;script&gt;alert(1)&lt;/script&gt;&quot;&#39;&amp;&lt;img');
    }
  });

  it('falls back to title then chart kind for the accessible label', () => {
    expect(renderChartToSvg(chart({ alt: '' }))).toContain('aria-label="Quarterly revenue"');
    expect(renderChartToSvg(chart({ alt: '', title: undefined }))).toContain('aria-label="column chart"');
  });
});

describe('ChartNode in documents', () => {
  it('renders an inline chart inside a paragraph and extracts plain text for headings', () => {
    const node = chart();
    const { html } = renderDocumentToHtml(flowDoc([paragraph([node])]));
    expect(html).toContain('<span class="odv-chart"');
    expect(html).toContain('<svg');
    const heading = renderDocumentToHtml(
      flowDoc([
        {
          kind: 'paragraph',
          style: { headingLevel: 1 },
          pagination: {},
          children: [{ ...node, title: undefined }],
        } as BlockNode,
      ]),
    );
    expect(heading.html).toContain('<svg');
  });

  for (const file of ['lo-docx-chart.docx', 'lo-docx-chart-prop.docx']) {
    it(`renders the real corpus document ${file}`, () => {
      const bytes = new Uint8Array(readFileSync(resolve(CORPUS_DIR, file)));
      const doc = parseDocument(bytes);
      const { html, css } = renderDocumentToHtml(doc);
      expect(html).toContain('<span class="odv-chart"');
      expect(html).toContain('<svg');
      expect(html).not.toMatch(/NaN|Infinity/);
      expect(css).toContain('.odv-chart-svg');

      // real series & category labels from the document must appear in the SVG
      const charts: ChartNode[] = [];
      const visit = (blocks: readonly BlockNode[]): void => {
        for (const b of blocks) {
          if (b.kind === 'paragraph') {
            for (const c of b.children) {
              if (c.kind === 'chart') {
                charts.push(c);
              }
            }
          } else if (b.kind === 'table') {
            for (const row of b.rows) {
              for (const cell of row.cells) {
                visit(cell.blocks);
              }
            }
          }
        }
      };
      if (doc.kind === 'flow') {
        for (const section of doc.sections) {
          visit(section.blocks);
        }
      }
      expect(charts.length).toBeGreaterThan(0);
      const first = charts[0] as ChartNode;
      const svg = renderChartToSvg(first);
      expectLabelsPresent(svg, first);
      expect(html).toContain(svg.slice(0, 80));
    });
  }
});

function expectLabelsPresent(svg: string, c: ChartNode): void {
  const esc = (s: string): string =>
    s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  expect(c.series.length).toBeGreaterThan(0);
  const name = c.series.find((s) => s.name.length > 0)?.name;
  if (name !== undefined && c.chartKind !== 'pie' && c.chartKind !== 'doughnut') {
    expect(svg).toContain(esc(name.slice(0, 20)));
  }
  const cat = c.categories.find((x) => x.length > 0);
  if (cat !== undefined && c.chartKind !== 'scatter') {
    expect(svg).toContain(esc(cat.slice(0, 3)));
  }
}

describe('column breaks and vertical table text', () => {
  it('renders a column break as an aria-hidden marker, not <br>', () => {
    const { html, css } = renderDocumentToHtml(
      flowDoc([
        paragraph([
          { kind: 'text', text: 'a', style: {} },
          { kind: 'break', breakType: 'column' },
          { kind: 'text', text: 'b', style: {} },
        ]),
      ]),
    );
    expect(html).toContain('<span class="odv-column-break" aria-hidden="true"></span>');
    expect(html).not.toContain('<br />');
    expect(css).toContain('.odv-column-break');
    expect(css).toContain('break-after: column');
  });

  it('renders vertical writing-mode for tbRl and btLr cells', () => {
    const cell = (textDirection?: 'tbRl' | 'btLr', text = 'x') => ({
      colSpan: 1,
      rowSpan: 1,
      textDirection,
      blocks: [paragraph([{ kind: 'text', text, style: {} }])],
    });
    const table: TableBlock = {
      kind: 'table',
      columnWidthsPt: [50, 50, 50],
      rows: [{ isHeader: false, cantSplit: false, cells: [cell('tbRl', 'down'), cell('btLr', 'up'), cell(undefined, 'plain')] }],
    } as TableBlock;
    const { html } = renderDocumentToHtml(flowDoc([table]));
    expect(html).toMatch(/<td style="[^"]*writing-mode: vertical-rl[^"]*">/);
    expect(html).toMatch(/<td class="odv-cell-btlr" style="[^"]*writing-mode: sideways-lr[^"]*">/);
    const plain = html.match(/<td[^>]*>(?:(?!<\/td>).)*plain/s);
    expect(plain?.[0]).not.toContain('writing-mode');
  });

  it('positions bottom chart legend cleanly below x-axis category labels without overlap', () => {
    const chart: ChartNode = {
      kind: 'chart',
      chartKind: 'column',
      title: 'Token recall',
      alt: 'Token recall chart',
      categories: ['Baseline', 'Pandoc', 'ODV'],
      series: [
        { name: 'Thesis', values: [71, 84, 96] },
        { name: 'STEM Math', values: [58, 62, 93] },
      ],
      legendPosition: 'bottom',
    };
    const svg = renderChartToSvg(chart);
    const catYMatch = /<text[^>]*y="([0-9.]+)"[^>]*>Baseline<\/text>/.exec(svg);
    const legendRectMatch = /<g class="odv-chart-legend"><rect[^>]*y="([0-9.]+)"/.exec(svg);
    expect(catYMatch).not.toBeNull();
    expect(legendRectMatch).not.toBeNull();
    const catY = Number(catYMatch![1]);
    const legendTopY = Number(legendRectMatch![1]);
    expect(legendTopY).toBeGreaterThan(catY + 4);
  });
});
