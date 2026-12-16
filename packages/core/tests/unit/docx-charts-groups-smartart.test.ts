import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  collectIRViolations,
  computeDocumentIntegrity,
  parseDocument,
  type BlockNode,
  type ChartNode,
  type FlowDocumentIR,
  type InlineNode,
  type ParagraphBlock,
  type TableBlock,
} from '../../src/index.js';
import { parseChartPart } from '../../src/formats/docx/chart.js';
import { parseTheme } from '../../src/formats/ooxml/theme.js';

const ACADEMIC_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../tools/validation/corpus/academic');

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const DGM = 'http://schemas.openxmlformats.org/drawingml/2006/diagram';
const PIC = 'http://schemas.openxmlformats.org/drawingml/2006/picture';
const WP = 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const WPS = 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape';
const WPG = 'http://schemas.microsoft.com/office/word/2010/wordprocessingGroup';
const V = 'urn:schemas-microsoft-com:vml';
const O = 'urn:schemas-microsoft-com:office:office';
const RT = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

const PNG_1X1 = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00,
  0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
  0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18,
  0xdd, 0x8d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

const THEME_XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="${A}" name="t"><a:themeElements><a:clrScheme name="t">
<a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>
<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>
<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
</a:clrScheme></a:themeElements></a:theme>`;

function makeDocx(bodyInner: string, extra: Record<string, Uint8Array> = {}, docRelsExtra = ''): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="${R}" xmlns:wp="${WP}" xmlns:a="${A}" xmlns:mc="${MC}" xmlns:wps="${WPS}" xmlns:wpg="${WPG}" xmlns:pic="${PIC}" xmlns:c="${C}" xmlns:dgm="${DGM}" xmlns:v="${V}" xmlns:o="${O}">
  <w:body>
    ${bodyInner}
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${CT}">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}"><Relationship Id="rId1" Type="${RT}/officeDocument" Target="word/document.xml"/></Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${REL}">${docRelsExtra}</Relationships>`;
  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(docRels),
    'word/theme/theme1.xml': strToU8(THEME_XML),
    ...extra,
  });
}

function parseFlow(bytes: Uint8Array): FlowDocumentIR {
  const doc = parseDocument(bytes);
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

function bodyBlocks(doc: FlowDocumentIR): BlockNode[] {
  return doc.sections.flatMap((s) => flatten(s.blocks));
}

function paragraphs(doc: FlowDocumentIR): ParagraphBlock[] {
  return bodyBlocks(doc).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
}

function inlines(doc: FlowDocumentIR): InlineNode[] {
  return paragraphs(doc).flatMap((p) => p.children);
}

function texts(doc: FlowDocumentIR): string[] {
  return paragraphs(doc)
    .map((p) => p.children.flatMap((n) => (n.kind === 'text' ? [n.text] : [])).join(''))
    .filter((t) => t !== '');
}

function charts(doc: FlowDocumentIR): ChartNode[] {
  return inlines(doc).filter((n): n is ChartNode => n.kind === 'chart');
}

function warnings(doc: FlowDocumentIR): string[] {
  return doc.diagnostics.filter((d) => d.severity === 'warning').map((d) => `${d.code}: ${d.message}`);
}

// ---------------------------------------------------------------------------
// Chart fixtures
// ---------------------------------------------------------------------------

const chartDrawing = (rid: string, id: number): string => `<w:p><w:r><w:drawing>
  <wp:inline><wp:extent cx="5486400" cy="3200400"/><wp:docPr id="${id}" name="Chart ${id}" descr="Alt text ${id}"/>
    <a:graphic><a:graphicData uri="${C}"><c:chart r:id="${rid}"/></a:graphicData></a:graphic>
  </wp:inline></w:drawing></w:r></w:p>`;

const strRef = (vals: readonly string[]): string =>
  `<c:strRef><c:f>Sheet1!$A$2</c:f><c:strCache><c:ptCount val="${vals.length}"/>${vals.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:strCache></c:strRef>`;

const numRef = (vals: readonly (number | string)[]): string =>
  `<c:numRef><c:f>Sheet1!$B$2</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${vals.length}"/>${vals.map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`).join('')}</c:numCache></c:numRef>`;

const ser = (idx: number, name: string, cats: readonly string[], vals: readonly number[], spPr = ''): string =>
  `<c:ser><c:idx val="${idx}"/><c:order val="${idx}"/><c:tx>${strRef([name])}</c:tx>${spPr}<c:cat>${strRef(cats)}</c:cat><c:val>${numRef(vals)}</c:val></c:ser>`;

const chartSpace = (plot: string, title = ''): string =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="${C}" xmlns:a="${A}" xmlns:r="${R}"><c:chart>${title}<c:plotArea><c:layout/>${plot}</c:plotArea></c:chart></c:chartSpace>`;

