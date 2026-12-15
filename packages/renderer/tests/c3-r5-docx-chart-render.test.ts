import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument, type ChartNode, type FlowDocumentIR } from '@office-document-viewer/core';
import { renderChartToSvg, renderDocumentToHtml } from '../src/index.js';
import { getBaseStylesheet } from '../src/css.js';

const TEST_DOCS = resolve(
  import.meta.dirname,
  '../../../apps/viewer/public/test-documents',
);

function columnChart(overrides: Partial<ChartNode> = {}): ChartNode {
  return {
    kind: 'chart',
    chartKind: 'column',
    categories: ['A', 'B'],
    series: [{ name: 'S', values: [1, 2] }],
    alt: 'Chart',
    widthPt: 432,
    heightPt: 252,
    borderColor: '#d9d9d9',
    backgroundColor: '#ffffff',
    borderWidthPt: 0.75,
    ...overrides,
  };
}

describe('C3 R5 DOCX chart layout (ECMA-376 §20.4.2.7 wp:extent)', () => {
  it('emits wp:extent box on the chart shell and scales the SVG to fill it', () => {
    const html = renderChartToSvg(columnChart());
    expect(html).toContain('data-wp-extent="true"');
    expect(html).toContain('data-ooxml-frame="true"');
    expect(html).toContain('style="width:432pt;height:252pt"');
    expect(html).toContain('viewBox="0 0 540 315"');
    expect(html).toContain('width="100%" height="100%"');
  });

  it('paginated CSS does not shrink extent-sized charts or OOXML-framed SVG chrome', () => {
    const css = getBaseStylesheet('light');
    expect(css).toContain('.odv-mode-paginated .odv-chart[data-wp-extent]');
    expect(css).toMatch(/\.odv-mode-paginated \.odv-chart\[data-wp-extent\][\s\S]*max-width: none/);
    expect(css).toContain(".odv-chart[data-ooxml-frame='true'] .odv-chart-svg");
    expect(css).toMatch(/border-radius: 0/);
  });

  it('radar charts apply c:txPr category and value tick styling', () => {
    const svg = renderChartToSvg(
      columnChart({
        chartKind: 'radar',
        categoryAxisLabelStyle: { fontSizePt: 9, color: '#595959' },
        valueAxisLabelStyle: { fontSizePt: 9, color: '#595959' },
        legendPosition: 'top',
      }),
    );
    expect(svg).toContain('font-size="9"');
    expect(svg).toContain('fill="#595959"');
    expect(svg).toContain('odv-chart-radar');
  });

  it('poi-chartex-modern.docx charts keep extent metadata through HTML render', () => {
    const path = resolve(TEST_DOCS, 'poi-chartex-modern.docx');
    const bytes = new Uint8Array(readFileSync(path));
    const doc = parseDocument(bytes) as FlowDocumentIR;
    const { html } = renderDocumentToHtml(doc);
    expect(html).toContain('data-wp-extent="true"');
    expect(html).toContain('width:432pt;height:252pt');
    expect(html).toContain('This is a radar chart');
    expect(html).not.toMatch(/NaN|Infinity/);
  });
});