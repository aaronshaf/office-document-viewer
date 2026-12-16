import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { isChartExXml, parseChartExPart, CHARTEX_PATH_SEPARATOR } from '../src/formats/docx/chartEx.js';
import { parseChartPart } from '../src/formats/docx/chart.js';
import { parseDocument, type ChartNode, type FlowDocumentIR } from '../src/index.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');
const CX = 'http://schemas.microsoft.com/office/drawing/2014/chartex';
const THEME = {
  colors: { accent1: '5B9BD5', accent2: 'ED7D31', accent3: 'A5A5A5', accent4: 'FFC000', accent5: '4472C4', accent6: '70AD47' },
  majorFont: {},
  minorFont: {},
};
const META = { partPath: 'word/charts/chart1.xml', widthPt: 432, heightPt: 252 };

function strDim(labels: readonly string[]): string {
  return `<cx:strDim type="cat"><cx:lvl ptCount="${labels.length}">${labels.map((l, i) => `<cx:pt idx="${i}">${l}</cx:pt>`).join('')}</cx:lvl></cx:strDim>`;
}

function numDim(values: readonly (number | undefined)[], type = 'val'): string {
  const pts = values.map((v, i) => (v === undefined ? '' : `<cx:pt idx="${i}">${v}</cx:pt>`)).join('');
  return `<cx:numDim type="${type}"><cx:lvl ptCount="${values.length}" formatCode="General">${pts}</cx:lvl></cx:numDim>`;
}

function chartEx(layoutId: string, data: string, seriesExtra = '', chartExtra = '', title = 'T'): string {
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cx:chartSpace xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:cx="${CX}">` +
    `<cx:chartData><cx:data id="0">${data}</cx:data></cx:chartData>` +
    `<cx:chart><cx:title pos="t" align="ctr" overlay="0"><cx:tx><cx:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1400"/><a:t>${title}</a:t></a:r></a:p></cx:rich></cx:tx></cx:title>` +
    `<cx:plotArea><cx:plotAreaRegion><cx:series layoutId="${layoutId}"><cx:tx><cx:txData><cx:f>Sheet1!$B$1</cx:f><cx:v>Series1</cx:v></cx:txData></cx:tx>${seriesExtra}<cx:dataId val="0"/></cx:series></cx:plotAreaRegion></cx:plotArea>${chartExtra}</cx:chart></cx:chartSpace>`
  );
}

describe('ChartEx (cx:chartSpace) detection', () => {
  it('recognises the chartex root by its resolved namespace, not by a stray xmlns:cx declaration', () => {
    expect(isChartExXml(chartEx('funnel', strDim(['a']) + numDim([1])))).toBe(true);
    const defaultNs = `<chartSpace xmlns="${CX}"></chartSpace>`;
    expect(isChartExXml(defaultNs)).toBe(true);
    const classic = `<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:cx="${CX}"><c:chart/></c:chartSpace>`;
    expect(isChartExXml(classic)).toBe(false);
    expect(isChartExXml('<not-xml')).toBe(false);
  });

  it('parseChartPart delegates cx:chartSpace parts so PPTX and DOCX share one entry point', () => {
    const node = parseChartPart(chartEx('funnel', strDim(['a', 'b']) + numDim([5, 3])), undefined, META);
    expect(node?.chartKind).toBe('funnel');
  });

  it('returns undefined for layouts without a ChartKind (histogram / pareto / map) and for malformed XML', () => {
    expect(parseChartExPart(chartEx('clusteredColumn', strDim(['a']) + numDim([1])), undefined, META)).toBeUndefined();
    expect(parseChartExPart('<cx:chartSpace xmlns:cx="x"', undefined, META)).toBeUndefined();
  });
});

