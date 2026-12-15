import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument, type ChartNode, type FlowDocumentIR, type PresentationIR } from '../src/index.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');

function chartsOfFlow(doc: FlowDocumentIR): ChartNode[] {
  const out: ChartNode[] = [];
  const visit = (value: unknown): void => {
    if (value === null || typeof value !== 'object') return;
    const rec = value as Record<string, unknown>;
    if (rec['kind'] === 'chart') out.push(rec as unknown as ChartNode);
    for (const v of Object.values(rec)) visit(v);
  };
  visit(doc);
  return out;
}

/**
 * Round 6 chart parity — IR contracts the renderer's point-space layout relies on: every extent-sized chart must carry
 * exact `widthPt`/`heightPt` (ECMA-376 §20.4.2.7 `wp:extent`, `p:xfrm`) plus the authored `c:txPr` point sizes
 * (§21.2.2.216 `a:defRPr/@sz`) and stroke widths (§20.1.2.2.24 `a:ln/@w`).
 */
describe('chart parity r6 — extent and typography contracts', () => {
  it('poi-chart-picture-bg.pptx chart keeps exact frame extent, authored point sizes, gap/overlap and border', async () => {
    const bytes = new Uint8Array(readFileSync(resolve(TEST_DOCS, 'poi-chart-picture-bg.pptx')));
    const doc = (await parseDocument(bytes, { fileName: 'poi-chart-picture-bg.pptx' })) as PresentationIR;
    const el = doc.slides[0]?.elements.find((e) => e.content.type === 'chart');
    expect(el?.content.type).toBe('chart');
    if (el?.content.type !== 'chart') return;
    const chart = el.content.chart;
    expect(chart.chartKind).toBe('column');
    // Exact point extent (640 x 426.67 pt) so the renderer can map DrawingML points 1:1.
    expect(chart.widthPt).toBeCloseTo(640, 0);
    expect(chart.heightPt).toBeCloseTo(426.67, 0);
    expect(chart.titleStyle?.fontSizePt).toBeCloseTo(18.62, 2);
    expect(chart.valueAxisLabelStyle?.fontSizePt).toBeCloseTo(11.97, 2);
    expect(chart.categoryAxisLabelStyle?.fontSizePt).toBeCloseTo(11.97, 2);
    expect(chart.legendLabelStyle?.fontSizePt).toBeCloseTo(11.97, 2);
    // §21.2.2.75 gapWidth / §21.2.2.131 overlap stay spec values (negative overlap = gap between bars of a cluster).
    expect(chart.gapWidth).toBe(219);
    expect(chart.overlap).toBe(-27);
    expect(chart.borderWidthPt).toBeCloseTo(2.25, 2);
    expect(chart.backgroundImageAssetId).toBeDefined();
    expect(chart.legendPosition).toBe('bottom');
  });

  it('poi-chartex-modern.docx charts all carry the 432 x 252 pt wp:extent and authored 14/9 pt text sizes', async () => {
    const bytes = new Uint8Array(readFileSync(resolve(TEST_DOCS, 'poi-chartex-modern.docx')));
    const doc = (await parseDocument(bytes, { fileName: 'poi-chartex-modern.docx' })) as FlowDocumentIR;
    const charts = chartsOfFlow(doc);
    expect(charts.length).toBeGreaterThanOrEqual(4);
    for (const c of charts) {
      expect(c.widthPt).toBeCloseTo(432, 1);
      expect(c.heightPt).toBeCloseTo(252, 1);
    }
    const bar = charts.find((c) => c.title === 'my chart looks nice');
    expect(bar?.chartKind).toBe('column');
    expect(bar?.titleStyle?.fontSizePt).toBe(14);
    expect(bar?.valueAxisLabelStyle?.fontSizePt).toBe(9);
    expect(bar?.categoryAxisLabelStyle?.fontSizePt).toBe(9);
    expect(bar?.legendLabelStyle?.fontSizePt).toBe(9);
    expect(bar?.gapWidth).toBe(219);
    expect(bar?.overlap).toBe(-27);
    const line = charts.find((c) => c.title === 'This is a line chart I just made');
    expect(line?.chartKind).toBe('line');
    expect(line?.series).toHaveLength(3);
  });
});
