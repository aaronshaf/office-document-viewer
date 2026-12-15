import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument, type ChartNode, type FlowDocumentIR, type PresentationIR } from '@office-document-viewer/core';
import { renderChartToSvg } from '../src/chart.js';
import { renderDocumentToHtml } from '../src/index.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');

function column(overrides: Partial<ChartNode> = {}): ChartNode {
  return {
    kind: 'chart',
    chartKind: 'column',
    categories: ['Category 1', 'Category 2', 'Category 3', 'Category 4'],
    series: [
      { name: 'Series 1', values: [4.3, 2.5, 3.5, 4.5] },
      { name: 'Series 2', values: [2.4, 4.4, 1.8, 2.8] },
      { name: 'Series 3', values: [2, 2, 3, 5] },
    ],
    alt: 'Chart',
    ...overrides,
  };
}

/** The `a:defRPr/@sz` typography of poi-chartex-modern.docx chart1 (14 pt title, 9 pt labels). */
const OFFICE_TEXT = {
  titleStyle: { fontSizePt: 14 },
  valueAxisLabelStyle: { fontSizePt: 9 },
  categoryAxisLabelStyle: { fontSizePt: 9 },
  legendLabelStyle: { fontSizePt: 9 },
} as const;

function attr(tag: string, name: string): number {
  const m = new RegExp(`${name}="(-?[\\d.]+)"`).exec(tag);
  return m === null ? Number.NaN : Number(m[1]);
}

function tags(svg: string, re: RegExp): string[] {
  return svg.match(re) ?? [];
}

describe('chart parity r6 — point-space layout (ECMA-376 §20.4.2.7 wp:extent, §21.2.2.216 txPr)', () => {
  it('keeps the pickSize viewBox but lays the body out in points inside scale(k)', () => {
    const svg = renderChartToSvg(column({ widthPt: 432, heightPt: 252, ...OFFICE_TEXT, title: 'T' }));
    expect(svg).toContain('viewBox="0 0 540 315"');
    expect(svg).toContain('<g class="odv-chart-content" transform="scale(1.25)">');
  });

  it('640 x 426.67 pt picture-bg frame maps 1 pt to viewBox/extent units (no 1.29x font distortion)', () => {
    const svg = renderChartToSvg(column({ widthPt: 640, heightPt: 426.67, title: 'T', titleStyle: { fontSizePt: 18.62 } }));
    expect(svg).toContain('viewBox="0 0 660 440"');
    const k = Number(/transform="scale\(([\d.]+)\)"/.exec(svg)?.[1]);
    expect(k).toBeCloseTo(660 / 640, 4);
    // Authored sizes are emitted as true points: 18.62 pt title → 18.62 * k viewBox units on screen.
    expect(svg).toContain('font-size="18.62"');
  });

  it('charts without an exact extent keep the legacy pixel space (no scale group, raw font-size)', () => {
    const svg = renderChartToSvg(column({ title: 'T', titleStyle: { fontSizePt: 18.62 } }));
    expect(svg).toContain('viewBox="0 0 520 300"');
    expect(svg).not.toContain('odv-chart-content');
    expect(svg).toContain('font-size="18.62"');
  });

  it('draws gridlines at their authored point width (a:ln/@w §20.1.2.2.24) regardless of chart size', () => {
    const svg = renderChartToSvg(column({ widthPt: 432, heightPt: 252, valueGridWidthPt: 0.75 }));
    const grid = tags(svg, /<line [^>]*stroke-width="0\.75"[^>]*\/>/g);
    expect(grid.length).toBeGreaterThanOrEqual(5);
    const framed = renderChartToSvg(
      column({ widthPt: 640, heightPt: 426.67, borderColor: '#2f5597', borderWidthPt: 2.25 }),
    );
    // Border is drawn in viewBox space: 2.25 pt * k.
    const border = /class="odv-chart-border"[^>]*stroke-width="([\d.]+)"/.exec(framed);
    expect(Number(border?.[1])).toBeCloseTo(2.25 * (660 / 640), 1);
  });

  it('plot area starts one title band below the top: inset 2% + 3.1 em (title 14 pt, 252 pt tall)', () => {
    const svg = renderChartToSvg(column({ widthPt: 432, heightPt: 252, title: 'my chart', ...OFFICE_TEXT }));
    const grid = tags(svg, /<line [^>]*stroke-width="[\d.]+"[^>]*\/>/g).map((t) => attr(t, 'y1'));
    expect(Math.min(...grid)).toBeCloseTo(0.02 * 252 + 3.1 * 14, 1);
    // Title baseline sits at inset + 1.57 em.
    const title = /<text x="[\d.]+" y="([\d.]+)"[^>]*font-size="14"[^>]*>my chart/.exec(svg);
    expect(Number(title?.[1])).toBeCloseTo(0.02 * 252 + 1.57 * 14, 1);
  });

  it('a bottom legend hugs the chart-space bottom edge: last row centre = H - 4.5 pt - em/2', () => {
    const svg = renderChartToSvg(column({ widthPt: 432, heightPt: 252, ...OFFICE_TEXT, legendPosition: 'bottom' }));
    const keys = tags(svg, /<rect [^>]*rx="[\d.]+"[^>]*\/>/g);
    expect(keys).toHaveLength(3);
    const cy = attr(keys[0] as string, 'y') + attr(keys[0] as string, 'height') / 2;
    expect(cy).toBeCloseTo(252 - 4.5 - 9 * 0.5, 0);
    // Legend sits below the category labels and every key is inside the 432 pt chart.
    for (const k of keys) {
      expect(attr(k, 'x') + attr(k, 'width')).toBeLessThan(432);
    }
    const plotBottom = Math.max(...tags(svg, /<line [^>]*\/>/g).map((t) => attr(t, 'y1')));
    expect(cy).toBeGreaterThan(plotBottom + 9 * 1.6);
  });

  it('left and right legends are sized from the label font and stay inside the chart', () => {
    for (const pos of ['left', 'right'] as const) {
      const svg = renderChartToSvg(column({ widthPt: 432, heightPt: 252, legendPosition: pos }));
      const keys = tags(svg, /<rect [^>]*rx="[\d.]+"[^>]*\/>/g);
      expect(keys).toHaveLength(3);
      for (const k of keys) {
        expect(attr(k, 'x')).toBeGreaterThanOrEqual(0);
        // key + gap + 'Series 1' (8 chars) at 10 pt
        expect(attr(k, 'x') + 0.95 * 10 + 0.46 * 8 * 10).toBeLessThan(432);
      }
    }
  });

  it('un-styled labels default to 10 pt in point space (Office default) and the legacy size otherwise', () => {
    const pts = renderChartToSvg(column({ widthPt: 432, heightPt: 252 }));
    expect(pts).toContain('font-size="10"');
    const legacy = renderChartToSvg(column({}));
    expect(legacy).toContain('font-size="10.5"');
  });

  it('keeps ECMA-376 §21.2.2.131 overlap and §21.2.2.75 gapWidth bar geometry spec-correct', () => {
    const svg = renderChartToSvg(column({ widthPt: 640, heightPt: 426.67, gapWidth: 219, overlap: -27 }));
    const bars = tags(svg, /<rect [^>]*fill="#2563eb"[^>]*><title>/g);
    const second = tags(svg, /<rect [^>]*fill="#d97706"[^>]*><title>/g);
    expect(bars.length).toBe(4);
    const w = attr(bars[0] as string, 'width') + 1 / (660 / 640);
    const pitch = attr(second[0] as string, 'x') - attr(bars[0] as string, 'x');
    // pitch = barWidth * (1 - overlap) = 1.27 bar widths for overlap -27 %.
    expect(pitch / w).toBeCloseTo(1.27, 1);
  });
});

