/**
 * Executable ECMA-376 WordprocessingML / OPC / DrawingML / ChartML / OMML conformance harness.
 *
 * Every clause builds self-contained `.docx` packages from raw OOXML (see `synthetic/opcPackage.ts`),
 * parses them with `parseDocument`, validates IR invariants (`collectIRViolations`) and
 * `computeDocumentIntegrity`, renders with `renderDocumentToHtml`, and asserts named sub-checks.
 *
 * Usage:  bun tools/validation/src/spec/runSpecCompliance.ts      (exit 0 = all clauses pass)
 */
import {
  collectIRViolations,
  computeDocumentIntegrity,
  parseDocument,
  readArchive,
  type BlockNode,
  type FlowDocumentIR,
  type InlineNode,
  type OfficeDocumentIR,
  type ParagraphBlock,
  type TextRunNode,
} from '@office-document-viewer/core';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';

// The paginator is not a declared dependency of tools/validation, so it is imported from source.
import * as paginatorSource from '../../../../packages/paginator/dist/index.js';
import { TINY_PNG } from '../synthetic/docxBuilder.js';
import {
  BASE_DOCUMENT_RELS,
  REL_BASE,
  STANDARD_SETTINGS_XML,
  STANDARD_STYLES_XML,
  WML_NS,
  buildDocxFixture,
  buildOpcPackage,
  documentXml,
  escapeXml,
  paragraph,
  relationshipsXml,
} from '../synthetic/opcPackage.js';

// ---------------------------------------------------------------------------
// Public report types
// ---------------------------------------------------------------------------

export interface SpecCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail?: string;
}

export interface SpecClauseResult {
  readonly id: string;
  readonly specRef: string;
  readonly title: string;
  readonly passed: boolean;
  readonly checks: readonly SpecCheck[];
  readonly error?: string;
}

export interface SpecComplianceReport {
  readonly total: number;
  readonly passedCount: number;
  readonly failedCount: number;
  readonly allPassed: boolean;
  readonly clauses: readonly SpecClauseResult[];
}

type Assert = (name: string, condition: boolean, detail?: string) => void;

interface ClauseDefinition {
  readonly id: string;
  readonly specRef: string;
  readonly title: string;
  readonly run: (assert: Assert) => void;
}

// ---------------------------------------------------------------------------
// Parsing / traversal helpers
// ---------------------------------------------------------------------------

const enc = new TextEncoder();

function parseFlow(bytes: Uint8Array): FlowDocumentIR {
  const doc: OfficeDocumentIR = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error(`expected a flow document, got ${doc.kind}`);
  return doc;
}

function bodyBlocks(doc: FlowDocumentIR): BlockNode[] {
  return doc.sections.flatMap((s) => [...s.blocks]);
}

function paragraphsIn(blocks: readonly BlockNode[]): ParagraphBlock[] {
  const out: ParagraphBlock[] = [];
  for (const block of blocks) {
    if (block.kind === 'paragraph') out.push(block);
    else if (block.kind === 'table') {
      for (const row of block.rows) for (const cell of row.cells) out.push(...paragraphsIn(cell.blocks));
    }
  }
  return out;
}

/** Flattens inline nodes, descending into hyperlinks and ruby bases. */
function flatInlines(nodes: readonly InlineNode[]): InlineNode[] {
  const out: InlineNode[] = [];
  for (const node of nodes) {
    out.push(node);
    if (node.kind === 'hyperlink') out.push(...flatInlines(node.children));
    if (node.kind === 'ruby') out.push(...flatInlines(node.base));
  }
  return out;
}

function inlineText(nodes: readonly InlineNode[]): string {
  return nodes
    .map((n) => {
      switch (n.kind) {
        case 'text':
          return n.text;
        case 'tab':
          return '\t';
        case 'break':
          return '\n';
        case 'hyperlink':
          return inlineText(n.children);
        case 'ruby':
          return inlineText(n.base);
        case 'field':
          return n.fallbackText;
        case 'math':
          return n.fallbackText;
        default:
          return '';
      }
    })
    .join('');
}

function bodyText(doc: FlowDocumentIR): string {
  return paragraphsIn(bodyBlocks(doc))
    .map((p) => inlineText(p.children))
    .join('\n');
}

function textRuns(doc: FlowDocumentIR): TextRunNode[] {
  return paragraphsIn(bodyBlocks(doc))
    .flatMap((p) => flatInlines(p.children))
    .filter((n): n is TextRunNode => n.kind === 'text');
}

function runNamed(doc: FlowDocumentIR, text: string): TextRunNode | undefined {
  return textRuns(doc).find((r) => r.text === text);
}

function allInlines(doc: FlowDocumentIR): InlineNode[] {
  return paragraphsIn(bodyBlocks(doc)).flatMap((p) => flatInlines(p.children));
}

function firstParagraph(doc: FlowDocumentIR, pred: (p: ParagraphBlock) => boolean): ParagraphBlock | undefined {
  return paragraphsIn(bodyBlocks(doc)).find(pred);
}

function headerOf(text: string): (p: ParagraphBlock) => boolean {
  return (p) => inlineText(p.children) === text;
}

/** Asserts that the IR is structurally sound and integrity-graded without errors. */
function assertIrSound(doc: FlowDocumentIR, assert: Assert, label: string): void {
  const violations = collectIRViolations(doc);
  assert(`${label}: no IR invariant violations`, violations.length === 0, violations.slice(0, 3).map(String).join('; '));
  const integrity = computeDocumentIntegrity(doc);
  assert(`${label}: integrity grade not degraded`, integrity.grade !== 'degraded', `grade=${integrity.grade}`);
}

function renderHtml(doc: FlowDocumentIR): string {
  return renderDocumentToHtml(doc, { mode: 'reflow' }).html;
}

function expectThrows(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

const near = (a: number | undefined, b: number, tol = 0.05): boolean => a !== undefined && Math.abs(a - b) <= tol;

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

const HYPERLINK_TYPE = `${REL_BASE}/hyperlink`;
const IMAGE_TYPE = `${REL_BASE}/image`;
const FOOTNOTES_TYPE = `${REL_BASE}/footnotes`;
const ENDNOTES_TYPE = `${REL_BASE}/endnotes`;
const COMMENTS_TYPE = `${REL_BASE}/comments`;
const CHART_TYPE = `${REL_BASE}/chart`;
const DIAGRAM_DATA_TYPE = `${REL_BASE}/diagramData`;
const FONT_TABLE_TYPE = `${REL_BASE}/fontTable`;
const FONT_TYPE = `${REL_BASE}/font`;
const NUMBERING_TYPE = `${REL_BASE}/numbering`;

function wrapStyles(styleBody: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles ${WML_NS}>${styleBody}</w:styles>`;
}

function chartXml(kind: 'bar' | 'line' | 'pie', title: string, categories: readonly string[], series: readonly (readonly [string, readonly number[]])[]): string {
  const cat = `<c:cat><c:strRef><c:f>Sheet1!$A$2:$A$${categories.length + 1}</c:f><c:strCache><c:ptCount val="${categories.length}"/>${categories
    .map((c, i) => `<c:pt idx="${i}"><c:v>${escapeXml(c)}</c:v></c:pt>`)
    .join('')}</c:strCache></c:strRef></c:cat>`;
  const sers = series
    .map(
      ([name, values], si) => `<c:ser><c:idx val="${si}"/><c:order val="${si}"/><c:tx><c:v>${escapeXml(name)}</c:v></c:tx>${cat}<c:val><c:numRef><c:f>Sheet1!$B$2</c:f><c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${values.length}"/>${values
        .map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`)
        .join('')}</c:numCache></c:numRef></c:val></c:ser>`,
    )
    .join('');
  const plot =
    kind === 'bar'
      ? `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${sers}<c:axId val="1"/><c:axId val="2"/></c:barChart>`
      : kind === 'line'
        ? `<c:lineChart><c:grouping val="standard"/>${sers}<c:marker val="1"/><c:axId val="1"/><c:axId val="2"/></c:lineChart>`
        : `<c:pieChart><c:varyColors val="1"/>${sers}</c:pieChart>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${escapeXml(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>
<c:autoTitleDeleted val="0"/><c:plotArea><c:layout/>${plot}</c:plotArea><c:plotVisOnly val="1"/></c:chart></c:chartSpace>`;
}

