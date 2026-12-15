import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDocument, type PresentationIR } from '../src/index.js';
import { parseChartPart } from '../src/formats/docx/chart.js';
import { parseTheme } from '../src/formats/ooxml/theme.js';

const TEST_DOCS = resolve(import.meta.dirname, '../../../apps/viewer/public/test-documents');
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';

const THEME_XML = `<?xml version="1.0" encoding="UTF-8"?>
<a:theme xmlns:a="${A}" name="t"><a:themeElements><a:clrScheme name="t">
<a:dk1><a:srgbClr val="1F1F1F"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>
<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>
<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
</a:clrScheme><a:fontScheme name="t"><a:majorFont/><a:minorFont/></a:fontScheme></a:themeElements></a:theme>`;

describe('round 5 PPTX chart parity (gapWidth, overlap, txPr)', () => {
  it('poi-chart-picture-bg.pptx reads bar gap/overlap and themed txPr sizes', async () => {
    const bytes = new Uint8Array(readFileSync(resolve(TEST_DOCS, 'poi-chart-picture-bg.pptx')));
    const doc = (await parseDocument(bytes, { fileName: 'poi-chart-picture-bg.pptx' })) as PresentationIR;
    const chart = doc.slides[0]?.elements.find((e) => e.content.type === 'chart');
    expect(chart?.content.type).toBe('chart');
    if (chart?.content.type !== 'chart') {
      return;
    }
    const node = chart.content.chart;
    expect(node.gapWidth).toBe(219);
    expect(node.overlap).toBe(-27);
    expect(node.titleStyle?.fontSizePt).toBeCloseTo(18.62, 1);
    expect(node.titleStyle?.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(node.valueAxisLabelStyle?.fontSizePt).toBeCloseTo(11.97, 1);
    expect(node.categoryAxisLabelStyle?.fontSizePt).toBeCloseTo(11.97, 1);
    expect(node.legendLabelStyle?.fontSizePt).toBeCloseTo(11.97, 1);
    expect(node.backgroundImageAssetId).toBeDefined();
    expect(node.borderColor).toMatch(/^#[0-9a-f]{6}$/);
    expect(node.widthPt).toBeGreaterThan(600);
    expect(node.heightPt).toBeGreaterThan(400);
  });

  it('parseChartPart reads gapWidth/overlap defaults range and txPr bold/color', () => {
    const theme = parseTheme(THEME_XML, 'theme/theme1.xml');
    const xml = `<?xml version="1.0"?>
<c:chartSpace xmlns:c="${C}" xmlns:a="${A}">
  <c:chart>
    <c:title>
      <c:txPr>
        <a:p><a:pPr><a:defRPr sz="1400" b="1"><a:solidFill><a:srgbClr val="336699"/></a:solidFill></a:defRPr></a:pPr></a:p>
      </c:txPr>
    </c:title>
    <c:plotArea>
      <c:barChart>
        <c:barDir val="col"/>
        <c:gapWidth val="80"/>
        <c:overlap val="25"/>
        <c:ser>
          <c:idx val="0"/><c:order val="0"/>
          <c:cat><c:strLit><c:pt idx="0"><c:v>A</c:v></c:pt></c:strLit></c:cat>
          <c:val><c:numLit><c:pt idx="0"><c:v>3</c:v></c:pt></c:numLit></c:val>
        </c:ser>
      </c:barChart>
      <c:catAx><c:txPr><a:p><a:pPr><a:defRPr sz="900"><a:solidFill><a:schemeClr val="tx1"><a:lumMod val="65000"/><a:lumOff val="35000"/></a:schemeClr></a:solidFill></a:defRPr></a:pPr></a:p></c:txPr></c:catAx>
      <c:valAx/>
    </c:plotArea>
  </c:chart>
</c:chartSpace>`;
    const node = parseChartPart(xml, theme, { partPath: 'chart1.xml', alt: 'c' });
    expect(node?.gapWidth).toBe(80);
    expect(node?.overlap).toBe(25);
    expect(node?.titleStyle).toEqual({ fontSizePt: 14, bold: true, color: '#336699' });
    expect(node?.categoryAxisLabelStyle?.fontSizePt).toBe(9);
    expect(node?.categoryAxisLabelStyle?.color).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('c:title without c:tx keeps title undefined (oracle contract)', () => {
    const xml = `<?xml version="1.0"?>
<c:chartSpace xmlns:c="${C}"><c:chart><c:title/><c:plotArea>
  <c:barChart><c:ser><c:idx val="0"/><c:cat><c:strLit><c:pt idx="0"><c:v>x</c:v></c:pt></c:strLit></c:cat>
  <c:val><c:numLit><c:pt idx="0"><c:v>1</c:v></c:pt></c:numLit></c:val></c:ser></c:barChart>
</c:plotArea></c:chart></c:chartSpace>`;
    const node = parseChartPart(xml, undefined, { partPath: 'c.xml', alt: 'c' });
    expect(node?.title).toBeUndefined();
  });
});