describe('ChartEx layouts → ChartNode IR', () => {
  it('boxWhisker keeps every observation with its category and one series per cx:series', () => {
    const data = strDim(['A', 'A', 'A', 'B', 'B']) + numDim([1, 2, 3, 10, 20]);
    const node = parseChartExPart(chartEx('boxWhisker', data), THEME, META) as ChartNode;
    expect(node.chartKind).toBe('boxWhisker');
    expect(node.title).toBe('T');
    expect(node.titleStyle?.fontSizePt).toBe(14);
    expect(node.categories).toEqual(['A', 'B']);
    expect(node.series).toHaveLength(1);
    expect(node.series[0]?.values).toEqual([1, 2, 3, 10, 20]);
    expect(node.series[0]?.observationCategories).toEqual(['A', 'A', 'A', 'B', 'B']);
    expect(node.series[0]?.color).toBe('#5b9bd5');
    expect(node.widthPt).toBe(432);
    expect(node.legendPosition).toBe('none');
  });

  it('waterfall marks cx:subtotals and colours increase / decrease / total from the theme accents', () => {
    const data = strDim(['Start', 'Up', 'Down', 'End']) + numDim([100, 30, -20, 110]);
    const extra = '<cx:layoutPr><cx:subtotals><cx:idx val="0"/><cx:idx val="3"/></cx:subtotals></cx:layoutPr>';
    const node = parseChartExPart(chartEx('waterfall', data, extra, '<cx:legend pos="b"/>'), THEME, META) as ChartNode;
    expect(node.chartKind).toBe('waterfall');
    const s = node.series[0];
    expect(s?.pointLabels?.[0]).toBe('subtotal');
    expect(s?.pointLabels?.[3]).toBe('subtotal');
    expect(s?.pointLabels?.[1]).toBeUndefined();
    expect(s?.pointColors).toEqual(['#a5a5a5', '#5b9bd5', '#ed7d31', '#a5a5a5']);
    expect(node.legendPosition).toBe('bottom');
  });

  it('funnel reads stage sizes and ignores blank cells as zero with blankIndices', () => {
    const data = strDim(['Visit', 'Cart', 'Buy']) + numDim([100, undefined, 10]);
    const node = parseChartExPart(chartEx('funnel', data), THEME, META) as ChartNode;
    expect(node.categories).toEqual(['Visit', 'Cart', 'Buy']);
    expect(node.series[0]?.values).toEqual([100, 0, 10]);
    expect(node.series[0]?.blankIndices).toEqual([1]);
  });

  it('treemap / sunburst build root→leaf paths from the innermost-first multi-level strDim', () => {
    const lvls =
      '<cx:strDim type="cat">' +
      '<cx:lvl ptCount="3"><cx:pt idx="0">Leaf 1</cx:pt><cx:pt idx="1"></cx:pt><cx:pt idx="2">Leaf 3</cx:pt></cx:lvl>' +
      '<cx:lvl ptCount="3"><cx:pt idx="0">Stem 1</cx:pt><cx:pt idx="1">Leaf 2</cx:pt><cx:pt idx="2">Stem 2</cx:pt></cx:lvl>' +
      '<cx:lvl ptCount="3"><cx:pt idx="0">Branch 1</cx:pt><cx:pt idx="1">Branch 1</cx:pt><cx:pt idx="2">Branch 2</cx:pt></cx:lvl>' +
      '</cx:strDim>';
    for (const layout of ['treemap', 'sunburst'] as const) {
      const node = parseChartExPart(chartEx(layout, lvls + numDim([5, 7, 9], 'size')), THEME, META) as ChartNode;
      expect(node.chartKind).toBe(layout);
      expect(node.categories).toEqual(['Leaf 1', 'Leaf 2', 'Leaf 3']);
      const sep = CHARTEX_PATH_SEPARATOR;
      expect(node.series[0]?.observationCategories).toEqual([
        `Branch 1${sep}Stem 1${sep}Leaf 1`,
        `Branch 1${sep}Leaf 2`,
        `Branch 2${sep}Stem 2${sep}Leaf 3`,
      ]);
      expect(node.series[0]?.values).toEqual([5, 7, 9]);
    }
  });

  it('is robust to hostile indices and missing data blocks (no throw, bounded output)', () => {
    const hostile = chartEx('funnel', '<cx:strDim type="cat"><cx:lvl ptCount="1"><cx:pt idx="999999999">x</cx:pt></cx:lvl></cx:strDim><cx:numDim type="val"><cx:lvl ptCount="1"><cx:pt idx="999999999">1</cx:pt></cx:lvl></cx:numDim>');
    const node = parseChartExPart(hostile, undefined, META);
    expect(node?.series[0]?.values.length ?? 0).toBeLessThan(10_001);
    const noData = parseChartExPart(chartEx('boxWhisker', ''), undefined, META);
    expect(noData?.series[0]?.values).toEqual([]);
  });
});