describe('chart parity r6 — automatic value-axis baseline', () => {
  it('line charts anchor an all-positive axis at zero unless the data spans < 1/6 of its max', () => {
    const wide = renderChartToSvg(
      column({ chartKind: 'line', widthPt: 432, heightPt: 252, series: [{ name: 'A', values: [1.8, 4.4, 2.5, 5] }] }),
    );
    expect(wide).toMatch(/>0<\/text>/);
    const tight = renderChartToSvg(
      column({ chartKind: 'line', widthPt: 432, heightPt: 252, series: [{ name: 'A', values: [100, 101, 102, 103] }] }),
    );
    expect(tight).not.toMatch(/>0<\/text>/);
  });

  it('explicit c:scaling/c:min is never overridden', () => {
    const svg = renderChartToSvg(
      column({ chartKind: 'line', axisMin: 1, series: [{ name: 'A', values: [1.8, 4.4, 2.5, 5] }] }),
    );
    expect(svg).not.toMatch(/>0<\/text>/);
  });
});

describe('chart parity r6 — pie legend threshold uses the on-screen width', () => {
  it('a 432 pt (540 viewBox) pie still gets the side legend', () => {
    const svg = renderChartToSvg(column({ chartKind: 'pie', widthPt: 432, heightPt: 252 }));
    expect(svg).toContain('odv-chart-legend');
    const keys = tags(svg, /<rect [^>]*width="10"[^>]*rx="2"[^>]*\/>/g);
    expect(keys.length).toBeGreaterThan(0);
    // side legend: keys share one x column
    expect(new Set(keys.map((k) => attr(k, 'x'))).size).toBe(1);
  });
});

describe('chart parity r6 — real documents', () => {
  it('poi-chart-picture-bg.pptx slide chart renders in point space with the picture fill and 2.25 pt border', async () => {
    const bytes = new Uint8Array(readFileSync(resolve(TEST_DOCS, 'poi-chart-picture-bg.pptx')));
    const doc = (await parseDocument(bytes, { fileName: 'poi-chart-picture-bg.pptx' })) as PresentationIR;
    const { html } = renderDocumentToHtml(doc, { assetUrls: new Map() });
    expect(html).toContain('odv-chart-content');
    expect(html).toContain('font-size="18.62"');
    expect(html).toContain('font-size="11.97"');
    expect(html).not.toMatch(/NaN|Infinity/);
  });

  it('poi-chartex-modern.docx bar and line charts use authored 14 pt titles and 9 pt labels', async () => {
    const bytes = new Uint8Array(readFileSync(resolve(TEST_DOCS, 'poi-chartex-modern.docx')));
    const doc = (await parseDocument(bytes, { fileName: 'poi-chartex-modern.docx' })) as FlowDocumentIR;
    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('my chart looks nice');
    expect(html).toContain('font-size="14"');
    expect(html).toContain('font-size="9"');
    expect(html).toContain('This is a line chart I just made');
    expect(html).not.toMatch(/NaN|Infinity/);
  });
});
