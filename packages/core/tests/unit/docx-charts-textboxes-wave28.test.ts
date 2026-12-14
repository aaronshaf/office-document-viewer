import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { parseDocument, type BlockNode, type ChartNode, type FlowDocumentIR, type ImageNode, type ParagraphBlock } from '../../src/index.js';
import { parseChartPart } from '../../src/formats/docx/chart.js';

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const WPS = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';
const V = 'urn:schemas-microsoft-com:vml';

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
  0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
  0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18,
  0xdd, 0x8d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function makeDocx(body: string): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:mc="${MC}" xmlns:wps="${WPS}" xmlns:pic="${PIC}" xmlns:v="${V}">
<w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${R}/officeDocument" Target="word/document.xml"/></Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${REL}"><Relationship Id="rId5" Type="${R}/image" Target="media/pic.png"/></Relationships>`;
  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(docRels),
    'word/media/pic.png': PNG_1X1,
  });
}

function parseFlow(body: string): FlowDocumentIR {
  const doc = parseDocument(makeDocx(body));
  if (doc.kind !== 'flow') throw new Error('expected a flow document');
  return doc;
}

function flatten(blocks: readonly BlockNode[]): BlockNode[] {
  const out: BlockNode[] = [];
  for (const b of blocks) {
    out.push(b);
    if (b.kind === 'table') for (const row of b.rows) for (const cell of row.cells) out.push(...flatten(cell.blocks));
  }
  return out;
}

const paragraphs = (doc: FlowDocumentIR): ParagraphBlock[] =>
  doc.sections.flatMap((s) => flatten(s.blocks)).filter((b): b is ParagraphBlock => b.kind === 'paragraph');

const textOf = (p: ParagraphBlock): string => p.children.flatMap((n) => (n.kind === 'text' ? [n.text] : [])).join('');
const byText = (doc: FlowDocumentIR, text: string): ParagraphBlock => {
  const p = paragraphs(doc).find((q) => textOf(q) === text);
  if (p === undefined) throw new Error(`paragraph "${text}" not found`);
  return p;
};

// ---------------------------------------------------------------------------
// Part 1: styled textboxes
// ---------------------------------------------------------------------------

function wspBox(spPr: string, bodyPr: string, paragraphsXml: string): string {
  return `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:inline><wp:extent cx="1000000" cy="200000"/><wp:docPr id="1" name="tb"/><a:graphic><a:graphicData uri="${WPS}"><wps:wsp><wps:spPr>${spPr}</wps:spPr><wps:txbx><w:txbxContent>${paragraphsXml}</w:txbxContent></wps:txbx>${bodyPr}</wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice></mc:AlternateContent></w:r></w:p>`;
}
const para = (t: string): string => `<w:p><w:r><w:t>${t}</w:t></w:r></w:p>`;

describe('styled DrawingML text boxes (wps:wsp)', () => {
  it('reads fill, outline, round corners, width and insets into a shared textboxFrame', () => {
    const doc = parseFlow(
      wspBox(
        `<a:xfrm><a:off x="0" y="0"/><a:ext cx="2540000" cy="635000"/></a:xfrm><a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FFF2CC"/></a:solidFill><a:ln w="25400"><a:solidFill><a:srgbClr val="C00000"/></a:solidFill><a:prstDash val="dash"/></a:ln>`,
        `<wps:bodyPr lIns="127000" tIns="63500" rIns="127000" bIns="63500"/>`,
        `${para('First')}${para('Second')}`,
      ),
    );
    const first = byText(doc, 'First').textboxFrame;
    const second = byText(doc, 'Second').textboxFrame;
    expect(first).toBeDefined();
    expect(first).toBe(second);
    const edge = { style: 'dashed', widthPt: 2, color: '#c00000' };
    expect(first).toEqual({
      id: 'tb-1',
      backgroundColor: '#fff2cc',
      borders: { top: edge, right: edge, bottom: edge, left: edge },
      borderRadiusPt: 6,
      widthPt: 200,
      paddingPt: { top: 5, right: 10, bottom: 5, left: 10 },
    });
  });

  it('uses the default stroke color for an unpainted outline and none for a:noFill', () => {
    const doc = parseFlow(
      `${wspBox('<a:ln w="12700"/>', '', para('Plain'))}${wspBox('<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill><a:ln><a:noFill/></a:ln>', '', para('Filled'))}`,
    );
    const plain = byText(doc, 'Plain').textboxFrame;
    expect(plain?.borders?.top).toEqual({ style: 'single', widthPt: 1, color: '#64748b' });
    const filled = byText(doc, 'Filled').textboxFrame;
    expect(filled?.borders).toBeUndefined();
    expect(filled?.backgroundColor).toBe('#00ff00');
  });

  it('assigns sequential ids per document and attaches no frame when the shape has no visual properties', () => {
    const doc = parseFlow(
      `${wspBox('<a:solidFill><a:srgbClr val="111111"/></a:solidFill>', '', para('One'))}${wspBox('', '', para('Bare'))}${wspBox('<a:solidFill><a:srgbClr val="222222"/></a:solidFill>', '', para('Two'))}`,
    );
    expect(byText(doc, 'One').textboxFrame?.id).toBe('tb-1');
    expect(byText(doc, 'Bare').textboxFrame).toBeUndefined();
    expect(byText(doc, 'Two').textboxFrame?.id).toBe('tb-2');
    // Ids restart for a new document.
    expect(byText(parseFlow(wspBox('<a:solidFill><a:srgbClr val="333333"/></a:solidFill>', '', para('Again'))), 'Again').textboxFrame?.id).toBe('tb-1');
  });

  it('keeps paragraph-level fill painting and fills missing bodyPr insets with the Word defaults', () => {
    const doc = parseFlow(wspBox('<a:solidFill><a:srgbClr val="ABCDEF"/></a:solidFill>', '<wps:bodyPr lIns="0"/>', para('Body')));
    const p = byText(doc, 'Body');
    expect(p.style.backgroundColor).toBe('#abcdef');
    expect(p.textboxFrame?.paddingPt).toEqual({ top: 3.6, right: 7.2, bottom: 3.6, left: 0 });
  });
});