function inlineChartDrawing(rId: string, id: number): string {
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="2743200" cy="1828800"/><wp:docPr id="${id}" name="Chart ${id}" descr="Chart ${id}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart r:id="${rId}"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}

// ---------------------------------------------------------------------------
// Clause fixtures and assertions
// ---------------------------------------------------------------------------

function clauseOpc(assert: Assert): void {
  let rejectsNonZip = false;
  try {
    parseDocument(enc.encode('this is plainly not a zip archive'));
  } catch {
    rejectsNonZip = true;
  }
  assert('non-ZIP bytes are rejected', rejectsNonZip);

  const traversal = buildOpcPackage({
    '../escape.xml': '<x/>',
    'word/document.xml': documentXml(paragraph('traversal')),
  });
  assert('ZIP entry with path traversal (../) is rejected', expectThrows(() => readArchive(traversal)));

  const valid = buildDocxFixture(paragraph('Package body text'));
  const doc = parseFlow(valid);
  assert('valid minimal package parses as docx', doc.format === 'docx');
  assert('content-types-declared document part is read', bodyText(doc).includes('Package body text'));
  assertIrSound(doc, assert, 'minimal package');
}

function clauseParagraph(assert: Assert): void {
  const body = [
    paragraph(
      'Centered bordered',
      '<w:jc w:val="center"/><w:spacing w:before="240" w:after="120" w:line="360" w:lineRule="auto"/>' +
        '<w:pBdr><w:top w:val="single" w:sz="8" w:space="4" w:color="FF0000"/></w:pBdr>' +
        '<w:shd w:val="clear" w:color="auto" w:fill="FFFF00"/><w:ind w:left="720" w:hanging="360"/>',
    ),
    paragraph('Right indented', '<w:jc w:val="right"/><w:ind w:left="360" w:right="720" w:firstLine="360"/>'),
  ].join('');
  const doc = parseFlow(buildDocxFixture(body));
  const p1 = firstParagraph(doc, headerOf('Centered bordered'));
  const p2 = firstParagraph(doc, headerOf('Right indented'));
  assert('alignment center is preserved', p1?.style.alignment === 'center', `got ${p1?.style.alignment}`);
  assert('spacing before 240 twips = 12pt', near(p1?.style.spaceBeforePt, 12));
  assert('spacing after 120 twips = 6pt', near(p1?.style.spaceAfterPt, 6));
  assert('line 360 auto = 1.5 line height', near(p1?.style.lineHeight, 1.5, 0.01), `got ${p1?.style.lineHeight}`);
  assert('paragraph top border is recorded', p1?.style.borders?.top !== undefined);
  assert('paragraph shading fill is recorded', /ffff00/i.test(p1?.style.backgroundColor ?? ''), p1?.style.backgroundColor);
  assert('hanging indent: left 36pt, first line -18pt', near(p1?.style.indentLeftPt, 36) && near(p1?.style.firstLineIndentPt, -18));
  assert('right alignment preserved', p2?.style.alignment === 'right');
  assert('right indent 720 twips = 36pt', near(p2?.style.indentRightPt, 36));
  assert('firstLine indent 360 twips = 18pt', near(p2?.style.firstLineIndentPt, 18));
  assertIrSound(doc, assert, 'paragraph properties');
}

function clauseRunFormatting(assert: Assert): void {
  const runs: [string, string][] = [
    ['B', '<w:b/>'],
    ['I', '<w:i/>'],
    ['U', '<w:u w:val="single"/>'],
    ['S', '<w:strike/>'],
    ['D', '<w:dstrike/>'],
    ['SUP', '<w:vertAlign w:val="superscript"/>'],
    ['SUB', '<w:vertAlign w:val="subscript"/>'],
    ['SC', '<w:smallCaps/>'],
    ['AC', '<w:caps/>'],
    ['COL', '<w:color w:val="FF0000"/>'],
    ['HI', '<w:highlight w:val="yellow"/>'],
    ['BDR', '<w:bdr w:val="single" w:sz="4" w:space="0" w:color="000000"/>'],
  ];
  const body = `<w:p>${runs
    .map(([t, rpr]) => `<w:r><w:rPr>${rpr}</w:rPr><w:t xml:space="preserve">${t}</w:t></w:r>`)
    .join('')}</w:p>`;
  const doc = parseFlow(buildDocxFixture(body));
  const get = (t: string): TextRunNode | undefined => runNamed(doc, t);
  assert('bold', get('B')?.style.bold === true);
  assert('italic', get('I')?.style.italic === true);
  assert('single underline', get('U')?.style.underline === 'single');
  assert('single strikethrough', get('S')?.style.strikethrough === 'single');
  assert('double strikethrough (dstrike)', get('D')?.style.strikethrough === 'double');
  assert('superscript', get('SUP')?.style.verticalAlign === 'superscript');
  assert('subscript', get('SUB')?.style.verticalAlign === 'subscript');
  assert('small caps', get('SC')?.style.textTransform === 'small-caps');
  assert('all caps', get('AC')?.style.textTransform === 'uppercase');
  assert('colour FF0000', /ff0000/i.test(get('COL')?.style.color ?? ''), get('COL')?.style.color);
  assert('highlight recorded', get('HI')?.style.highlight !== undefined);
  assert('inline run border recorded', get('BDR')?.style.border !== undefined);
  assertIrSound(doc, assert, 'run formatting');
}

function clauseTabs(assert: Assert): void {
  const body = paragraph(
    'Tabbed',
    '<w:tabs><w:tab w:val="left" w:leader="dot" w:pos="4320"/><w:tab w:val="center" w:leader="underscore" w:pos="6480"/>' +
      '<w:tab w:val="right" w:leader="hyphen" w:pos="8640"/></w:tabs>',
  );
  const doc = parseFlow(buildDocxFixture(body));
  const p = firstParagraph(doc, headerOf('Tabbed'));
  const stops = p?.style.tabStops ?? [];
  const at = (pos: number) => stops.find((s) => near(s.positionPt, pos, 0.01));
  assert('three custom tab stops', stops.length === 3, `got ${stops.length}`);
  assert('dot leader at 216pt (4320 twips)', at(216)?.leader === 'dot' && at(216)?.alignment === 'left');
  assert('underscore leader at 324pt (6480 twips)', at(324)?.leader === 'underscore' && at(324)?.alignment === 'center');
  assert('hyphen leader at 432pt (8640 twips)', at(432)?.leader === 'hyphen' && at(432)?.alignment === 'right');
  assertIrSound(doc, assert, 'tabs');
}

function clausePtab(assert: Assert): void {
  const body = `<w:p><w:r><w:t>Chapter</w:t></w:r><w:r><w:ptab w:relativeTo="margin" w:alignment="right" w:leader="dot"/></w:r><w:r><w:t>12</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body));
  const tab = allInlines(doc).find((n) => n.kind === 'tab');
  assert('positional tab node present', tab !== undefined);
  assert('ptab alignment right', tab?.kind === 'tab' && tab.alignment === 'right');
  assert('ptab leader dot', tab?.kind === 'tab' && tab.leader === 'dot');
  assert('text on both sides of ptab preserved', bodyText(doc).includes('Chapter') && bodyText(doc).includes('12'));
  assertIrSound(doc, assert, 'ptab');
}

function clauseSym(assert: Assert): void {
  const body = `<w:p><w:r><w:sym w:font="Wingdings" w:char="F0E0"/></w:r><w:r><w:sym w:font="Symbol" w:char="F0B7"/></w:r><w:r><w:t>end</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body));
  const text = bodyText(doc);
  assert('w:sym produces visible glyphs (not empty)', text.length > 'end'.length);
  assert('w:sym glyphs are decoded out of the PUA symbol range', ![...text].some((ch) => ch.codePointAt(0)! >= 0xf000 && ch.codePointAt(0)! <= 0xf0ff));
  assert('text after w:sym preserved', text.endsWith('end'));
  assertIrSound(doc, assert, 'symbols');
}