const richTitle = (text: string): string =>
  `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></c:rich></c:tx></c:title>`;

const CATS = ['North', 'South', 'East'];

describe('DOCX native charts', () => {
  it('maps column, line and pie charts from word/charts/chartN.xml with titles, categories, series and theme colors', () => {
    const column = chartSpace(
      `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${ser(0, 'Revenue', CATS, [10, 20, 30], '<c:spPr><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></c:spPr>')}${ser(1, 'Cost', CATS, [5, 8, 13], '<c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr>')}</c:barChart>`,
      richTitle('Quarterly <results>'.replace('<', '&lt;').replace('>', '&gt;')),
    );
    const line = chartSpace(
      `<c:lineChart><c:grouping val="standard"/>${ser(0, 'Trend', CATS, [1, 4, 9], '<c:spPr><a:ln w="28575"><a:solidFill><a:schemeClr val="accent2"/></a:solidFill></a:ln></c:spPr>')}</c:lineChart>`,
      `<c:title><c:tx>${strRef(['Cached title'])}</c:tx></c:title>`,
    );
    const pie = chartSpace(`<c:pieChart><c:varyColors val="1"/>${ser(0, 'Share', CATS, [50, 30, 20])}</c:pieChart>`);

    const bytes = makeDocx(chartDrawing('rId10', 1) + chartDrawing('rId11', 2) + chartDrawing('rId12', 3), {
      'word/charts/chart1.xml': strToU8(column),
      'word/charts/chart2.xml': strToU8(line),
      'word/charts/chart3.xml': strToU8(pie),
    }, [10, 11, 12].map((n) => `<Relationship Id="rId${n}" Type="${RT}/chart" Target="charts/chart${n - 9}.xml"/>`).join(''));

    const doc = parseFlow(bytes);
    expect(warnings(doc)).toEqual([]);
    const [col, lin, pi] = charts(doc);
    expect(charts(doc)).toHaveLength(3);

    expect(col?.chartKind).toBe('column');
    expect(col?.title).toBe('Quarterly <results>');
    expect(col?.categories).toEqual(CATS);
    expect(col?.series.map((s) => s.name)).toEqual(['Revenue', 'Cost']);
    expect(col?.series[0]?.values).toEqual([10, 20, 30]);
    expect(col?.series[0]?.color).toBe('#4472c4');
    expect(col?.series[1]?.color).toBe('#ff0000');
    expect(col?.widthPt).toBe(432);
    expect(col?.heightPt).toBe(252);
    expect(col?.alt).toBe('Alt text 1');

    expect(lin?.chartKind).toBe('line');
    expect(lin?.title).toBe('Cached title');
    expect(lin?.series[0]?.color).toBe('#ed7d31');

    expect(pi?.chartKind).toBe('pie');
    expect(pi?.title).toBeUndefined();
    expect(pi?.series[0]?.values).toEqual([50, 30, 20]);

    const integrity = computeDocumentIntegrity(doc);
    expect(integrity.grade).toBe('verified');
    expect(integrity.counts.figures).toBe(3);
    // Title, categories and series names count as words.
    expect(integrity.wordCount).toBeGreaterThanOrEqual(10);
  });

  it('detects bar vs column, doughnut, area and scatter, and sorts points by idx', () => {
    const theme = parseTheme(THEME_XML);
    const meta = { partPath: 'word/charts/chart1.xml' };
    const bar = parseChartPart(chartSpace(`<c:bar3DChart><c:barDir val="bar"/>${ser(0, 'S', ['a'], [1])}</c:bar3DChart>`), theme, meta);
    expect(bar?.chartKind).toBe('bar');
    const bareBar = parseChartPart(chartSpace(`<c:barChart>${ser(0, 'S', ['a'], [1])}</c:barChart>`), theme, meta);
    expect(bareBar?.chartKind).toBe('column');
    expect(parseChartPart(chartSpace(`<c:doughnutChart>${ser(0, 'S', ['a'], [1])}</c:doughnutChart>`), theme, meta)?.chartKind).toBe('doughnut');
    expect(parseChartPart(chartSpace(`<c:area3DChart>${ser(0, 'S', ['a'], [1])}</c:area3DChart>`), theme, meta)?.chartKind).toBe('area');
    expect(parseChartPart(chartSpace(`<c:pie3DChart>${ser(0, 'S', ['a'], [1])}</c:pie3DChart>`), theme, meta)?.chartKind).toBe('pie');
    expect(parseChartPart(chartSpace(`<c:line3DChart>${ser(0, 'S', ['a'], [1])}</c:line3DChart>`), theme, meta)?.chartKind).toBe('line');

    // Out-of-order idx, a gap, non-numeric values, numeric and literal categories, and unnamed series.
    const messy = chartSpace(
      `<c:lineChart><c:ser><c:idx val="0"/><c:order val="0"/>
        <c:cat><c:numLit><c:ptCount val="3"/><c:pt idx="2"><c:v>2022</c:v></c:pt><c:pt idx="0"><c:v>2020</c:v></c:pt><c:pt idx="1"><c:v>2021</c:v></c:pt></c:numLit></c:cat>
        <c:val><c:numLit><c:ptCount val="4"/><c:pt idx="3"><c:v>7</c:v></c:pt><c:pt idx="0"><c:v>1.5</c:v></c:pt><c:pt idx="1"><c:v>oops</c:v></c:pt></c:numLit></c:val></c:ser>
        <c:ser><c:idx val="1"/><c:order val="1"/><c:tx><c:v>Literal name</c:v></c:tx><c:cat><c:strRef><c:strCache><c:pt idx="0"><c:v>ignored</c:v></c:pt></c:strCache></c:strRef></c:cat><c:val>${numRef([3])}</c:val></c:ser></c:lineChart>`,
    );
    const node = parseChartPart(messy, theme, meta);
    expect(node?.categories).toEqual(['2020', '2021', '2022']);
    expect(node?.series[0]?.name).toBe('Series 1');
    expect(node?.series[0]?.values).toEqual([1.5, 0, 0, 7]);
    expect(node?.series[1]?.name).toBe('Literal name');
    expect(node?.alt).toBe('Chart');
  });

  it('parses scatter xVal/yVal, falls back to meta title/alt, and applies tint/shade to theme colors', () => {
    const theme = parseTheme(THEME_XML);
    const scatter = chartSpace(
      `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>Pts</c:v></c:tx>
        <c:spPr><a:solidFill><a:schemeClr val="accent1"><a:lumMod val="50000"/></a:schemeClr></a:solidFill></c:spPr>
        <c:xVal>${numRef([1, 2, 3])}</c:xVal><c:yVal>${numRef([2, 4, 8])}</c:yVal></c:ser></c:scatterChart>`,
    );
    const node = parseChartPart(scatter, theme, { partPath: 'word/charts/c.xml', title: 'Meta title', alt: 'Meta alt', widthPt: 100, heightPt: 50 });
    expect(node?.chartKind).toBe('scatter');
    expect(node?.title).toBe('Meta title');
    expect(node?.alt).toBe('Meta alt');
    expect(node?.widthPt).toBe(100);
    expect(node?.series[0]?.xValues).toEqual([1, 2, 3]);
    expect(node?.series[0]?.values).toEqual([2, 4, 8]);
    // accent1 (#4472C4) darkened to 50% luminance.
    expect(node?.series[0]?.color).toMatch(/^#[0-9a-f]{6}$/);
    expect(node?.series[0]?.color).not.toBe('#4472c4');
    expect(node?.categories).toEqual(['1', '2', '3']);
  });

  it('returns undefined for malformed or unsupported chart parts and warns instead of crashing', () => {
    const meta = { partPath: 'word/charts/chart1.xml' };
    expect(parseChartPart('<not-xml', undefined, meta)).toBeUndefined();
    expect(parseChartPart(chartSpace('<c:radarChart><c:ser><c:idx val="0"/></c:ser></c:radarChart>'), undefined, meta)).toBeUndefined();

    const bytes = makeDocx(chartDrawing('rId10', 1), { 'word/charts/chart1.xml': strToU8(chartSpace('<c:radarChart/>')) }, `<Relationship Id="rId10" Type="${RT}/chart" Target="charts/chart1.xml"/>`);
    const doc = parseFlow(bytes);
    expect(charts(doc)).toHaveLength(0);
    expect(warnings(doc).join('\n')).toContain('UNSUPPORTED_DRAWING');

    const missing = parseFlow(makeDocx(chartDrawing('rId99', 1)));
    expect(warnings(missing).join('\n')).toContain('MISSING_PART');
  });

  it('splits a two-kind combo chart into primary and secondary series without a simplification diagnostic', () => {
    const combo = chartSpace(`<c:barChart><c:barDir val="col"/>${ser(0, 'Bars', CATS, [1, 2, 3])}</c:barChart><c:lineChart>${ser(1, 'Line', CATS, [3, 2, 1])}</c:lineChart>`);
    const doc = parseFlow(makeDocx(chartDrawing('rId10', 1), { 'word/charts/chart1.xml': strToU8(combo) }, `<Relationship Id="rId10" Type="${RT}/chart" Target="charts/chart1.xml"/>`));
    const node = charts(doc)[0];
    expect(node?.chartKind).toBe('column');
    expect(node?.series.map((s) => s.name)).toEqual(['Bars']);
    expect(node?.secondaryChartKind).toBe('line');
    expect(node?.secondarySeries?.map((s) => s.name)).toEqual(['Line']);
    expect(doc.diagnostics.some((d) => d.code === 'CHART_COMBO_SIMPLIFIED')).toBe(false);
    expect(warnings(doc)).toEqual([]);
  });

  it('reports non-finite chart values as an IR violation', () => {
    const doc = parseFlow(makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>'));
    const bad: FlowDocumentIR = {
      ...doc,
      sections: [
        {
          ...doc.sections[0]!,
          blocks: [
            {
              kind: 'paragraph',
              style: {},
              pagination: {},
              children: [{ kind: 'chart', chartKind: 'line', categories: [], series: [{ name: 's', values: [1, Number.NaN] }], alt: '' }],
            },
          ],
        },
      ],
    };
    expect(collectIRViolations(bad).join('\n')).toContain('finite');
  });
});

// ---------------------------------------------------------------------------
// Group shapes
// ---------------------------------------------------------------------------

const txbxWsp = (text: string, spPr = '<wps:spPr/>'): string =>
  `<wps:wsp><wps:cNvSpPr txBox="1"/>${spPr}<wps:txbx><w:txbxContent><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>`;

const groupDrawing = (inner: string, requires = 'wpg'): string => `<w:p><w:r><mc:AlternateContent>
  <mc:Choice Requires="${requires}"><w:drawing><wp:anchor><wp:extent cx="3000000" cy="2000000"/><wp:docPr id="7" name="Group 7"/>
    <a:graphic><a:graphicData uri="${WPG}"><wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="3000000" cy="2000000"/><a:chOff x="0" y="0"/><a:chExt cx="3000000" cy="2000000"/></a:xfrm></wpg:grpSpPr>${inner}</wpg:wgp></a:graphicData></a:graphic>
  </wp:anchor></w:drawing></mc:Choice>
  <mc:Fallback><w:pict><v:group><v:rect><v:textbox><w:txbxContent><w:p><w:r><w:t>FALLBACK ONLY</w:t></w:r></w:p></w:txbxContent></v:textbox></v:rect></v:group></w:pict></mc:Fallback>
</mc:AlternateContent></w:r></w:p>`;

const picInGroup = (rid: string, name: string, cx = 1000000, cy = 500000): string =>
  `<pic:pic><pic:nvPicPr><pic:cNvPr id="3" name="${name}" descr="${name} alt"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"/></pic:spPr></pic:pic>`;

describe('DOCX group shapes (wpg:wgp)', () => {
  it('extracts nested textboxes, SDT text and pictures from a wpg group without warnings', () => {
    const sdtShape = `<wps:wsp><wps:spPr/><wps:txbx><w:txbxContent><w:p><w:r><w:t>Before </w:t></w:r></w:p><w:sdt><w:sdtPr/><w:sdtContent><w:p><w:r><w:t>sdt inside group</w:t></w:r></w:p></w:sdtContent></w:sdt></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>`;
    const nested = `<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="1000000"/><a:chOff x="0" y="0"/><a:chExt cx="2000000" cy="2000000"/></a:xfrm></wpg:grpSpPr>${txbxWsp('nested box')}${picInGroup('rId20', 'Inner', 1000000, 400000)}</wpg:wgp>`;
    const bytes = makeDocx(
      groupDrawing(`${txbxWsp('first')}${txbxWsp('second')}${sdtShape}${nested}${picInGroup('rId20', 'Outer')}`),
      { 'word/media/image1.png': PNG_1X1 },
      `<Relationship Id="rId20" Type="${RT}/image" Target="media/image1.png"/>`,
    );
    const doc = parseFlow(bytes);
    expect(warnings(doc)).toEqual([]);
    expect(texts(doc)).toEqual(['first', 'second', 'Before ', 'sdt inside group', 'nested box']);
    expect(texts(doc).join(' ')).not.toContain('FALLBACK ONLY');

    const images = inlines(doc).filter((n) => n.kind === 'image');
    expect(images).toHaveLength(2);
    expect(Object.keys(doc.assets)).toEqual(['img:word/media/image1.png']);
    const widths = images.map((i) => (i.kind === 'image' ? i.widthPt : undefined));
    // Nested group scales its child coordinates by ext/chExt (0.5).
    expect(widths).toEqual([(1000000 * 0.5) / 12700, 1000000 / 12700]);
    expect(images.map((i) => (i.kind === 'image' ? i.alt : ''))).toEqual(['Inner alt', 'Outer alt']);

    const integrity = computeDocumentIntegrity(doc);
    expect(integrity.grade).toBe('verified');
    expect(integrity.counts.figures).toBe(2);
  });

  it('applies shape fill and outline to hoisted paragraphs without overriding explicit paragraph styling', () => {
    const spPr = `<wps:spPr><a:solidFill><a:srgbClr val="FFEE00"/></a:solidFill><a:ln w="19050"><a:solidFill><a:srgbClr val="112233"/></a:solidFill></a:ln></wps:spPr>`;
    const twoParas = `<wps:wsp>${spPr}<wps:txbx><w:txbxContent>
      <w:p><w:r><w:t>One</w:t></w:r></w:p>
      <w:p><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="00FF00"/></w:pPr><w:r><w:t>Two</w:t></w:r></w:p>
      <w:p><w:r><w:t>Three</w:t></w:r></w:p>
    </w:txbxContent></wps:txbx></wps:wsp>`;
    const doc = parseFlow(makeDocx(groupDrawing(twoParas)));
    const [one, two, three] = paragraphs(doc).filter((p) => p.children.length > 0);
    expect(one?.style.backgroundColor).toBe('#ffee00');
    expect(two?.style.backgroundColor).toBe('#00ff00');
    expect(three?.style.backgroundColor).toBe('#ffee00');
    expect(one?.style.borders?.top?.color).toBe('#112233');
    expect(one?.style.borders?.top?.widthPt).toBeCloseTo(1.5);
    expect(one?.style.borders?.bottom).toBeUndefined();
    expect(one?.style.borders?.left).toBeDefined();
    expect(two?.style.borders?.top).toBeUndefined();
    expect(three?.style.borders?.bottom?.color).toBe('#112233');
  });

  it('uses wps:style fillRef/lnRef when spPr has no explicit paint and honors noFill', () => {
    const styled = `<wps:wsp><wps:spPr/><wps:style><a:lnRef idx="2"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent2"/></a:fillRef></wps:style><wps:txbx><w:txbxContent><w:p><w:r><w:t>styled</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp>`;
    const plain = `<wps:wsp><wps:spPr><a:noFill/><a:ln><a:noFill/></a:ln></wps:spPr><wps:style><a:lnRef idx="2"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent2"/></a:fillRef></wps:style><wps:txbx><w:txbxContent><w:p><w:r><w:t>plain</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp>`;
    const doc = parseFlow(makeDocx(groupDrawing(styled + plain)));
    const [s, p] = paragraphs(doc).filter((x) => x.children.length > 0);
    expect(s?.style.backgroundColor).toBe('#ed7d31');
    expect(s?.style.borders?.top?.color).toBe('#4472c4');
    expect(p?.style.backgroundColor).toBeUndefined();
    expect(p?.style.borders).toBeUndefined();
  });

  it('accepts Requires="wpg" only when the choice holds wpg:wgp, otherwise falls back', () => {
    const noGroup = `<w:p><w:r><mc:AlternateContent>
      <mc:Choice Requires="wpg"><w:drawing><wp:inline><wp:extent cx="1" cy="1"/><wp:docPr id="1" name="x"/><a:graphic><a:graphicData uri="urn:x"/></a:graphic></wp:inline></w:drawing></mc:Choice>
      <mc:Fallback><w:t>fallback text</w:t></mc:Fallback></mc:AlternateContent></w:r></w:p>`;
    const doc = parseFlow(makeDocx(noGroup));
    expect(texts(doc)).toContain('fallback text');
  });

  it('records an info diagnostic (not a warning) for a group without text or pictures', () => {
    const shapeOnly = '<wps:wsp><wps:spPr><a:prstGeom prst="rect"/></wps:spPr><wps:bodyPr/></wps:wsp>';
    const doc = parseFlow(makeDocx(groupDrawing(shapeOnly)));
    expect(warnings(doc)).toEqual([]);
    expect(doc.diagnostics.some((d) => d.severity === 'info' && d.code === 'DECORATIVE_GROUP')).toBe(true);
  });

  it('caps nested group depth at 16 with a warning and still extracts shallower content', () => {
    const wrap = (inner: string): string => `<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/><a:chOff x="0" y="0"/><a:chExt cx="100" cy="100"/></a:xfrm></wpg:grpSpPr>${inner}</wpg:wgp>`;
    let inner = txbxWsp('deepest');
    // level 0 is the outermost nested group, level 19 the innermost.
    for (let i = 0; i < 20; i++) inner = wrap(`${txbxWsp(`level ${19 - i}`)}${inner}`);
    const doc = parseFlow(makeDocx(groupDrawing(inner)));
    expect(warnings(doc).some((w) => w.startsWith('TEXTBOX_DEPTH'))).toBe(true);
    expect(texts(doc)).toContain('level 0');
    expect(texts(doc)).toContain('level 14');
    expect(texts(doc)).not.toContain('level 19');
    expect(texts(doc)).not.toContain('deepest');
  });
});

// ---------------------------------------------------------------------------
// SmartArt
// ---------------------------------------------------------------------------

describe('DOCX SmartArt', () => {
  const dataXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<dgm:dataModel xmlns:dgm="${DGM}" xmlns:a="${A}"><dgm:ptLst>
  <dgm:pt modelId="{0}" type="doc"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></dgm:t></dgm:pt>
  <dgm:pt modelId="{1}"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Collect</a:t></a:r></a:p></dgm:t></dgm:pt>
  <dgm:pt modelId="{2}"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Analyse </a:t></a:r><a:r><a:t>data</a:t></a:r></a:p><a:p><a:r><a:t>Second line</a:t></a:r></a:p></dgm:t></dgm:pt>
  <dgm:pt modelId="{3}" type="parTrans"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/><a:lstStyle/><a:p><a:endParaRPr lang="en-US"/></a:p></dgm:t></dgm:pt>
  <dgm:pt modelId="{4}" type="pres"><dgm:prSet presAssocID="{1}"/><dgm:spPr/></dgm:pt>
  <dgm:pt modelId="{5}"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Publish</a:t></a:r></a:p></dgm:t></dgm:pt>
</dgm:ptLst></dgm:dataModel>`;

  const smartArt = `<w:p><w:r><w:drawing><wp:inline><wp:extent cx="5486400" cy="3200400"/><wp:docPr id="9" name="Diagram 9"/>
    <a:graphic><a:graphicData uri="${DGM}"><dgm:relIds r:dm="rId30" r:lo="rId31" r:qs="rId32" r:cs="rId33"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;

  it('renders SmartArt as an SVG diagram with accessible altList and zero warnings', () => {
    const doc = parseFlow(makeDocx(smartArt, { 'word/diagrams/data1.xml': strToU8(dataXml) }, `<Relationship Id="rId30" Type="${RT}/diagramData" Target="diagrams/data1.xml"/>`));
    expect(warnings(doc)).toEqual([]);
    const p = doc.sections[0]?.blocks[0];
    const img = p?.kind === 'paragraph' ? p.children.find((c) => c.kind === 'image') : undefined;
    expect(img?.kind).toBe('image');
    if (img?.kind === 'image') {
      expect(doc.assets[img.assetId]?.mimeType).toBe('image/svg+xml');
      expect(img.altList).toEqual(['Collect', 'Analyse data Second line', 'Publish']);
    }
    expect(computeDocumentIntegrity(doc).grade).toBe('verified');
  });

  it('warns when the SmartArt data part is missing', () => {
    const doc = parseFlow(makeDocx(smartArt, {}, `<Relationship Id="rId30" Type="${RT}/diagramData" Target="diagrams/data1.xml"/>`));
    expect(warnings(doc).join('\n')).toContain('UNSUPPORTED_DRAWING');
  });
});

// ---------------------------------------------------------------------------
// Legacy OLE objects
// ---------------------------------------------------------------------------

describe('DOCX legacy OLE objects', () => {
  const oleObject = (rid: string): string => `<w:p><w:r><w:object w:dxaOrig="1551" w:dyaOrig="1004">
    <v:shape id="_x0000_i1025" type="#_x0000_t75" style="width:77.25pt;height:50.25pt" o:ole=""><v:imagedata r:id="${rid}" o:title=""/></v:shape>
    <o:OLEObject Type="Embed" ProgID="Excel.Sheet.8" ShapeID="_x0000_i1025" DrawAspect="Content" ObjectID="_1" r:id="rId41"/>
  </w:object></w:r></w:p>`;

  it('emits an ImageNode for a browser-renderable preview', () => {
    const doc = parseFlow(makeDocx(oleObject('rId40'), { 'word/media/preview.png': PNG_1X1 }, `<Relationship Id="rId40" Type="${RT}/image" Target="media/preview.png"/>`));
    expect(warnings(doc)).toEqual([]);
    const image = inlines(doc).find((n) => n.kind === 'image');
    expect(image).toMatchObject({ kind: 'image', widthPt: 77.25, heightPt: 50.25 });
  });

  it('records LEGACY_OLE_OBJECT as info for EMF/WMF previews instead of a warning', () => {
    const emf = Uint8Array.from([0x01, 0x00, 0x00, 0x00, 0x6c, 0x00, 0x00, 0x00]);
    const doc = parseFlow(makeDocx(oleObject('rId40'), { 'word/media/image1.emf': emf }, `<Relationship Id="rId40" Type="${RT}/image" Target="media/image1.emf"/>`));
    expect(warnings(doc)).toEqual([]);
    expect(inlines(doc).some((n) => n.kind === 'image')).toBe(false);
    const info = doc.diagnostics.find((d) => d.code === 'LEGACY_OLE_OBJECT');
    expect(info?.severity).toBe('info');
    expect(info?.message).toContain('Excel.Sheet.8');
    expect(computeDocumentIntegrity(doc).grade).toBe('verified');
  });
});

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

describe('DOCX table cell margins and vertical text', () => {
  const table = (tblPr: string, tcPr: string): string => `<w:tbl><w:tblPr>${tblPr}</w:tblPr><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
    <w:tr><w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/>${tcPr}</w:tcPr><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc>
    <w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`;

  function firstTable(doc: FlowDocumentIR): TableBlock {
    const t = bodyBlocks(doc).find((b): b is TableBlock => b.kind === 'table');
    if (t === undefined) throw new Error('no table');
    return t;
  }

  it('inherits w:tblCellMar for all cells, lets w:tcMar override per side, and maps w:textDirection', () => {
    const body = table(
      '<w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="200" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:right w:w="240" w:type="dxa"/></w:tblCellMar>',
      '<w:tcMar><w:left w:w="400" w:type="dxa"/></w:tcMar><w:textDirection w:val="btLr"/>',
    );
    const t = firstTable(parseFlow(makeDocx(body)));
    const [a, b] = t.rows[0]?.cells ?? [];
    // 20 twips = 1pt
    expect(b?.paddingPt).toEqual({ top: 2, right: 12, bottom: 3, left: 10 });
    expect(a?.paddingPt).toEqual({ top: 2, right: 12, bottom: 3, left: 20 });
    expect(a?.textDirection).toBe('btLr');
    expect(b?.textDirection).toBeUndefined();
  });

  it('inherits table-style w:tblCellMar and maps tbRl / tbRlV, ignoring horizontal directions', () => {
    const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W}"><w:style w:type="table" w:styleId="Roomy"><w:name w:val="Roomy"/><w:tblPr><w:tblCellMar><w:left w:w="300" w:type="dxa"/><w:right w:w="300" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style></w:styles>`;
    const body = table('<w:tblStyle w:val="Roomy"/>', '<w:textDirection w:val="tbRlV"/>');
    const t = firstTable(parseFlow(makeDocx(body, { 'word/styles.xml': strToU8(styles) }, `<Relationship Id="rId50" Type="${RT}/styles" Target="styles.xml"/>`)));
    const [a, b] = t.rows[0]?.cells ?? [];
    expect(a?.paddingPt?.left).toBe(15);
    expect(b?.paddingPt?.right).toBe(15);
    expect(a?.textDirection).toBe('tbRl');

    const horizontal = firstTable(parseFlow(makeDocx(table('', '<w:textDirection w:val="lrTb"/>'))));
    expect(horizontal.rows[0]?.cells[0]?.textDirection).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Real MPL-2.0 LibreOffice corpus
// ---------------------------------------------------------------------------

function loadCorpus(name: string): FlowDocumentIR {
  return parseFlow(new Uint8Array(readFileSync(resolve(ACADEMIC_DIR, name))));
}

describe('LibreOffice DOCX corpus (tools/validation/corpus/academic/lo-docx-*)', () => {
  for (const name of ['lo-docx-chart.docx', 'lo-docx-chart-prop.docx']) {
    it(`${name}: parses a native ChartNode with series and values, verified, no warnings`, () => {
      const doc = loadCorpus(name);
      const found = charts(doc);
      expect(found).toHaveLength(1);
      const chart = found[0] as ChartNode;
      expect(chart.chartKind).toBe('column');
      expect(chart.categories.length).toBeGreaterThan(0);
      expect(chart.series.length).toBeGreaterThan(0);
      for (const s of chart.series) {
        expect(s.values.length).toBeGreaterThan(0);
        expect(s.values.every(Number.isFinite)).toBe(true);
      }
      expect(chart.widthPt).toBeGreaterThan(0);
      expect(warnings(doc)).toEqual([]);
      const integrity = computeDocumentIntegrity(doc);
      expect(integrity.grade).toBe('verified');
      expect(integrity.counts.figures).toBe(1);
      expect(integrity.wordCount).toBeGreaterThan(0);
    });
  }

  it('lo-docx-chart.docx keeps its title and theme-resolved series colors', () => {
    const chart = charts(loadCorpus('lo-docx-chart.docx'))[0] as ChartNode;
    expect(chart.title).toBe('uninspired default chart');
    expect(chart.series.map((s) => s.color)).toEqual(['#5b9bd5', '#ed7d31', '#a5a5a5']);
  });

  it('lo-docx-groupshape-textbox.docx extracts every grouped textbox', () => {
    const doc = loadCorpus('lo-docx-groupshape-textbox.docx');
    expect(texts(doc)).toEqual(['first', 'second']);
    expect(warnings(doc)).toEqual([]);
    const integrity = computeDocumentIntegrity(doc);
    expect(integrity.wordCount).toBeGreaterThan(0);
    expect(integrity.grade).toBe('verified');
  });

  it('lo-docx-groupshape-sdt.docx extracts SDT text inside a grouped textbox', () => {
    const doc = loadCorpus('lo-docx-groupshape-sdt.docx');
    expect(texts(doc).join(' ')).toContain('sdt and sdtContent inside groupshape');
    expect(warnings(doc)).toEqual([]);
    const integrity = computeDocumentIntegrity(doc);
    expect(integrity.wordCount).toBeGreaterThan(0);
    expect(integrity.grade).toBe('verified');
  });

  it('lo-docx-groupshape-picture.docx keeps the grouped picture', () => {
    const doc = loadCorpus('lo-docx-groupshape-picture.docx');
    expect(inlines(doc).filter((n) => n.kind === 'image')).toHaveLength(1);
    expect(warnings(doc)).toEqual([]);
    expect(computeDocumentIntegrity(doc).grade).toBe('verified');
  });

  it('lo-docx-embedded-chart.docx transcodes the legacy OLE EMF preview to an SVG image instead of dropping it', () => {
    const doc = loadCorpus('lo-docx-embedded-chart.docx');
    expect(warnings(doc)).toEqual([]);
    expect(doc.diagnostics.some((d) => d.code === 'LEGACY_OLE_OBJECT')).toBe(false);
    const image = inlines(doc).find((n) => n.kind === 'image');
    expect(image).toBeDefined();
    expect(doc.assets[(image as { assetId: string }).assetId]?.mimeType).toBe('image/svg+xml');
    expect(computeDocumentIntegrity(doc).grade).toBe('verified');
  });

  for (const name of ['lo-docx-btlr-textbox.docx', 'lo-docx-column-break.docx', 'lo-docx-page-borders.docx', 'lo-docx-toc.docx']) {
    it(`${name}: verified with no warnings`, () => {
      const doc = loadCorpus(name);
      expect(warnings(doc)).toEqual([]);
      expect(doc.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
      expect(computeDocumentIntegrity(doc).grade).toBe('verified');
    });
  }

  it('does not duplicate standalone pic:pic images during wpg:wgp group-shape hoisting', () => {
    expect(computeDocumentIntegrity(loadCorpus('bme-engineering-thesis.docx')).counts.figures).toBe(14);
    expect(computeDocumentIntegrity(loadCorpus('pandoc-image-textbox-caption.docx')).counts.figures).toBe(1);
  });
});
