import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument, type ChartNode, type FlowDocumentIR } from '../src/index.js';
import { parseChartPart } from '../src/formats/docx/chart.js';
import {
  formatChartCategoryValue,
  formatSerialWithDateCode,
  isDateTimeFormatCode,
  serialToUtcDate,
} from '../src/formats/docx/chartNumberFormat.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';

function chartsOf(doc: FlowDocumentIR): ChartNode[] {
  const out: ChartNode[] = [];
  for (const section of doc.sections) {
    for (const block of section.blocks) {
      if (block.kind !== 'paragraph') continue;
      for (const child of block.children) if (child.kind === 'chart') out.push(child);
    }
  }
  return out;
}

describe('C3 R4 ECMA-376 §21.2.2.71 / §18.8.31 / §18.17.4.1 chart category number formats', () => {
  it('maps 1900-system serials to dates (serial 37261 = 2002-01-05, post-1900-02-28 offset by the Lotus leap-year bug)', () => {
    expect(serialToUtcDate(37261, false)?.toISOString().slice(0, 10)).toBe('2002-01-05');
    expect(serialToUtcDate(1, false)?.toISOString().slice(0, 10)).toBe('1900-01-01');
    expect(serialToUtcDate(59, false)?.toISOString().slice(0, 10)).toBe('1900-02-28');
    expect(serialToUtcDate(61, false)?.toISOString().slice(0, 10)).toBe('1900-03-01');
  });

  it('maps 1904-system serials from 1904-01-01 (c:date1904 = 1)', () => {
    expect(serialToUtcDate(0, true)?.toISOString().slice(0, 10)).toBe('1904-01-01');
    expect(serialToUtcDate(37261 - 1462, true)?.toISOString().slice(0, 10)).toBe('2002-01-05');
  });

  it('rejects out-of-range serials', () => {
    expect(serialToUtcDate(-1, false)).toBeUndefined();
    expect(serialToUtcDate(Number.NaN, false)).toBeUndefined();
    expect(serialToUtcDate(3_000_000, false)).toBeUndefined();
  });

  it('formats common date codes', () => {
    expect(formatSerialWithDateCode(37261, 'm/d/yyyy', false)).toBe('1/5/2002');
    expect(formatSerialWithDateCode(37261, 'mm/dd/yy', false)).toBe('01/05/02');
    expect(formatSerialWithDateCode(37261, 'd-mmm-yy', false)).toBe('5-Jan-02');
    expect(formatSerialWithDateCode(37261, 'mmmm d, yyyy', false)).toBe('January 5, 2002');
    expect(formatSerialWithDateCode(37261, 'yyyy-mm-dd', false)).toBe('2002-01-05');
    expect(formatSerialWithDateCode(37261, 'dddd', false)).toBe('Saturday');
    expect(formatSerialWithDateCode(37261, 'ddd', false)).toBe('Sat');
  });

  it('treats m as minutes after h or before s, as months otherwise (§18.8.31)', () => {
    expect(formatSerialWithDateCode(0.75, 'h:mm AM/PM', false)).toBe('6:00 PM');
    expect(formatSerialWithDateCode(0.5 + 30 / 1440, 'hh:mm', false)).toBe('12:30');
    expect(formatSerialWithDateCode(45 / 86400, 'mm:ss', false)).toBe('00:45');
    expect(formatSerialWithDateCode(37261.5, 'yyyy-mm-dd hh:mm', false)).toBe('2002-01-05 12:00');
  });

  it('honours quoted and escaped literals and ignores colour / locale brackets', () => {
    expect(formatSerialWithDateCode(37261, '"Day" d', false)).toBe('Day 5');
    expect(formatSerialWithDateCode(37261, 'd\\t\\h', false)).toBe('5th');
    expect(formatSerialWithDateCode(37261, '[$-409]d-mmm', false)).toBe('5-Jan');
    expect(formatSerialWithDateCode(37261, '[Red]d', false)).toBe('5');
  });

  it('uses only the first section of a multi-section code', () => {
    expect(formatSerialWithDateCode(37261, 'm/d/yyyy;@', false)).toBe('1/5/2002');
  });

  it('detects date codes and leaves General / numeric codes alone', () => {
    expect(isDateTimeFormatCode('m/d/yyyy')).toBe(true);
    expect(isDateTimeFormatCode('General')).toBe(false);
    expect(isDateTimeFormatCode('0.00')).toBe(false);
    expect(isDateTimeFormatCode('#,##0')).toBe(false);
    expect(isDateTimeFormatCode('"d" 0')).toBe(false);
    expect(formatChartCategoryValue('37261', 'General', false)).toBe('37261');
    expect(formatChartCategoryValue('37261', undefined, false)).toBe('37261');
    expect(formatChartCategoryValue('37261', '0.00', false)).toBe('37261');
    expect(formatChartCategoryValue('Category 1', 'm/d/yyyy', false)).toBe('Category 1');
    expect(formatChartCategoryValue('37261', 'm/d/yyyy', false)).toBe('1/5/2002');
  });
});

const catXml = (formatCode: string, axis: string, date1904 = 0): string => `<?xml version="1.0"?>
<c:chartSpace xmlns:c="${C}" xmlns:a="${A}"><c:date1904 val="${date1904}"/><c:chart><c:plotArea>
<c:lineChart><c:grouping val="standard"/>
<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>S</c:v></c:tx>
<c:cat><c:numRef><c:f>S!$A$2:$A$3</c:f><c:numCache><c:formatCode>${formatCode}</c:formatCode><c:ptCount val="2"/>
<c:pt idx="0"><c:v>37261</c:v></c:pt><c:pt idx="1"><c:v>37262</c:v></c:pt></c:numCache></c:numRef></c:cat>
<c:val><c:numRef><c:f>S!$B$2:$B$3</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="2"/>
<c:pt idx="0"><c:v>1</c:v></c:pt><c:pt idx="1"><c:v>2</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>
<c:axId val="1"/><c:axId val="2"/></c:lineChart>${axis}</c:plotArea></c:chart></c:chartSpace>`;