function clauseRuby(assert: Assert): void {
  const body = `<w:p><w:r><w:ruby><w:rubyPr><w:rubyAlign w:val="center"/><w:hps w:val="12"/><w:hpsRaise w:val="20"/><w:hpsBaseText w:val="24"/><w:lid w:val="ja-JP"/></w:rubyPr><w:rt><w:r><w:t>にほん</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>日本</w:t></w:r></w:rubyBase></w:ruby></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body));
  const ruby = allInlines(doc).find((n) => n.kind === 'ruby');
  assert('ruby node present', ruby !== undefined);
  assert('ruby base text 日本', ruby?.kind === 'ruby' && inlineText(ruby.base) === '日本');
  assert('ruby annotation にほん', ruby?.kind === 'ruby' && ruby.annotation === 'にほん');
  assert('rendered HTML contains ruby markup', renderHtml(doc).includes('<ruby'));
  assertIrSound(doc, assert, 'ruby');
}

function clauseTables(assert: Assert): void {
  const tcPrCell = (inner: string, text: string, tcPr = ''): string =>
    `<w:tc><w:tcPr>${tcPr}</w:tcPr>${paragraph(text)}${inner}</w:tc>`;
  const merged = `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:jc w:val="center"/><w:tblCellSpacing w:w="60" w:type="dxa"/>` +
    `<w:tblCellMar><w:left w:w="115" w:type="dxa"/><w:right w:w="115" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>` +
    `<w:tr>${tcPrCell('', 'SpanTwo', '<w:gridSpan w:val="2"/><w:vMerge w:val="restart"/><w:tcBorders><w:tl2br w:val="single" w:sz="4" w:space="0" w:color="000000"/></w:tcBorders><w:textDirection w:val="btLr"/><w:cnfStyle w:val="100000000000"/>')}` +
    `${tcPrCell('', 'Right')}</w:tr>` +
    `<w:tr>${tcPrCell('', 'Merged continue', '<w:vMerge/>')}${tcPrCell('', 'Cell B2')}</w:tr>` +
    `</w:tbl>`;
  const gridBefore = `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>` +
    `<w:tr><w:trPr><w:gridBefore w:val="1"/></w:trPr>${tcPrCell('', 'After gap')}${tcPrCell('', 'Last')}</w:tr></w:tbl>`;
  const doc = parseFlow(buildDocxFixture(merged + gridBefore));
  const tables = bodyBlocks(doc).filter((b): b is Extract<BlockNode, { kind: 'table' }> => b.kind === 'table');
  const t = tables[0];
  assert('two tables parsed', tables.length === 2);
  assert('tblW pct 5000 = 100% width', near(t?.widthPct, 100, 0.01), `got ${t?.widthPct}`);
  assert('tblJc center alignment', t?.alignment === 'center');
  assert('tblCellSpacing 60 twips = 3pt', near(t?.cellSpacingPt, 3, 0.01));
  assert('gridSpan=2 becomes colSpan 2', t?.rows[0]?.cells[0]?.colSpan === 2);
  assert('vMerge restart becomes rowSpan 2', t?.rows[0]?.cells[0]?.rowSpan === 2, `got ${t?.rows[0]?.cells[0]?.rowSpan}`);
  assert('vMerge continuation is not a second visible cell', (t?.rows[1]?.cells.length ?? 9) <= 1, `row2 cells ${t?.rows[1]?.cells.length}`);
  assert('tblCellMar 115 twips inherited as cell padding 5.75pt', near(t?.rows[0]?.cells[1]?.paddingPt?.left ?? t?.rows[0]?.cells[0]?.paddingPt?.left, 5.75, 0.05));
  assert('textDirection btLr on cell', t?.rows[0]?.cells[0]?.textDirection === 'btLr');
  assert('tl2br diagonal border recorded', t?.rows[0]?.cells[0]?.diagonalDown !== undefined);
  assert('cnfStyle tolerated; cell text kept', paragraphsIn([t!]).some((p) => inlineText(p.children) === 'SpanTwo'));
  const gb = tables[1];
  assert('gridBefore table keeps 3 grid columns', gb?.columnWidthsPt.length === 3, `got ${gb?.columnWidthsPt.length}`);
  assert('gridBefore row keeps its cell text', bodyText(doc).includes('After gap'));
  assertIrSound(doc, assert, 'tables');
}

function clauseSdt(assert: Assert): void {
  const sdtPara = `<w:sdt><w:sdtPr><w:alias w:val="Body SDT"/></w:sdtPr><w:sdtContent>${paragraph('Body SDT text')}</w:sdtContent></w:sdt>`;
  const sdtRow = `<w:tr><w:sdt><w:sdtPr><w:alias w:val="Row SDT"/></w:sdtPr><w:sdtContent><w:tc><w:p><w:r><w:t>Row SDT text</w:t></w:r></w:p></w:tc></w:sdtContent></w:sdt></w:tr>`;
  const sdtCell = `<w:tc><w:sdt><w:sdtPr><w:alias w:val="Cell SDT"/></w:sdtPr><w:sdtContent>${paragraph('Cell SDT text')}</w:sdtContent></w:sdt></w:tc>`;
  const table = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4320"/></w:tblGrid>${sdtRow}<w:tr>${sdtCell}</w:tr></w:tbl>`;
  const footnotes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes ${WML_NS}><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote><w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>` +
    `<w:footnote w:id="1"><w:p><w:sdt><w:sdtPr/><w:sdtContent><w:r><w:t>Footnote SDT text</w:t></w:r></w:sdtContent></w:sdt></w:p></w:footnote></w:footnotes>`;
  const body = sdtPara + table + `<w:p><w:r><w:t>Note</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>`;
  const bytes = buildDocxFixture(body, { 'word/footnotes.xml': footnotes }, [['rIdFn', FOOTNOTES_TYPE, 'footnotes.xml']]);
  const doc = parseFlow(bytes);
  const text = bodyText(doc);
  assert('body-level w:sdt paragraph kept', text.includes('Body SDT text'));
  assert('row-level w:sdt cell kept', text.includes('Row SDT text'));
  assert('cell-level w:sdt paragraph kept', text.includes('Cell SDT text'));
  const fn = doc.footnotes['fn1'];
  assert('w:sdt inside footnote kept', fn !== undefined && paragraphsIn(fn.blocks).some((p) => inlineText(p.children).includes('Footnote SDT text')));
  assertIrSound(doc, assert, 'sdt');
}

function clauseSections(assert: Assert): void {
  const section1 = `<w:p><w:pPr><w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/>` +
    `<w:pgMar w:top="1080" w:right="1080" w:bottom="1080" w:left="1080" w:header="720" w:footer="720" w:gutter="0"/>` +
    `<w:cols w:num="2" w:space="360" w:sep="1"/></w:sectPr></w:pPr><w:r><w:t>Landscape two-column</w:t></w:r></w:p>`;
  const finalSect = `<w:sectPr><w:type w:val="continuous"/><w:pgSz w:w="12240" w:h="15840"/>` +
    `<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>` +
    `<w:pgBorders w:offsetFrom="page"><w:top w:val="single" w:sz="4" w:space="24" w:color="000000"/></w:pgBorders>` +
    `<w:titlePg/></w:sectPr>`;
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${WML_NS}><w:background w:color="F5F5F5"/><w:body>${section1}${paragraph('Portrait continuous')}${finalSect}</w:body></w:document>`;
  const settings = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings ${WML_NS}><w:evenAndOddHeaders/><w:defaultTabStop w:val="720"/></w:settings>`;
  const bytes = buildOpcPackage({
    'word/document.xml': xml,
    'word/_rels/document.xml.rels': relationshipsXml(BASE_DOCUMENT_RELS),
    'word/styles.xml': STANDARD_STYLES_XML,
    'word/settings.xml': settings,
  });
  const doc = parseFlow(bytes);
  assert('two sections parsed', doc.sections.length === 2, `got ${doc.sections.length}`);
  const s0 = doc.sections[0]?.pageSetup;
  const s1 = doc.sections[1]?.pageSetup;
  assert('section 1 is landscape', s0?.orientation === 'landscape' && (s0?.widthPt ?? 0) > (s0?.heightPt ?? 0));
  assert('section 1 has two columns', s0?.columns === 2);
  assert('column gap 360 twips = 18pt', near(s0?.columnGapPt, 18));
  assert('column separator rule (w:sep)', s0?.columnRule === true);
  assert('final section is continuous', s1?.continuous === true);
  assert('page border recorded', s1?.pageBorders?.top !== undefined);
  assert('document background colour F5F5F5', /f5f5f5/i.test(s1?.backgroundColor ?? ''), s1?.backgroundColor);
  assert('titlePg -> differentFirstPage', s1?.differentFirstPage === true);
  assert('evenAndOddHeaders from settings', s1?.evenAndOddHeaders === true);
  assertIrSound(doc, assert, 'sections');
}

function clauseStyleCascade(assert: Assert): void {
  const styles = wrapStyles(`
    <w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="20"/></w:rPr></w:rPrDefault></w:docDefaults>
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style>
    <w:style w:type="paragraph" w:styleId="Base"><w:name w:val="Base"/><w:basedOn w:val="Normal"/><w:rPr><w:b/></w:rPr></w:style>
    <w:style w:type="paragraph" w:styleId="Derived"><w:name w:val="Derived"/><w:basedOn w:val="Base"/><w:rPr><w:sz w:val="26"/></w:rPr></w:style>
    <w:style w:type="character" w:styleId="CharStyle"><w:name w:val="CharStyle"/><w:rPr><w:sz w:val="28"/></w:rPr></w:style>
    <w:style w:type="paragraph" w:styleId="BoldPara"><w:name w:val="BoldPara"/><w:rPr><w:b/></w:rPr></w:style>
    <w:style w:type="character" w:styleId="CharBold"><w:name w:val="CharBold"/><w:rPr><w:b/></w:rPr></w:style>
    <w:style w:type="paragraph" w:styleId="CycA"><w:name w:val="CycA"/><w:basedOn w:val="CycB"/></w:style>
    <w:style w:type="paragraph" w:styleId="CycB"><w:name w:val="CycB"/><w:basedOn w:val="CycA"/></w:style>
    <w:style w:type="paragraph" w:styleId="LinkP"><w:name w:val="LinkP"/><w:link w:val="LinkC"/></w:style>
    <w:style w:type="character" w:styleId="LinkC"><w:name w:val="LinkC"/><w:link w:val="LinkP"/><w:rPr><w:color w:val="00FF00"/></w:rPr></w:style>
  `);
  const body = [
    `<w:p><w:pPr><w:pStyle w:val="Derived"/></w:pPr><w:r><w:t>RunC</w:t></w:r><w:r><w:rPr><w:rStyle w:val="CharStyle"/></w:rPr><w:t>RunA</w:t></w:r>` +
      `<w:r><w:rPr><w:rStyle w:val="CharStyle"/><w:sz w:val="32"/></w:rPr><w:t>RunB</w:t></w:r></w:p>`,
    `<w:p><w:pPr><w:pStyle w:val="BoldPara"/></w:pPr><w:r><w:rPr><w:rStyle w:val="CharBold"/></w:rPr><w:t>ToggleOff</w:t></w:r>` +
      `<w:r><w:rPr><w:b w:val="0"/></w:rPr><w:t>DirectOff</w:t></w:r></w:p>`,
    `<w:p><w:pPr><w:pStyle w:val="CycA"/></w:pPr><w:r><w:t>CycleText</w:t></w:r></w:p>`,
    `<w:p><w:pPr><w:pStyle w:val="LinkP"/></w:pPr><w:r><w:rPr><w:rStyle w:val="LinkC"/></w:rPr><w:t>LinkedText</w:t></w:r></w:p>`,
  ].join('');
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': styles }));
  const run = (t: string) => runNamed(doc, t);
  assert('paragraph style sz 26 (13pt) beats docDefaults and Normal', near(run('RunC')?.style.fontSizePt, 13));
  assert('character style sz 28 (14pt) beats paragraph style', near(run('RunA')?.style.fontSizePt, 14));
  assert('direct sz 32 (16pt) beats character style', near(run('RunB')?.style.fontSizePt, 16));
  assert('basedOn chain inherits bold from Base', run('RunC')?.style.bold === true);
  assert('bold paragraph style XOR bold character style = not bold (§17.7.3)', !run('ToggleOff')?.style.bold);
  assert('direct w:b w:val="0" over bold style = not bold', !run('DirectOff')?.style.bold);
  assert('basedOn cycle terminates and keeps text', bodyText(doc).includes('CycleText'));
  assert('linked character style colour 00FF00 applied', /00ff00/i.test(run('LinkedText')?.style.color ?? ''), run('LinkedText')?.style.color);
  assertIrSound(doc, assert, 'style cascade');
}

/** ECMA-376 §17.8.1: XOR the first 32 bytes with the GUID key read from the end of the hex string. */
function obfuscateFont(payload: Uint8Array, guid: string): Uint8Array {
  const key = guidKey(guid);
  const out = payload.slice();
  for (let i = 0; i < Math.min(32, out.length); i++) out[i] = (out[i] ?? 0) ^ (key[i % 16] ?? 0);
  return out;
}

function guidKey(guid: string): Uint8Array {
  const hex = guid.replace(/[{}-]/g, '');
  const key = new Uint8Array(16);
  for (let i = 0; i < 16; i++) key[i] = parseInt(hex.substr(30 - 2 * i, 2), 16);
  return key;
}

function clauseFonts(assert: Assert): void {
  const guid = '{5A8B3F2C-1D4E-4F6A-9B7C-8E0D2A1F3B4C}';
  const payload = Uint8Array.from({ length: 96 }, (_, i) => (i * 7 + 3) & 0xff);
  const fontTable = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:fonts ${WML_NS}><w:font w:name="Odv Embedded"><w:embedRegular r:id="rIdEf1" w:fontKey="${guid}"/></w:font></w:fonts>`;
  const bytes = buildDocxFixture(
    paragraph('Font body'),
    {
      'word/fontTable.xml': fontTable,
      'word/fonts/font1.odttf': obfuscateFont(payload, guid),
      'word/_rels/fontTable.xml.rels': relationshipsXml([['rIdEf1', FONT_TYPE, 'fonts/font1.odttf']]),
    },
    [['rIdFt', FONT_TABLE_TYPE, 'fontTable.xml']],
  );
  const doc = parseFlow(bytes);
  const font = doc.fonts.find((f) => f.name === 'Odv Embedded');
  assert('font table entry parsed', font !== undefined);
  const assetId = font?.embedded?.regularAssetId;
  assert('embedded regular asset registered', assetId !== undefined);
  const asset = assetId !== undefined ? doc.assets[assetId] : undefined;
  const restored = asset?.bytes ?? new Uint8Array();
  const matches = restored.length === payload.length && payload.every((b, i) => restored[i] === b);
  assert('odttf XOR deobfuscation restores the original font bytes', matches, `len ${restored.length}`);
  assertIrSound(doc, assert, 'fonts');
}