describe('ChartEx fixtures: poi-chartex-modern.docx', () => {
  async function load(): Promise<FlowDocumentIR> {
    const bytes = new Uint8Array(readFileSync(resolve(TEST_DOCS, 'poi-chartex-modern.docx')));
    return (await parseDocument(bytes, { fileName: 'poi-chartex-modern.docx' })) as FlowDocumentIR;
  }
  function charts(doc: FlowDocumentIR): ChartNode[] {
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

  it('line and radar series carry c:marker/c:symbol="none"; the stock close series keeps its dot', async () => {
    const all = charts(await load());
    const line = all.find((c) => c.title === 'This is a line chart I just made');
    expect(line?.chartKind).toBe('line');
    expect(line?.series.map((s) => s.markerSymbol)).toEqual(['none', 'none', 'none']);
    const radar = all.find((c) => c.chartKind === 'radar');
    expect(radar?.series.every((s) => s.markerSymbol === 'none')).toBe(true);
    const stock = all.find((c) => c.title === 'This is a stock chart');
    expect(stock?.series.map((s) => s.markerSymbol)).toEqual(['dot']);
    // Bar charts never carry a marker symbol.
    expect(all.find((c) => c.chartKind === 'column')?.series.every((s) => s.markerSymbol === undefined)).toBe(true);
  });

  it('keeps the mc:Fallback pictures for the cx-required choices (LibreOffice renders the fallback image)', async () => {
    const doc = await load();
    const images = JSON.stringify(doc.sections).match(/"kind":"image"/g) ?? [];
    expect(images.length).toBe(2);
    expect(charts(doc).some((c) => c.chartKind === 'boxWhisker' || c.chartKind === 'sunburst')).toBe(false);
  });
});

describe('ChartEx wired through drawing.ts without a fallback picture', () => {
  const NSDECL =
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:cx="' + CX + '"';

  function docx(drawingRef: string, chartXml: string): Uint8Array {
    const document =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NSDECL}><w:body><w:p><w:r><w:drawing><wp:inline><wp:extent cx="4572000" cy="2743200"/><wp:docPr id="1" name="Funnel 1"/><a:graphic><a:graphicData uri="${CX}">${drawingRef}</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>` +
      `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
    return zipSync({
      '[Content_Types].xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      ),
      '_rels/.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      ),
      'word/document.xml': strToU8(document),
      'word/_rels/document.xml.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId5" Type="http://schemas.microsoft.com/office/2014/relationships/chartEx" Target="charts/chart1.xml"/></Relationships>',
      ),
      'word/charts/chart1.xml': strToU8(chartXml),
    });
  }

  const FUNNEL = chartEx('funnel', strDim(['Visit', 'Cart', 'Buy']) + numDim([100, 40, 10]), '', '', 'Funnel title');

  it('a cx:chart r:id reference (the real Word spelling) resolves to a native funnel ChartNode with the wp:extent size', async () => {
    const bytes = docx('<cx:chart r:id="rId5"/>', FUNNEL);
    const doc = (await parseDocument(bytes, { fileName: 'funnel.docx' })) as FlowDocumentIR;
    const chart = JSON.parse(JSON.stringify(doc.sections)) as unknown;
    const found: ChartNode[] = [];
    const visit = (v: unknown): void => {
      if (v === null || typeof v !== 'object') return;
      const rec = v as Record<string, unknown>;
      if (rec['kind'] === 'chart') found.push(rec as unknown as ChartNode);
      Object.values(rec).forEach(visit);
    };
    visit(chart);
    expect(found).toHaveLength(1);
    expect(found[0]?.chartKind).toBe('funnel');
    expect(found[0]?.title).toBe('Funnel title');
    expect(found[0]?.widthPt).toBeCloseTo(360, 1);
    expect(found[0]?.heightPt).toBeCloseTo(216, 1);
    expect(found[0]?.alt).toBe('Funnel 1');
  });

  it('a c:chart r:id reference (the spelling used by poi-chartex-modern.docx) reaches the same part', async () => {
    const ref = '<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rId5"/>';
    const bytes = docx(ref, FUNNEL);
    const doc = (await parseDocument(bytes, { fileName: 'funnel2.docx' })) as FlowDocumentIR;
    expect(JSON.stringify(doc.sections)).toContain('"chartKind":"funnel"');
  });
});
