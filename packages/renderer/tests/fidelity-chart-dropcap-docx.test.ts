import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseDocument,
  type FlowDocumentIR,
  type PresentationIR,
} from '@office-document-viewer/core';
import {
  exportSelfContainedHtml,
  getBaseStylesheet,
  renderChartToSvg,
  renderDocumentToHtml,
} from '../src/index.js';
import { createHeuristicMeasureAdapter, paginateDocument } from '@office-document-viewer/paginator';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');

describe('ECMA-376 visual parity fixes (cols, drop-cap grouping, chart chrome, DOCX defaults)', () => {
  it('ieee-transactions-two-column.docx honors w:col/@w:space when w:equalWidth="0" and groups drop cap with host paragraph', async () => {
    const bytes = new Uint8Array(readFileSync(resolve(TEST_DOCS, 'ieee-transactions-two-column.docx')));
    const doc = (await parseDocument(bytes, {
      fileName: 'ieee-transactions-two-column.docx',
    })) as FlowDocumentIR;

    expect(doc.sections[1]?.pageSetup.columns).toBe(2);
    // ECMA-376 §17.6.4: w:equalWidth="0" reads inter-column gutter from w:col/@w:space (288 twips = 14.4pt),
    // not parent w:cols/@w:space (720 twips = 36pt).
    expect(doc.sections[1]?.pageSetup.columnGapPt).toBeCloseTo(14.4, 2);

    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    expect(html).toContain('<div class="odv-drop-cap-group">');
    expect(html).toMatch(/<div class="odv-drop-cap-group"><p class="odv-paragraph odv-drop-cap-frame/);

    const css = getBaseStylesheet('light');
    expect(css).toContain('.odv-drop-cap-group');
    expect(css).toContain(".odv-root[data-format='docx'] .odv-page");
    expect(css).toContain('line-height: 1.15;');

    const exported = exportSelfContainedHtml(doc, { theme: 'light' });
    expect(exported).toContain('data-format="docx"');

    // ECMA-376 §17.6.11 w:pgMar: simple 2-line header fits inside top margin band (50.4pt - 21.6pt).
    const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
    const { html: pagedHtml } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
    expect(pagedHtml).toContain('data-hdr-band="true"');
    expect(pagedHtml).toContain('--odv-hdr-top: 21.6pt');
  });

  it('poi-chart-picture-bg.pptx parses c:chartSpace/c:spPr picture fill and border stroke', async () => {
    const bytes = new Uint8Array(readFileSync(resolve(TEST_DOCS, 'poi-chart-picture-bg.pptx')));
    const doc = (await parseDocument(bytes, {
      fileName: 'poi-chart-picture-bg.pptx',
    })) as PresentationIR;

    const slide = doc.slides[0];
    expect(slide).toBeDefined();
    const chartEl = slide?.elements.find((e) => e.content.type === 'chart');
    expect(chartEl?.content.type).toBe('chart');
    if (chartEl?.content.type !== 'chart') {
      return;
    }
    const chart = chartEl.content.chart;
    expect(chart.title).toBe('Chart Title');
    expect(chart.backgroundImageAssetId).toBeDefined();
    expect(doc.assets[chart.backgroundImageAssetId!]).toBeDefined();
    expect(chart.borderColor).toBeDefined();
    expect(chart.borderWidthPt).toBeGreaterThan(1);

    const svg = renderChartToSvg(chart, {
      resolveAssetUrl: (id) => (id === chart.backgroundImageAssetId ? 'data:image/jpeg;base64,AA==' : undefined),
    });
    expect(svg).toContain('<image class="odv-chart-bg-image"');
    expect(svg).toContain('href="data:image/jpeg;base64,AA=="');
    expect(svg).toContain('<rect class="odv-chart-border"');
    expect(svg).toContain('Chart Title');
  });

  it('PDF hairline 0 w strokes clamp to 0.5pt in SVG per ISO 32000-1 §8.4.3.2', () => {
    const { html } = renderDocumentToHtml(
      {
        kind: 'pdf',
        format: 'pdf',
        pdfVersion: '1.7',
        metadata: {},
        fonts: [],
        detectedScripts: [],
        assets: {},
        diagnostics: [],
        pages: [
          {
            pageNumber: 1,
            widthPt: 200,
            heightPt: 200,
            rotation: 0,
            textSpans: [],
            paths: [{ d: 'M0 10 L100 10', stroke: '#000000', strokeWidthPt: 0 }],
            images: [],
            annotations: [],
            blocks: [],
          },
        ],
      },
      { mode: 'page-sheet' },
    );
    expect(html).toContain('stroke-width="0.5"');
    expect(html).not.toContain('stroke-width="0"');
  });

  it('renderChartToSvg renders solid background fill when backgroundColor is set without an image', () => {
    const svg = renderChartToSvg({
      kind: 'chart',
      chartKind: 'column',
      title: 'Revenue',
      categories: ['Q1', 'Q2'],
      series: [{ name: 'Sales', values: [10, 20] }],
      backgroundColor: '#f8fafc',
      borderColor: '#334155',
      borderWidthPt: 1.5,
      alt: 'Revenue',
    });
    expect(svg).toContain('<rect class="odv-chart-bg"');
    expect(svg).toContain('fill="#f8fafc"');
    expect(svg).toContain('<rect class="odv-chart-border"');
    expect(svg).toContain('stroke="#334155"');
  });
});