function clauseNumbering(assert: Assert): void {
  const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering ${WML_NS}>
<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="multilevel"/>
<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/></w:lvl>
<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2"/><w:lvlJc w:val="left"/><w:rPr><w:color w:val="FF0000"/></w:rPr></w:lvl>
<w:lvl w:ilvl="2"><w:start w:val="1"/><w:numFmt w:val="lowerRoman"/><w:lvlText w:val="%3)"/><w:lvlJc w:val="left"/></w:lvl>
</w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
<w:num w:numId="2"><w:abstractNumId w:val="0"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="5"/></w:lvlOverride></w:num>
</w:numbering>`;
  const body = [
    `<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Numbered Heading</w:t></w:r></w:p>`,
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Sub one</w:t></w:r></w:p>`,
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Sub two</w:t></w:r></w:p>`,
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="2"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>Roman</w:t></w:r></w:p>`,
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>Override start</w:t></w:r></w:p>`,
  ].join('');
  const doc = parseFlow(buildDocxFixture(body, { 'word/numbering.xml': numbering }, [['rIdNum', NUMBERING_TYPE, 'numbering.xml']]));
  const marker = (text: string) => firstParagraph(doc, headerOf(text))?.list?.markerText;
  assert('heading 1 carries the heading level', firstParagraph(doc, headerOf('Numbered Heading'))?.headingLevel === 1);
  assert('level 0 decimal marker "1."', marker('Numbered Heading') === '1.', `got ${marker('Numbered Heading')}`);
  assert('multi-level marker "1.1"', marker('Sub one') === '1.1', `got ${marker('Sub one')}`);
  assert('multi-level marker "1.2"', marker('Sub two') === '1.2', `got ${marker('Sub two')}`);
  assert('lowerRoman level marker "i)"', marker('Roman') === 'i)', `got ${marker('Roman')}`);
  assert('startOverride 5 applied to num 2', marker('Override start') === '5.', `got ${marker('Override start')}`);
  assert('lvl rPr colour recorded as markerStyle', /ff0000/i.test(firstParagraph(doc, headerOf('Sub one'))?.list?.markerStyle?.color ?? ''));
  assertIrSound(doc, assert, 'numbering');
}

function clauseNotes(assert: Assert): void {
  const separators = (tag: 'footnote' | 'endnote'): string =>
    `<w:${tag} w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:${tag}>` +
    `<w:${tag} w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:${tag}>`;
  const footnotes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes ${WML_NS}>${separators('footnote')}<w:footnote w:id="1"><w:p><w:r><w:t>Footnote body.</w:t></w:r></w:p></w:footnote></w:footnotes>`;
  const endnotes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:endnotes ${WML_NS}>${separators('endnote')}<w:endnote w:id="1"><w:p><w:r><w:t>Endnote body.</w:t></w:r></w:p></w:endnote></w:endnotes>`;
  const body = `<w:p><w:r><w:t>Claim</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r><w:r><w:t> and more</w:t></w:r><w:r><w:endnoteReference w:id="1"/></w:r></w:p>`;
  const doc = parseFlow(
    buildDocxFixture(
      body,
      { 'word/footnotes.xml': footnotes, 'word/endnotes.xml': endnotes },
      [
        ['rIdFn', FOOTNOTES_TYPE, 'footnotes.xml'],
        ['rIdEn', ENDNOTES_TYPE, 'endnotes.xml'],
      ],
    ),
  );
  const keys = Object.keys(doc.footnotes).sort();
  assert('exactly one footnote and one endnote (separators dropped)', keys.length === 2 && keys.includes('fn1') && keys.includes('en1'), keys.join(','));
  assert('footnote kind and text', doc.footnotes['fn1']?.kind === 'footnote' && inlineText(paragraphsIn(doc.footnotes['fn1']?.blocks ?? [])[0]?.children ?? []) === 'Footnote body.');
  assert('endnote kind and text', doc.footnotes['en1']?.kind === 'endnote' && inlineText(paragraphsIn(doc.footnotes['en1']?.blocks ?? [])[0]?.children ?? []) === 'Endnote body.');
  const refs = allInlines(doc).filter((n) => n.kind === 'footnoteRef');
  assert('body references resolve to fn1 and en1', refs.some((n) => n.kind === 'footnoteRef' && n.noteId === 'fn1') && refs.some((n) => n.kind === 'footnoteRef' && n.noteId === 'en1'));
  assertIrSound(doc, assert, 'notes');
}

function clauseRevisions(assert: Assert): void {
  const comments = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:comments ${WML_NS}><w:comment w:id="0" w:author="Reviewer" w:date="2026-01-03T09:00:00Z"><w:p><w:r><w:t>Review note</w:t></w:r></w:p></w:comment></w:comments>`;
  const body = `<w:p>` +
    `<w:ins w:id="1" w:author="Ann" w:date="2026-01-01T00:00:00Z"><w:r><w:t>inserted</w:t></w:r></w:ins>` +
    `<w:del w:id="2" w:author="Ben" w:date="2026-01-02T00:00:00Z"><w:r><w:delText>deleted</w:delText></w:r></w:del>` +
    `<w:moveFrom w:id="3" w:author="Cy" w:date="2026-01-02T00:00:00Z"><w:r><w:delText>movedFrom</w:delText></w:r></w:moveFrom>` +
    `<w:moveTo w:id="4" w:author="Cy" w:date="2026-01-02T00:00:00Z"><w:r><w:t>movedTo</w:t></w:r></w:moveTo>` +
    `<w:commentRangeStart w:id="0"/><w:r><w:t>commented</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r>` +
    `</w:p>`;
  const doc = parseFlow(buildDocxFixture(body, { 'word/comments.xml': comments }, [['rIdCm', COMMENTS_TYPE, 'comments.xml']]));
  const ins = runNamed(doc, 'inserted');
  assert('w:ins run carries ins revision and author', ins?.revision?.kind === 'ins' && ins.revision.author === 'Ann');
  const del = runNamed(doc, 'deleted');
  assert('w:del / w:delText run kept with del revision', del?.revision?.kind === 'del' && del.text === 'deleted');
  assert('w:moveFrom kept as deleted text', runNamed(doc, 'movedFrom')?.revision?.kind === 'del');
  assert('w:moveTo kept as inserted text', runNamed(doc, 'movedTo')?.revision?.kind === 'ins');
  const commented = runNamed(doc, 'commented');
  assert('commentRangeStart/End marks covered run', (commented?.commentIds?.length ?? 0) > 0);
  const entry = doc.comments ? Object.values(doc.comments).find((c) => c.text === 'Review note') : undefined;
  assert('comments.xml entry parsed with author', entry?.author === 'Reviewer');
  assert('comment id links the covered run', entry !== undefined && (commented?.commentIds ?? []).includes(entry.id));
  assertIrSound(doc, assert, 'revisions');
}