describe('C3 R4 chart category labels through parseChartPart', () => {
  it('formats numeric categories with the cached c:formatCode', () => {
    const node = parseChartPart(catXml('m/d/yyyy', ''), undefined, { partPath: 'word/charts/chart1.xml' });
    expect(node?.categories).toEqual(['1/5/2002', '1/6/2002']);
  });

  it('prefers a non-source-linked category-axis c:numFmt over the cache code', () => {
    const axis = '<c:catAx><c:axId val="1"/><c:numFmt formatCode="yyyy-mm-dd" sourceLinked="0"/></c:catAx>';
    const node = parseChartPart(catXml('m/d/yyyy', axis), undefined, { partPath: 'word/charts/chart1.xml' });
    expect(node?.categories).toEqual(['2002-01-05', '2002-01-06']);
  });

  it('keeps the cache code when the axis format is source-linked', () => {
    const axis = '<c:catAx><c:axId val="1"/><c:numFmt formatCode="yyyy-mm-dd" sourceLinked="1"/></c:catAx>';
    const node = parseChartPart(catXml('m/d/yyyy', axis), undefined, { partPath: 'word/charts/chart1.xml' });
    expect(node?.categories).toEqual(['1/5/2002', '1/6/2002']);
  });

  it('leaves General-format numeric categories as their cached text', () => {
    const node = parseChartPart(catXml('General', ''), undefined, { partPath: 'word/charts/chart1.xml' });
    expect(node?.categories).toEqual(['37261', '37262']);
  });

  it('applies c:date1904 when converting serials', () => {
    const node = parseChartPart(catXml('yyyy-mm-dd', '', 1), undefined, { partPath: 'word/charts/chart1.xml' });
    expect(node?.categories).toEqual(['2006-01-06', '2006-01-07']);
  });
});

const stockXml = `<?xml version="1.0"?>
<c:chartSpace xmlns:c="${C}" xmlns:a="${A}"><c:date1904 val="0"/><c:chart><c:plotArea>
<c:stockChart>
${['High', 'Low', 'Close']
  .map(
    (name, i) => `<c:ser><c:idx val="${i}"/><c:order val="${i}"/><c:tx><c:v>${name}</c:v></c:tx>
<c:spPr><a:ln w="19050"><a:noFill/></a:ln></c:spPr>
<c:marker><c:symbol val="${name === 'Close' ? 'dot' : 'none'}"/></c:marker>
<c:cat><c:numRef><c:f>S!$A$2:$A$3</c:f><c:numCache><c:formatCode>m/d/yyyy</c:formatCode><c:ptCount val="2"/>
<c:pt idx="0"><c:v>37261</c:v></c:pt><c:pt idx="1"><c:v>37262</c:v></c:pt></c:numCache></c:numRef></c:cat>
<c:val><c:numRef><c:f>S!$B$2:$B$3</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="2"/>
<c:pt idx="0"><c:v>${10 * (i + 1)}</c:v></c:pt><c:pt idx="1"><c:v>${10 * (i + 1) + 5}</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>`,
  )
  .join('\n')}
<c:hiLowLines/><c:axId val="1"/><c:axId val="2"/></c:stockChart>
<c:dateAx><c:axId val="1"/><c:numFmt formatCode="m/d/yyyy" sourceLinked="1"/></c:dateAx><c:valAx><c:axId val="2"/></c:valAx>
</c:plotArea></c:chart></c:chartSpace>`;

describe('C3 R4 ECMA-376 §21.2.2.198 c:stockChart', () => {
  it('is no longer dropped: it maps to a line chart that keeps date categories', () => {
    const node = parseChartPart(stockXml, undefined, { partPath: 'word/charts/chart5.xml' });
    expect(node).toBeDefined();
    expect(node?.chartKind).toBe('line');
    expect(node?.categories).toEqual(['1/5/2002', '1/6/2002']);
  });

  it('drops series that paint nothing (a:ln/a:noFill with marker symbol none) and keeps the marker series', () => {
    const node = parseChartPart(stockXml, undefined, { partPath: 'word/charts/chart5.xml' });
    expect(node?.series.map((s) => s.name)).toEqual(['Close']);
    expect(node?.series[0]?.values).toEqual([30, 35]);
  });
});

describe('C3 R4 poi-chartex-modern.docx charts', () => {
  const path = resolve(TEST_DOCS, 'poi-chartex-modern.docx');
  const available = existsSync(path);

  it.skipIf(!available)('shows radar categories as dates and renders the stock chart', async () => {
    const doc = (await parseDocument(new Uint8Array(readFileSync(path)), { fileName: 'poi-chartex-modern.docx' })) as FlowDocumentIR;
    const charts = chartsOf(doc);
    const radar = charts.find((c) => c.chartKind === 'radar');
    expect(radar?.categories).toEqual(['1/5/2002', '1/6/2002', '1/7/2002', '1/8/2002', '1/9/2002']);
    const stock = charts.find((c) => c.title === 'This is a stock chart');
    expect(stock).toBeDefined();
    expect(stock?.categories).toHaveLength(5);
    expect(stock?.series.map((s) => s.name)).toEqual(['Close']);
  });
});
