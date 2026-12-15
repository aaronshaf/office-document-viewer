import { describe, expect, it } from 'vitest';
import type { ChartNode } from '@office-document-viewer/core';
import { renderChartToSvg } from '../src/chart.js';

function columnChart(overrides: Partial<ChartNode> = {}): ChartNode {
  return {
    kind: 'chart',
    chartKind: 'column',
    categories: ['A', 'B', 'C', 'D'],
    series: [
      { name: 'S1', values: [4.3, 2.5, 3.5, 4.5] },
      { name: 'S2', values: [2.4, 4.4, 1.8, 2.8] },
      { name: 'S3', values: [2, 2, 3, 5] },
    ],
    alt: 'Chart',
    ...overrides,
  };
}

describe('round 5 chart renderer (gap/overlap, txPr, axis headroom)', () => {
  it('emits title and axis label fills/sizes from ChartTextStyle', () => {
    const svg = renderChartToSvg(
      columnChart({
        title: 'Chart Title',
        titleStyle: { fontSizePt: 18.62, color: '#595959' },
        valueAxisLabelStyle: { fontSizePt: 11.97, color: '#595959' },
        categoryAxisLabelStyle: { fontSizePt: 11.97, color: '#595959' },
        legendPosition: 'bottom',
      }),
    );
    expect(svg).toContain('font-size="18.62"');
    expect(svg).toContain('fill="#595959"');
    expect(svg).toContain('font-size="11.97"');
  });

  it('adds value-axis headroom when data max sits on the top major tick', () => {
    const tight = renderChartToSvg(
      columnChart({
        series: [{ name: 'S', values: [1, 2, 3, 5] }],
        axisMax: undefined,
        axisMin: undefined,
      }),
    );
    expect(tight).toContain('>6<');
    expect(tight).not.toMatch(/>\s*5\s*<\/text>[\s\S]*y="[\d.]+"[^>]*>5</);
  });

  it('stretches chart-area blipFill (ECMA-376 §20.1.8.56) and draws sharp column corners', () => {
    const svg = renderChartToSvg(
      columnChart({
        backgroundImageAssetId: 'bg:test',
        gapWidth: 219,
        overlap: -27,
      }),
      { resolveAssetUrl: (id) => (id === 'bg:test' ? 'data:image/jpeg;base64,x' : undefined) },
    );
    expect(svg).toContain('preserveAspectRatio="none"');
    expect(svg).not.toContain('preserveAspectRatio="xMidYMid slice"');
    const bar = svg.match(/<rect[^>]+fill="#2563eb"[^>]*>/)?.[0] ?? '';
    expect(bar).not.toContain('rx="');
  });

  it('honors gapWidth and overlap in clustered bar geometry (wider gap → narrower bars)', () => {
    const dense = renderChartToSvg(columnChart({ gapWidth: 50, overlap: 0 }));
    const wideGap = renderChartToSvg(columnChart({ gapWidth: 219, overlap: -27 }));
    const wDense = [...dense.matchAll(/width="([\d.]+)"/g)].map((m) => Number(m[1])).filter((w) => w > 1 && w < 40);
    const wWide = [...wideGap.matchAll(/width="([\d.]+)"/g)].map((m) => Number(m[1])).filter((w) => w > 1 && w < 40);
    const avg = (xs: number[]): number => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
    expect(avg(wWide)).toBeLessThan(avg(wDense));
  });
});