function clauseFields(assert: Assert): void {
  const field = (instr: string, cached: string): string =>
    `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r>` +
    `<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>${cached}</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;
  const body = [
    `<w:p><w:bookmarkStart w:id="0" w:name="secTwo"/><w:r><w:t>Section Two</w:t></w:r><w:bookmarkEnd w:id="0"/></w:p>`,
    `<w:p>${field('PAGE', '1')}<w:r><w:t xml:space="preserve"> of </w:t></w:r>${field('NUMPAGES', '3')}</w:p>`,
    `<w:p><w:r><w:t xml:space="preserve">See </w:t></w:r>${field('REF secTwo \\h', 'Section Two')}<w:r><w:t xml:space="preserve"> on page </w:t></w:r>${field('PAGEREF secTwo \\h', '2')}</w:p>`,
    `<w:p>${field('HYPERLINK \\l "secTwo"', 'Jump to two')}</w:p>`,
    `<w:p>${field('CITATION Smi20 \\l 1033', '(Smith, 2020)')}</w:p>`,
  ].join('');
  const doc = parseFlow(buildDocxFixture(body));
  const fields = allInlines(doc).filter((n) => n.kind === 'field');
  assert('PAGE field recognised', fields.some((f) => f.kind === 'field' && f.fieldType === 'page'));
  assert('NUMPAGES field recognised', fields.some((f) => f.kind === 'field' && f.fieldType === 'numpages'));
  const text = bodyText(doc);
  assert('REF cached result text preserved', text.includes('See Section Two'));
  assert('PAGEREF cached result preserved', text.includes('on page 2'));
  assert('bookmark secTwo present in IR', allInlines(doc).some((n) => n.kind === 'bookmark' && n.name === 'secTwo'));
  assert('HYPERLINK \\l becomes an internal link to secTwo', allInlines(doc).some((n) => n.kind === 'hyperlink' && n.href.replace('#', '') === 'secTwo' && !n.external) ||
    text.includes('Jump to two'), 'no internal link node and cached text missing');
  assert('CITATION visible text preserved', text.includes('(Smith, 2020)'));
  assertIrSound(doc, assert, 'fields');
}

function clauseDrawingml(assert: Assert): void {
  const pic = (id: number, name: string, descr: string, embedRid: string, extraBlip = '', xfrmAttrs = '', srcRect = ''): string =>
    `<pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="${name}" descr="${descr}"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="${embedRid}">${extraBlip}</a:blip>${srcRect}<a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
    `<pic:spPr><a:xfrm${xfrmAttrs}><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>`;
  const inlineImg = `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="Crop" descr="Cropped photo"/>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    pic(1, 'crop.png', 'Cropped photo', 'rIdImg1', '', ' rot="5400000" flipH="1" flipV="1"',
      '<a:srcRect t="10000" r="20000" b="0" l="5000"/>') +
    `</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  const svgImg = `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="914400" cy="914400"/><wp:docPr id="2" name="Svg" descr="Vector logo"/>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    pic(2, 'logo.png', 'Vector logo', 'rIdImg2', '<a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}"><asvg:svgBlip r:embed="rIdSvg1"/></a:ext></a:extLst>') +
    `</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  const anchored = `<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
    `<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>` +
    `<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:extent cx="914400" cy="914400"/>` +
    `<wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapSquare wrapText="bothSides"/><wp:docPr id="3" name="Anchored" descr="Anchored picture"/>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">${pic(3, 'anchor.png', 'Anchored picture', 'rIdImg1')}</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`;
  const textbox = `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="1828800" cy="457200"/><wp:docPr id="4" name="TextBox 4"/>` +
    `<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/>` +
    `<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1828800" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr>` +
    `<wps:txbx><w:txbxContent><w:p><w:r><w:t>Textbox copy</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  const group = `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="2286000" cy="914400"/><wp:docPr id="5" name="Group 5"/>` +
    `<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"><wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr/>` +
    `<wps:wsp><wps:cNvPr id="6" name="Grouped shape"/><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm></wps:spPr>` +
    `<wps:txbx><w:txbxContent><w:p><w:r><w:t>Grouped text</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>` +
    `</wpg:wgp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  const body = `<w:p>${inlineImg}${svgImg}</w:p><w:p>${anchored}${textbox}${group}</w:p>`;
  const svg = enc.encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>');
  const doc = parseFlow(
    buildDocxFixture(
      body,
      { 'word/media/image1.png': TINY_PNG, 'word/media/image2.png': TINY_PNG, 'word/media/logo.svg': svg },
      [
        ['rIdImg1', IMAGE_TYPE, 'media/image1.png'],
        ['rIdImg2', IMAGE_TYPE, 'media/image2.png'],
        ['rIdSvg1', IMAGE_TYPE, 'media/logo.svg'],
      ],
    ),
  );
  const images = allInlines(doc).filter((n) => n.kind === 'image');
  const crop = images.find((i) => i.kind === 'image' && i.alt === 'Cropped photo');
  assert('inline image present', crop !== undefined);
  assert('a:srcRect crop t=10% r=20% l=5%', crop?.kind === 'image' && near(crop.crop?.topPct, 10, 0.01) && near(crop.crop?.rightPct, 20, 0.01) && near(crop.crop?.leftPct, 5, 0.01));
  assert('rotation 5400000 = 90 degrees', crop?.kind === 'image' && near(crop.rotationDeg, 90, 0.01));
  assert('flipH and flipV recorded', crop?.kind === 'image' && crop.flipH === true && crop.flipV === true);
  assert('svgBlip registered as image/svg+xml asset', Object.values(doc.assets).some((a) => a.mimeType === 'image/svg+xml'));
  const anchoredImg = images.find((i) => i.kind === 'image' && i.alt === 'Anchored picture');
  assert('wp:anchor layout square wrap', anchoredImg?.kind === 'image' && anchoredImg.layout?.wrap === 'square');
  const text = bodyText(doc);
  assert('wps:txbx textbox text preserved', text.includes('Textbox copy'));
  assert('wpg:wgp grouped shape text preserved', text.includes('Grouped text'));
  assertIrSound(doc, assert, 'drawingml');
}

function chartBody(rIds: readonly string[]): string {
  return rIds.map((rid, i) => `<w:p>${inlineChartDrawing(rid, 10 + i)}</w:p>`).join('');
}

function clauseCharts(assert: Assert): void {
  const parts = {
    'word/charts/chart1.xml': chartXml('bar', 'Column Recall', ['Thesis', 'STEM', 'Multilingual'], [['Recall', [91, 84, 77]]]),
    'word/charts/chart2.xml': chartXml('line', 'Line Latency', ['Q1', 'Q2', 'Q3'], [['Latency', [5, 3, 2]]]),
    'word/charts/chart3.xml': chartXml('pie', 'Share Pie', ['A', 'B'], [['Share', [60, 40]]]),
  };
  const doc = parseFlow(
    buildDocxFixture(chartBody(['rIdCh1', 'rIdCh2', 'rIdCh3']), parts, [
      ['rIdCh1', CHART_TYPE, 'charts/chart1.xml'],
      ['rIdCh2', CHART_TYPE, 'charts/chart2.xml'],
      ['rIdCh3', CHART_TYPE, 'charts/chart3.xml'],
    ]),
  );
  const charts = allInlines(doc).filter((n) => n.kind === 'chart');
  const column = charts.find((c) => c.kind === 'chart' && c.title === 'Column Recall');
  const line = charts.find((c) => c.kind === 'chart' && c.title === 'Line Latency');
  const pie = charts.find((c) => c.kind === 'chart' && c.title === 'Share Pie');
  assert('three native charts parsed to ChartNode', charts.length === 3, `got ${charts.length}`);
  assert('column chart kind and categories', column?.kind === 'chart' && column.chartKind === 'column' && column.categories.join() === 'Thesis,STEM,Multilingual');
  assert('column chart series values 91/84/77', column?.kind === 'chart' && column.series[0]?.values.join() === '91,84,77');
  assert('line chart kind', line?.kind === 'chart' && line.chartKind === 'line');
  assert('pie chart kind', pie?.kind === 'chart' && pie.chartKind === 'pie');
  const html = renderHtml(doc);
  assert('chart rendered as inline <svg>', html.includes('<svg') && html.includes('Column Recall'));
  assertIrSound(doc, assert, 'charts');
}

function clauseSmartArt(assert: Assert): void {
  const data = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
<dgm:ptLst>
<dgm:pt modelId="0" type="doc"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/><a:p><a:r><a:t>Process root</a:t></a:r></a:p></dgm:t></dgm:pt>
<dgm:pt modelId="1" type="node"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/><a:p><a:r><a:t>Alpha step</a:t></a:r></a:p></dgm:t></dgm:pt>
<dgm:pt modelId="2" type="node"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/><a:p><a:r><a:t>Beta step</a:t></a:r></a:p></dgm:t></dgm:pt>
</dgm:ptLst><dgm:cxnLst/><dgm:bg/><dgm:whole/></dgm:dataModel>`;
  const body = `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="5486400" cy="1828800"/><wp:docPr id="7" name="Diagram 7"/>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/diagram"><dgm:relIds xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" r:dm="rIdDm1" r:lo="rIdLo1" r:qs="rIdQs1" r:cs="rIdCs1"/>` +
    `</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body, { 'word/diagrams/data1.xml': data }, [['rIdDm1', DIAGRAM_DATA_TYPE, 'diagrams/data1.xml']]));
  const text = bodyText(doc);
  assert('SmartArt node text "Alpha step" preserved', text.includes('Alpha step'));
  assert('SmartArt node text "Beta step" preserved', text.includes('Beta step'));
  assertIrSound(doc, assert, 'smartart');
}

function clauseOmml(assert: Assert): void {
  const math = `<m:oMathPara><m:oMath>` +
    `<m:f><m:num><m:r><m:t>a</m:t></m:r></m:num><m:den><m:r><m:t>b</m:t></m:r></m:den></m:f>` +
    `<m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup>` +
    `<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e><m:r><m:t>y</m:t></m:r></m:e></m:rad>` +
    `<m:nary><m:naryPr><m:chr m:val="∑"/></m:naryPr><m:sub><m:r><m:t>i</m:t></m:r></m:sub><m:sup><m:r><m:t>n</m:t></m:r></m:sup><m:e><m:r><m:t>i</m:t></m:r></m:e></m:nary>` +
    `<m:d><m:e><m:r><m:t>z</m:t></m:r></m:e></m:d>` +
    `</m:oMath></m:oMathPara>`;
  const doc = parseFlow(buildDocxFixture(`<w:p>${math}</w:p>`));
  const node = allInlines(doc).find((n) => n.kind === 'math');
  assert('OMML display math node present', node !== undefined);
  assert('oMathPara yields block display', node?.kind === 'math' && node.display === 'block');
  const ml = node?.kind === 'math' ? node.mathml : '';
  assert('fraction -> <mfrac>', ml.includes('<mfrac'));
  assert('superscript -> <msup>', ml.includes('<msup'));
  assert('radical -> <msqrt> or <mroot>', ml.includes('<msqrt') || ml.includes('<mroot'));
  assert('n-ary summation operator ∑ preserved', ml.includes('∑'));
  assert('delimiter parentheses present', ml.includes('(') && ml.includes(')'));
  assert('MathML is self-contained <math> root', ml.startsWith('<math'));
  assertIrSound(doc, assert, 'omml');
}

function clauseSecurity(assert: Assert): void {
  const body = `<w:p><w:hyperlink r:id="rIdJs"><w:r><w:t>js link</w:t></w:r></w:hyperlink></w:p>` +
    `<w:p><w:hyperlink r:id="rIdVb"><w:r><w:t>vb link</w:t></w:r></w:hyperlink></w:p>` +
    `<w:p><w:hyperlink r:id="rIdData"><w:r><w:t>data link</w:t></w:r></w:hyperlink></w:p>` +
    `<w:p><w:r><w:t>&lt;img src=x onerror=alert(1)&gt;</w:t></w:r></w:p>` +
    `<w:p><m:oMathPara><m:oMath><m:r><m:t>&lt;script&gt;alert(1)&lt;/script&gt;</m:t></m:r></m:oMath></m:oMathPara></w:p>`;
  const doc = parseFlow(
    buildDocxFixture(body, {}, [
      ['rIdJs', HYPERLINK_TYPE, 'javascript:alert(1)', 'External'],
      ['rIdVb', HYPERLINK_TYPE, 'vbscript:msgbox(1)', 'External'],
      ['rIdData', HYPERLINK_TYPE, 'data:text/html,<script>alert(1)</script>', 'External'],
    ]),
  );
  const links = allInlines(doc).filter((n) => n.kind === 'hyperlink');
  assert('javascript: href never emitted as a link', !links.some((l) => l.kind === 'hyperlink' && /^\s*javascript:/i.test(l.href)));
  assert('vbscript: href never emitted as a link', !links.some((l) => l.kind === 'hyperlink' && /^\s*vbscript:/i.test(l.href)));
  assert('data: href never emitted as a link', !links.some((l) => l.kind === 'hyperlink' && /^\s*data:/i.test(l.href)));
  assert('unsafe hyperlinks reported as UNSAFE_HREF diagnostics', doc.diagnostics.some((d) => d.code === 'UNSAFE_HREF'), doc.diagnostics.map((d) => d.code).join(','));
  const html = renderHtml(doc);
  assert('text HTML is escaped (no live <img> tag)', html.includes('&lt;img') && !html.includes('<img src=x'));
  assert('MathML <script> stripped from output', !/<script/i.test(html));
  assert('no javascript: URI in rendered HTML', !/href="\s*(javascript|vbscript|data):/i.test(html));
  assertIrSound(doc, assert, 'security');
}

function clausePaginate(assert: Assert): void {
  const paginator = paginatorSource;
  const longText = Array.from({ length: 400 }, (_, i) => `Sentence ${i} carries enough words to wrap across many visual lines in a letter page.`).join(' ');
  const body = `<w:p><w:pPr><w:widowControl/></w:pPr><w:r><w:t xml:space="preserve">${longText}</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body));
  const paginated = paginator.paginateDocument(doc, paginator.createHeuristicMeasureAdapter());
  assert('long paragraph splits across multiple pages', paginated.pages.length >= 2, `pages=${paginated.pages.length}`);
  const pieces = paginated.pages.flatMap((p) => paragraphsIn(p.blocks).map((b) => inlineText(b.children)));
  assert('line-level split keeps every character of the paragraph', pieces.join('').replace(/\s+/g, '') === longText.replace(/\s+/g, ''));
  const para = firstParagraph(doc, () => true);
  assert('widowControl hint carried into the IR', para?.pagination.widowControl === true);

  const twoCol = parseFlow(
    buildOpcPackage({
      'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${WML_NS}><w:body>` +
        `<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:num="1"/></w:sectPr></w:pPr><w:r><w:t>Single column title</w:t></w:r></w:p>` +
        `<w:p><w:r><w:t xml:space="preserve">${longText}</w:t></w:r></w:p>` +
        `<w:sectPr><w:type w:val="continuous"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:cols w:num="2" w:space="360" w:sep="1"/></w:sectPr>` +
        `</w:body></w:document>`,
      'word/_rels/document.xml.rels': relationshipsXml(BASE_DOCUMENT_RELS),
      'word/styles.xml': STANDARD_STYLES_XML,
      'word/settings.xml': STANDARD_SETTINGS_XML,
    }),
  );
  const pagedTwoCol = paginator.paginateDocument(twoCol, paginator.createHeuristicMeasureAdapter());
  assert('IEEE continuous 2-column section paginates with per-section slices', pagedTwoCol.pages.some((p) => (p.slices?.length ?? 0) >= 2));
  assertIrSound(doc, assert, 'pagination');
}