describe('styled VML text boxes', () => {
  const vml = (shape: string, attrs: string, inner = ''): string =>
    `<w:p><w:r><w:pict><v:${shape} ${attrs}>${inner}<v:textbox><w:txbxContent>${para('Vml')}</w:txbxContent></v:textbox></v:${shape}></w:pict></w:r></w:p>`;

  it('reads fillcolor, strokecolor and strokeweight from v:rect', () => {
    const doc = parseFlow(vml('rect', 'fillcolor="#ffeecc" strokecolor="#336699" strokeweight="2pt"'));
    const edge = { style: 'single', widthPt: 2, color: '#336699' };
    expect(byText(doc, 'Vml').textboxFrame).toEqual({
      id: 'tb-1',
      backgroundColor: '#ffeecc',
      borders: { top: edge, right: edge, bottom: edge, left: edge },
    });
  });

  it('marks v:roundrect with a corner radius and honors filled="f" / stroked="f"', () => {
    const doc = parseFlow(vml('roundrect', 'filled="f" stroked="f"'));
    expect(byText(doc, 'Vml').textboxFrame).toEqual({ id: 'tb-1', borderRadiusPt: 6 });
    const off = parseFlow(vml('shape', 'fillcolor="#112233" filled="false" strokecolor="#445566" stroked="false"'));
    expect(byText(off, 'Vml').textboxFrame).toBeUndefined();
  });

  it('attaches no frame to an unstyled v:shape', () => {
    expect(byText(parseFlow(vml('shape', 'type="#_x0000_t202"')), 'Vml').textboxFrame).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Part 2: tight wrapping
// ---------------------------------------------------------------------------

describe('wp:wrapTight / wp:wrapThrough', () => {
  const anchored = (wrap: string, align?: string): string => {
    const posH = align === undefined ? '' : `<wp:positionH relativeFrom="column"><wp:align>${align}</wp:align></wp:positionH>`;
    return `<w:p><w:r><w:drawing><wp:anchor behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1" simplePos="0" relativeHeight="1"><wp:simplePos x="0" y="0"/>${posH}${wrap}<wp:extent cx="1270000" cy="635000"/><wp:docPr id="1" name="Pic" descr="fig"/><a:graphic><a:graphicData uri="${PIC}"><pic:pic><pic:nvPicPr><pic:cNvPr id="0" name="p"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>`;
  };
  const image = (doc: FlowDocumentIR): ImageNode => {
    const img = paragraphs(doc).flatMap((p) => p.children).find((n): n is ImageNode => n.kind === 'image');
    if (img === undefined) throw new Error('no image');
    return img;
  };

  it.each(['wrapTight', 'wrapThrough'])('%s maps to tight wrapping with alignment', (el) => {
    const doc = parseFlow(anchored(`<wp:${el} wrapText="bothSides"><wp:wrapPolygon edited="0"><wp:start x="0" y="0"/></wp:wrapPolygon></wp:${el}>`, 'right'));
    expect(image(doc).layout).toEqual({ wrap: 'tight', align: 'right' });
  });

  it('tight wrapping without alignment carries no align and wrapSquare stays square', () => {
    expect(image(parseFlow(anchored('<wp:wrapTight wrapText="left"/>'))).layout).toEqual({ wrap: 'tight' });
    expect(image(parseFlow(anchored('<wp:wrapSquare wrapText="bothSides"/>', 'left'))).layout).toEqual({ wrap: 'square', align: 'left' });
  });

  it('still reports the floating image as inlined (info diagnostic only)', () => {
    const doc = parseFlow(anchored('<wp:wrapTight wrapText="bothSides"/>'));
    expect(doc.diagnostics.some((d) => d.code === 'FLOATING_IMAGE_INLINED' && d.severity === 'info')).toBe(true);
    expect(doc.diagnostics.filter((d) => d.severity === 'warning')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Part 3: academic ChartML
// ---------------------------------------------------------------------------

const catXml = (...labels: string[]): string =>
  `<c:cat><c:strRef><c:f>S!A</c:f><c:strCache><c:ptCount val="${labels.length}"/>${labels.map((l, i) => `<c:pt idx="${i}"><c:v>${l}</c:v></c:pt>`).join('')}</c:strCache></c:strRef></c:cat>`;
const numXml = (tag: string, ...v: number[]): string =>
  `<c:${tag}><c:numRef><c:f>S!B</c:f><c:numCache><c:ptCount val="${v.length}"/>${v.map((n, i) => `<c:pt idx="${i}"><c:v>${n}</c:v></c:pt>`).join('')}</c:numCache></c:numRef></c:${tag}>`;
const serXml = (name: string, values: number[], extra = ''): string =>
  `<c:ser><c:tx><c:strRef><c:f>S!C</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${name}</c:v></c:pt></c:strCache></c:strRef></c:tx>${catXml('A', 'B', 'C')}${numXml('val', ...values)}${extra}</c:ser>`;
const axisTitle = (t: string): string => `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${t}</a:t></a:r></a:p></c:rich></c:tx></c:title>`;

function chart(plotInner: string, chartExtra = ''): ChartNode {
  const xml = `<c:chartSpace xmlns:c="${C}" xmlns:a="${A}"><c:chart><c:plotArea><c:layout/>${plotInner}</c:plotArea>${chartExtra}</c:chart></c:chartSpace>`;
  const node = parseChartPart(xml, undefined, { partPath: 'word/charts/chart1.xml' });
  if (node === undefined) throw new Error('chart did not parse');
  return node;
}
const bar = (inner: string, grouping = 'clustered'): string => `<c:barChart><c:barDir val="col"/><c:grouping val="${grouping}"/>${inner}</c:barChart>`;

describe('ChartML grouping', () => {
  it.each([
    ['stacked', 'stacked'],
    ['percentStacked', 'percentStacked'],
  ] as const)('reads %s grouping', (val, want) => {
    expect(chart(bar(serXml('S', [1, 2, 3]), val)).grouping).toBe(want);
  });

  it.each(['clustered', 'standard'])('omits %s grouping', (val) => {
    expect(chart(bar(serXml('S', [1, 2, 3]), val))).not.toHaveProperty('grouping');
  });

  it('omits grouping when absent and reads it from the primary chart element only', () => {
    expect(chart(`<c:barChart><c:barDir val="col"/>${serXml('S', [1])}</c:barChart>`)).not.toHaveProperty('grouping');
    const combo = chart(`${bar(serXml('Bars', [1, 2, 3]))}<c:lineChart><c:grouping val="stacked"/>${serXml('Line', [3, 2, 1])}</c:lineChart>`);
    expect(combo).not.toHaveProperty('grouping');
  });
});

describe('ChartML legend position', () => {
  const legend = (inner: string): string => `<c:legend>${inner}</c:legend>`;
  it.each([
    ['t', 'top'],
    ['b', 'bottom'],
    ['l', 'left'],
    ['r', 'right'],
    ['tr', 'right'],
  ] as const)('maps legendPos %s to %s', (pos, want) => {
    expect(chart(bar(serXml('S', [1])), legend(`<c:legendPos val="${pos}"/>`)).legendPosition).toBe(want);
  });

  it('is none when the legend is deleted and omitted when there is no legend position', () => {
    expect(chart(bar(serXml('S', [1])), legend('<c:delete val="1"/>')).legendPosition).toBe('none');
    expect(chart(bar(serXml('S', [1])))).not.toHaveProperty('legendPosition');
    expect(chart(bar(serXml('S', [1])), legend('<c:overlay val="0"/>'))).not.toHaveProperty('legendPosition');
  });
});

describe('ChartML axis titles and number format', () => {
  const axes = (catTitle: string, valInner: string): string => `<c:catAx><c:axId val="1"/>${catTitle}</c:catAx><c:valAx><c:axId val="2"/>${valInner}</c:valAx>`;

  it('reads rich and referenced axis titles and the value-axis format code', () => {
    const node = chart(bar(serXml('S', [1])) + axes(axisTitle('Year'), `${axisTitle('Revenue ($M)')}<c:numFmt formatCode="$#,##0" sourceLinked="0"/>`));
    expect(node.xAxisTitle).toBe('Year');
    expect(node.yAxisTitle).toBe('Revenue ($M)');
    expect(node.valueFormat).toBe('$#,##0');

    const ref = chart(
      bar(serXml('S', [1])) +
        axes('<c:title><c:tx><c:strRef><c:f>S!X</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Cached X</c:v></c:pt></c:strCache></c:strRef></c:tx></c:title>', ''),
    );
    expect(ref.xAxisTitle).toBe('Cached X');
    expect(ref).not.toHaveProperty('yAxisTitle');
  });

  it('skips General and empty format codes', () => {
    expect(chart(bar(serXml('S', [1])) + axes('', '<c:numFmt formatCode="General" sourceLinked="1"/>'))).not.toHaveProperty('valueFormat');
    expect(chart(bar(serXml('S', [1])) + axes('', '<c:numFmt formatCode="" sourceLinked="1"/>'))).not.toHaveProperty('valueFormat');
  });

  it('reads scatter x/y titles from its two value axes', () => {
    const node = chart(
      `<c:scatterChart><c:ser>${numXml('xVal', 1, 2)}${numXml('yVal', 3, 4)}</c:ser></c:scatterChart><c:valAx><c:axId val="1"/>${axisTitle('Dose')}</c:valAx><c:valAx><c:axId val="2"/>${axisTitle('Response')}<c:numFmt formatCode="0.0%" sourceLinked="0"/></c:valAx>`,
    );
    expect(node.xAxisTitle).toBe('Dose');
    expect(node.yAxisTitle).toBe('Response');
    expect(node.valueFormat).toBe('0.0%');
  });
});

describe('ChartML error bars', () => {
  const bars = (inner: string): string => `<c:errBars><c:errBarType val="both"/>${inner}</c:errBars>`;
  const first = (extra: string): readonly number[] | undefined => chart(bar(serXml('S', [10, -20, 40], extra))).series[0]?.errorBars;

  it('fixedVal repeats the amount for every point', () => {
    expect(first(bars('<c:errValType val="fixedVal"/><c:val val="1.5"/>'))).toEqual([1.5, 1.5, 1.5]);
  });

  it('percentage scales the absolute value of each point', () => {
    expect(first(bars('<c:errValType val="percentage"/><c:val val="10"/>'))).toEqual([1, 2, 4]);
  });

  it('cust reads c:plus, falling back to c:minus, as non-negative magnitudes', () => {
    expect(first(bars(`<c:errValType val="cust"/>${numXml('plus', 1, 2, 3)}${numXml('minus', 9, 9, 9)}`))).toEqual([1, 2, 3]);
    expect(first(bars(`<c:errValType val="cust"/>${numXml('minus', -4, 5, 0)}`))).toEqual([4, 5, 0]);
  });

  it('omits error bars that are absent, zero, invalid or all-zero', () => {
    expect(first('')).toBeUndefined();
    expect(first(bars('<c:errValType val="fixedVal"/><c:val val="0"/>'))).toBeUndefined();
    expect(first(bars('<c:errValType val="fixedVal"/><c:val val="abc"/>'))).toBeUndefined();
    expect(first(bars(`<c:errValType val="cust"/>${numXml('plus', 0, 0, 0)}`))).toBeUndefined();
    expect(first(bars('<c:errValType val="stdErr"/>'))).toBeUndefined();
  });

  it('uses the y error bars of a scatter series', () => {
    const node = chart(
      `<c:scatterChart><c:ser>${numXml('xVal', 1, 2)}${numXml('yVal', 10, 20)}<c:errBars><c:errDir val="x"/><c:errValType val="fixedVal"/><c:val val="9"/></c:errBars><c:errBars><c:errDir val="y"/><c:errValType val="fixedVal"/><c:val val="2"/></c:errBars></c:ser></c:scatterChart>`,
    );
    expect(node.series[0]?.errorBars).toEqual([2, 2]);
  });
});

describe('ChartML combo charts', () => {
  const combo = (): ChartNode =>
    chart(`${bar(serXml('Bars', [1, 2, 3]))}<c:lineChart><c:grouping val="standard"/>${serXml('Line', [3, 2, 1], '<c:errBars><c:errValType val="fixedVal"/><c:val val="1"/></c:errBars>')}</c:lineChart>`);

  it('puts the second chart type into secondarySeries', () => {
    const node = combo();
    expect(node.chartKind).toBe('column');
    expect(node.series.map((s) => s.name)).toEqual(['Bars']);
    expect(node.secondaryChartKind).toBe('line');
    expect(node.secondarySeries).toEqual([{ name: 'Line', values: [3, 2, 1], errorBars: [1, 1, 1] }]);
  });

  it('keeps single-type charts free of secondary fields and keeps same-kind groups primary', () => {
    const single = chart(`${bar(serXml('A', [1]))}${bar(serXml('B', [2]))}`);
    expect(single.series.map((s) => s.name)).toEqual(['A', 'B']);
    expect(single).not.toHaveProperty('secondarySeries');
    expect(single).not.toHaveProperty('secondaryChartKind');
  });
});