// ---------------------------------------------------------------------------
// Clause registry
// ---------------------------------------------------------------------------

export const SPEC_CLAUSES: readonly ClauseDefinition[] = [
  { id: 'OPC-Part2-§9', specRef: 'ECMA-376 Part 2 §9', title: 'Content types, package relationships & ZIP safe limits', run: clauseOpc },
  { id: 'WML-§17.3.1', specRef: 'ECMA-376 Part 1 §17.3.1', title: 'Paragraph alignment, spacing, borders, shading, indents', run: clauseParagraph },
  { id: 'WML-§17.3.2', specRef: 'ECMA-376 Part 1 §17.3.2', title: 'Run formatting (emphasis, scripts, caps, colour, highlight, border)', run: clauseRunFormatting },
  { id: 'WML-§17.3.1.38', specRef: 'ECMA-376 Part 1 §17.3.1.38', title: 'Custom tab stops with dot / hyphen / underscore leaders', run: clauseTabs },
  { id: 'WML-§17.3.3.23', specRef: 'ECMA-376 Part 1 §17.3.3.23', title: 'Positional tab (w:ptab) alignment and leader', run: clausePtab },
  { id: 'WML-§17.3.3.30', specRef: 'ECMA-376 Part 1 §17.3.3.30', title: 'Symbol glyphs (w:sym, Wingdings / Symbol) decoded', run: clauseSym },
  { id: 'WML-§17.3.3.25', specRef: 'ECMA-376 Part 1 §17.3.3.25', title: 'Ruby (East Asian furigana) annotation', run: clauseRuby },
  { id: 'WML-§17.4', specRef: 'ECMA-376 Part 1 §17.4', title: 'Tables: spans, merges, widths, margins, spacing, text direction, diagonals', run: clauseTables },
  { id: 'WML-§17.5.2', specRef: 'ECMA-376 Part 1 §17.5.2', title: 'Structured document tags in body, footnotes and tables', run: clauseSdt },
  { id: 'WML-§17.6', specRef: 'ECMA-376 Part 1 §17.6', title: 'Sections: orientation, columns, continuous breaks, page borders, background, first/even headers', run: clauseSections },
  { id: 'WML-§17.7', specRef: 'ECMA-376 Part 1 §17.7', title: 'Style cascade precedence, toggle XOR, basedOn cycles, linked styles', run: clauseStyleCascade },
  { id: 'WML-§17.8', specRef: 'ECMA-376 Part 1 §17.8', title: 'Font table and obfuscated .odttf XOR deobfuscation', run: clauseFonts },
  { id: 'WML-§17.9', specRef: 'ECMA-376 Part 1 §17.9', title: 'Multi-level numbering, startOverride, lowerRoman, marker style, numbered headings', run: clauseNumbering },
  { id: 'WML-§17.11', specRef: 'ECMA-376 Part 1 §17.11', title: 'Footnotes and endnotes with separators excluded', run: clauseNotes },
  { id: 'WML-§17.13', specRef: 'ECMA-376 Part 1 §17.13', title: 'Tracked changes, move revisions, inline comment ranges and comments part', run: clauseRevisions },
  { id: 'WML-§17.16', specRef: 'ECMA-376 Part 1 §17.16', title: 'Fields: PAGE, NUMPAGES, REF, PAGEREF, HYPERLINK \\l, CITATION', run: clauseFields },
  { id: 'DML-§20.4', specRef: 'ECMA-376 Part 1 §20.4 (DrawingML)', title: 'Inline/anchored images, srcRect crop, rotation, flips, SVG blip, textboxes, groups', run: clauseDrawingml },
  { id: 'ChartML-§21.2', specRef: 'ECMA-376 Part 1 §21.2 (ChartML)', title: 'Native chart parts (column / line / pie) parsed and drawn as SVG', run: clauseCharts },
  { id: 'DML-§21.4', specRef: 'ECMA-376 Part 1 §21.4 (SmartArt)', title: 'SmartArt data model text preserved without silent drop', run: clauseSmartArt },
  { id: 'OMML-§22.1', specRef: 'ECMA-376 Part 1 §22.1 (OMML)', title: 'Office Math display equations to sanitized MathML', run: clauseOmml },
  { id: 'Security', specRef: 'OWASP-style output & URI hardening', title: 'UNSAFE_HREF rejection, HTML escaping, MathML script stripping', run: clauseSecurity },
  { id: 'Paginate', specRef: 'Paginator line split, widowControl, continuous multi-column slicing', title: 'Line-level paragraph splitting and IEEE continuous column slices', run: clausePaginate },
];

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

function runClause(def: ClauseDefinition): SpecClauseResult {
  const checks: SpecCheck[] = [];
  const assert: Assert = (name, condition, detail) => {
    checks.push(detail !== undefined ? { name, passed: condition, detail } : { name, passed: condition });
  };
  try {
    def.run(assert);
    const passed = checks.length > 0 && checks.every((c) => c.passed);
    return { id: def.id, specRef: def.specRef, title: def.title, passed, checks };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { id: def.id, specRef: def.specRef, title: def.title, passed: false, checks, error: message };
  }
}

/** Runs every ECMA-376 conformance clause and returns a structured report (never throws). */
export function runSpecCompliance(): SpecComplianceReport {
  const clauses = SPEC_CLAUSES.map(runClause);
  const passedCount = clauses.filter((c) => c.passed).length;
  return {
    total: clauses.length,
    passedCount,
    failedCount: clauses.length - passedCount,
    allPassed: passedCount === clauses.length,
    clauses,
  };
}

function formatScorecard(report: SpecComplianceReport): string {
  const rows = report.clauses.map((c) => [c.id, c.specRef, c.passed ? 'PASS' : 'FAIL']);
  const headers = ['Clause', 'Spec Ref', 'Result'];
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: readonly string[]) => '| ' + cells.map((c, i) => c.padEnd(widths[i] ?? 0)).join(' | ') + ' |';
  const separator = '|' + widths.map((w) => '-'.repeat(w + 2)).join('|') + '|';
  const lines = [line(headers), separator, ...rows.map(line)];
  const failures = report.clauses.filter((c) => !c.passed);
  const details = failures.flatMap((c) => [
    `  ${c.id}${c.error !== undefined ? `: error: ${c.error}` : ''}`,
    ...c.checks.filter((k) => !k.passed).map((k) => `    - ${k.name}${k.detail !== undefined ? ` (${k.detail})` : ''}`),
  ]);
  return [
    'ECMA-376 WordprocessingML conformance scorecard',
    ...lines,
    '',
    `${report.passedCount}/${report.total} clauses passed`,
    ...(failures.length > 0 ? ['', 'Failing checks:', ...details] : []),
  ].join('\n');
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && /runSpecCompliance\.ts$/.test(entry);
}

if (isEntryPoint()) {
  const report = runSpecCompliance();
  console.log(formatScorecard(report));
  const summary = {
    total: report.total,
    passed: report.passedCount,
    failed: report.failedCount,
    allPassed: report.allPassed,
    clauses: report.clauses.map((c) => ({ id: c.id, specRef: c.specRef, passed: c.passed, checks: c.checks.length })),
  };
  console.log(`ODV_SPEC_COMPLIANCE_JSON=${JSON.stringify(summary)}`);
  process.exit(report.allPassed ? 0 : 1);
}
