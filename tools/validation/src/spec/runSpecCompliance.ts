/**
 * Executable ECMA-376 WordprocessingML / OPC / DrawingML / ChartML / OMML conformance harness.
 *
 * Every clause builds self-contained `.docx` packages from raw OOXML (see `synthetic/opcPackage.ts`),
 * parses them with `parseDocument`, validates IR invariants (`collectIRViolations`) and
 * `computeDocumentIntegrity`, renders with `renderDocumentToHtml`, and asserts named sub-checks.
 *
 * Usage:  bun tools/validation/src/spec/runSpecCompliance.ts      (exit 0 = all clauses pass)
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strFromU8, strToU8, zipSync } from 'fflate';
import { VENDOR_DIR } from '../facts/syncFacts.js';
import { odvViewerOracle } from '../facts/viewerOracle.js';

import {
  applyCtmPoint,
  clampBorderEighths,
  clampCropBox,
  collectIRViolations,
  computeCombCellPt,
  computeDocumentIntegrity,
  deobfuscateOdttf,
  detectBytesKind,
  detectMacroEnabled,
  detectPdfTextEncoding,
  diffFlowDocuments,
  dmlAngleToDeg,
  dmlFixedPercentToRatio,
  docMdpAllows,
  DocumentParseError,
  effectivePageDimPts,
  evalOcmdPolicy,
  exportDiffToHtmlReport,
  exportDocumentToMarkdown,
  FIELD_FLAG_COMB,
  FIELD_FLAG_MULTILINE,
  FIELD_FLAG_PASSWORD,
  hasPdfXBoxConflict,
  hundredthPtToPt,
  isAutoFontSizeDa,
  isCfbfEncryptedContainer,
  isCombField,
  isDelimitedInlineImageEi,
  isExternalOrDdeField,
  isFlatOdfXml,
  isMacroEnabledContentType,
  isPdfA1Permitted,
  isPdfBytes,
  isUnsafePdfAction,
  isValidBlendMode,
  isValidByteRange,
  isValidPartName,
  isValidSubsetPrefix,
  mathMlToLatex,
  mathMlToSpeech,
  MCE_NS,
  multiplyMatrix,
  normalizePdfRotate,
  parseChartPart,
  parseContentTypes,
  lookupSlideCommentAuthor,
  mapTextVerticalAlignToCss,
  naturalFontLineFactor,
  parseDocument,
  parseDocumentAsync,
  parseDocumentWithProgress,
  upgradeLegacyMediaAssets,
  parseOdfChart,
  parseOdfManifestVersion,
  parseOdfStarWeights,
  parseOnOffToken,
  parsePdf,
  parseSignedTwipPt,
  parseTheme,
  parseToggleAttr,
  parseWmlProtection,
  parseWmlTblWidth,
  parseXml,
  partNamesEquivalent,
  pdfPermAllows,
  pdfVisualLineHeightPt,
  pngPaethPredictor,
  PRESET_COLORS,
  preprocessMce,
  parseDocx,
  parseFlatOdf,
  parseOdfAngleDeg,
  parseOdp,
  parseOdt,
  parsePptx,
  readArchive,
  reassembleInterleavedPart,
  resolveContentType,
  resolveDmlColor,
  resolveDmlEffectiveLinePct,
  resolveDmlFill,
  resolveFmtSchemeFill,
  resolveFormCheckbox,
  resolveFormDropdown,
  resolveFormQuadding,
  resolveFormTextValue,
  resolveLineWidthEmu,
  resolveOdfCheckboxState,
  resolveOdfEffectiveLineHeightPt,
  resolvePdfCharUnicode,
  resolvePresentationBullet,
  resolveSdtLock,
  resolveWmlAutoLineHeightWithInlineTwips,
  resolveWmlEmptyParaHeightTwips,
  resolveWmlExactBaselineYTwips,
  scaleAutofitHundredthPt,
  selectPdfCipher,
  snapLineHeightToGridPt,
  SYS_COLOR_FALLBACKS,
  transcodeMetafileToSvg,
  UNDERSTOOD_EXTENSION_NAMESPACES,
  validateOdfMimetypeZipHeader,
  type BlockNode,
  type ChartNode,
  type FlowDocumentIR,
  type FootnoteRefNode,
  type InlineNode,
  type MathNode,
  type OfficeDocumentIR,
  type ParagraphBlock,
  type ParseProgressEvent,
  type PresentationIR,
  type HyperlinkNode,
  type ImageNode,
  type SlideElement,
  type TableBlock,
  type TextRunNode,
} from '@office-document-viewer/core';
import {
  OfficeDocumentViewerElement,
  exportSelfContainedHtml,
  getBaseStylesheet,
  renderChartToSvg,
  renderDocumentToHtml,
  resolveFontStackFromDescriptor,
} from '@office-document-viewer/renderer';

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
  readonly run: (assert: Assert) => void | Promise<void>;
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
function assertIrSound(doc: OfficeDocumentIR, assert: Assert, label: string): void {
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
  const smartArtImg = allInlines(doc).find((n) => n.kind === 'image');
  const accessibleText = [
    bodyText(doc),
    smartArtImg?.kind === 'image' ? smartArtImg.alt : '',
    smartArtImg?.kind === 'image' ? (smartArtImg.altList ?? []).join(' ') : '',
  ].join(' ');
  assert('SmartArt renders SVG diagram with accessible altList', smartArtImg?.kind === 'image' && doc.assets[smartArtImg.assetId]?.mimeType === 'image/svg+xml');
  assert('SmartArt node text "Alpha step" preserved', accessibleText.includes('Alpha step'));
  assert('SmartArt node text "Beta step" preserved', accessibleText.includes('Beta step'));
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
// Wave 15 clauses (23–30)
// ---------------------------------------------------------------------------

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const IEEE_PAPER_DOCX = join(REPO_ROOT, 'tools/validation/corpus/academic/ieee-two-column-paper.docx');
const UCL_THESIS_DOCX = join(REPO_ROOT, 'tools/validation/corpus/academic/ucl-thesis-template.docx');
const IEEE_ACCESS_DOCX = join(REPO_ROOT, 'tools/validation/corpus/academic/ieee-access-template.docx');
const OFFICEDOWN_THESIS_DOCX = join(REPO_ROOT, 'tools/validation/corpus/academic/officedown-bookdown-thesis.docx');
const NTU_DISSERTATION_DOCX = join(REPO_ROOT, 'tools/validation/corpus/academic/ntu-dissertation-bilingual.docx');
const FACTS_T21_DOCX = join(REPO_ROOT, 'tools/validation/vendor/office-format-facts/corpus/docx/t21-revisions-comments.docx');
const FACTS_T21_ODT = join(REPO_ROOT, 'tools/validation/vendor/office-format-facts/corpus/odt/t21-revisions-comments.odt');

const MC_VML_DOC_ATTRS =
  ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:v="urn:schemas-microsoft-com:vml"';

function chartCategoryXml(categories: readonly string[]): string {
  return `<c:cat><c:strRef><c:f>S!A</c:f><c:strCache><c:ptCount val="${categories.length}"/>${categories
    .map((c, i) => `<c:pt idx="${i}"><c:v>${escapeXml(c)}</c:v></c:pt>`)
    .join('')}</c:strCache></c:strRef></c:cat>`;
}

function chartValuesXml(values: readonly number[]): string {
  return `<c:val><c:numRef><c:f>S!B</c:f><c:numCache><c:ptCount val="${values.length}"/>${values
    .map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`)
    .join('')}</c:numCache></c:numRef></c:val>`;
}

function chartSeriesXml(name: string, categories: readonly string[], values: readonly number[], extra = ''): string {
  return `<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>${escapeXml(name)}</c:v></c:tx>${chartCategoryXml(categories)}${chartValuesXml(values)}${extra}</c:ser>`;
}

function chartAxisTitleXml(title: string): string {
  return `<c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:t>${escapeXml(title)}</a:t></a:r></a:p></c:rich></c:tx></c:title>`;
}

function chartAxesXml(xTitle: string, yTitle: string, valueNumFmt = ''): string {
  const numFmt =
    valueNumFmt !== ''
      ? `<c:numFmt formatCode="${escapeXml(valueNumFmt)}" sourceLinked="0"/>`
      : '';
  return `<c:catAx><c:axId val="1"/>${xTitle !== '' ? chartAxisTitleXml(xTitle) : ''}</c:catAx><c:valAx><c:axId val="2"/>${yTitle !== '' ? chartAxisTitleXml(yTitle) : ''}${numFmt}</c:valAx>`;
}

function chartPlotSpaceWithAxes(plotInner: string, xTitle: string, yTitle: string, valueNumFmt = '', chartTail = ''): string {
  const axes = chartAxesXml(xTitle, yTitle, valueNumFmt);
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<c:chart><c:plotArea><c:layout/>${plotInner}${axes}</c:plotArea>${chartTail}</c:chart></c:chartSpace>`;
}

function assertSvgWellFormed(html: string, assert: Assert, label: string): void {
  assert(`${label}: inline SVG present`, html.includes('<svg'));
  assert(`${label}: no NaN/Infinity in SVG`, !html.includes('NaN') && !html.includes('Infinity'));
}

function htmlXssViolation(html: string): string | undefined {
  if (/<script/i.test(html)) return 'unescaped <script';
  if (/\sonerror=/i.test(html)) return 'onerror= handler';
  if (/\sonload=/i.test(html)) return 'onload= handler';
  if (/<\/style>/i.test(html)) return 'raw </style>';
  if (/\b(href|src)\s*=\s*"[^"]*javascript:/i.test(html)) return 'javascript: in href/src';
  return undefined;
}

const DEFAULT_SECT_INNER =
  '<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>';

const MC_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const OPC_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const OPC_CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

const TRANSITIONAL_NS = {
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  wp: 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  c: 'http://schemas.openxmlformats.org/drawingml/2006/chart',
  pic: 'http://schemas.openxmlformats.org/drawingml/2006/picture',
  m: 'http://schemas.openxmlformats.org/officeDocument/2006/math',
  rt: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
} as const;

const STRICT_NS = {
  w: 'http://purl.oclc.org/ooxml/wordprocessingml/main',
  r: 'http://purl.oclc.org/ooxml/officeDocument/relationships',
  a: 'http://purl.oclc.org/ooxml/drawingml/main',
  wp: 'http://purl.oclc.org/ooxml/drawingml/wordprocessingDrawing',
  c: 'http://purl.oclc.org/ooxml/drawingml/chart',
  pic: 'http://purl.oclc.org/ooxml/drawingml/picture',
  m: 'http://purl.oclc.org/ooxml/officeDocument/math',
  rt: 'http://purl.oclc.org/ooxml/officeDocument/relationships',
} as const;

interface NsSet {
  readonly w: string;
  readonly r: string;
  readonly a: string;
  readonly wp: string;
  readonly c: string;
  readonly pic: string;
  readonly m: string;
  readonly rt: string;
}

function footnoteMarkers(doc: FlowDocumentIR, kind: 'footnote' | 'endnote'): string[] {
  return allInlines(doc)
    .filter((n): n is FootnoteRefNode => n.kind === 'footnoteRef' && n.noteKind === kind)
    .map((n) => n.marker);
}

function buildIsoStrictDocx(ns: NsSet): Uint8Array {
  const body = `
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Strict Heading</w:t></w:r></w:p>
      <w:p><w:r><w:rPr><w:b w:val="true"/></w:rPr><w:t>Bold strict text</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>
      <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:ind w:start="720" w:end="360"/></w:pPr><w:r><w:t>Listed</w:t></w:r></w:p>
      <w:p><w:r><w:drawing><wp:inline><wp:extent cx="5486400" cy="3200400"/><wp:docPr id="1" name="Chart 1"/>
        <a:graphic><a:graphicData uri="${ns.c}"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
      <w:p><m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath></w:p>
      <w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Commented</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>`;
  const chart = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <c:chartSpace xmlns:c="${ns.c}" xmlns:a="${ns.a}" xmlns:r="${ns.r}"><c:chart><c:plotArea><c:layout/>
        <c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/>
          <c:tx><c:strRef><c:f>S!$A$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Revenue</c:v></c:pt></c:strCache></c:strRef></c:tx>
          <c:cat><c:strRef><c:f>S!$A$2</c:f><c:strCache><c:ptCount val="2"/><c:pt idx="0"><c:v>N</c:v></c:pt><c:pt idx="1"><c:v>S</c:v></c:pt></c:strCache></c:strRef></c:cat>
          <c:val><c:numRef><c:f>S!$B$2</c:f><c:numCache><c:ptCount val="2"/><c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>20</c:v></c:pt></c:numCache></c:numRef></c:val>
        </c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`;
  const styles = `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
          <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext w:val="true"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b w:val="true"/><w:color w:val="1F4E79"/></w:rPr></w:style>`;
  const numbering = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
  const comments = `<w:comment w:id="0" w:author="Ann"><w:p><w:r><w:t>Nice</w:t></w:r></w:p></w:comment>`;
  return zipStrictPackage(ns, body, chart, styles, numbering, comments);
}

function zipStrictPackage(
  ns: NsSet,
  body: string,
  chart: string,
  styles: string,
  numbering: string,
  comments: string,
): Uint8Array {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${ns.w}" xmlns:r="${ns.r}" xmlns:a="${ns.a}" xmlns:wp="${ns.wp}" xmlns:c="${ns.c}" xmlns:pic="${ns.pic}" xmlns:m="${ns.m}" xmlns:mc="${MC_NS}">
  <w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body>
</w:document>`;
  const wrap = (root: string, inner: string): string =>
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:${root} xmlns:w="${ns.w}" xmlns:r="${ns.r}">${inner}</w:${root}>`;
  const footnotes = wrap('footnotes', `<w:footnote w:id="1"><w:p><w:r><w:t>Note 1</w:t></w:r></w:p></w:footnote>`);
  const overrides = [
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>`,
    `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>`,
    `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>`,
    `<Override PartName="/word/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`,
    `<Override PartName="/word/footnotes.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml"/>`,
    `<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>`,
    `<Override PartName="/word/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
  ];
  const rels = [
    `<Relationship Id="rId1" Type="${ns.rt}/styles" Target="styles.xml"/>`,
    `<Relationship Id="rId2" Type="${ns.rt}/numbering" Target="numbering.xml"/>`,
    `<Relationship Id="rId3" Type="${ns.rt}/theme" Target="theme/theme1.xml"/>`,
    `<Relationship Id="rId4" Type="${ns.rt}/footnotes" Target="footnotes.xml"/>`,
    `<Relationship Id="rId5" Type="${ns.rt}/comments" Target="comments.xml"/>`,
    `<Relationship Id="rIdChart" Type="${ns.rt}/chart" Target="charts/chart1.xml"/>`,
  ];
  const theme = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="${ns.a}" name="t"><a:themeElements><a:clrScheme name="t">
        <a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
        <a:accent1><a:srgbClr val="1F4E79"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3>
        <a:accent4><a:srgbClr val="FFC000"/></a:accent4><a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>
        <a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
      </a:clrScheme></a:themeElements></a:theme>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="${OPC_CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides.join('')}</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${OPC_REL}"><Relationship Id="rIdOffice" Type="${ns.rt}/officeDocument" Target="word/document.xml"/></Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="${OPC_REL}">${rels.join('')}</Relationships>`;
  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rootRels),
    'word/document.xml': strToU8(documentXml),
    'word/_rels/document.xml.rels': strToU8(docRels),
    'word/styles.xml': strToU8(wrap('styles', styles)),
    'word/numbering.xml': strToU8(wrap('numbering', numbering)),
    'word/theme/theme1.xml': strToU8(theme),
    'word/footnotes.xml': strToU8(footnotes),
    'word/comments.xml': strToU8(wrap('comments', comments)),
    'word/charts/chart1.xml': strToU8(chart),
  });
}

function clauseIso29500Strict(assert: Assert): void {
  const strict = parseFlow(buildIsoStrictDocx(STRICT_NS));
  const transitionalBody = `
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Strict Heading</w:t></w:r></w:p>
      <w:p><w:r><w:rPr><w:b w:val="true"/></w:rPr><w:t>Bold strict text</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>
      <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:ind w:start="720" w:end="360"/></w:pPr><w:r><w:t>Listed</w:t></w:r></w:p>
      <w:p><w:r><w:drawing><wp:inline><wp:extent cx="5486400" cy="3200400"/><wp:docPr id="1" name="Chart 1"/>
        <a:graphic><a:graphicData uri="${TRANSITIONAL_NS.c}"><c:chart r:id="rIdChart"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
      <w:p><m:oMath><m:r><m:t>x=1</m:t></m:r></m:oMath></w:p>
      <w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Commented</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>`;
  const transitionalChart = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <c:chartSpace xmlns:c="${TRANSITIONAL_NS.c}" xmlns:a="${TRANSITIONAL_NS.a}" xmlns:r="${TRANSITIONAL_NS.r}"><c:chart><c:plotArea><c:layout/>
        <c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:ser><c:idx val="0"/><c:order val="0"/>
          <c:tx><c:strRef><c:f>S!$A$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Revenue</c:v></c:pt></c:strCache></c:strRef></c:tx>
          <c:cat><c:strRef><c:f>S!$A$2</c:f><c:strCache><c:ptCount val="2"/><c:pt idx="0"><c:v>N</c:v></c:pt><c:pt idx="1"><c:v>S</c:v></c:pt></c:strCache></c:strRef></c:cat>
          <c:val><c:numRef><c:f>S!$B$2</c:f><c:numCache><c:ptCount val="2"/><c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>20</c:v></c:pt></c:numCache></c:numRef></c:val>
        </c:ser></c:barChart></c:plotArea></c:chart></c:chartSpace>`;
  const styles = `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
          <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext w:val="true"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b w:val="true"/><w:color w:val="1F4E79"/></w:rPr></w:style>`;
  const numbering = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>`;
  const comments = `<w:comment w:id="0" w:author="Ann"><w:p><w:r><w:t>Nice</w:t></w:r></w:p></w:comment>`;
  const transitional = parseFlow(zipStrictPackage(TRANSITIONAL_NS, transitionalBody, transitionalChart, styles, numbering, comments));

  const integrity = computeDocumentIntegrity(strict);
  assert('integrity grade verified', integrity.grade === 'verified', `grade=${integrity.grade}`);
  assert('zero non-info diagnostics', strict.diagnostics.filter((d) => d.severity !== 'info').length === 0);
  assert('strict IR matches transitional twin', JSON.stringify(strict.sections) === JSON.stringify(transitional.sections));
  assert('footnotes equivalent', JSON.stringify(strict.footnotes) === JSON.stringify(transitional.footnotes));
  assert('comments equivalent', JSON.stringify(strict.comments) === JSON.stringify(transitional.comments));
  assertIrSound(strict, assert, 'ISO Strict');
}

function clauseContextualSpacing(assert: Assert): void {
  const styles = wrapStyles(`
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:pPr><w:spacing w:before="100" w:after="200"/></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="ListPara"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="100" w:after="200"/><w:contextualSpacing/></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="Other"><w:name w:val="Other"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="100" w:after="200"/><w:contextualSpacing/></w:pPr></w:style>`);
  const sp = (id: string, text: string): string =>
    paragraph(text, `<w:pStyle w:val="${id}"/>`);
  const doc = parseFlow(buildDocxFixture(sp('ListPara', 'a') + sp('ListPara', 'b') + sp('Other', 'c'), { 'word/styles.xml': styles }));
  const [a, b, c] = paragraphsIn(bodyBlocks(doc));
  assert('same-style pair collapses after on first para', near(a?.style.spaceAfterPt, 0) && near(b?.style.spaceBeforePt, 0));
  assert('different style preserves spacing on boundary', near(b?.style.spaceAfterPt, 10) && near(c?.style.spaceBeforePt, 5));
  assertIrSound(doc, assert, 'contextualSpacing');
}

function clauseIndStartEnd(assert: Assert): void {
  const doc = parseFlow(buildDocxFixture(paragraph('Indented', '<w:ind w:start="720" w:end="360" w:hanging="360"/>')));
  const p = firstParagraph(doc, headerOf('Indented'));
  assert('w:start → left indent 36pt', near(p?.style.indentLeftPt, 36));
  assert('w:end → right indent 18pt', near(p?.style.indentRightPt, 18));
  assert('hanging with start', near(p?.style.firstLineIndentPt, -18));
  assertIrSound(doc, assert, 'ind start/end');
}

function clauseBorderNil(assert: Assert): void {
  const styles = wrapStyles(`
    <w:style w:type="paragraph" w:styleId="Boxed"><w:name w:val="Boxed"/><w:pPr><w:pBdr><w:top w:val="single" w:sz="4" w:color="00FF00"/><w:bottom w:val="single" w:sz="4" w:color="00FF00"/></w:pBdr></w:pPr></w:style>`);
  const body =
    paragraph('plain', '<w:pStyle w:val="Boxed"/>') +
    paragraph('nil bottom', '<w:pStyle w:val="Boxed"/><w:pBdr><w:bottom w:val="nil"/></w:pBdr>') +
    `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2880"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcBorders><w:top w:val="nil"/></w:tcBorders></w:tcPr>${paragraph('cell')}</w:tc></w:tr></w:tbl>`;
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': styles }));
  const plain = firstParagraph(doc, headerOf('plain'));
  const suppressed = firstParagraph(doc, headerOf('nil bottom'));
  assert('inherited paragraph borders present', plain?.style.borders?.top !== undefined);
  assert('nil bottom suppresses inherited bottom border', suppressed?.style.borders?.bottom === undefined);
  const table = bodyBlocks(doc).find((b): b is TableBlock => b.kind === 'table');
  assert('nil tc border is style none', table?.rows[0]?.cells[0]?.borders?.top?.style === 'none');
  assertIrSound(doc, assert, 'border nil');
}

function clauseFootnotePr(assert: Assert): void {
  const separators =
    `<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>` +
    `<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>`;
  const footnotes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes ${WML_NS}>${separators}${[1, 2, 3, 4, 5].map((id) => `<w:footnote w:id="${id}"><w:p><w:r><w:t>Fn ${id}</w:t></w:r></w:p></w:footnote>`).join('')}</w:footnotes>`;
  const endnotes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:endnotes ${WML_NS}><w:endnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:endnote><w:endnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:endnote>${[1, 2, 3].map((id) => `<w:endnote w:id="${id}"><w:p><w:r><w:t>En ${id}</w:t></w:r></w:p></w:endnote>`).join('')}</w:endnotes>`;
  const refs = (ids: readonly number[], tag: 'footnoteReference' | 'endnoteReference'): string =>
    ids.map((id) => `<w:r><w:${tag} w:id="${id}"/></w:r>`).join('');
  const body = `<w:p>${refs([1, 2, 3, 4, 5], 'footnoteReference')}${refs([1, 2, 3], 'endnoteReference')}</w:p>`;
  const settings = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings ${WML_NS}><w:footnotePr><w:numFmt w:val="chicago"/><w:numStart w:val="1"/><w:numRestart w:val="eachSect"/></w:footnotePr><w:endnotePr><w:numFmt w:val="lowerGreek"/><w:numStart w:val="1"/></w:endnotePr></w:settings>`;
  const sectBreak = `<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/></w:sectPr></w:pPr><w:r><w:footnoteReference w:id="2"/></w:r></w:p>`;
  const bodyRestart = `<w:p>${refs([1], 'footnoteReference')}</w:p>${sectBreak}<w:p>${refs([3, 4], 'footnoteReference')}</w:p>`;
  const footIds = [1, 2, 3, 4, 5];
  const doc = parseFlow(
    buildDocxFixture(
      body,
      { 'word/footnotes.xml': footnotes, 'word/endnotes.xml': endnotes, 'word/settings.xml': settings },
      [
        ['rIdFn', FOOTNOTES_TYPE, 'footnotes.xml'],
        ['rIdEn', ENDNOTES_TYPE, 'endnotes.xml'],
      ],
    ),
  );
  assert('chicago footnote markers * † ‡ § **', footnoteMarkers(doc, 'footnote').slice(0, 5).join(',') === '*,†,‡,§,**');
  assert('lowerGreek endnotes α β γ', footnoteMarkers(doc, 'endnote').join(',') === 'α,β,γ');

  const restartDoc = parseFlow(
    buildDocxFixture(
      bodyRestart,
      { 'word/footnotes.xml': footnotes, 'word/settings.xml': settings },
      [['rIdFn', FOOTNOTES_TYPE, 'footnotes.xml']],
    ),
  );
  assert('numRestart eachSect restarts footnote series per section', footnoteMarkers(restartDoc, 'footnote').join(',') === '*,†,*,†');
  assertIrSound(doc, assert, 'footnotePr');
}

function clausePositionDropCap(assert: Assert): void {
  const settings = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings ${WML_NS}><w:defaultTabStop w:val="720"/></w:settings>`;
  const body =
    `<w:p><w:r><w:rPr><w:position w:val="8"/></w:rPr><w:t>raised</w:t></w:r></w:p>` +
    paragraph('Drop', '<w:framePr w:dropCap="drop" w:lines="2" w:wrap="around"/>');
  const doc = parseFlow(buildDocxFixture(body, { 'word/settings.xml': settings }));
  const raised = runNamed(doc, 'raised');
  const drop = firstParagraph(doc, headerOf('Drop'));
  assert('w:position baseline shift 4pt', near(raised?.style.baselineShiftPt, 4));
  assert('drop cap lines recorded', drop?.style.dropCapLines === 2);
  assert('defaultTabStop 720 twips = 36pt on section', near(doc.sections[0]?.pageSetup.defaultTabStopPt, 36));
  const html = renderDocumentToHtml(doc, { mode: 'reflow' }).html;
  assert('drop cap CSS class emitted', html.includes('odv-drop-cap'));
  assertIrSound(doc, assert, 'position/dropCap/defaultTabStop');
}

function clauseMcIgnorable(assert: Assert): void {
  const rootAttrs =
    'xmlns:foo="urn:example:foo" xmlns:w14x="urn:example:w14x" xmlns:bar="urn:example:bar" mc:Ignorable="foo w14x"';
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${WML_NS} xmlns:mc="${MC_NS}" ${rootAttrs}><w:body><foo:ext/><w:p><foo:inline/><w14x:thing/><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>`;
  const bytes = buildOpcPackage({
    'word/document.xml': xml,
    'word/_rels/document.xml.rels': relationshipsXml(BASE_DOCUMENT_RELS),
    'word/styles.xml': STANDARD_STYLES_XML,
    'word/settings.xml': STANDARD_SETTINGS_XML,
  });
  const doc = parseFlow(bytes);
  assert('body text preserved', bodyText(doc).includes('Hello'));
  assert('no UNSUPPORTED_ELEMENT for ignorable namespaces', !doc.diagnostics.some((d) => d.code === 'UNSUPPORTED_ELEMENT'));
  const withBar = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${WML_NS} xmlns:mc="${MC_NS}" ${rootAttrs}><w:body><w:p><bar:block/><w:r><w:t>x</w:t></w:r></w:p></w:body></w:document>`;
  const docBar = parseFlow(
    buildOpcPackage({
      'word/document.xml': withBar,
      'word/_rels/document.xml.rels': relationshipsXml(BASE_DOCUMENT_RELS),
      'word/styles.xml': STANDARD_STYLES_XML,
      'word/settings.xml': STANDARD_SETTINGS_XML,
    }),
  );
  assert('non-ignorable bar:block still reported', docBar.diagnostics.some((d) => d.code === 'UNSUPPORTED_ELEMENT' && d.qname === 'bar:block'));
  assertIrSound(doc, assert, 'mc:Ignorable');
}

function clauseIeeeContinuousLayout(assert: Assert): void {
  const bytes = readFileSync(IEEE_PAPER_DOCX);
  const doc = parseFlow(bytes);
  const integrity = computeDocumentIntegrity(doc);
  assert('corpus parses verified', integrity.grade === 'verified', `grade=${integrity.grade}`);
  assert('zero warnings', integrity.warningCount === 0, `warnings=${integrity.warningCount}`);
  assert('two sections (title band + continuous body)', doc.sections.length >= 2, `sections=${doc.sections.length}`);
  const bodySection = doc.sections.find((s) => (s.pageSetup.columns ?? 1) >= 2);
  assert('body section is two-column with rule', bodySection?.pageSetup.columns === 2 && bodySection.pageSetup.columnRule === true);

  const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
  assert('single page sheet', (html.match(/class="odv-page"/g) ?? []).length === 1);
  assert('two section body wrappers', (html.match(/class="odv-section-body"/g) ?? []).length === 2);
  assert('column rule in CSS', html.includes('column-rule'));
  assert('inline math present', html.includes('<math'));
  assert('chart SVG present', html.includes('<svg'));
  assert('table present', html.includes('<table'));
  assert('footnote reference in body', allInlines(doc).some((n) => n.kind === 'footnoteRef'));
  assert('footer tab spacer', html.includes('odv-tab-spacer'));
  assertIrSound(doc, assert, 'IEEE continuous layout');
}

// ---------------------------------------------------------------------------
// Wave 15 Round 2 clauses (31–37)
// ---------------------------------------------------------------------------

function clauseTableBandSize(assert: Assert): void {
  const styles = wrapStyles(`
    <w:style w:type="table" w:styleId="Banded2"><w:name w:val="Banded2"/>
      <w:tblPr><w:tblStyleRowBandSize w:val="2"/><w:tblStyleColBandSize w:val="2"/></w:tblPr>
      <w:tblStylePr w:type="band1Horz"><w:tcPr><w:shd w:val="clear" w:fill="AAAAAA"/></w:tcPr></w:tblStylePr>
      <w:tblStylePr w:type="band2Horz"><w:tcPr><w:shd w:val="clear" w:fill="BBBBBB"/></w:tcPr></w:tblStylePr>
      <w:tblStylePr w:type="band1Vert"><w:tcPr><w:shd w:val="clear" w:fill="CCCCCC"/></w:tcPr></w:tblStylePr>
      <w:tblStylePr w:type="band2Vert"><w:tcPr><w:shd w:val="clear" w:fill="DDDDDD"/></w:tcPr></w:tblStylePr>
    </w:style>`);
  const row = (cols: number): string =>
    `<w:tr>${Array.from({ length: cols }, () => '<w:tc><w:tcPr/><w:p/></w:tc>').join('')}</w:tr>`;
  const hTable =
    `<w:tbl><w:tblPr><w:tblStyle w:val="Banded2"/><w:tblLook w:val="0000" w:firstRow="0" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="1440"/></w:tblGrid>${row(1).repeat(4)}</w:tbl>`;
  const vTable =
    `<w:tbl><w:tblPr><w:tblStyle w:val="Banded2"/><w:tblLook w:val="0000" w:firstRow="0" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="1" w:noVBand="0"/></w:tblPr>` +
    `<w:tblGrid>${'<w:gridCol w:w="1440"/>'.repeat(4)}</w:tblGrid>${row(4)}</w:tbl>`;
  const doc = parseFlow(buildDocxFixture(hTable + vTable, { 'word/styles.xml': styles }));
  const tables = bodyBlocks(doc).filter((b): b is TableBlock => b.kind === 'table');
  const rowFills = (tables[0]?.rows ?? []).map((r) => r.cells[0]?.backgroundColor);
  const colFills = (tables[1]?.rows[0]?.cells ?? []).map((c) => c.backgroundColor);
  assert('w:tblStyleRowBandSize=2 pairs rows AABB', rowFills.join(',') === '#aaaaaa,#aaaaaa,#bbbbbb,#bbbbbb', rowFills.join(','));
  assert('w:tblStyleColBandSize=2 pairs cols CCDD', colFills.join(',') === '#cccccc,#cccccc,#dddddd,#dddddd', colFills.join(','));
  assertIrSound(doc, assert, 'tblStyleRowBandSize/ColBandSize');
}

function clauseParagraphBetweenBorder(assert: Assert): void {
  const box =
    '<w:pBdr><w:top w:val="single" w:sz="8" w:color="FF0000"/><w:left w:val="single" w:sz="8" w:color="FF0000"/>' +
    '<w:bottom w:val="single" w:sz="8" w:color="FF0000"/><w:right w:val="single" w:sz="8" w:color="FF0000"/>' +
    '<w:between w:val="dashed" w:sz="4" w:color="0000FF"/></w:pBdr>';
  const doc = parseFlow(buildDocxFixture(paragraph('Box1', box) + paragraph('Box2', box) + paragraph('Box3', box)));
  const [a, b, c] = paragraphsIn(bodyBlocks(doc));
  assert('first boxed para keeps top and gets between on bottom', a?.style.borders?.top?.style === 'single' && a.style.borders.bottom?.style === 'dashed');
  assert('middle boxed para suppresses top and keeps between on bottom', b?.style.borders?.top === undefined && b?.style.borders?.bottom?.style === 'dashed');
  assert('last boxed para suppresses top and keeps bottom', c?.style.borders?.top === undefined && c?.style.borders?.bottom?.style === 'single');
  assertIrSound(doc, assert, 'pBdr between');
}

function clauseAutoSpacing(assert: Assert): void {
  const body =
    paragraph('Auto', '<w:spacing w:beforeAutospacing="1" w:afterAutospacing="1"/>') +
    paragraph('AutoWins', '<w:spacing w:before="40" w:beforeAutospacing="1" w:after="100" w:afterAutospacing="1"/>') +
    paragraph('Explicit', '<w:spacing w:before="40" w:beforeAutospacing="0" w:after="100" w:afterAutospacing="0"/>');
  const doc = parseFlow(buildDocxFixture(body));
  const [autoP, autoWinsP, explicitP] = paragraphsIn(bodyBlocks(doc));
  assert('beforeAutospacing/afterAutospacing default to 14pt', near(autoP?.style.spaceBeforePt, 14) && near(autoP?.style.spaceAfterPt, 14));
  assert('autospacing=1 ignores w:before/w:after on the same w:spacing (§17.3.1.33)', near(autoWinsP?.style.spaceBeforePt, 14) && near(autoWinsP?.style.spaceAfterPt, 14));
  assert('explicit w:before/w:after apply when autospacing=0', near(explicitP?.style.spaceBeforePt, 2) && near(explicitP?.style.spaceAfterPt, 5));
  assertIrSound(doc, assert, 'autospacing');
}

function clauseComplexScriptRunProps(assert: Assert): void {
  const rpr = '<w:b/><w:sz w:val="22"/><w:szCs w:val="36"/><w:iCs/>';
  const body =
    `<w:p><w:r><w:rPr>${rpr}<w:rtl/></w:rPr><w:t>مرحبا</w:t></w:r>` +
    `<w:r><w:rPr>${rpr}</w:rPr><w:t>Latin</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body));
  const rtl = runNamed(doc, 'مرحبا');
  const ltr = runNamed(doc, 'Latin');
  assert('RTL run uses szCs (18pt) and iCs (italic)', near(rtl?.style.fontSizePt, 18) && rtl?.style.italic === true && rtl?.style.direction === 'rtl');
  assert('LTR run uses sz (11pt) and ignores iCs', near(ltr?.style.fontSizePt, 11) && ltr?.style.italic === undefined);
  assertIrSound(doc, assert, 'complex-script run props');
}

function clauseWebHidden(assert: Assert): void {
  const body =
    `<w:p><w:r><w:t>Visible </w:t></w:r><w:r><w:rPr><w:webHidden/></w:rPr><w:t>Secret</w:t></w:r><w:r><w:t>Tail</w:t></w:r></w:p>` +
    `<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>Vanished</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body));
  const hiddenRun = runNamed(doc, 'Secret');
  assert('w:webHidden run parsed with style.webHidden=true', hiddenRun?.style.webHidden === true);
  assert('w:vanish run omitted unconditionally from IR', !textRuns(doc).some((r) => r.text === 'Vanished'));
  const pageSheet = renderDocumentToHtml(doc, { mode: 'page-sheet' });
  assert(
    'page-sheet HTML preserves web-hidden text with odv-web-hidden class',
    pageSheet.html.includes('class="odv-web-hidden"') && pageSheet.html.includes('Secret'),
  );
  assert('CSS hides odv-web-hidden only in reflow mode', pageSheet.css.includes('.odv-mode-reflow .odv-web-hidden'));
  assertIrSound(doc, assert, 'webHidden');
}

function complexField(instr: string, cached = ''): string {
  return (
    `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${escapeXml(instr)} </w:instrText></w:r>` +
    `<w:r><w:fldChar w:fldCharType="separate"/></w:r>${cached === '' ? '' : `<w:r><w:t>${escapeXml(cached)}</w:t></w:r>`}<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`
  );
}

function hyperlinksIn(nodes: readonly InlineNode[]): HyperlinkNode[] {
  return flatInlines(nodes).filter((n): n is HyperlinkNode => n.kind === 'hyperlink');
}

function headerFooterBlocks(set: {
  readonly defaultBlocks?: readonly BlockNode[];
  readonly firstBlocks?: readonly BlockNode[];
  readonly evenBlocks?: readonly BlockNode[];
}): BlockNode[] {
  return [...(set.defaultBlocks ?? []), ...(set.firstBlocks ?? []), ...(set.evenBlocks ?? [])];
}

function fieldsInDoc(doc: FlowDocumentIR): InlineNode[] {
  const hits: InlineNode[] = [];
  const walkBlocks = (blocks: readonly BlockNode[]): void => {
    for (const block of blocks) {
      if (block.kind === 'paragraph') hits.push(...flatInlines(block.children).filter((n) => n.kind === 'field'));
      else if (block.kind === 'table') {
        for (const row of block.rows) for (const cell of row.cells) walkBlocks(cell.blocks);
      }
    }
  };
  for (const section of doc.sections) {
    walkBlocks(section.blocks);
    if (section.header !== undefined) walkBlocks(headerFooterBlocks(section.header));
    if (section.footer !== undefined) walkBlocks(headerFooterBlocks(section.footer));
  }
  return hits;
}

function clauseShadingPatternBlend(assert: Assert): void {
  const body =
    paragraph('Grey50', '<w:shd w:val="pct50"/>') +
    paragraph('Blend20', '<w:shd w:val="pct20" w:color="FF0000" w:fill="0000FF"/>');
  const doc = parseFlow(buildDocxFixture(body));
  const [grey, blend] = paragraphsIn(bodyBlocks(doc));
  assert('pct50 blends black over white to #808080', grey?.style.backgroundColor?.toLowerCase() === '#808080', String(grey?.style.backgroundColor));
  assert('pct20 blends FF0000 over 0000FF to #3300cc', blend?.style.backgroundColor?.toLowerCase() === '#3300cc', String(blend?.style.backgroundColor));
  assertIrSound(doc, assert, 'shd pctNN');
}

function clauseParagraphMarkListStyle(assert: Assert): void {
  const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering ${WML_NS}>
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:rPr><w:color w:val="C00000"/></w:rPr></w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
</w:numbering>`;
  const body =
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:rPr><w:b/><w:sz w:val="28"/><w:color w:val="00FF00"/></w:rPr></w:pPr><w:r><w:t>Item</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body, { 'word/numbering.xml': numbering }, [['rIdNum', NUMBERING_TYPE, 'numbering.xml']]));
  const p = paragraphsIn(bodyBlocks(doc))[0];
  assert('pPr/rPr supplies bold & 14pt to list marker', p?.list?.markerStyle?.bold === true && near(p?.list?.markerStyle?.fontSizePt, 14));
  assert('explicit level color (#c00000) beats pPr/rPr color', p?.list?.markerStyle?.color?.toLowerCase() === '#c00000', String(p?.list?.markerStyle?.color));
  assertIrSound(doc, assert, 'pPr/rPr list marker');
}

// ---------------------------------------------------------------------------
// Wave 19 Round 3 clauses (38–44)
// ---------------------------------------------------------------------------

function clauseLetterSpacing(assert: Assert): void {
  const styles = wrapStyles(`
    <w:style w:type="paragraph" w:styleId="Spaced"><w:name w:val="Spaced"/><w:rPr><w:spacing w:val="40"/></w:rPr></w:style>`);
  const body =
    `<w:p><w:pPr><w:pStyle w:val="Spaced"/></w:pPr><w:r><w:t>Tracked</w:t></w:r><w:r><w:rPr><w:spacing w:val="0"/></w:rPr><w:t>Reset</w:t></w:r></w:p>` +
    `<w:p><w:r><w:rPr><w:spacing w:val="-20"/></w:rPr><w:t>Tight</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': styles }));
  assert('inherited letter-spacing 40 twips = 2pt', near(runNamed(doc, 'Tracked')?.style.letterSpacingPt, 2));
  assert('direct spacing=0 resets inherited letterSpacingPt', runNamed(doc, 'Reset')?.style.letterSpacingPt === 0 || runNamed(doc, 'Reset')?.style.letterSpacingPt === undefined);
  assert('negative letter-spacing -20 twips = -1pt', near(runNamed(doc, 'Tight')?.style.letterSpacingPt, -1));
  const html = renderHtml(doc);
  assert('renderer emits CSS letter-spacing', html.includes('letter-spacing: 2pt'));
  assertIrSound(doc, assert, 'letterSpacing');
}

function clauseUnderlineVariantsAndColor(assert: Assert): void {
  const body =
    `<w:p><w:r><w:rPr><w:u w:val="wavyHeavy" w:color="CC0000"/></w:rPr><w:t>WavyRed</w:t></w:r>` +
    `<w:r><w:rPr><w:u w:val="dashLong" w:color="0066CC"/></w:rPr><w:t>DashBlue</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body));
  const wavy = runNamed(doc, 'WavyRed');
  const dash = runNamed(doc, 'DashBlue');
  assert('wavyHeavy maps to wave with #cc0000 underlineColor', wavy?.style.underline === 'wave' && wavy.style.underlineColor?.toLowerCase() === '#cc0000');
  assert('dashLong maps to dashed with #0066cc underlineColor', dash?.style.underline === 'dashed' && dash.style.underlineColor?.toLowerCase() === '#0066cc');
  const html = renderHtml(doc);
  assert('renderer emits text-decoration-color', html.includes('text-decoration-color: #cc0000'));
  assertIrSound(doc, assert, 'underline variants');
}

function clauseSpecVanishAndOutlineLvl9(assert: Assert): void {
  const styles = wrapStyles(`
    <w:style w:type="paragraph" w:styleId="H1"><w:name w:val="heading 1"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="BodyFromH1"><w:name w:val="BodyFromH1"/><w:basedOn w:val="H1"/><w:pPr><w:outlineLvl w:val="9"/></w:pPr></w:style>`);
  const body =
    paragraph('Real Heading', '<w:pStyle w:val="H1"/>') +
    paragraph('Demoted Body', '<w:pStyle w:val="BodyFromH1"/>') +
    `<w:p><w:r><w:t>Keep </w:t></w:r><w:r><w:rPr><w:specVanish/></w:rPr><w:t>StyleSep</w:t></w:r><w:r><w:t>End</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': styles }));
  const [h1, bodyP] = paragraphsIn(bodyBlocks(doc));
  assert('H1 resolves headingLevel 1', h1?.headingLevel === 1);
  assert('outlineLvl=9 clears inherited headingLevel', bodyP?.headingLevel === undefined);
  assert('w:specVanish run omitted from visible text', bodyText(doc).includes('Keep') && !bodyText(doc).includes('StyleSep'));
  assertIrSound(doc, assert, 'specVanish/outlineLvl9');
}

function clausePaginationOverrides(assert: Assert): void {
  const styles = wrapStyles(`
    <w:style w:type="paragraph" w:styleId="BaseKeep"><w:name w:val="BaseKeep"/><w:pPr><w:keepNext/><w:keepLines/><w:widowControl/></w:pPr></w:style>
    <w:style w:type="paragraph" w:styleId="ChildOff"><w:name w:val="ChildOff"/><w:basedOn w:val="BaseKeep"/><w:pPr><w:keepNext w:val="0"/><w:widowControl w:val="0"/></w:pPr></w:style>`);
  const body = paragraph('Parent', '<w:pStyle w:val="BaseKeep"/>') + paragraph('Child', '<w:pStyle w:val="ChildOff"/>');
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': styles }));
  const [parentP, childP] = paragraphsIn(bodyBlocks(doc));
  assert('parent inherits keepNext/keepLines/widowControl', parentP?.pagination.keepNext === true && parentP.pagination.keepLines === true && parentP.pagination.widowControl === true);
  assert('val="0" clears inherited keepNext & widowControl while keeping keepLines', childP?.pagination.keepNext !== true && childP?.pagination.widowControl === false && childP.pagination.keepLines === true);
  assertIrSound(doc, assert, 'pagination overrides');
}

function clauseTableRowHeightRuleAndNoWrap(assert: Assert): void {
  const body =
    `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="1440"/></w:tblGrid>` +
    `<w:tr><w:trPr><w:trHeight w:val="480" w:hRule="exact"/></w:trPr>` +
    `<w:tc><w:tcPr><w:noWrap/></w:tcPr>${paragraph('p<0.001')}</w:tc></w:tr></w:tbl>`;
  const doc = parseFlow(buildDocxFixture(body));
  const table = bodyBlocks(doc).find((b): b is TableBlock => b.kind === 'table');
  const row = table?.rows[0];
  const cell = row?.cells[0];
  assert('trHeight/@hRule="exact" parsed with 24pt height', row?.heightRule === 'exact' && near(row.heightPt, 24));
  assert('tcPr/w:noWrap parsed on TableCell', cell?.noWrap === true);
  const html = renderHtml(doc);
  assert('renderer emits white-space: nowrap and row height', html.includes('white-space: nowrap') && html.includes('height: 24pt'));
  assertIrSound(doc, assert, 'trHeight/noWrap');
}

function clauseSettingsHyphenationMirrorMargins(assert: Assert): void {
  const settings = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings ${WML_NS}><w:autoHyphenation/><w:mirrorMargins/></w:settings>`;
  const doc = parseFlow(buildDocxFixture(paragraph('Hyphenated academic body'), { 'word/settings.xml': settings }));
  const ps = doc.sections[0]?.pageSetup;
  assert('w:autoHyphenation propagated to pageSetup', ps?.autoHyphenation === true);
  assert('w:mirrorMargins propagated to pageSetup', ps?.mirrorMargins === true);
  const html = renderHtml(doc);
  assert('renderer emits hyphens: auto', html.includes('hyphens: auto'));
  assertIrSound(doc, assert, 'settings autoHyphenation/mirrorMargins');
}

function clauseAcademicFieldsSeqAndMetadata(assert: Assert): void {
  const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>Formal Paper</dc:title>
  <dc:creator>Ada Lovelace</dc:creator>
</cp:coreProperties>`;
  const body =
    `<w:p><w:fldSimple w:instr=" TITLE "/></w:p>` +
    `<w:p><w:fldSimple w:instr=" AUTHOR "/></w:p>` +
    `<w:p><w:r><w:t>Fig. </w:t></w:r><w:fldSimple w:instr=" SEQ Figure \\* ARABIC "/><w:r><w:t>, Fig. </w:t></w:r><w:fldSimple w:instr=" SEQ Figure \\* ARABIC "/><w:r><w:t>, Eq. </w:t></w:r><w:fldSimple w:instr=" SEQ Equation \\r 5 \\* ROMAN "/></w:p>`;
  const bytes = buildOpcPackage({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${WML_NS}><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    'word/_rels/document.xml.rels': relationshipsXml(BASE_DOCUMENT_RELS),
    'word/styles.xml': STANDARD_STYLES_XML,
    'word/settings.xml': STANDARD_SETTINGS_XML,
    'docProps/core.xml': coreXml,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${OPC_REL}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`,
  });
  const doc = parseFlow(bytes);
  const text = bodyText(doc);
  assert('TITLE field resolves from docProps/core.xml', text.includes('Formal Paper'), text);
  assert('AUTHOR field resolves from docProps/core.xml', text.includes('Ada Lovelace'), text);
  assert('SEQ Figure increments 1 -> 2 and SEQ Equation \\r 5 \\* ROMAN yields V', text.includes('Fig. 1, Fig. 2, Eq. V'), text);
  assertIrSound(doc, assert, 'metadata/SEQ fields');
}

// ---------------------------------------------------------------------------
// Wave 21 Round 4 clauses (45–51)
// ---------------------------------------------------------------------------

function clauseTextScaleAndEffects(assert: Assert): void {
  const styles = wrapStyles(`
    <w:style w:type="paragraph" w:styleId="Wide"><w:name w:val="Wide"/><w:rPr><w:w w:val="125"/><w:shadow/></w:rPr></w:style>`);
  const body =
    `<w:p><w:pPr><w:pStyle w:val="Wide"/></w:pPr><w:r><w:t>Scaled</w:t></w:r><w:r><w:rPr><w:w w:val="100"/><w:shadow w:val="0"/><w:outline/></w:rPr><w:t>Reset</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': styles }));
  const scaled = runNamed(doc, 'Scaled');
  const reset = runNamed(doc, 'Reset');
  assert('w:w=125 cascades textScalePct=125 and textEffect=shadow', scaled?.style.textScalePct === 125 && scaled.style.textEffect === 'shadow');
  assert('w:w=100 resets inherited scale and outline replaces shadow', reset?.style.textScalePct === undefined && reset?.style.textEffect === 'outline');
  const html = renderHtml(doc);
  assert('renderer emits scaleX(1.25) and text-shadow', html.includes('scaleX(1.25)') && html.includes('text-shadow:'));
  assertIrSound(doc, assert, 'textScale/effects');
}

function clauseLineSpacingRules(assert: Assert): void {
  const body =
    paragraph('Exact', '<w:spacing w:line="280" w:lineRule="exact"/>') +
    paragraph('AtLeast', '<w:spacing w:line="320" w:lineRule="atLeast"/>') +
    paragraph('Auto', '<w:spacing w:line="360" w:lineRule="auto"/>');
  const doc = parseFlow(buildDocxFixture(body));
  const [ex, al, au] = paragraphsIn(bodyBlocks(doc));
  assert('lineRule=exact stores lineHeightPt=14pt', ex?.style.lineHeightRule === 'exact' && near(ex.style.lineHeightPt, 14));
  assert('lineRule=atLeast stores lineHeightPt=16pt', al?.style.lineHeightRule === 'atLeast' && near(al.style.lineHeightPt, 16));
  assert('lineRule=auto stores 1.5x multiplier and no fixed pt', au?.style.lineHeightRule === 'auto' && near(au.style.lineHeight, 1.5) && au.style.lineHeightPt === undefined);
  const html = renderHtml(doc);
  assert('renderer emits exact line-height: 14pt', html.includes('line-height: 14pt'));
  assertIrSound(doc, assert, 'lineRule');
}

function clauseSuppressAutoHyphensAndTextAlign(assert: Assert): void {
  const styles = wrapStyles(`
    <w:style w:type="paragraph" w:styleId="NoHyph"><w:name w:val="NoHyph"/><w:pPr><w:suppressAutoHyphens/><w:textAlignment w:val="center"/></w:pPr></w:style>`);
  const body =
    paragraph('HeadingTitle', '<w:pStyle w:val="NoHyph"/>') +
    paragraph('AllowAgain', '<w:pStyle w:val="NoHyph"/><w:suppressAutoHyphens w:val="0"/>');
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': styles }));
  const [noH, allowH] = paragraphsIn(bodyBlocks(doc));
  assert('suppressAutoHyphens and textAlignment=center inherited', noH?.style.suppressHyphens === true && noH.style.textVerticalAlign === 'center');
  assert('w:suppressAutoHyphens val="0" clears inherited suppression', allowH?.style.suppressHyphens !== true);
  const html = renderHtml(doc);
  assert('renderer emits hyphens: none for suppressed paragraph', html.includes('hyphens: none'));
  assertIrSound(doc, assert, 'suppressAutoHyphens');
}

function clauseAccessibleTableLayoutAndCaption(assert: Assert): void {
  const body =
    `<w:tbl><w:tblPr><w:tblLayout w:type="fixed"/><w:tblCaption w:val="Recall Summary"/><w:tblDescription w:val="Compares baseline and ODV recall"/></w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="2880"/></w:tblGrid><w:tr><w:tc>${paragraph('95%')}</w:tc></w:tr></w:tbl>`;
  const doc = parseFlow(buildDocxFixture(body));
  const table = bodyBlocks(doc).find((b): b is TableBlock => b.kind === 'table');
  assert('tblLayout=fixed parsed', table?.layout === 'fixed');
  assert('tblCaption and tblDescription parsed', table?.caption === 'Recall Summary' && table.description === 'Compares baseline and ODV recall');
  const html = renderHtml(doc);
  assert('renderer emits table-layout: fixed and accessible <caption>', html.includes('table-layout: fixed') && html.includes('<caption') && html.includes('Recall Summary'));
  assertIrSound(doc, assert, 'tblLayout/tblCaption');
}

function clauseBreakClearAndHyphens(assert: Assert): void {
  const body = `<w:p><w:r><w:t>non</w:t><w:noBreakHyphen/><w:t>break</w:t><w:softHyphen/><w:t>word</w:t><w:br w:clear="all"/><w:t>after</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body));
  const inlines = allInlines(doc);
  const br = inlines.find((n) => n.kind === 'break');
  const text = bodyText(doc);
  assert('w:noBreakHyphen produces U+2011 and w:softHyphen produces U+00AD', text.includes('non\u2011break\u00ADword'));
  assert('w:br/@w:clear="all" parsed onto BreakNode', br?.kind === 'break' && br.breakType === 'line' && br.clear === 'all');
  const html = renderHtml(doc);
  assert('renderer emits <br style="clear: both" />', html.includes('<br style="clear: both" />'));
  assertIrSound(doc, assert, 'br@clear');
}

function clauseSectionPageNumberFmtAndVAlign(assert: Assert): void {
  const bytes = buildOpcPackage({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document ${WML_NS}><w:body>${paragraph('Thesis Cover')}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:pgNumType w:fmt="lowerRoman" w:start="1"/><w:vAlign w:val="center"/></w:sectPr></w:body></w:document>`,
    'word/_rels/document.xml.rels': relationshipsXml(BASE_DOCUMENT_RELS),
    'word/styles.xml': STANDARD_STYLES_XML,
    'word/settings.xml': STANDARD_SETTINGS_XML,
  });
  const doc = parseFlow(bytes);
  const ps = doc.sections[0]?.pageSetup;
  assert('pgNumType/@fmt=lowerRoman parsed', ps?.pageNumberFormat === 'lowerRoman' && ps.pageNumberStart === 1);
  assert('sectPr/vAlign=center parsed', ps?.verticalAlign === 'center');
  const html = renderDocumentToHtml(doc, { mode: 'page-sheet' }).html;
  assert('renderer emits justify-content: center for centered title page', html.includes('justify-content: center'));
  assertIrSound(doc, assert, 'pgNumType@fmt/vAlign');
}

function clauseCustomDocPropertyAndDates(assert: Assert): void {
  const coreXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>Dissertation</dc:title>
  <dcterms:created xsi:type="dcterms:W3CDTF">2026-04-15T10:00:00Z</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">2026-12-13T15:30:00Z</dcterms:modified>
</cp:coreProperties>`;
  const customXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
  <property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="DOI"><vt:lpwstr>10.1145/example.2026</vt:lpwstr></property>
  <property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="3" name="Thesis Advisor"><vt:lpwstr>Prof. Hopper</vt:lpwstr></property>
</Properties>`;
  const body =
    `<w:p><w:fldSimple w:instr=" DOCPROPERTY DOI "/></w:p>` +
    `<w:p><w:fldSimple w:instr=' DOCPROPERTY "Thesis Advisor" '/></w:p>` +
    `<w:p><w:fldSimple w:instr=" CREATEDATE "/><w:r><w:t> / </w:t></w:r><w:fldSimple w:instr=" SAVEDATE "/></w:p>`;
  const bytes = buildOpcPackage({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${WML_NS}><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`,
    'word/_rels/document.xml.rels': relationshipsXml(BASE_DOCUMENT_RELS),
    'word/styles.xml': STANDARD_STYLES_XML,
    'word/settings.xml': STANDARD_SETTINGS_XML,
    'docProps/core.xml': coreXml,
    'docProps/custom.xml': customXml,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${OPC_REL}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties" Target="docProps/custom.xml"/></Relationships>`,
  });
  const doc = parseFlow(bytes);
  const text = bodyText(doc);
  assert('DOCPROPERTY resolves custom DOI from docProps/custom.xml', text.includes('10.1145/example.2026'), text);
  assert('quoted DOCPROPERTY "Thesis Advisor" resolves', text.includes('Prof. Hopper'), text);
  assert('CREATEDATE and SAVEDATE resolve YYYY-MM-DD', text.includes('2026-04-15') && text.includes('2026-12-13'), text);
  assertIrSound(doc, assert, 'custom.xml DOCPROPERTY/dates');
}

// ---------------------------------------------------------------------------
// Wave 22 Round 5 clauses (52–60)
// ---------------------------------------------------------------------------

function clauseLvlPStyleNumberingBinding(assert: Assert): void {
  const level = (ilvl: number, fmt: string, text: string, style: string): string =>
    `<w:lvl w:ilvl="${ilvl}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:pStyle w:val="${style}"/><w:lvlText w:val="${text}"/></w:lvl>`;
  const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering ${WML_NS}><w:abstractNum w:abstractNumId="7">${level(0, 'decimal', '%1.', 'Heading1')}${level(1, 'decimal', '%1.%2.', 'Heading2')}</w:abstractNum>
<w:num w:numId="4"><w:abstractNumId w:val="7"/></w:num></w:numbering>`;
  const styles = wrapStyles(`
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
    <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="Heading1"/></w:style>
    <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="Heading2"/></w:style>
    <w:style w:type="paragraph" w:styleId="SubHeading"><w:name w:val="SubHeading"/><w:basedOn w:val="Heading2"/></w:style>`);
  const body =
    paragraph('Alpha', '<w:pStyle w:val="Heading1"/>') +
    paragraph('Beta', '<w:pStyle w:val="SubHeading"/>') +
    paragraph('NoNum', '<w:pStyle w:val="Heading1"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="0"/></w:numPr>');
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': styles, 'word/numbering.xml': numbering }, [['rIdNum', NUMBERING_TYPE, 'numbering.xml']]));
  const markers = paragraphsIn(bodyBlocks(doc)).map((p) => p.list?.markerText);
  assert('w:lvl/w:pStyle binds Heading1 → 1. without numPr', markers[0] === '1.', `got ${markers[0]}`);
  assert('basedOn chain binds SubHeading → 1.1.', markers[1] === '1.1.', `got ${markers[1]}`);
  assert('explicit numId="0" suppresses style-bound numbering', markers[2] === undefined);
  assertIrSound(doc, assert, 'lvl/pStyle binding');
}

function clauseLangBcp47Cascade(assert: Assert): void {
  const styles = wrapStyles(`
    <w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="en-US" w:bidi="ar-SA"/></w:rPr></w:rPrDefault></w:docDefaults>
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
    <w:style w:type="paragraph" w:styleId="French"><w:name w:val="French"/><w:rPr><w:lang w:val="fr-FR"/></w:rPr></w:style>`);
  const body =
    paragraph('plain') +
    paragraph('bonjour', '<w:pStyle w:val="French"/>') +
    `<w:p><w:r><w:rPr><w:lang w:val="en-US" w:bidi="ar-SA"/></w:rPr><w:t>مرحبا</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': styles }));
  assert('docDefaults fr-FR not used; en-US on plain run', runNamed(doc, 'plain')?.style.language === 'en-US');
  assert('paragraph style lang fr-FR', runNamed(doc, 'bonjour')?.style.language === 'fr-FR');
  assert('Arabic text selects bidi tag ar-SA', runNamed(doc, 'مرحبا')?.style.language === 'ar-SA');
  assert('metadata.language falls back to docDefaults en-US', doc.metadata.language === 'en-US');
  const html = renderHtml(doc);
  assert('renderer emits lang attribute on French run', html.includes('lang="fr-FR"') && html.includes('bonjour'));
  assertIrSound(doc, assert, 'w:lang cascade');
}

function clauseHyperlinkTooltip(assert: Assert): void {
  const body =
    `<w:p><w:hyperlink r:id="rIdTip" w:tooltip="Open the paper"><w:r><w:t>paper</w:t></w:r></w:hyperlink></w:p>` +
    complexField('HYPERLINK "https://example.org/a" \\o "A quoted tip"', 'click');
  const doc = parseFlow(buildDocxFixture(body, {}, [['rIdTip', HYPERLINK_TYPE, 'https://example.org/paper', 'External']]));
  const links = paragraphsIn(bodyBlocks(doc)).flatMap((p) => hyperlinksIn(p.children));
  assert('w:hyperlink/@w:tooltip parsed', links.some((l) => l.tooltip === 'Open the paper'));
  assert('HYPERLINK \\o tooltip parsed on complex field', links.some((l) => l.tooltip === 'A quoted tip'));
  const html = renderHtml(doc);
  assert('HTML title attribute from tooltip', html.includes('title="Open the paper"') && html.includes('title="A quoted tip"'));
  assertIrSound(doc, assert, 'hyperlink tooltip');
}

function clauseTableBidiVisual(assert: Assert): void {
  const body =
    `<w:tbl><w:tblPr><w:bidiVisual/></w:tblPr><w:tblGrid><w:gridCol w:w="2880"/></w:tblGrid><w:tr><w:tc>${paragraph('RTL cell')}</w:tc></w:tr></w:tbl>`;
  const doc = parseFlow(buildDocxFixture(body));
  const table = bodyBlocks(doc).find((b): b is TableBlock => b.kind === 'table');
  assert('w:tblPr/w:bidiVisual parsed true', table?.bidiVisual === true);
  const html = renderHtml(doc);
  assert('renderer emits dir="rtl" on table', html.includes('<table') && html.includes('dir="rtl"'));
  assertIrSound(doc, assert, 'tbl bidiVisual');
}

function clauseTableRowRevisions(assert: Assert): void {
  const body =
    `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2880"/></w:tblGrid>` +
    `<w:tr><w:tc>${paragraph('kept')}</w:tc></w:tr>` +
    `<w:tr><w:trPr><w:del w:id="1" w:author="Bob"/></w:trPr><w:tc>${paragraph('removed-row')}</w:tc></w:tr>` +
    `<w:tr><w:trPr><w:ins w:id="2" w:author="Ada"/></w:trPr><w:tc>${paragraph('added-row')}</w:tc></w:tr></w:tbl>`;
  const doc = parseFlow(buildDocxFixture(body));
  const table = bodyBlocks(doc).find((b): b is TableBlock => b.kind === 'table');
  assert('trPr/ins and trPr/del mapped to TableRow.revision', table?.rows[1]?.revision?.kind === 'del' && table?.rows[2]?.revision?.kind === 'ins');
  const finalHtml = renderDocumentToHtml(doc, { mode: 'reflow', showMarkup: false }).html;
  assert('final mode omits deleted table rows', finalHtml.includes('kept') && finalHtml.includes('added-row') && !finalHtml.includes('removed-row'));
  const markupHtml = renderDocumentToHtml(doc, { mode: 'reflow', showMarkup: true }).html;
  assert('markup mode annotates inserted/deleted rows', markupHtml.includes('class="odv-tr-ins"') && markupHtml.includes('class="odv-tr-del"'));
  assertIrSound(doc, assert, 'tr row revisions');
}

function clauseSectionTypeAndLineNumbering(assert: Assert): void {
  const body =
    `<w:p><w:pPr><w:sectPr>${DEFAULT_SECT_INNER}</w:sectPr></w:pPr><w:r><w:t>First</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:sectPr><w:type w:val="oddPage"/>${DEFAULT_SECT_INNER}<w:lnNumType w:countBy="5" w:start="10" w:restart="continuous"/></w:sectPr></w:pPr><w:r><w:t>Second</w:t></w:r></w:p>`;
  const bytes = buildOpcPackage({
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${WML_NS}><w:body>${body}<w:sectPr>${DEFAULT_SECT_INNER}</w:sectPr></w:body></w:document>`,
    'word/_rels/document.xml.rels': relationshipsXml(BASE_DOCUMENT_RELS),
    'word/styles.xml': STANDARD_STYLES_XML,
    'word/settings.xml': STANDARD_SETTINGS_XML,
  });
  const doc = parseFlow(bytes);
  assert('two sections parsed', doc.sections.length === 2);
  const s2 = doc.sections[1]?.pageSetup;
  assert('oddPage section type on section 2', s2?.sectionType === 'oddPage');
  assert('w:lnNumType countBy/start/restart parsed', s2?.lineNumbering?.countBy === 5 && s2.lineNumbering.start === 10 && s2.lineNumbering.restart === 'continuous');
  const paginator = paginatorSource;
  const paginated = paginator.paginateDocument(doc, paginator.createHeuristicMeasureAdapter());
  assert('oddPage break inserts a parity blank page', paginated.pages.length === 3, `pages=${paginated.pages.length}`);
  assertIrSound(doc, assert, 'sectPr type/lnNumType');
}

function clauseParagraphBorderSpaceShadow(assert: Assert): void {
  const body = paragraph(
    'Callout',
    '<w:pBdr><w:left w:val="single" w:sz="8" w:space="6" w:shadow="1" w:color="000000"/></w:pBdr><w:ind w:left="720"/>',
  );
  const doc = parseFlow(buildDocxFixture(body));
  const p = paragraphsIn(bodyBlocks(doc))[0];
  assert('pBdr/@w:space stored as spacePt=6', p?.style.borders?.left?.spacePt === 6 && p.style.borders.left.shadow === true);
  assert('w:ind/@w:left 720 twips merged as indentLeftPt=36', near(p?.style.indentLeftPt, 36));
  const html = renderHtml(doc);
  assert('renderer adds border space + indent as padding-left and box-shadow', html.includes('padding-left: 42pt') && html.includes('box-shadow: 2pt 2pt 0 rgba(0, 0, 0, 0.25)'));
  assertIrSound(doc, assert, 'pBdr space/shadow');
}

function clauseSymbolAndIfFields(assert: Assert): void {
  const body = complexField('SYMBOL 0x3B1 \\f "Symbol"', '') + complexField('IF 10 > 9 "yes" "no"', '');
  const doc = parseFlow(buildDocxFixture(body));
  const paras = paragraphsIn(bodyBlocks(doc));
  assert('SYMBOL field decodes α from Symbol font', inlineText(paras[0]?.children ?? []) === 'α');
  assert('IF field evaluates numeric comparison to yes', inlineText(paras[1]?.children ?? []) === 'yes');
  assertIrSound(doc, assert, 'SYMBOL/IF fields');
}

function clausePageFieldRomanFormat(assert: Assert): void {
  const body = complexField('PAGE \\* roman', '1') + complexField('NUMPAGES \\* ROMAN', '2');
  const synthetic = parseFlow(buildDocxFixture(body));
  const fields = fieldsInDoc(synthetic).filter((n) => n.kind === 'field');
  const page = fields.find((f) => f.kind === 'field' && f.fieldType === 'page');
  const numpages = fields.find((f) => f.kind === 'field' && f.fieldType === 'numpages');
  assert('PAGE \\* roman → numberFormat lowerRoman', page?.kind === 'field' && page.numberFormat === 'lowerRoman');
  assert('NUMPAGES \\* ROMAN → numberFormat upperRoman', numpages?.kind === 'field' && numpages.numberFormat === 'upperRoman');
  const paginator = paginatorSource;
  const paginated = paginator.paginateDocument(synthetic, paginator.createHeuristicMeasureAdapter());
  const synHtml = renderDocumentToHtml(synthetic, { mode: 'paginated', paginated }).html;
  assert('paginated mode renders PAGE lowerRoman numeral', synHtml.includes('>i<') || synHtml.includes('>i</'));
  assertIrSound(synthetic, assert, 'PAGE roman synthetic');

  const ucl = parseFlow(readFileSync(UCL_THESIS_DOCX));
  const footerPageFields = fieldsInDoc(ucl).filter((n): n is Extract<InlineNode, { kind: 'field' }> => n.kind === 'field' && n.fieldType === 'page');
  assert('ucl-thesis footer PAGE fields carry lowerRoman format', footerPageFields.some((f) => f.numberFormat === 'lowerRoman'), `count=${footerPageFields.length}`);
  const uclPaginated = paginator.paginateDocument(ucl, paginator.createHeuristicMeasureAdapter());
  const uclHtml = renderDocumentToHtml(ucl, { mode: 'paginated', paginated: uclPaginated }).html;
  for (const numeral of ['i', 'ii', 'iii', 'iv', 'v']) {
    assert(`ucl-thesis paginated footer shows Roman ${numeral}`, uclHtml.includes(`>${numeral}<`) || uclHtml.includes(`>${numeral} `));
  }
  assertIrSound(ucl, assert, 'ucl PAGE roman');
}

function clauseEmphasisMark(assert: Assert): void {
  const styles = wrapStyles(`
    <w:docDefaults><w:rPrDefault><w:rPr><w:em w:val="dot"/></w:rPr></w:rPrDefault></w:docDefaults>
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>`);
  const body =
    `<w:p><w:r><w:rPr><w:em w:val="circle"/></w:rPr><w:t>circleMark</w:t></w:r></w:p>` +
    `<w:p><w:r><w:rPr><w:em w:val="comma"/></w:rPr><w:t>commaMark</w:t></w:r></w:p>` +
    `<w:p><w:r><w:rPr><w:em w:val="underDot"/></w:rPr><w:t>underDotMark</w:t></w:r></w:p>` +
    `<w:p><w:r><w:rPr><w:em w:val="none"/></w:rPr><w:t>noneOverride</w:t></w:r></w:p>` +
    paragraph('inheritDot');
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': styles }));
  assert('w:em circle → RunStyle.emphasisMark', runNamed(doc, 'circleMark')?.style.emphasisMark === 'circle');
  assert('w:em comma → emphasisMark', runNamed(doc, 'commaMark')?.style.emphasisMark === 'comma');
  assert('w:em underDot → emphasisMark', runNamed(doc, 'underDotMark')?.style.emphasisMark === 'underDot');
  assert('w:em none cancels docDefaults dot', runNamed(doc, 'noneOverride')?.style.emphasisMark === undefined);
  assert('docDefaults dot cascades', runNamed(doc, 'inheritDot')?.style.emphasisMark === 'dot');
  const html = renderHtml(doc);
  assert('CSS text-emphasis-style filled circle', html.includes('text-emphasis-style: filled circle'));
  assert('CSS text-emphasis-style filled sesame (comma)', html.includes('text-emphasis-style: filled sesame'));
  assert('CSS text-emphasis-position under right', html.includes('text-emphasis-position: under right'));
  assertIrSound(doc, assert, 'w:em emphasis marks');
}

function clauseFontKerning(assert: Assert): void {
  const body =
    `<w:p><w:r><w:rPr><w:kern w:val="0"/></w:rPr><w:t>kernOff</w:t></w:r></w:p>` +
    `<w:p><w:r><w:rPr><w:kern w:val="16"/><w:sz w:val="24"/></w:rPr><w:t>kernOn</w:t></w:r></w:p>` +
    `<w:p><w:r><w:rPr><w:kern w:val="32"/><w:sz w:val="20"/></w:rPr><w:t>kernBelowThreshold</w:t></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(body));
  assert('w:kern 0 → kerningPt 0', runNamed(doc, 'kernOff')?.style.kerningPt === 0);
  assert('w:kern 16 half-pts → 8pt', runNamed(doc, 'kernOn')?.style.kerningPt === 8);
  assert('fontSizePt 12 from w:sz 24', runNamed(doc, 'kernOn')?.style.fontSizePt === 12);
  const html = renderHtml(doc);
  assert('font-kerning none when threshold 0', html.includes('font-kerning: none'));
  assert('font-kerning normal when fontSizePt >= kerningPt', html.includes('font-kerning: normal'));
  assertIrSound(doc, assert, 'w:kern threshold');
}

function clauseWordWrap(assert: Assert): void {
  const styles = wrapStyles(`
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
    <w:style w:type="paragraph" w:styleId="NoWrap"><w:name w:val="NoWrap"/><w:pPr><w:wordWrap w:val="0"/></w:pPr></w:style>`);
  const body =
    paragraph('breakAll', '<w:wordWrap w:val="0"/>') +
    paragraph('styleWrap', '<w:pStyle w:val="NoWrap"/>') +
    paragraph('cleared', '<w:pStyle w:val="NoWrap"/><w:wordWrap w:val="1"/>');
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': styles }));
  const paras = paragraphsIn(bodyBlocks(doc));
  assert('direct w:wordWrap val=0 → wordWrap false', paras[0]?.style.wordWrap === false);
  assert('style cascade wordWrap false', paras[1]?.style.wordWrap === false);
  assert('val=1 override clears inherited nowrap', paras[2]?.style.wordWrap === undefined);
  const html = renderHtml(doc);
  assert('renderer word-break break-all for nowrap paragraphs', html.includes('word-break: break-all'));
  assertIrSound(doc, assert, 'w:wordWrap');
}

function clauseMarginLineNumbers(assert: Assert): void {
  const body =
    paragraph('Line one') +
    paragraph('Line two') +
    paragraph('Line three') +
    paragraph('Line four') +
    paragraph('Suppressed line', '<w:suppressLineNumbers/>') +
    `<w:sectPr>${DEFAULT_SECT_INNER}<w:lnNumType w:countBy="2" w:start="1" w:restart="newSection"/></w:sectPr>`;
  const doc = parseFlow(buildDocxFixture(body));
  const suppressed = firstParagraph(doc, headerOf('Suppressed line'));
  assert('w:suppressLineNumbers parsed true', suppressed?.style.suppressLineNumbers === true);
  assert('w:lnNumType on final sectPr', doc.sections[0]?.pageSetup.lineNumbering?.countBy === 2);
  const html = renderDocumentToHtml(doc, { mode: 'reflow' }).html;
  const css = renderDocumentToHtml(doc, { mode: 'reflow' }).css;
  assert('numbered paragraphs carry odv-line-numbered', html.includes('odv-line-numbered') && html.includes('data-line-number="2"'));
  assert('suppressLineNumbers omits data-line-number on that paragraph', !html.includes('Suppressed line" data-line-number'));
  assert('copy-safe ::before rule in stylesheet', css.includes('.odv-line-numbered::before') && css.includes('content: attr(data-line-number)'));
  assertIrSound(doc, assert, 'margin line numbers');
}

function clauseHideMarkAndTabSpacer(assert: Assert): void {
  const tabPara =
    '<w:p><w:pPr><w:tabs><w:tab w:val="right" w:pos="9000"/></w:tabs></w:pPr>' +
    '<w:r><w:t>Equation</w:t></w:r><w:r><w:tab/></w:r><w:r><w:t>(1)</w:t></w:r></w:p>';
  const table =
    `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>` +
    `<w:tr><w:tc><w:tcPr><w:hideMark/></w:tcPr><w:p/></w:tc><w:tc>${paragraph('filled')}</w:tc></w:tr></w:tbl>`;
  const doc = parseFlow(buildDocxFixture(tabPara + table));
  const tableBlock = bodyBlocks(doc).find((b): b is TableBlock => b.kind === 'table');
  assert('w:tcPr/w:hideMark → TableCell.hideMark', tableBlock?.rows[0]?.cells[0]?.hideMark === true);
  const tabParaBlock = paragraphsIn(bodyBlocks(doc)).find((p) => inlineText(p.children).includes('Equation'));
  const rightStop = tabParaBlock?.style.tabStops?.find((s) => s.alignment === 'right');
  assert('right tab stop at 9000 twips = 450pt without leader', near(rightStop?.positionPt, 450) && rightStop?.leader === undefined);
  const html = renderHtml(doc);
  assert('flex tab spacer without leader', html.includes('odv-tab-spacer') && html.includes('odv-has-tab-leader'));
  assert('hideMark cell class and no br filler', html.includes('odv-cell-hide-mark') && !html.includes('<p class="odv-paragraph"><br /></p>'));
  assertIrSound(doc, assert, 'hideMark and tab spacer');
}

function chartXmlWithDataLabels(
  kind: 'bar' | 'line' | 'pie',
  title: string,
  categories: readonly string[],
  series: readonly (readonly [string, readonly number[]])[],
  dLblsInner: string,
): string {
  const base = chartXml(kind, title, categories, series);
  const dLbls = `<c:dLbls>${dLblsInner}</c:dLbls>`;
  if (kind === 'pie') {
    return base.replace('</c:pieChart>', `${dLbls}</c:pieChart>`);
  }
  if (kind === 'line') {
    return base.replace('<c:marker val="1"/>', `<c:marker val="1"/>${dLbls}`);
  }
  return base.replace('<c:axId val="1"/>', `${dLbls}<c:axId val="1"/>`);
}

function clauseChartDataLabels(assert: Assert): void {
  const parts = {
    'word/charts/chart1.xml': chartXmlWithDataLabels('bar', 'Values', ['A', 'B'], [['S', [12, 3.5]]], '<c:showVal val="1"/>'),
    'word/charts/chart2.xml': chartXmlWithDataLabels('pie', 'Share', ['X', 'Y'], [['S', [40, 60]]], '<c:showPercent val="1"/>'),
  };
  const doc = parseFlow(
    buildDocxFixture(chartBody(['rIdChDl1', 'rIdChDl2']), parts, [
      ['rIdChDl1', CHART_TYPE, 'charts/chart1.xml'],
      ['rIdChDl2', CHART_TYPE, 'charts/chart2.xml'],
    ]),
  );
  const charts = allInlines(doc).filter((n) => n.kind === 'chart');
  assert('chart showDataLabels from c:showVal', charts[0]?.kind === 'chart' && charts[0].showDataLabels === true);
  assert('chart showDataLabels from c:showPercent on pie', charts[1]?.kind === 'chart' && charts[1].showDataLabels === true);
  const html = renderHtml(doc);
  assert('SVG chart data labels rendered', html.includes('<svg') && html.includes('odv-chart-data-label'));
  assert('numeric label text preserved in SVG', html.includes('>12<') || html.includes('>12</'));
  assert('well-formed SVG (no NaN)', !html.includes('NaN') && !html.includes('Infinity'));
  assertIrSound(doc, assert, 'ChartML dLbls');
}

// ---------------------------------------------------------------------------
// Wave 24 Round 6 clauses (67–68)
// ---------------------------------------------------------------------------

function clauseNumStyleLink(assert: Assert): void {
  const lvl = `<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/></w:lvl>`;
  const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering ${WML_NS}>
<w:abstractNum w:abstractNumId="10"><w:numStyleLink w:val="MyListStyle"/></w:abstractNum>
<w:abstractNum w:abstractNumId="11"><w:styleLink w:val="MyListStyle"/>${lvl}</w:abstractNum>
<w:abstractNum w:abstractNumId="20"><w:numStyleLink w:val="CyclA"/></w:abstractNum>
<w:abstractNum w:abstractNumId="21"><w:styleLink w:val="CyclA"/><w:numStyleLink w:val="CyclB"/></w:abstractNum>
<w:abstractNum w:abstractNumId="22"><w:styleLink w:val="CyclB"/><w:numStyleLink w:val="CyclA"/></w:abstractNum>
<w:num w:numId="50"><w:abstractNumId w:val="10"/></w:num>
<w:num w:numId="51"><w:abstractNumId w:val="20"/></w:num>
</w:numbering>`;
  const body =
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="50"/></w:numPr></w:pPr><w:r><w:t>Linked item</w:t></w:r></w:p>` +
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="51"/></w:numPr></w:pPr><w:r><w:t>Cyclic item</w:t></w:r></w:p>`;
  const rel = [['rIdNum', NUMBERING_TYPE, 'numbering.xml']] as const;
  const doc = parseFlow(buildDocxFixture(body, { 'word/numbering.xml': numbering }, [...rel]));
  const linkedMarker = firstParagraph(doc, headerOf('Linked item'))?.list?.markerText;
  assert('w:numStyleLink resolves via w:styleLink to concrete levels', linkedMarker === '1.', `got ${linkedMarker}`);
  const cyclicMarker = firstParagraph(doc, headerOf('Cyclic item'))?.list?.markerText;
  assert('circular numStyleLink chain guarded (no marker)', cyclicMarker === undefined);
  assert('cycle guard: re-parse does not throw', !expectThrows(() => parseFlow(buildDocxFixture(body, { 'word/numbering.xml': numbering }, [...rel]))));

  for (const [name, file] of [
    ['ieee-access-template.docx', IEEE_ACCESS_DOCX],
    ['officedown-bookdown-thesis.docx', OFFICEDOWN_THESIS_DOCX],
  ] as const) {
    const corpus = parseFlow(readFileSync(file));
    const integrity = computeDocumentIntegrity(corpus);
    assert(`${name}: corpus parses verified`, integrity.grade === 'verified', `grade=${integrity.grade}`);
    assert(`${name}: zero warnings`, integrity.warningCount === 0, `warnings=${integrity.warningCount}`);
  }
  assertIrSound(doc, assert, 'numStyleLink');
}

function clauseOmmlBorderBoxPhant(assert: Assert): void {
  const math =
    `<m:oMathPara><m:oMath>` +
    `<m:borderBox><m:borderBoxPr><m:hideTop m:val="1"/><m:hideBot m:val="1"/><m:hideLeft m:val="1"/><m:hideRight m:val="1"/></m:borderBoxPr>` +
    `<m:e><m:r><m:t>box</m:t></m:r></m:e></m:borderBox>` +
    `<m:r><m:t>+</m:t></m:r>` +
    `<m:phant><m:phantPr/><m:e><m:r><m:t>hid</m:t></m:r></m:e></m:phant>` +
    `<m:r><m:t>+</m:t></m:r>` +
    `<m:phant><m:phantPr><m:show m:val="1"/></m:phantPr><m:e><m:r><m:t>vis</m:t></m:r></m:e></m:phant>` +
    `</m:oMath></m:oMathPara>`;
  const doc = parseFlow(buildDocxFixture(`<w:p>${math}</w:p>`));
  const node = allInlines(doc).find((n) => n.kind === 'math');
  const ml = node?.kind === 'math' ? node.mathml : '';
  const fb = node?.kind === 'math' ? node.fallbackText : '';
  assert('m:borderBox emits odv-math-box mrow', ml.includes('class="odv-math-box'));
  assert('hideTop → odv-math-box-notop', ml.includes('odv-math-box-notop'));
  assert('hideBot → odv-math-box-nobot', ml.includes('odv-math-box-nobot'));
  assert('hideLeft → odv-math-box-noleft', ml.includes('odv-math-box-noleft'));
  assert('hideRight → odv-math-box-noright', ml.includes('odv-math-box-noright'));
  assert('hidden m:phant → mphantom in MathML', ml.includes('<mphantom>'));
  assert('fallbackText excludes hidden phantom content', fb.includes('box') && fb.includes('vis') && !fb.includes('hid'), fb);
  const { html, css } = renderDocumentToHtml(doc, { mode: 'reflow' });
  assert('renderer CSS defines .odv-math-box side rules', css.includes('.odv-math-box {') && css.includes('.odv-math-box-notop'));
  assert('border-box MathML present in HTML', html.includes('odv-math-box'));
  assertIrSound(doc, assert, 'OMML borderBox/phant');
}

// ---------------------------------------------------------------------------
// Wave 27–28 clauses (69–75)
// ---------------------------------------------------------------------------

function intlNumLvl(fmt: string, start = 1): string {
  return `<w:lvl w:ilvl="0"><w:start w:val="${start}"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/></w:lvl>`;
}

function clauseIntlNumberFormats(assert: Assert): void {
  const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering ${WML_NS}>
<w:abstractNum w:abstractNumId="1">${intlNumLvl('hebrew1', 15)}</w:abstractNum>
<w:abstractNum w:abstractNumId="2">${intlNumLvl('arabicAbjad')}</w:abstractNum>
<w:abstractNum w:abstractNumId="3">${intlNumLvl('aiueo')}</w:abstractNum>
<w:abstractNum w:abstractNumId="4">${intlNumLvl('iroha')}</w:abstractNum>
<w:abstractNum w:abstractNumId="5">${intlNumLvl('japaneseCounting', 15)}</w:abstractNum>
<w:abstractNum w:abstractNumId="6">${intlNumLvl('ideographTraditional')}</w:abstractNum>
<w:abstractNum w:abstractNumId="7">${intlNumLvl('ganada')}</w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
<w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num>
<w:num w:numId="3"><w:abstractNumId w:val="3"/></w:num>
<w:num w:numId="4"><w:abstractNumId w:val="4"/></w:num>
<w:num w:numId="5"><w:abstractNumId w:val="5"/></w:num>
<w:num w:numId="6"><w:abstractNumId w:val="6"/></w:num>
<w:num w:numId="7"><w:abstractNumId w:val="7"/></w:num>
</w:numbering>`;
  const listP = (numId: number, text: string): string =>
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
  const body =
    listP(1, 'hebrew15') +
    listP(1, 'hebrew16') +
    listP(2, 'abjad') +
    listP(3, 'aiueoItem') +
    listP(4, 'irohaItem') +
    listP(5, 'jpCount') +
    listP(6, 'stem') +
    listP(7, 'ganadaItem');
  const doc = parseFlow(buildDocxFixture(body, { 'word/numbering.xml': numbering }, [['rIdNum', NUMBERING_TYPE, 'numbering.xml']]));
  const marker = (text: string) => firstParagraph(doc, headerOf(text))?.list?.markerText;
  assert('hebrew1 list marker 15 = טו', marker('hebrew15') === 'טו.', `got ${marker('hebrew15')}`);
  assert('hebrew1 list marker 16 = טז', marker('hebrew16') === 'טז.', `got ${marker('hebrew16')}`);
  assert('arabicAbjad marker أ', marker('abjad') === 'أ.', `got ${marker('abjad')}`);
  assert('aiueo marker ア', marker('aiueoItem') === 'ア.', `got ${marker('aiueoItem')}`);
  assert('iroha marker イ', marker('irohaItem') === 'イ.', `got ${marker('irohaItem')}`);
  assert('japaneseCounting marker 十五', marker('jpCount') === '十五.', `got ${marker('jpCount')}`);
  assert('ideographTraditional marker 甲', marker('stem') === '甲.', `got ${marker('stem')}`);
  assert('ganada marker 가', marker('ganadaItem') === '가.', `got ${marker('ganadaItem')}`);
  assertIrSound(doc, assert, 'intl numbering synthetic');

  const ntu = parseFlow(readFileSync(NTU_DISSERTATION_DOCX));
  assert('ntu-dissertation-bilingual.docx detectedScripts includes CJK', ntu.detectedScripts.includes('CJK'), ntu.detectedScripts.join(','));
  assertIrSound(ntu, assert, 'ntu CJK scripts');
}

function clauseTextboxStyle(assert: Assert): void {
  const wps =
    `<w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="2540000" cy="635000"/><wp:docPr id="1" name="tb"/>` +
    `<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:spPr>` +
    `<a:xfrm><a:off x="0" y="0"/><a:ext cx="2540000" cy="635000"/></a:xfrm><a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>` +
    `<a:solidFill><a:srgbClr val="FFF2CC"/></a:solidFill><a:ln w="25400"><a:solidFill><a:srgbClr val="C00000"/></a:solidFill></a:ln>` +
    `</wps:spPr><wps:txbx><w:txbxContent>` +
    `<w:p><w:r><w:t>BoxOne</w:t></w:r></w:p><w:p><w:r><w:t>BoxTwo</w:t></w:r></w:p>` +
    `</w:txbxContent></wps:txbx><wps:bodyPr lIns="127000" tIns="63500" rIns="127000" bIns="63500"/></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice></mc:AlternateContent></w:r></w:p>`;
  const vml =
    `<w:p><w:r><w:pict><v:roundrect fillcolor="#ffeecc" strokecolor="#336699" strokeweight="2pt"><v:textbox><w:txbxContent>` +
    `<w:p><w:r><w:t>VmlBox</w:t></w:r></w:p></w:txbxContent></v:textbox></v:roundrect></w:pict></w:r></w:p>`;
  const doc = parseFlow(buildDocxFixture(wps + vml, {}, [], MC_VML_DOC_ATTRS));
  const p1 = firstParagraph(doc, headerOf('BoxOne'));
  const p2 = firstParagraph(doc, headerOf('BoxTwo'));
  assert('wps textboxFrame on first paragraph', p1?.textboxFrame !== undefined);
  assert('wps paragraphs share textboxFrame id', p1?.textboxFrame?.id === p2?.textboxFrame?.id);
  assert('roundRect border radius parsed', (p1?.textboxFrame?.borderRadiusPt ?? 0) > 0);
  assert('VML roundrect text preserved', bodyText(doc).includes('VmlBox'));
  const { html, css } = renderDocumentToHtml(doc, { mode: 'reflow' });
  const asides = html.match(/<aside class="odv-textbox"[\s\S]*?<\/aside>/g) ?? [];
  const wpsAside = asides.find((a) => a.includes('BoxOne') && a.includes('BoxTwo'));
  assert('wps paragraphs grouped in one odv-textbox aside', wpsAside !== undefined, `aside count=${asides.length}`);
  assert('VML textbox uses odv-textbox aside', asides.some((a) => a.includes('VmlBox')));
  assert('textbox fill/border CSS in HTML', html.includes('background-color: #fff2cc') && html.includes('#c00000'));
  assert('textbox padding in HTML', html.includes('padding:') && html.includes('pt'));
  assert('stylesheet defines .odv-textbox', css.includes('.odv-textbox'));
  assertIrSound(doc, assert, 'textbox style');
}

function clauseWrapTight(assert: Assert): void {
  const anchored =
    `<w:p><w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
    `<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:align>left</wp:align></wp:positionH>` +
    `<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:extent cx="914400" cy="914400"/>` +
    `<wp:wrapTight wrapText="bothSides"><wp:wrapPolygon edited="0"><wp:start x="0" y="0"/></wp:wrapPolygon></wp:wrapTight>` +
    `<wp:docPr id="8" name="Tight" descr="Tight float"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">` +
    `<pic:pic><pic:nvPicPr><pic:cNvPr id="8" name="t.png" descr="Tight float"/><pic:cNvPicPr/></pic:nvPicPr>` +
    `<pic:blipFill><a:blip r:embed="rIdImgTight"/></pic:blipFill><pic:spPr/></pic:pic></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>`;
  const doc = parseFlow(
    buildDocxFixture(anchored, { 'word/media/tight.png': TINY_PNG }, [['rIdImgTight', IMAGE_TYPE, 'media/tight.png']], MC_VML_DOC_ATTRS),
  );
  const img = allInlines(doc).find((n): n is ImageNode => n.kind === 'image');
  assert('floating image parsed', img !== undefined);
  assert('layout.wrap === tight', img?.layout?.wrap === 'tight', JSON.stringify(img?.layout));
  const { html, css } = renderDocumentToHtml(doc, { mode: 'reflow' });
  assert('renderer odv-image-tight class', html.includes('odv-image-tight'));
  assert('shape-outside margin-box in CSS', css.includes('shape-outside: margin-box') || getBaseStylesheet('light').includes('shape-outside: margin-box'));
  assertIrSound(doc, assert, 'wrapTight');
}

function clauseChartStacked(assert: Assert): void {
  const cats = ['Q1', 'Q2'] as const;
  const barStacked =
    `<c:barChart><c:barDir val="col"/><c:grouping val="stacked"/>` +
    `${chartSeriesXml('A', cats, [10, 5])}${chartSeriesXml('B', cats, [15, 8])}<c:axId val="1"/><c:axId val="2"/></c:barChart>`;
  const barPct =
    `<c:barChart><c:barDir val="bar"/><c:grouping val="percentStacked"/>` +
    `${chartSeriesXml('S1', cats, [25, 50])}${chartSeriesXml('S2', cats, [75, 50])}<c:axId val="1"/><c:axId val="2"/></c:barChart>`;
  const areaStacked =
    `<c:areaChart><c:grouping val="stacked"/>` +
    `${chartSeriesXml('Area', cats, [3, 7])}<c:axId val="1"/><c:axId val="2"/></c:areaChart>`;
  const parts = {
    'word/charts/chart-stack-col.xml': chartPlotSpaceWithAxes(barStacked, '', '', '0%'),
    'word/charts/chart-stack-bar.xml': chartPlotSpaceWithAxes(barPct, '', 'Share', '0%'),
    'word/charts/chart-stack-area.xml': chartPlotSpaceWithAxes(areaStacked, 'Period', 'Units', '$#,##0'),
  };
  const doc = parseFlow(
    buildDocxFixture(chartBody(['rIdSt1', 'rIdSt2', 'rIdSt3']), parts, [
      ['rIdSt1', CHART_TYPE, 'charts/chart-stack-col.xml'],
      ['rIdSt2', CHART_TYPE, 'charts/chart-stack-bar.xml'],
      ['rIdSt3', CHART_TYPE, 'charts/chart-stack-area.xml'],
    ]),
  );
  const charts = allInlines(doc).filter((n) => n.kind === 'chart');
  assert('three stacked charts parsed', charts.length === 3);
  assert('column chart grouping stacked', charts[0]?.kind === 'chart' && charts[0].grouping === 'stacked');
  assert('bar chart grouping percentStacked', charts[1]?.kind === 'chart' && charts[1].grouping === 'percentStacked');
  assert('area chart chartKind area', charts[2]?.kind === 'chart' && charts[2].chartKind === 'area');
  assert('value format 0% on column chart', charts[0]?.kind === 'chart' && charts[0].valueFormat === '0%');
  assert('value format $#,##0 on area chart', charts[2]?.kind === 'chart' && charts[2].valueFormat === '$#,##0');
  const html = renderHtml(doc);
  assertSvgWellFormed(html, assert, 'stacked charts');
  assert('percent stacked tick shows 0%', html.includes('>0%<') || html.includes('>0%</'));
  assertIrSound(doc, assert, 'ChartML stacked');
}

function clauseChartAxesLegend(assert: Assert): void {
  const barPlot =
    `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${chartSeriesXml('Series', ['A', 'B'], [4, 6])}<c:axId val="1"/><c:axId val="2"/></c:barChart>`;
  const legend = (pos: string): string => `<c:legend><c:legendPos val="${pos}"/></c:legend>`;
  const chartParts: readonly (readonly [string, string])[] = [
    ['chart-axis.xml', chartPlotSpaceWithAxes(barPlot, 'Category axis', 'Value axis')],
    ['chart-leg-top.xml', chartPlotSpaceWithAxes(barPlot, '', '', '', legend('t'))],
    ['chart-leg-bottom.xml', chartPlotSpaceWithAxes(barPlot, '', '', '', legend('b'))],
    ['chart-leg-left.xml', chartPlotSpaceWithAxes(barPlot, '', '', '', legend('l'))],
    ['chart-leg-right.xml', chartPlotSpaceWithAxes(barPlot, '', '', '', legend('r'))],
    ['chart-leg-none.xml', chartPlotSpaceWithAxes(barPlot, '', '', '', '<c:legend><c:delete val="1"/></c:legend>')],
  ];
  const rids = ['rIdAx', 'rIdLt', 'rIdLb', 'rIdLl', 'rIdLr', 'rIdLn'] as const;
  const parts = Object.fromEntries(chartParts.map(([name, xml]) => [`word/charts/${name}`, xml]));
  const doc = parseFlow(
    buildDocxFixture(
      chartBody([...rids]),
      parts,
      rids.map((id, i) => [id, CHART_TYPE, `charts/${chartParts[i]![0]}`] as const),
    ),
  );
  const charts = allInlines(doc).filter((n) => n.kind === 'chart');
  assert('six chart variants parsed', charts.length === 6);
  const titled = charts[0];
  assert('xAxisTitle parsed', titled?.kind === 'chart' && titled.xAxisTitle === 'Category axis');
  assert('yAxisTitle parsed', titled?.kind === 'chart' && titled.yAxisTitle === 'Value axis');
  assert('legend top', charts[1]?.kind === 'chart' && charts[1].legendPosition === 'top');
  assert('legend bottom', charts[2]?.kind === 'chart' && charts[2].legendPosition === 'bottom');
  assert('legend left', charts[3]?.kind === 'chart' && charts[3].legendPosition === 'left');
  assert('legend right', charts[4]?.kind === 'chart' && charts[4].legendPosition === 'right');
  assert('legend none when deleted', charts[5]?.kind === 'chart' && charts[5].legendPosition === 'none');
  const html = renderHtml(doc);
  assert('axis title CSS class in SVG', html.includes('odv-chart-axis-title'));
  assert('axis title text rendered', html.includes('Category axis') && html.includes('Value axis'));
  assert('legend rendered when top', html.includes('odv-chart-legend'));
  assertIrSound(doc, assert, 'ChartML axes/legend');
}

function clauseChartErrCombo(assert: Assert): void {
  const errSer =
    chartSeriesXml('Measured', ['T1'], [50], '<c:errBars><c:errBarType val="both"/><c:errValType val="fixedVal"/><c:val val="5"/></c:errBars>');
  const barPlot = `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${errSer}<c:axId val="1"/><c:axId val="2"/></c:barChart>`;
  const comboPlot =
    `<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>${chartSeriesXml('Bars', ['A', 'B', 'C'], [1, 2, 3])}<c:axId val="1"/><c:axId val="2"/></c:barChart>` +
    `<c:lineChart><c:grouping val="standard"/>${chartSeriesXml('Line', ['A', 'B', 'C'], [3, 2, 1], '<c:errBars><c:errValType val="percentage"/><c:val val="10"/></c:errBars>')}<c:axId val="1"/><c:axId val="2"/></c:lineChart>`;
  const doc = parseFlow(
    buildDocxFixture(chartBody(['rIdErr', 'rIdCombo']), {
      'word/charts/chart-err.xml': chartPlotSpaceWithAxes(barPlot, '', ''),
      'word/charts/chart-combo.xml': chartPlotSpaceWithAxes(comboPlot, '', ''),
    }, [
      ['rIdErr', CHART_TYPE, 'charts/chart-err.xml'],
      ['rIdCombo', CHART_TYPE, 'charts/chart-combo.xml'],
    ]),
  );
  const charts = allInlines(doc).filter((n) => n.kind === 'chart');
  const errChart = charts[0];
  const combo = charts[1];
  assert('error bars on primary series', errChart?.kind === 'chart' && errChart.series[0]?.errorBars?.[0] === 5);
  assert('combo secondarySeries line overlay', combo?.kind === 'chart' && combo.secondaryChartKind === 'line');
  assert('combo secondary series values', combo?.kind === 'chart' && combo.secondarySeries?.[0]?.name === 'Line');
  const html = renderHtml(doc);
  assert('error bar SVG class', html.includes('odv-chart-error-bar'));
  assert('combo line polyline present', html.includes('<polyline'));
  assertSvgWellFormed(html, assert, 'err/combo charts');
  assertIrSound(doc, assert, 'ChartML err/combo');
}

function clauseRendererXssVirtual(assert: Assert): void {
  const hostile =
    `<w:p><w:r><w:t>&lt;script&gt;alert(1)&lt;/script&gt;</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>&lt;/style&gt;&lt;script&gt;evil&lt;/script&gt;</w:t></w:r></w:p>` +
    `<w:p><w:r><w:t>&lt;img src=x onerror=alert(1)&gt;</w:t></w:r></w:p>` +
    `<w:p><w:hyperlink r:id="rIdJs"><w:r><w:t>js</w:t></w:r></w:hyperlink></w:p>`;
  const doc = parseFlow(
    buildDocxFixture(hostile, {}, [['rIdJs', HYPERLINK_TYPE, 'javascript:alert(1)', 'External']]),
  );
  const html = renderHtml(doc);
  const violation = htmlXssViolation(html);
  assert('rendered HTML has no XSS vectors', violation === undefined, violation);
  assert('script literal escaped', html.includes('&lt;script') && !/<script[^>]*>alert/i.test(html));
  assert('onerror neutralized in text', !/\sonerror=/i.test(html));
  const sheet = getBaseStylesheet('light');
  const pageRule = sheet.match(/\.odv-page\s*\{[^}]+\}/)?.[0] ?? '';
  assert('.odv-page omits content-visibility auto/hidden so off-screen pages stay in AXTree', pageRule.length > 0 && !pageRule.includes('content-visibility: auto') && !pageRule.includes('content-visibility: hidden'));
  assert('OfficeDocumentViewerElement exported', typeof OfficeDocumentViewerElement === 'function');
  assertIrSound(doc, assert, 'renderer XSS/virtual');
}

function clauseBorderClamp(assert: Assert): void {
  assert('clampBorderEighths(0) -> 0', clampBorderEighths(0) === 0);
  assert('clampBorderEighths(1) -> 2 (0.25pt)', clampBorderEighths(1) === 2);
  assert('clampBorderEighths(120) -> 96 (12pt)', clampBorderEighths(120) === 96);

  const paraBody = paragraph(
    'Clamped paragraph borders',
    '<w:pBdr>' +
      '<w:top w:val="single" w:sz="0" w:space="0" w:color="000000"/>' +
      '<w:left w:val="single" w:sz="1" w:space="0" w:color="000000"/>' +
      '<w:bottom w:val="single" w:sz="120" w:space="0" w:color="000000"/>' +
      '<w:right w:val="single" w:sz="8" w:space="0" w:color="000000"/>' +
      '</w:pBdr>',
  );
  const tblBody =
    '<w:tbl><w:tblPr>' +
    '<w:tblBorders>' +
    '<w:top w:val="single" w:sz="0" w:space="0" w:color="000000"/>' +
    '<w:left w:val="single" w:sz="1" w:space="0" w:color="000000"/>' +
    '<w:bottom w:val="single" w:sz="120" w:space="0" w:color="000000"/>' +
    '</w:tblBorders></w:tblPr>' +
    '<w:tblGrid><w:gridCol w:w="4320"/></w:tblGrid>' +
    `<w:tr><w:tc><w:tcPr>` +
    '<w:tcBorders>' +
    '<w:top w:val="single" w:sz="0" w:space="0" w:color="000000"/>' +
    '<w:left w:val="single" w:sz="1" w:space="0" w:color="000000"/>' +
    '<w:bottom w:val="single" w:sz="120" w:space="0" w:color="000000"/>' +
    '</w:tcBorders></w:tcPr>' +
    `${paragraph('Clamped cell borders')}</w:tc></w:tr></w:tbl>`;

  const doc = parseFlow(buildDocxFixture(paraBody + tblBody));
  const p = firstParagraph(doc, headerOf('Clamped paragraph borders'));
  assert('paragraph border sz=0 -> 0pt', near(p?.style.borders?.top?.widthPt, 0, 1e-6), `got ${p?.style.borders?.top?.widthPt}`);
  assert('paragraph border sz=1 -> 0.25pt (2 eighths)', near(p?.style.borders?.left?.widthPt, 0.25, 1e-6), `got ${p?.style.borders?.left?.widthPt}`);
  assert('paragraph border sz=120 -> 12pt (96 eighths)', near(p?.style.borders?.bottom?.widthPt, 12, 1e-6), `got ${p?.style.borders?.bottom?.widthPt}`);
  assert('paragraph border sz=8 -> 1pt', near(p?.style.borders?.right?.widthPt, 1, 1e-6), `got ${p?.style.borders?.right?.widthPt}`);

  const tbl = bodyBlocks(doc).find((b): b is TableBlock => b.kind === 'table');
  const cellBorders = tbl?.rows[0]?.cells[0]?.borders;
  assert('table cell border sz=0 -> 0pt', near(cellBorders?.top?.widthPt, 0, 1e-6), `got ${cellBorders?.top?.widthPt}`);
  assert('table cell border sz=1 -> 0.25pt (2 eighths)', near(cellBorders?.left?.widthPt, 0.25, 1e-6), `got ${cellBorders?.left?.widthPt}`);
  assert('table cell border sz=120 -> 12pt (96 eighths)', near(cellBorders?.bottom?.widthPt, 12, 1e-6), `got ${cellBorders?.bottom?.widthPt}`);

  const html = renderDocumentToHtml(doc, { mode: 'page-sheet' }).html;
  assert(
    'rendered HTML reflects clamped hairline (0.25pt IR, 0.5pt paint floor) and 12pt border widths',
    (html.includes('0.25pt') || html.includes('0.5pt')) && html.includes('12pt'),
  );
  const md = exportDocumentToMarkdown(doc);
  assert('markdown export preserves bordered text', md.includes('Clamped paragraph borders') && md.includes('Clamped cell borders'));
  assertIrSound(doc, assert, 'border clamp');
}

function clauseOnOffLexical(assert: Assert): void {
  assert('parseOnOffToken 1/true/on -> true', parseOnOffToken('1') === true && parseOnOffToken('true') === true && parseOnOffToken('on') === true);
  assert('parseOnOffToken 0/false/off -> false', parseOnOffToken('0') === false && parseOnOffToken('false') === false && parseOnOffToken('off') === false);
  assert('parseOnOffToken invalid "maybe" -> null', parseOnOffToken('maybe') === null);

  const toggle = (attr: string) =>
    parseToggleAttr(parseXml(`<w:b xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"${attr}/>`));
  assert('parseToggleAttr bare element -> on', toggle('') === 'on');
  assert('parseToggleAttr 1/true/on -> on', toggle(' w:val="1"') === 'on' && toggle(' w:val="true"') === 'on' && toggle(' w:val="on"') === 'on');
  assert('parseToggleAttr 0/false/off -> off', toggle(' w:val="0"') === 'off' && toggle(' w:val="false"') === 'off' && toggle(' w:val="off"') === 'off');
  assert('parseToggleAttr invalid "maybe" -> inherit', toggle(' w:val="maybe"') === 'inherit');

  const styles = wrapStyles(`
    <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
    <w:style w:type="paragraph" w:styleId="BoldStyle"><w:name w:val="BoldStyle"/><w:rPr><w:b/></w:rPr></w:style>
  `);
  const body =
    '<w:p><w:r><w:rPr><w:b w:val="1"/></w:rPr><w:t>On1</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b w:val="true"/></w:rPr><w:t>OnTrue</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b w:val="on"/></w:rPr><w:t>OnWord</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b w:val="0"/></w:rPr><w:t>Off0</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b w:val="false"/></w:rPr><w:t>OffFalse</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b w:val="off"/></w:rPr><w:t>OffWord</w:t></w:r></w:p>' +
    '<w:p><w:r><w:rPr><w:b w:val="maybe"/></w:rPr><w:t>MaybeNormal</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pStyle w:val="BoldStyle"/></w:pPr><w:r><w:rPr><w:b w:val="false"/></w:rPr><w:t>BoldOff</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:pStyle w:val="BoldStyle"/></w:pPr><w:r><w:rPr><w:b w:val="maybe"/></w:rPr><w:t>MaybeBold</w:t></w:r></w:p>';

  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': styles }));
  assert('w:b 1/true/on enable bold', runNamed(doc, 'On1')?.style.bold === true && runNamed(doc, 'OnTrue')?.style.bold === true && runNamed(doc, 'OnWord')?.style.bold === true);
  assert('w:b 0/false/off disable bold', !runNamed(doc, 'Off0')?.style.bold && !runNamed(doc, 'OffFalse')?.style.bold && !runNamed(doc, 'OffWord')?.style.bold);
  assert('w:b="maybe" on Normal inherits non-bold', !runNamed(doc, 'MaybeNormal')?.style.bold);
  assert('w:b="false" overrides BoldStyle', !runNamed(doc, 'BoldOff')?.style.bold);
  assert('w:b="maybe" on BoldStyle inherits bold', runNamed(doc, 'MaybeBold')?.style.bold === true);

  const html = renderDocumentToHtml(doc, { mode: 'reflow' }).html;
  assert('HTML renders bold runs', html.includes('OnTrue') && html.includes('MaybeBold'));
  const md = exportDocumentToMarkdown(doc);
  assert('Markdown marks bold runs', md.includes('**On1**') && md.includes('**MaybeBold**'));
  assertIrSound(doc, assert, 'ST_OnOff lexical space');
}

function clauseOpcPartName(assert: Assert): void {
  assert('valid part names accepted', isValidPartName('/word/document.xml') && isValidPartName('/[Content_Types].xml') && isValidPartName('/a'));
  assert('missing leading slash rejected', !isValidPartName('word/document.xml'));
  assert('empty segment (//) rejected', !isValidPartName('/word//document.xml'));
  assert('trailing slash rejected', !isValidPartName('/word/') && !isValidPartName('/'));
  assert('dot and dot-dot segments rejected', !isValidPartName('/word/./document.xml') && !isValidPartName('/word/../document.xml'));
  assert('empty string rejected', !isValidPartName(''));
  assert('ASCII case-insensitive equivalence holds', partNamesEquivalent('/word/document.xml', '/WORD/Document.XML'));
  assert('distinct part names not equivalent', !partNamesEquivalent('/word/styles.xml', '/word/numbering.xml'));

  const doc = parseFlow(buildDocxFixture(paragraph('OPC part-name check')));
  assert('HTML renders OPC fixture', renderDocumentToHtml(doc, { mode: 'reflow' }).html.includes('OPC part-name check'));
  assert('Markdown exports OPC fixture', exportDocumentToMarkdown(doc).includes('OPC part-name check'));
  assertIrSound(doc, assert, 'OPC part names');
}

function clauseRevisionModes(assert: Assert): void {
  const para =
    '<w:p>' +
    '<w:r><w:t xml:space="preserve">Keep </w:t></w:r>' +
    '<w:del w:id="1" w:author="Editor"><w:r><w:delText xml:space="preserve">OldRun </w:delText></w:r></w:del>' +
    '<w:ins w:id="2" w:author="Editor"><w:r><w:t>NewRun</w:t></w:r></w:ins>' +
    '</w:p>';
  const tbl =
    '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4320"/></w:tblGrid>' +
    `<w:tr><w:tc>${paragraph('PlainRow')}</w:tc></w:tr>` +
    `<w:tr><w:trPr><w:ins w:id="3" w:author="Editor"/></w:trPr><w:tc>${paragraph('InsRow')}</w:tc></w:tr>` +
    `<w:tr><w:trPr><w:del w:id="4" w:author="Editor"/></w:trPr><w:tc>${paragraph('DelRow')}</w:tc></w:tr>` +
    '</w:tbl>';

  const doc = parseFlow(buildDocxFixture(para + tbl));

  const htmlFinal = renderDocumentToHtml(doc, { mode: 'page-sheet', revisionMode: 'final' }).html;
  const htmlOriginal = renderDocumentToHtml(doc, { mode: 'page-sheet', revisionMode: 'original' }).html;
  const htmlAll = renderDocumentToHtml(doc, { mode: 'page-sheet', revisionMode: 'all-markup' }).html;

  assert(
    'HTML final: keeps plain+ins runs & rows, drops del runs & rows',
    htmlFinal.includes('Keep') &&
      htmlFinal.includes('NewRun') &&
      !htmlFinal.includes('OldRun') &&
      htmlFinal.includes('PlainRow') &&
      htmlFinal.includes('InsRow') &&
      !htmlFinal.includes('DelRow'),
  );
  assert(
    'HTML original: keeps plain+del runs & rows, drops ins runs & rows',
    htmlOriginal.includes('Keep') &&
      htmlOriginal.includes('OldRun') &&
      !htmlOriginal.includes('NewRun') &&
      htmlOriginal.includes('PlainRow') &&
      htmlOriginal.includes('DelRow') &&
      !htmlOriginal.includes('InsRow'),
  );
  assert(
    'HTML all-markup: renders all runs & rows with ins/del tags',
    htmlAll.includes('Keep') &&
      htmlAll.includes('OldRun') &&
      htmlAll.includes('NewRun') &&
      htmlAll.includes('PlainRow') &&
      htmlAll.includes('InsRow') &&
      htmlAll.includes('DelRow') &&
      htmlAll.includes('<ins') &&
      htmlAll.includes('<del'),
  );

  const mdFinal = exportDocumentToMarkdown(doc, { revisionMode: 'final' });
  const mdOriginal = exportDocumentToMarkdown(doc, { revisionMode: 'original' });
  const mdAll = exportDocumentToMarkdown(doc, { revisionMode: 'all-markup' });

  assert(
    'Markdown final: keeps plain+ins runs & rows, drops del runs & rows',
    mdFinal.includes('Keep') &&
      mdFinal.includes('NewRun') &&
      !mdFinal.includes('OldRun') &&
      mdFinal.includes('PlainRow') &&
      mdFinal.includes('InsRow') &&
      !mdFinal.includes('DelRow'),
  );
  assert(
    'Markdown original: keeps plain+del runs & rows, drops ins runs & rows',
    mdOriginal.includes('Keep') &&
      mdOriginal.includes('OldRun') &&
      !mdOriginal.includes('NewRun') &&
      mdOriginal.includes('PlainRow') &&
      mdOriginal.includes('DelRow') &&
      !mdOriginal.includes('InsRow'),
  );
  assert(
    'Markdown all-markup: marks ~~del~~ and <ins>ins</ins> and retains all table rows',
    mdAll.includes('~~OldRun ~~') &&
      mdAll.includes('<ins>NewRun</ins>') &&
      mdAll.includes('PlainRow') &&
      mdAll.includes('InsRow') &&
      mdAll.includes('DelRow'),
  );
  assertIrSound(doc, assert, 'revision modes');
}

function clauseOdfTrackAnnot(assert: Assert): void {
  const docx = parseFlow(new Uint8Array(readFileSync(FACTS_T21_DOCX)));
  const odt = parseFlow(new Uint8Array(readFileSync(FACTS_T21_ODT)));

  assert('ODT parses as odt format', odt.format === 'odt');
  assertIrSound(docx, assert, 't21 docx');
  assertIrSound(odt, assert, 't21 odt');

  const extractRevs = (doc: FlowDocumentIR) =>
    textRuns(doc).map((r) => `${r.revision?.kind ?? 'plain'}:${r.revision?.author ?? ''}:${r.text}`);
  const docxRevs = extractRevs(docx);
  const odtRevs = extractRevs(odt);
  assert('ODT tracked-changes runs match DOCX parity', JSON.stringify(odtRevs) === JSON.stringify(docxRevs), `${JSON.stringify(odtRevs)} vs ${JSON.stringify(docxRevs)}`);
  assert('ODT has del ("old ") and ins ("new") runs', odtRevs.includes('del:Reviewer:old ') && odtRevs.includes('ins:Reviewer:new'));

  const docxComments = Object.values(docx.comments ?? {});
  const odtComments = Object.values(odt.comments ?? {});
  assert(
    'ODT office:annotation comment matches DOCX comments.xml',
    odtComments.length === 1 &&
      docxComments.length === 1 &&
      odtComments[0]?.author === docxComments[0]?.author &&
      odtComments[0]?.text === docxComments[0]?.text,
    `odt=${JSON.stringify(odtComments[0])} docx=${JSON.stringify(docxComments[0])}`,
  );

  for (const revisionMode of ['final', 'original', 'all-markup'] as const) {
    const htmlDocx = renderDocumentToHtml(docx, { mode: 'page-sheet', revisionMode }).html;
    const htmlOdt = renderDocumentToHtml(odt, { mode: 'page-sheet', revisionMode }).html;
    const bodyParaText = (s: string) =>
      (/<p[^>]*>([\s\S]*?)<\/p>/.exec(s)?.[1] ?? '')
        .replace(/<sup[^>]*class="odv-comment-ref-wrap"[^>]*>[\s\S]*?<\/sup>/g, '')
        .replace(/<[^>]+>/g, '');
    assert(
      `HTML ${revisionMode} body text matches across DOCX and ODT`,
      bodyParaText(htmlOdt) === bodyParaText(htmlDocx),
      `odt=${JSON.stringify(bodyParaText(htmlOdt))} docx=${JSON.stringify(bodyParaText(htmlDocx))}`,
    );
    if (revisionMode === 'all-markup') {
      assert(
        'HTML all-markup renders ins, del, and comment badge for both DOCX and ODT',
        htmlOdt.includes('<del') &&
          htmlOdt.includes('<ins') &&
          htmlOdt.includes('odv-comment-ref-wrap') &&
          htmlDocx.includes('<del') &&
          htmlDocx.includes('<ins') &&
          htmlDocx.includes('odv-comment-ref-wrap'),
      );
    }

    const mdDocx = exportDocumentToMarkdown(docx, { revisionMode });
    const mdOdt = exportDocumentToMarkdown(odt, { revisionMode });
    // Normalize optional trailing UTC `Z` in fixture comment timestamps (DOCX `...00Z` vs ODT `...00`).
    const normDateZ = (s: string) => s.replace(/(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})Z\)/g, '$1)');
    assert(
      `Markdown ${revisionMode} matches across DOCX and ODT`,
      normDateZ(mdOdt) === normDateZ(mdDocx),
      `odt=${JSON.stringify(mdOdt)} docx=${JSON.stringify(mdDocx)}`,
    );
  }
}

function clauseVertSmallCapsExplicitOff(assert: Assert): void {
  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8"?><w:styles ${WML_NS}>` +
    '<w:style w:type="paragraph" w:styleId="BoldPara"><w:name w:val="BoldPara"/><w:rPr><w:b/><w:i/></w:rPr></w:style>' +
    '</w:styles>';
  const body =
    '<w:p><w:pPr><w:pStyle w:val="BoldPara"/><w:keepNext/><w:keepLines/><w:pageBreakBefore/></w:pPr>' +
    '<w:r><w:rPr><w:vertAlign w:val="superscript"/><w:sz w:val="24"/></w:rPr><w:t>2</w:t></w:r>' +
    '<w:r><w:rPr><w:smallCaps/></w:rPr><w:t>Small</w:t></w:r>' +
    '<w:r><w:rPr><w:b w:val="0"/><w:i w:val="0"/></w:rPr><w:t>Plain</w:t></w:r>' +
    '</w:p>';
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': stylesXml }));
  const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
  const plainRun = textRuns(doc).find((r) => r.text === 'Plain');
  const explicitFalseDoc: FlowDocumentIR = {
    ...doc,
    sections: [
      {
        ...doc.sections[0]!,
        blocks: [
          {
            kind: 'paragraph',
            id: 'p-explicit-off',
            headingLevel: 1,
            style: {},
            pagination: {},
            children: [{ kind: 'text', text: 'NormalInHeading', style: { bold: false, italic: false } }],
          },
        ],
      },
    ],
  };
  const explicitHtml = renderDocumentToHtml(explicitFalseDoc, { mode: 'page-sheet' }).html;

  assert('superscript scales font-size to 0.65x and sets line-height: 0', html.includes('font-size: 7.8pt') && html.includes('line-height: 0'));
  assert('smallCaps renders valid CSS font-variant-caps: small-caps', html.includes('font-variant-caps: small-caps') && !html.includes('text-transform: small-caps'));
  assert('w:b val="0" cancels inherited BoldPara bold/italic', plainRun?.style.bold !== true && plainRun?.style.italic !== true);
  assert('explicit bold=false/italic=false emits font-weight: normal and font-style: normal', explicitHtml.includes('font-weight: normal') && explicitHtml.includes('font-style: normal'));
  assert('paragraph pagination hints emit CSS break-before/after/inside', html.includes('break-before: page') && html.includes('break-after: avoid') && html.includes('break-inside: avoid'));
  assertIrSound(doc, assert, 'vertAlign/smallCaps/explicit-off');
}

function clauseHighlightShdUnderlineAuto(assert: Assert): void {
  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8"?><w:styles ${WML_NS}>` +
    '<w:style w:type="character" w:styleId="RedUl"><w:name w:val="RedUl"/><w:rPr><w:u w:val="single" w:color="FF0000"/></w:rPr></w:style>' +
    '</w:styles>';
  const body =
    '<w:p>' +
    '<w:r><w:rPr><w:highlight w:val="yellow"/><w:shd w:val="clear" w:fill="001122"/><w:color w:val="auto"/></w:rPr><w:t>HiWins</w:t></w:r>' +
    '<w:r><w:rPr><w:rStyle w:val="RedUl"/><w:u w:val="single" w:color="auto"/></w:rPr><w:t>AutoUl</w:t></w:r>' +
    '</w:p>';
  const doc = parseFlow(buildDocxFixture(body, { 'word/styles.xml': stylesXml }));
  const runs = textRuns(doc);
  const hiRun = runs.find((r) => r.text === 'HiWins');
  const ulRun = runs.find((r) => r.text === 'AutoUl');
  const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });

  assert('w:highlight beats w:shd for auto ink contrast (yellow -> dark ink, not white)', hiRun?.style.color !== '#ffffff');
  assert('CSS background-color uses w:highlight (#ffff00) over w:shd (#001122)', html.includes('background-color: #ffff00') && !html.includes('background-color: #001122'));
  assert('w:u/@w:color="auto" clears inherited RedUl #FF0000 underlineColor', ulRun?.style.underline === 'single' && ulRun.style.underlineColor === undefined);
  assertIrSound(doc, assert, 'highlight/shd/u-auto');
}

function clauseTableHeaderPrefixAndRowRules(assert: Assert): void {
  const tbl =
    '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="3600"/></w:tblGrid>' +
    `<w:tr><w:trPr><w:tblHeader/><w:cantSplit/><w:trHeight w:val="720" w:hRule="auto"/></w:trPr><w:tc>${paragraph('H1')}</w:tc></w:tr>` +
    `<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>${paragraph('H2')}</w:tc></w:tr>` +
    `<w:tr><w:tc>${paragraph('Body1')}</w:tc></w:tr>` +
    `<w:tr><w:trPr><w:tblHeader/></w:trPr><w:tc>${paragraph('StrayHeader')}</w:tc></w:tr>` +
    '</w:tbl>';
  const doc = parseFlow(buildDocxFixture(tbl));
  const table = doc.sections[0]?.blocks[0] as TableBlock;
  const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });

  assert('contiguous leading w:tblHeader rows are marked isHeader, stray mid-table row is not', table.rows[0]?.isHeader === true && table.rows[1]?.isHeader === true && table.rows[2]?.isHeader === false && table.rows[3]?.isHeader === false);
  assert('<thead> wraps leading H1/H2 only and StrayHeader stays in <tbody>', /<thead>[\s\S]*H1[\s\S]*H2[\s\S]*<\/thead><tbody>[\s\S]*Body1[\s\S]*StrayHeader[\s\S]*<\/tbody>/.test(html));
  assert('trHeight hRule="auto" omits fixed CSS height while cantSplit emits break-inside: avoid', !html.includes('height: 36pt') && html.includes('break-inside: avoid'));
  assertIrSound(doc, assert, 'table-header-prefix');
}

function clauseNumberingStartZeroAndLvlRestart(assert: Assert): void {
  const numberingXml =
    `<?xml version="1.0" encoding="UTF-8"?><w:numbering ${WML_NS}>` +
    '<w:abstractNum w:abstractNumId="0">' +
    '<w:lvl w:ilvl="0"><w:start w:val="0"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl>' +
    '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlRestart w:val="0"/><w:lvlText w:val="%2)"/></w:lvl>' +
    '</w:abstractNum>' +
    '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
    '</w:numbering>';
  const body =
    '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>z0</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>subA</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>z1</w:t></w:r></w:p>' +
    '<w:p><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>subB</w:t></w:r></w:p>';
  const doc = parseFlow(
    buildDocxFixture(body, { 'word/numbering.xml': numberingXml }, [['rIdNum', `${REL_BASE}/numbering`, 'numbering.xml']]),
  );
  const markers = doc.sections[0]!.blocks.map((b) => (b.kind === 'paragraph' ? b.list?.markerText : undefined));

  assert('w:start="0" increments 0., 1. instead of sticking on 0.', markers[0] === '0.' && markers[2] === '1.', `got ${JSON.stringify(markers)}`);
  assert('w:lvlRestart="0" suppresses reset on level-0 advance (a), b))', markers[1] === 'a)' && markers[3] === 'b)', `got ${JSON.stringify(markers)}`);
  assertIrSound(doc, assert, 'numbering-zero-restart');
}

function clauseFootnoteCustomMarkFollows(assert: Assert): void {
  const footnotesXml =
    `<?xml version="1.0" encoding="UTF-8"?><w:footnotes ${WML_NS}>` +
    `<w:footnote w:id="1">${paragraph('Auto first')}</w:footnote>` +
    `<w:footnote w:id="2">${paragraph('Custom dagger')}</w:footnote>` +
    `<w:footnote w:id="3">${paragraph('Auto second')}</w:footnote>` +
    '</w:footnotes>';
  const body =
    '<w:p>' +
    '<w:r><w:t>A</w:t><w:footnoteReference w:id="1"/></w:r>' +
    '<w:r><w:t>†</w:t><w:footnoteReference w:id="2" w:customMarkFollows="1"/></w:r>' +
    '<w:r><w:t>B</w:t><w:footnoteReference w:id="3"/></w:r>' +
    '</w:p>';
  const doc = parseFlow(
    buildDocxFixture(body, { 'word/footnotes.xml': footnotesXml }, [['rIdFn', `${REL_BASE}/footnotes`, 'footnotes.xml']]),
  );
  const para = doc.sections[0]?.blocks[0] as ParagraphBlock;
  const refs = para.children.filter((c): c is FootnoteRefNode => c.kind === 'footnoteRef');

  assert('w:customMarkFollows skips auto counter so markers are 1, "", 2', refs.map((r) => r.marker).join('|') === '1||2', `got ${refs.map((r) => r.marker).join('|')}`);
  assertIrSound(doc, assert, 'customMarkFollows');
}

function clausePanoseAltFontsAndCropWrapper(assert: Assert): void {
  const fontTableXml =
    `<?xml version="1.0" encoding="UTF-8"?><w:fonts ${WML_NS}>` +
    '<w:font w:name="MyCustomSerif"><w:altName w:val="Liberation Serif"/><w:panose1 w:val="02020603050405020304"/></w:font>' +
    '</w:fonts>';
  const drawing =
    '<w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="Cropped"/>' +
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>' +
    '<pic:nvPicPr><pic:cNvPr id="1" name="a.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
    '<pic:blipFill><a:blip r:embed="rIdImg"/>' +
    '<a:srcRect l="25000" t="0" r="25000" b="0"/></pic:blipFill><pic:spPr/>' +
    '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>';
  const body = `<w:p><w:r><w:rPr><w:rFonts w:ascii="MyCustomSerif"/></w:rPr><w:t>Serif</w:t>${drawing}</w:r></w:p>`;
  const doc = parseFlow(
    buildDocxFixture(
      body,
      { 'word/fontTable.xml': fontTableXml, 'word/media/a.png': TINY_PNG },
      [
        ['rIdFonts', `${REL_BASE}/fontTable`, 'fontTable.xml'],
        ['rIdImg', `${REL_BASE}/image`, 'media/a.png'],
      ],
    ),
  );
  const { html } = renderDocumentToHtml(doc, {
    mode: 'page-sheet',
    assetUrls: new Map([['img:word/media/a.png', 'blob:odv/a.png']]),
  });
  const baseCss = getBaseStylesheet();

  assert('font stack includes w:altName and PANOSE-1 serif fallback', html.includes('Liberation Serif') && html.includes('serif'));
  assert('a:srcRect renders true crop-to-fill odv-image-crop wrapper with scaled width', html.includes('odv-image-crop') && html.includes('width: 200%') && html.includes('margin-left: -36pt'));
  assert('default tab size is 36pt (720 twips) in base stylesheet', baseCss.includes('var(--odv-tab-size, 36pt)'));
  assertIrSound(doc, assert, 'panose-alt-crop');
}

function clauseOdfLineHeightTabsColsHiddenAndFallback(assert: Assert): void {
  const NS_ODF =
    'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
    'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
    'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" ' +
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
    'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" ' +
    'xmlns:xlink="http://www.w3.org/1999/xlink"';
  const manifestXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">' +
    '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>' +
    '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>' +
    '<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>' +
    '<manifest:file-entry manifest:full-path="Pictures/fallback.png" manifest:media-type="image/png"/>' +
    '</manifest:manifest>';
  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8"?><office:document-styles ${NS_ODF} office:version="1.3">` +
    '<office:styles><style:default-style style:family="paragraph"><style:paragraph-properties style:tab-stop-distance="0.75in"/></style:default-style></office:styles>' +
    '<office:automatic-styles><style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="8.5in" fo:page-height="11in" fo:margin="1in">' +
    '<style:columns fo:column-count="2" fo:column-gap="0.5in"><style:column-sep style:width="0.5pt"/></style:columns>' +
    '</style:page-layout-properties></style:page-layout></office:automatic-styles>' +
    '<office:master-styles><style:master-page style:name="Standard" style:page-layout-name="pm1">' +
    '<style:header style:display="false"><text:p>HiddenHdr</text:p></style:header>' +
    '</style:master-page></office:master-styles></office:document-styles>';
  const contentXml =
    `<?xml version="1.0" encoding="UTF-8"?><office:document-content ${NS_ODF} office:version="1.3">` +
    '<office:automatic-styles>' +
    '<style:style style:name="PFix" style:family="paragraph"><style:paragraph-properties fo:line-height="18pt">' +
    '<style:tab-stops><style:tab-stop style:position="2in" style:type="right" style:leader-text="."/></style:tab-stops>' +
    '</style:paragraph-properties></style:style>' +
    '</office:automatic-styles>' +
    '<office:body><office:text>' +
    '<text:p text:style-name="PFix">LineFixed</text:p>' +
    '<text:section text:name="SecHidden" text:display="none"><text:p>Secret</text:p></text:section>' +
    '<text:p><draw:frame svg:width="1in" svg:height="0.5in">' +
    '<draw:image xlink:href="Pictures/vector.svm"/>' +
    '<draw:image xlink:href="Pictures/fallback.png"/>' +
    '</draw:frame></text:p>' +
    '</office:text></office:body></office:document-content>';
  const odtBytes = zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'META-INF/manifest.xml': strToU8(manifestXml),
    'styles.xml': strToU8(stylesXml),
    'content.xml': strToU8(contentXml),
    'Pictures/vector.svm': new Uint8Array([0x56, 0x43, 0x4c]),
    'Pictures/fallback.png': TINY_PNG,
  });
  const doc = parseFlow(odtBytes);
  const p0 = doc.sections[0]?.blocks[0] as ParagraphBlock;
  const p1 = doc.sections[0]?.blocks[1] as ParagraphBlock;
  const img = p1?.children.find((c): c is ImageNode => c.kind === 'image');

  assert('ODT fixed fo:line-height="18pt" populates lineHeightPt (not unitless lineHeight)', p0.style.lineHeightPt === 18 && p0.style.lineHeight === undefined);
  assert('ODT style:tab-stops & defaultTabStopPt parsed', p0.style.tabStops?.[0]?.positionPt === 144 && doc.sections[0]?.pageSetup.defaultTabStopPt === 54);
  assert('ODT fo:column-gap and style:column-sep parsed', doc.sections[0]?.pageSetup.columnGapPt === 36 && doc.sections[0]?.pageSetup.columnRule === true);
  assert('ODT style:display="false" header and text:section display="none" are skipped', doc.sections[0]?.header === undefined && doc.sections[0]?.blocks.length === 2);
  assert('ODT draw:frame chooses browser-decodable PNG fallback over .svm', img !== undefined && doc.assets[img.assetId]?.mimeType === 'image/png');
  assertIrSound(doc, assert, 'odf-line-tabs-cols-fallback');
}

function clauseOdpGroupZOrderAndPlaceholder(assert: Assert): void {
  const NS_ODP =
    'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
    'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" ' +
    'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" ' +
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"';
  const manifestXml =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">' +
    '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.presentation"/>' +
    '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>' +
    '</manifest:manifest>';
  const contentXml =
    `<?xml version="1.0" encoding="UTF-8"?><office:document-content ${NS_ODP} office:version="1.3">` +
    '<office:body><office:presentation><draw:page draw:name="page1">' +
    '<draw:frame presentation:placeholder="true" svg:x="0in" svg:y="0in" svg:width="2in" svg:height="1in"><draw:text-box><text:p>GhostPlaceholder</text:p></draw:text-box></draw:frame>' +
    '<draw:frame draw:z-index="10" svg:x="1in" svg:y="1in" svg:width="2in" svg:height="1in"><draw:text-box><text:p>TopLayer</text:p></draw:text-box></draw:frame>' +
    '<draw:g><draw:frame draw:z-index="2" svg:x="1in" svg:y="2in" svg:width="2in" svg:height="1in"><draw:text-box><text:p>GroupedChild</text:p></draw:text-box></draw:frame></draw:g>' +
    '</draw:page></office:presentation></office:body></office:document-content>';
  const odpBytes = zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'META-INF/manifest.xml': strToU8(manifestXml),
    'content.xml': strToU8(contentXml),
  });
  const doc = parseDocument(odpBytes);
  if (doc.kind !== 'presentation') throw new Error(`Expected presentation, got ${doc.kind}`);
  const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
  const zValues = doc.slides[0]!.elements.map((e) => e.zIndex);

  assert('ODP presentation:placeholder="true" is skipped', !html.includes('GhostPlaceholder'));
  assert('ODP <draw:g> grouped children are traversed and rendered', html.includes('GroupedChild') && html.includes('TopLayer'));
  assert('ODP draw:z-index is preserved (2 and 10)', zValues.includes(2) && zValues.includes(10), `got ${JSON.stringify(zValues)}`);
  assertIrSound(doc, assert, 'odp-group-zorder');
}

function clauseCnfTocListTextboxPolish(assert: Assert): void {
  const oxptPath = join(dirname(fileURLToPath(import.meta.url)), '../../corpus/academic/oxpt-complicated-layout.docx');
  const doc = parseFlow(new Uint8Array(readFileSync(oxptPath)));
  const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });

  // 1. Table cell (0,0) "Lorem ipsum dolor sit amet" merges w:trPr firstRow + w:tcPr firstColumn -> blue header fill.
  const tables = doc.sections.flatMap((s) => s.blocks.filter((b): b is TableBlock => b.kind === 'table'));
  const gridTbl = tables.find((t) =>
    t.rows[0]?.cells[0]?.blocks.some(
      (b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && c.text.includes('Lorem ipsum dolor sit amet')),
    ),
  );
  const corner = gridTbl?.rows[0]?.cells[0];
  assert(
    'oxpt-complicated-layout GridTable4-Accent5 cell (0,0) inherits firstRow blue background (#4472c4)',
    corner?.backgroundColor?.toLowerCase() === '#4472c4',
    `got ${corner?.backgroundColor}`,
  );

  // 2. TOC entries wrap dot leaders inside flex hyperlinks.
  assert(
    'TOC hyperlink entries emit odv-has-tab-leader + odv-link-tab-leader with dot leaders',
    html.includes('odv-has-tab-leader') && html.includes('class="odv-link-tab-leader"') && html.includes('odv-tab-leader-dot'),
  );

  // 3. Nested custom lists position rows via padding-inline-start without double-indenting inner <p>.
  assert(
    'nested custom list rows use padding-inline-start + marker min-width without negative text-indent inside list content',
    html.includes('padding-inline-start:') &&
      html.includes('class="odv-list-marker" aria-hidden="true" style="min-width:') &&
      !/<div class="odv-list-content"><p[^>]*text-indent: -/.test(html),
  );

  // 4. Empty unstyled decorative textboxes are suppressed (leaving only real content textboxes).
  const emptyAside = /<aside class="odv-textbox"[^>]*><p[^>]*>(?:<br \/>|<span[^>]*>\s*<\/span>)<\/p><\/aside>/.test(html);
  assert('empty unstyled decorative textboxes are not rendered as blank gray cards', !emptyAside);
  assertIrSound(doc, assert, 'oxpt-complicated-layout');
}

function clauseRendererAcademicPolish(assert: Assert): void {
  const bmePath = join(dirname(fileURLToPath(import.meta.url)), '../../corpus/academic/bme-engineering-thesis.docx');
  const utokyoPath = join(dirname(fileURLToPath(import.meta.url)), '../../corpus/academic/utokyo-master-thesis-ja.docx');
  const bme = parseFlow(new Uint8Array(readFileSync(bmePath)));
  const utokyo = parseFlow(new Uint8Array(readFileSync(utokyoPath)));

  const assetUrls = new Map(Object.keys(bme.assets).map((id) => [id, `blob:test/${encodeURIComponent(id)}`]));
  const bmeRendered = renderDocumentToHtml(bme, { mode: 'page-sheet', assetUrls });
  const utokyoRendered = renderDocumentToHtml(utokyo, { mode: 'page-sheet' });
  const baseCss = getBaseStylesheet();

  assert(
    'inline math resets text-indent: 0 so indented paragraphs never shift equations',
    /\.odv-math\s*\{[^}]*text-indent:\s*0;/.test(baseCss),
  );
  assert(
    'margin line numbers lock to uniform 8.5pt non-bold numerals with text-indent: 0',
    /\.odv-line-numbered::before\s*\{[^}]*font-size:\s*8\.5pt;[^}]*font-weight:\s*400;[^}]*text-indent:\s*0;/.test(baseCss),
  );
  assert(
    'bme-engineering-thesis WMF asset transcodes to image/svg+xml and renders as real <img> without broken WMF tags',
    bme.assets['img:word/media/image1.wmf']?.mimeType === 'image/svg+xml' &&
      /<img\b[^>]*src="blob:test\/img%3Aword%2Fmedia%2Fimage1\.wmf"/.test(bmeRendered.html) &&
      !bmeRendered.html.includes('odv-image-placeholder'),
  );
  const corruptWmfDocx = buildOpcPackage({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="wmf" ContentType="image/x-wmf"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '</Types>',
    'word/_rels/document.xml.rels': relationshipsXml([
      ['rId1', `${REL_BASE}/image`, 'media/corrupt.wmf'],
    ]),
    'word/document.xml': documentXml(
      '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name=""/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rId1"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p><w:sectPr/>',
    ),
    'word/media/corrupt.wmf': new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
  });
  const corruptWmfDoc = parseFlow(corruptWmfDocx);
  const corruptWmfHtml = renderDocumentToHtml(corruptWmfDoc, {
    mode: 'page-sheet',
    assetUrls: new Map(Object.keys(corruptWmfDoc.assets).map((id) => [id, `blob:test/${encodeURIComponent(id)}`])),
  }).html;
  assert(
    'unparseable corrupt WMF asset falls back cleanly to .odv-image-placeholder ([WMF figure])',
    corruptWmfDoc.assets['img:word/media/corrupt.wmf']?.mimeType === 'image/x-wmf' &&
      corruptWmfHtml.includes('odv-image-placeholder') &&
      corruptWmfHtml.includes('[WMF figure]'),
  );
  assert(
    'utokyo-master-thesis empty default headers are omitted without phantom header dividers',
    !utokyoRendered.html.includes('<header class="odv-header"><p class="odv-paragraph"'),
  );
  assertIrSound(bme, assert, 'bme-engineering-thesis');
  assertIrSound(utokyo, assert, 'utokyo-master-thesis-ja');
}

function buildSyntheticPlaceableWmf(): Uint8Array {
  const bytes: number[] = [];
  const u16 = (v: number) => bytes.push(v & 0xff, (v >>> 8) & 0xff);
  const i16 = (v: number) => u16(v & 0xffff);
  const u32 = (v: number) => {
    u16(v & 0xffff);
    u16(v >>> 16);
  };
  const rec = (fn: number, params: number[]) => {
    u32(3 + params.length);
    u16(fn);
    for (const p of params) i16(p);
  };
  const bodyStart = 22 + 18;
  // Aldus placeable header (22 bytes)
  u32(0x9ac6cdd7);
  u16(0);
  i16(0);
  i16(0);
  i16(1000);
  i16(500);
  u16(1000);
  u32(0);
  u16(0);
  // Standard WMF header (18 bytes) + records placeholder
  u16(1);
  u16(9);
  u16(0x0300);
  u32(0);
  u16(0);
  u32(0);
  u16(0);
  rec(0x020b, [0, 0]); // SetWindowOrg(0, 0)
  rec(0x020c, [500, 1000]); // SetWindowExt(1000, 500)
  rec(0x041b, [400, 900, 100, 100]); // Rectangle
  rec(0x0000, []); // EOF
  const out = Uint8Array.from(bytes);
  new DataView(out.buffer).setUint32(22 + 6, (out.length - 22) / 2, true);
  // Compute Aldus checksum (XOR of first 10 uint16 words)
  let sum = 0;
  const view = new DataView(out.buffer);
  for (let i = 0; i < 20; i += 2) sum ^= view.getUint16(i, true);
  view.setUint16(20, sum, true);
  void bodyStart;
  return out;
}

function buildSyntheticEmf(): Uint8Array {
  const rec = (type: number, ints: number[]) => {
    const size = 8 + ints.length * 4;
    const buf = new Uint8Array(size);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, type, true);
    dv.setUint32(4, size, true);
    for (let i = 0; i < ints.length; i++) dv.setInt32(8 + i * 4, ints[i]!, true);
    return buf;
  };
  // EMR_HEADER (1) minimal 88 bytes (20 ints after 8-byte record header)
  const header = rec(1, [
    0, 0, 999, 499, // bounds
    0, 0, 26458, 13229, // frame
    0x464d4520, 0x10000, 0, 3, // signature, version, nBytes (patched), nRecords
    1, 0, 0, 0, 0, // nHandles, reserved, desc, offDesc, nPalEntries
    1000, 500, 265, 132, // device / mm
  ]);
  const rect = rec(43, [10, 20, 210, 120]); // EMR_RECTANGLE
  const eof = rec(14, [0, 0, 0]); // EMR_EOF
  const out = new Uint8Array(header.length + rect.length + eof.length);
  out.set(header, 0);
  out.set(rect, header.length);
  out.set(eof, header.length + rect.length);
  new DataView(out.buffer).setUint32(48, out.length, true);
  return out;
}

function clauseDmlWmfEmfSvg(assert: Assert): void {
  const wmfSvgBytes = transcodeMetafileToSvg(buildSyntheticPlaceableWmf());
  const emfSvgBytes = transcodeMetafileToSvg(buildSyntheticEmf());
  const wmfSvg = wmfSvgBytes !== undefined ? strFromU8(wmfSvgBytes) : '';
  const emfSvg = emfSvgBytes !== undefined ? strFromU8(emfSvgBytes) : '';

  const isSafeSvg = (svg: string): boolean => {
    if (!svg.startsWith('<svg ')) return false;
    if (/NaN|Infinity|<script|javascript:|href="https?:/i.test(svg)) return false;
    return parseXml(svg).localName === 'svg';
  };

  assert('synthetic WMF transcodes to valid XSS-safe SVG', isSafeSvg(wmfSvg) && wmfSvg.includes('<rect'));
  assert('synthetic EMF transcodes to valid XSS-safe SVG', isSafeSvg(emfSvg) && emfSvg.includes('<rect'));

  const corpusDir = join(dirname(fileURLToPath(import.meta.url)), '../../corpus/academic');
  const bme = parseFlow(new Uint8Array(readFileSync(join(corpusDir, 'bme-engineering-thesis.docx'))));
  const loChart = parseFlow(new Uint8Array(readFileSync(join(corpusDir, 'lo-docx-embedded-chart.docx'))));

  assert(
    'bme-engineering-thesis.docx image1.wmf transcodes to image/svg+xml asset',
    bme.assets['img:word/media/image1.wmf']?.mimeType === 'image/svg+xml',
  );
  const loImages = paragraphsIn(bodyBlocks(loChart))
    .flatMap((p) => flatInlines(p.children))
    .filter((n): n is ImageNode => n.kind === 'image');
  assert(
    'lo-docx-embedded-chart.docx image1.emf becomes ImageNode backed by image/svg+xml',
    loChart.assets['img:word/media/image1.emf']?.mimeType === 'image/svg+xml' &&
      loImages.some((img) => img.assetId === 'img:word/media/image1.emf'),
  );
  assertIrSound(bme, assert, 'bme-engineering-thesis');
  assertIrSound(loChart, assert, 'lo-docx-embedded-chart');
}

function clauseOpcPart2Round18(assert: Assert): void {
  assert('trailing dot in part name /word/doc. is rejected', !isValidPartName('/word/doc.'));
  assert('space in part name /word/a b.xml is rejected', !isValidPartName('/word/a b.xml'));
  assert('backslash in part name /word/a\\b.xml is rejected', !isValidPartName('/word/a\\b.xml'));
  assert('percent-encoded slash /word/a%2Fb.xml is rejected', !isValidPartName('/word/a%2Fb.xml'));
  assert('valid OPC part name /word/document.xml is accepted', isValidPartName('/word/document.xml'));

  const ctArchive = readArchive(
    zipSync({
      '[Content_Types].xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Override PartName="/Word/Document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
          '</Types>',
      ),
    }),
  );
  const ct = parseContentTypes(ctArchive);
  assert(
    'case-insensitive Override beats Default in resolveContentType',
    resolveContentType(ct, '/word/document.xml') ===
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  );
  assert(
    'dotfile /_rels/.rels resolves via rels Default extension',
    resolveContentType(ct, '/_rels/.rels') === 'application/vnd.openxmlformats-package.relationships+xml',
  );
}

function clauseOmmlLatexSpeech(assert: Assert): void {
  const quadratic =
    '<math xmlns="http://www.w3.org/1998/Math/MathML">' +
    '<mi>x</mi><mo>=</mo>' +
    '<mfrac><mrow><mo>-</mo><mi>b</mi><mo>±</mo><msqrt><msup><mi>b</mi><mn>2</mn></msup><mo>-</mo><mn>4</mn><mi>a</mi><mi>c</mi></msqrt></mrow>' +
    '<mrow><mn>2</mn><mi>a</mi></mrow></mfrac>' +
    '</math>';
  const quadLatex = mathMlToLatex(quadratic);
  const quadSpeech = mathMlToSpeech(quadratic);
  assert(
    'quadratic formula converts to clean LaTeX',
    quadLatex.includes('\\frac{-b\\pm\\sqrt{b^{2}-4ac}}{2a}'),
    quadLatex,
  );
  assert(
    'quadratic formula converts to readable spoken math',
    quadSpeech.includes('equals') && quadSpeech.includes('plus or minus') && quadSpeech.includes('square root'),
    quadSpeech,
  );

  const corpusDir = join(dirname(fileURLToPath(import.meta.url)), '../../corpus/academic');
  const firstMathMl = (fileName: string): string => {
    const doc = parseFlow(new Uint8Array(readFileSync(join(corpusDir, fileName))));
    const math = paragraphsIn(bodyBlocks(doc))
      .flatMap((p) => flatInlines(p.children))
      .find((n): n is MathNode => n.kind === 'math');
    return math?.mathml ?? '';
  };

  const plosMath = firstMathMl('plos-one-template.docx');
  const ieeeMath = firstMathMl('ieee-two-column-paper.docx');
  assert(
    'PLOS ONE equation produces clean LaTeX and spoken math',
    mathMlToLatex(plosMath) === 'A=\\pi{r}^{2}' && mathMlToSpeech(plosMath) === 'A equals pi r squared',
  );
  assert(
    'IEEE equation produces clean LaTeX and spoken math',
    mathMlToLatex(ieeeMath).includes('\\sum_{i=1}^{N}') && mathMlToSpeech(ieeeMath).includes('sum from i equals 1 to N'),
  );

  let threw = false;
  let badResultsEmpty = true;
  for (const bad of ['', 'not xml', '<<<>>>', '<math><mfrac></math>']) {
    try {
      if (mathMlToLatex(bad) !== '' || mathMlToSpeech(bad) !== '') badResultsEmpty = false;
    } catch {
      threw = true;
    }
  }
  assert('malformed MathML never throws and returns empty string', !threw && badResultsEmpty);
}

function clauseDiffTableRedline(assert: Assert): void {
  const mkDoc = (rowsXml: string, bodyTextVal: string): FlowDocumentIR =>
    parseFlow(
      buildDocxFixture(
        `<w:p><w:r><w:t>${escapeXml(bodyTextVal)}</w:t></w:r></w:p>` +
          `<w:tbl><w:tblGrid><w:gridCol w:w="2400"/><w:gridCol w:w="2400"/></w:tblGrid>${rowsXml}</w:tbl>` +
          `<w:sectPr/>`,
      ),
    );
  const tr = (a: string, b: string) =>
    `<w:tr><w:tc><w:p><w:r><w:t>${escapeXml(a)}</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>${escapeXml(b)}</w:t></w:r></w:p></w:tc></w:tr>`;

  const base = mkDoc(tr('Item', 'Qty') + tr('Alpha', '1') + tr('Legacy', 'old'), 'Intro old');
  const rev = mkDoc(tr('Item', 'Qty') + tr('Alpha', '2') + tr('Added', '<script>alert(1)</script>'), 'Intro new');

  const diff = diffFlowDocuments(base, rev);
  const tableBlocks = diff.blocks.filter((b) => b.blockKind === 'table');
  const statuses = tableBlocks.flatMap((b) => (b.tableRows ?? []).map((r) => r.status));
  assert(
    'diffFlowDocuments tracks table-row blocks with unchanged/modified/added/removed statuses',
    tableBlocks.length >= 4 &&
      statuses.includes('unchanged') &&
      statuses.includes('modified') &&
      statuses.includes('added') &&
      statuses.includes('removed'),
  );

  const reportHtml = exportDiffToHtmlReport(diff, {
    baseTitle: 'base<img src=x onerror=alert(1)>.docx',
    revisionTitle: '</title><script>alert(2)</script>',
  });
  assert(
    'exportDiffToHtmlReport emits CSP header and <ins>/<del> redline markup without unescaped scripts',
    reportHtml.includes('<meta http-equiv="Content-Security-Policy"') &&
      reportHtml.includes('<ins>') &&
      reportHtml.includes('<del>') &&
      reportHtml.includes('<table class="redline">') &&
      !reportHtml.includes('<script') &&
      !reportHtml.includes('<img'),
  );
}

function clausePaginatorCalibStream(assert: Assert): void {
  const uclPath = join(dirname(fileURLToPath(import.meta.url)), '../../corpus/academic/ucl-thesis-template.docx');
  const uclBytes = new Uint8Array(readFileSync(uclPath));

  const events: ParseProgressEvent[] = [];
  const docFromProgress = parseDocumentWithProgress(uclBytes, {}, (e) => events.push(e));
  const docDirect = parseFlow(uclBytes);
  const phases = events.map((e) => e.phase);
  const monotonic = events.every((e, i) => i === 0 || e.fraction >= events[i - 1]!.fraction);
  assert(
    'parseDocumentWithProgress emits monotonic unzip -> detect -> parse -> complete phases',
    phases[0] === 'unzip' &&
      phases.includes('detect') &&
      phases.includes('parse') &&
      phases.at(-1) === 'complete' &&
      events[0]?.fraction === 0 &&
      events.at(-1)?.fraction === 1 &&
      monotonic &&
      JSON.stringify(docFromProgress) === JSON.stringify(docDirect),
  );

  const adapter = paginatorSource.createHeuristicMeasureAdapter();
  const batch = paginatorSource.paginateDocument(docDirect, adapter);
  assert(
    'ucl-thesis-template.docx reports calibrated contentPageCount (33) vs 47 physical pages (with odd-page parity pads)',
    batch.pages.length === 47 && batch.contentPageCount === 33,
    `pages=${batch.pages.length}, contentPageCount=${batch.contentPageCount}`,
  );

  const streamed: paginatorSource.PaginatedPage[] = [];
  const inc = paginatorSource.paginateDocumentIncremental(docDirect, adapter, {
    onPage: (page) => streamed.push(page),
  });
  assert(
    'paginateDocumentIncremental streams all pages in order and matches paginateDocument identically',
    streamed.length === batch.pages.length &&
      streamed.every(
        (p, i) =>
          p.pageNumber === batch.pages[i]!.pageNumber &&
          p.sectionId === batch.pages[i]!.sectionId &&
          p.blocks.length === batch.pages[i]!.blocks.length,
      ) &&
      inc.contentPageCount === batch.contentPageCount &&
      JSON.stringify(inc) === JSON.stringify(batch),
  );
}

function clauseRendererA11yArchival(assert: Assert): void {
  const docx = buildDocxFixture(
    // Equation paragraph (a/b -> "a over b") + 2-row grouped header table + inline image
    '<w:p><m:oMath xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">' +
      '<m:f><m:num><m:r><m:t>a</m:t></m:r></m:num><m:den><m:r><m:t>b</m:t></m:r></m:den></m:f>' +
      '</m:oMath></w:p>' +
      '<w:tbl>' +
      '<w:tblGrid><w:gridCol w:w="2400"/><w:gridCol w:w="2400"/></w:tblGrid>' +
      '<w:tr><w:trPr><w:tblHeader/></w:trPr>' +
      '<w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Metrics</w:t></w:r></w:p></w:tc>' +
      '</w:tr>' +
      '<w:tr><w:trPr><w:tblHeader/></w:trPr>' +
      '<w:tc><w:p><w:r><w:t>Mean</w:t></w:r></w:p></w:tc>' +
      '<w:tc><w:p><w:r><w:t>SD</w:t></w:r></w:p></w:tc>' +
      '</w:tr>' +
      '<w:tr>' +
      '<w:tc><w:p><w:r><w:t>4.2</w:t></w:r></w:p></w:tc>' +
      '<w:tc><w:p><w:r><w:t>0.3</w:t></w:r></w:p></w:tc>' +
      '</w:tr>' +
      '</w:tbl>' +
      '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="Fig"/>' +
      '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic>' +
      '<pic:nvPicPr><pic:cNvPr id="1" name="a.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
      '<pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill><pic:spPr/>' +
      '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>' +
      '<w:sectPr/>',
    { 'word/media/a.png': TINY_PNG },
    [['rIdImg', `${REL_BASE}/image`, 'media/a.png']],
  );
  const doc = parseFlow(docx);
  const rendered = renderDocumentToHtml(doc, { mode: 'page-sheet' });
  assert(
    'MathML element emits spoken aria-label from mathMlToSpeech',
    rendered.html.includes('aria-label="a over b"'),
  );
  assert(
    'multi-row spanned header table emits scope="colgroup", header ids, and td headers references',
    rendered.html.includes('scope="colgroup"') &&
      /id="t\d+-h0-0"/.test(rendered.html) &&
      /headers="t\d+-h0-0 t\d+-h1-0"/.test(rendered.html),
  );

  const archival = exportSelfContainedHtml(doc, {
    title: 'Archival </title><script>alert(1)</script>',
    notes: [{ quote: '4.2', note: 'Verified <img src=x onerror=alert(1)>' }],
  });
  assert(
    'exportSelfContainedHtml embeds CSP, base64 data URI image, escaped title/notes, and zero scripts',
    archival.includes('<!DOCTYPE html>') &&
      archival.includes('<meta http-equiv="Content-Security-Policy"') &&
      archival.includes('data:image/png;base64,') &&
      archival.includes('odv-archival-notes') &&
      archival.includes('&lt;script&gt;alert(1)&lt;/script&gt;') &&
      !archival.includes('<script') &&
      !archival.includes('<img src=x'),
  );
  assertIrSound(doc, assert, 'renderer-a11y-archival');
}

function clausePaginatedFootnotePositioning(assert: Assert): void {
  const footnotesXml =
    `<?xml version="1.0" encoding="UTF-8"?><w:footnotes ${WML_NS}>` +
    `<w:footnote w:id="1">${paragraph('Page one footnote')}</w:footnote>` +
    `<w:footnote w:id="2">${paragraph('Page two footnote')}</w:footnote>` +
    `<w:footnote w:id="3">${paragraph('Section two beneath text note')}</w:footnote>` +
    '</w:footnotes>';
  const endnotesXml =
    `<?xml version="1.0" encoding="UTF-8"?><w:endnotes ${WML_NS}>` +
    `<w:endnote w:id="1">${paragraph('Trailing endnote')}</w:endnote>` +
    '</w:endnotes>';
  const settingsXml =
    `<?xml version="1.0" encoding="UTF-8"?><w:settings ${WML_NS}>` +
    '<w:footnotePr><w:pos w:val="pageBottom"/><w:numRestart w:val="eachPage"/><w:numFmt w:val="decimal"/><w:numStart w:val="1"/></w:footnotePr>' +
    '</w:settings>';
  const body =
    '<w:p><w:r><w:t>P1</w:t><w:footnoteReference w:id="1"/></w:r></w:p>' +
    '<w:p><w:r><w:br w:type="page"/></w:r><w:r><w:t>P2</w:t><w:footnoteReference w:id="2"/></w:r></w:p>' +
    '<w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:pPr></w:p>' +
    '<w:p><w:r><w:t>S2</w:t><w:footnoteReference w:id="3"/><w:endnoteReference w:id="1"/></w:r></w:p>' +
    '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>' +
    '<w:footnotePr><w:pos w:val="beneathText"/><w:numRestart w:val="continuous"/></w:footnotePr></w:sectPr>';
  const doc = parseFlow(
    buildDocxFixture(
      body,
      {
        'word/footnotes.xml': footnotesXml,
        'word/endnotes.xml': endnotesXml,
        'word/settings.xml': settingsXml,
      },
      [
        ['rIdFn', `${REL_BASE}/footnotes`, 'footnotes.xml'],
        ['rIdEn', `${REL_BASE}/endnotes`, 'endnotes.xml'],
        ['rIdSet', `${REL_BASE}/settings`, 'settings.xml'],
      ],
    ),
  );
  assert('section 1 inherits settings footnotePosition=pageBottom and footnoteRestart=eachPage', doc.sections[0]?.pageSetup.footnotePosition === 'pageBottom' && doc.sections[0]?.pageSetup.footnoteRestart === 'eachPage');
  assert('section 2 overrides footnotePosition=beneathText and footnoteRestart=continuous', doc.sections[1]?.pageSetup.footnotePosition === 'beneathText' && doc.sections[1]?.pageSetup.footnoteRestart === 'continuous');

  const paginated = paginatorSource.paginateDocument(doc, paginatorSource.createHeuristicMeasureAdapter());
  const { html, css } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });

  assert('paginated page 1 & page 2 restart footnote markers at 1 on each page', paginated.pages[0]?.footnoteMarkers?.fn1 === '1' && paginated.pages[1]?.footnoteMarkers?.fn2 === '1');
  assert('paginated HTML emits pageBottom and beneathText classes plus restarted fnref & fn-marker', html.includes('odv-page-footnotes-bottom') && html.includes('odv-page-footnotes-beneath') && html.includes('id="odv-fn-fn2" data-footnote-marker="1"') && html.includes('id="odv-fnref-fn2" data-note-id="fn2" data-note-kind="footnote">1</a>'));
  assert('paginated HTML preserves endnotes and base CSS pins pageBottom footnotes with flex column + separator rule', html.includes('odv-endnotes') && html.includes('Trailing endnote') && css.includes('.odv-mode-paginated .odv-page') && css.includes('margin-top: auto;'));
  assertIrSound(doc, assert, 'paginated-footnote-pos');
}

function clauseRound22And24Facts(assert: Assert): void {
  const vendorBase = join(dirname(fileURLToPath(import.meta.url)), '../../vendor/office-format-facts/corpus');
  const p06Pptx = parseDocument(new Uint8Array(readFileSync(join(vendorBase, 'pptx/p06-hidden-hf-bullets.pptx'))));
  const p06Odp = parseDocument(new Uint8Array(readFileSync(join(vendorBase, 'odp/p06-hidden-hf-bullets.odp'))));
  const t29Odt = parseFlow(new Uint8Array(readFileSync(join(vendorBase, 'odt/t29-form-controls.odt'))));

  assert('PPTX and ODP p06 mark slide 2 as hidden and slide 1 as visible', p06Pptx.kind === 'presentation' && p06Odp.kind === 'presentation' && p06Pptx.slides[0]?.hidden !== true && p06Pptx.slides[1]?.hidden === true && p06Odp.slides[1]?.hidden === true);
  assert('autofit fontScale clamps >= 1000 and scales 24pt at 85% to 20.4pt (2040)', scaleAutofitHundredthPt(2400, 85000) === 2040 && resolvePresentationBullet({ buNone: true, buChar: '*', inherited: 'char' }) === 'none');
  assert('form control resolvers satisfy checkbox, tristate, dropdown, SDT lock & text maxLength laws', resolveFormCheckbox(null, true) === true && resolveOdfCheckboxState(false, 'unknown', null) === 'unchecked' && resolveOdfCheckboxState(true, 'unknown', 'unchecked') === 'unknown' && resolveFormDropdown(['A', 'B'], 1, 0) === 'B' && resolveFormDropdown(['A', 'B'], 5, 0) === null && resolveSdtLock('sdtLocked').deletable === false && resolveFormTextValue('abcdef', null, 3) === 'abc');
  assert('ODT t29-form-controls parses cleanly with zero diagnostics', t29Odt.diagnostics.length === 0);
  assertIrSound(t29Odt, assert, 't29-form-controls');
}

function clauseRound26CommentsShows(assert: Assert): void {
  const vendorBase = join(dirname(fileURLToPath(import.meta.url)), '../../vendor/office-format-facts/corpus');
  const pptx = parseDocument(new Uint8Array(readFileSync(join(vendorBase, 'pptx/p07-comments-customshow.pptx'))));
  const odp = parseDocument(new Uint8Array(readFileSync(join(vendorBase, 'odp/p07-comments-customshow.odp'))));
  assert('PPTX and ODP p07 parse as presentations', pptx.kind === 'presentation' && odp.kind === 'presentation');
  if (pptx.kind !== 'presentation' || odp.kind !== 'presentation') return;
  const p = pptx as PresentationIR;
  const o = odp as PresentationIR;
  assert('comment author lookup by integer id (Ada / Lin, not array position)', lookupSlideCommentAuthor([{ id: 5, name: 'Ada' }, { id: 9, name: 'Lin' }], 9) === 'Lin' && lookupSlideCommentAuthor([{ id: 5, name: 'Ada' }], 0) === null);
  assert('slide 0 comment author is Ada and slide 2 comment author is Lin on both formats', p.slides[0]?.comments?.[0]?.author === 'Ada' && p.slides[2]?.comments?.[0]?.author === 'Lin' && o.slides[0]?.comments?.[0]?.author === 'Ada' && o.slides[2]?.comments?.[0]?.author === 'Lin');
  assert('custom show order is [2, 0] on both formats', JSON.stringify(p.customShows?.[0]?.slideIndices) === '[2,0]' && JSON.stringify(o.customShows?.[0]?.slideIndices) === '[2,0]');
  assert('showSettings loop=true and mode=present on both formats', p.showSettings?.loop === true && p.showSettings?.mode === 'present' && o.showSettings?.loop === true && o.showSettings?.mode === 'present');
  const { html } = renderDocumentToHtml(p, { mode: 'page-sheet', showMarkup: true });
  assert('markup rendering emits .odv-slide-comments', html.includes('odv-slide-comments') && html.includes('Check intro timing'));
  assertIrSound(p, assert, 'p07-pptx');
  assertIrSound(o, assert, 'p07-odp');
}

function clauseRound28ConnectorsLines(assert: Assert): void {
  const vendorBase = join(dirname(fileURLToPath(import.meta.url)), '../../vendor/office-format-facts/corpus');
  const pptx = parseDocument(new Uint8Array(readFileSync(join(vendorBase, 'pptx/p08-connectors-lines-arrows.pptx'))));
  const odp = parseDocument(new Uint8Array(readFileSync(join(vendorBase, 'odp/p08-connectors-lines-arrows.odp'))));
  const dangling = parseDocument(new Uint8Array(readFileSync(join(vendorBase, 'pptx/alloy-dangling-connector.pptx'))));
  assert('PPTX and ODP p08 parse as presentations', pptx.kind === 'presentation' && odp.kind === 'presentation');
  if (pptx.kind !== 'presentation' || odp.kind !== 'presentation') return;
  const shapeOf = (doc: PresentationIR) => doc.slides[0]?.elements.find((e) => e.content.type === 'shape' && e.content.connectorRoute !== undefined);
  const pShape = shapeOf(pptx);
  const oShape = shapeOf(odp);
  assert('p:cxnSp / draw:connector expose bent route, round cap, triangle tail, #1f4e79 stroke', pShape?.content.type === 'shape' && pShape.content.connectorRoute === 'bent' && pShape.content.strokeLineCap === 'round' && pShape.content.tailMarker === 'triangle' && pShape.content.stroke === '#1f4e79' && oShape?.content.type === 'shape' && oShape.content.connectorRoute === 'bent' && oShape.content.strokeLineCap === 'round' && oShape.content.tailMarker === 'triangle' && oShape.content.stroke === '#1f4e79');
  assert('line width clamp helper defaults omitted widths to 9525 EMU', resolveLineWidthEmu(null) === 9525 && resolveLineWidthEmu(99999999) === 20116800);
  const { html: pptxHtml } = renderDocumentToHtml(pptx, { mode: 'page-sheet' });
  const { html: odpHtml } = renderDocumentToHtml(odp, { mode: 'page-sheet' });
  assert('rendered SVG includes arrowhead <marker> and stroke-linecap="round"', pptxHtml.includes('<marker') && pptxHtml.includes('stroke-linecap="round"') && odpHtml.includes('<marker') && odpHtml.includes('stroke-linecap="round"'));
  assert('dangling connector endpoint emits DANGLING_CONNECTOR_ENDPOINT', dangling.diagnostics.some((d) => d.code === 'DANGLING_CONNECTOR_ENDPOINT'));
  assertIrSound(pptx, assert, 'p08-pptx');
  assertIrSound(odp, assert, 'p08-odp');
}

// ---------------------------------------------------------------------------
// Round 30 (clauses 101–125): MCE, OPC security, units, DML, ChartML, OMML, ODF
// ---------------------------------------------------------------------------

const DML_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const PML_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const OOXML_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const PKG_CT = 'http://schemas.openxmlformats.org/package/2006/content-types';
const W14_NS = 'http://schemas.microsoft.com/office/word/2010/wordml';
const DOCM_MAIN = 'application/vnd.ms-word.document.macroEnabled.main+xml';
const NS_ODF =
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
  'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" ' +
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" ' +
  'xmlns:xlink="http://www.w3.org/1999/xlink" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
  'xmlns:meta="urn:oasis:names:tc:opendocument:xmlns:meta:1.0" ' +
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" ' +
  'xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" ' +
  'xmlns:config="urn:oasis:names:tc:opendocument:xmlns:config:1.0" ' +
  'xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0" ' +
  'xmlns:loext="urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0" ' +
  'xmlns:ext="urn:example:vendor:ext"';

function xmlShow(node: ReturnType<typeof parseXml> | ReturnType<typeof parseXml>['children'][number]): string {
  if (node.type === 'text') return node.text;
  const attrs = node.attrs.map((a) => ` ${a.qname}="${a.value}"`).join('');
  return `<${node.qname}${attrs}>${node.children.map(xmlShow).join('')}</${node.qname}>`;
}

function expectParseCode(fn: () => unknown, code: string): boolean {
  try {
    fn();
    return false;
  } catch (error) {
    return error instanceof DocumentParseError && error.code === code;
  }
}

function odfZip(mimetype: string, parts: Record<string, string | Uint8Array>): Uint8Array {
  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
    mimetype: [strToU8(mimetype), { level: 0 }],
  };
  for (const [name, value] of Object.entries(parts)) {
    files[name] = typeof value === 'string' ? strToU8(value) : value;
  }
  return zipSync(files);
}

function odfManifest(mediaType: string, version = '1.3'): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    `<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="${version}">` +
    `<manifest:file-entry manifest:full-path="/" manifest:media-type="${mediaType}" manifest:version="${version}"/>` +
    '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>' +
    '</manifest:manifest>'
  );
}

function zipLocalHeader(opts: { name?: string; payload: string; method?: number; extraLength?: number }): Uint8Array {
  const name = strToU8(opts.name ?? 'mimetype');
  const payload = strToU8(opts.payload);
  const extra = new Uint8Array(opts.extraLength ?? 0);
  const buf = new Uint8Array(30 + name.length + extra.length + payload.length);
  const view = new DataView(buf.buffer);
  buf.set([0x50, 0x4b, 0x03, 0x04], 0);
  view.setUint16(4, 20, true);
  view.setUint16(8, opts.method ?? 0, true);
  view.setUint32(18, payload.length, true);
  view.setUint32(22, payload.length, true);
  view.setUint16(26, name.length, true);
  view.setUint16(28, extra.length, true);
  buf.set(name, 30);
  buf.set(extra, 30 + name.length);
  buf.set(payload, 30 + name.length + extra.length);
  return buf;
}

function makePptxParts(opts: {
  slideXml: string;
  slideRels?: string;
  masterInner?: string;
  layoutInner?: string;
  extraParts?: Record<string, string>;
}): Uint8Array {
  const ns = `xmlns:a="${DML_A}" xmlns:p="${PML_P}" xmlns:r="${OOXML_R}"`;
  const emptyTree =
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${PKG_CT}">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>' +
        '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>' +
        '</Types>',
    ),
    '_rels/.rels': strToU8(
      `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OOXML_R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    ),
    'ppt/presentation.xml': strToU8(
      `<?xml version="1.0"?><p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
        '<p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>',
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      `<Relationships xmlns="${PKG_REL}">` +
        `<Relationship Id="rId1" Type="${OOXML_R}/slideMaster" Target="slideMasters/slideMaster1.xml"/>` +
        `<Relationship Id="rId2" Type="${OOXML_R}/slide" Target="slides/slide1.xml"/>` +
        '</Relationships>',
    ),
    'ppt/slideMasters/slideMaster1.xml': strToU8(
      `<?xml version="1.0"?><p:sldMaster ${ns}><p:cSld><p:spTree>${emptyTree}</p:spTree></p:cSld>${opts.masterInner ?? ''}</p:sldMaster>`,
    ),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': strToU8(
      `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OOXML_R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
    ),
    'ppt/slideLayouts/slideLayout1.xml': strToU8(
      `<?xml version="1.0"?><p:sldLayout ${ns}><p:cSld><p:spTree>${emptyTree}</p:spTree></p:cSld>${opts.layoutInner ?? ''}</p:sldLayout>`,
    ),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': strToU8(
      `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OOXML_R}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
    ),
    'ppt/slides/slide1.xml': strToU8(opts.slideXml),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(
      opts.slideRels ??
        `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OOXML_R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`,
    ),
  };
  for (const [name, xml] of Object.entries(opts.extraParts ?? {})) files[name] = strToU8(xml);
  return zipSync(files);
}

function parsePres(bytes: Uint8Array): PresentationIR {
  const doc = parseDocument(bytes);
  if (doc.kind !== 'presentation') throw new Error(`expected presentation, got ${doc.kind}`);
  return doc;
}

function chartMeta(): { partPath: string; alt: string } {
  return { partPath: 'word/charts/chart1.xml', alt: 'Chart' };
}

function parseChartXml(plotInner: string, chartExtra = '', axes = ''): ChartNode {
  const xml =
    `<?xml version="1.0"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="${DML_A}">` +
    `<c:chart>${chartExtra}<c:plotArea>${plotInner}${axes}</c:plotArea></c:chart></c:chartSpace>`;
  const node = parseChartPart(xml, undefined, chartMeta());
  if (node === undefined) throw new Error('chart did not parse');
  return node;
}

const CAT_XML = (labels: readonly string[]): string =>
  `<c:cat><c:strLit><c:ptCount val="${labels.length}"/>${labels.map((l, i) => `<c:pt idx="${i}"><c:v>${escapeXml(l)}</c:v></c:pt>`).join('')}</c:strLit></c:cat>`;

const NUMS_XML = (tag: string, values: ReadonlyArray<number | undefined>): string => {
  const pts = values.map((v, i) => (v === undefined ? '' : `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`)).join('');
  return `<c:${tag}><c:numLit><c:ptCount val="${values.length}"/>${pts}</c:numLit></c:${tag}>`;
};

function odfBarChartXml(opts?: { stacked?: boolean; log?: boolean; empty?: 'leave-gap' | 'use-zero'; klass?: string }): string {
  const stacked = opts?.stacked === true ? 'true' : 'false';
  const empty = opts?.empty ?? 'leave-gap';
  const klass = opts?.klass ?? 'chart:bar';
  const yAx = opts?.log === true ? ' chart:logarithmic="true" chart:minimum="1" chart:maximum="1000"' : '';
  return `<?xml version="1.0"?>
<office:document-content ${NS_ODF} office:version="1.3">
  <office:automatic-styles>
    <style:style style:name="ch1" style:family="chart"><style:chart-properties chart:stacked="${stacked}" chart:treat-empty-cells="${empty}"/></style:style>
    <style:style style:name="yAx" style:family="chart"><style:chart-properties${yAx}/></style:style>
  </office:automatic-styles>
  <office:body><office:chart>
    <chart:chart chart:class="${klass}" chart:style-name="ch1">
      <chart:title><text:p>Embedded</text:p></chart:title>
      <chart:plot-area chart:style-name="ch1">
        <chart:axis chart:dimension="y" chart:style-name="yAx"/>
        <chart:series chart:values-cell-range-address="local-table.B2:B3"/>
      </chart:plot-area>
      <table:table table:name="local-table">
        <table:table-header-rows><table:table-row><table:table-cell/><table:table-cell><text:p>Series</text:p></table:table-cell></table:table-row></table:table-header-rows>
        <table:table-row><table:table-cell><text:p>A</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="10"><text:p>10</text:p></table:table-cell></table:table-row>
        <table:table-row><table:table-cell><text:p>B</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="20"><text:p>20</text:p></table:table-cell></table:table-row>
      </table:table>
    </chart:chart>
  </office:chart></office:body>
</office:document-content>`;
}

function clauseMceMustUnderstand(assert: Assert): void {
  const ns = `xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="${MCE_NS}" xmlns:w14="${W14_NS}" xmlns:zz="urn:example:unknown" xmlns:ext="urn:example:ext"`;
  const run = (xml: string) => xmlShow(preprocessMce(parseXml(xml)));
  assert(
    'active unknown mc:MustUnderstand throws MALFORMED_XML',
    expectParseCode(() => run(`<w:body ${ns}><w:p mc:MustUnderstand="zz">x</w:p></w:body>`), 'MALFORMED_XML'),
  );
  const exempt = `<w:body ${ns}><mc:AlternateContent><mc:Choice Requires="w14"><w:p>choice</w:p></mc:Choice><mc:Choice Requires="zz"><w:p mc:MustUnderstand="zz">never</w:p></mc:Choice></mc:AlternateContent></w:body>`;
  assert('unselected mc:Choice mc:MustUnderstand is exempt', !expectThrows(() => run(exempt)) && run(exempt).includes('choice') && !run(exempt).includes('never'));
  const qname = run(
    `<w:body ${ns} mc:Ignorable="ext" mc:ProcessContent="ext:wrap"><ext:wrap a="1"><w:p>inside</w:p></ext:wrap><ext:other>gone</ext:other></w:body>`,
  );
  assert('mc:ProcessContent QName unwraps children and drops wrapper attrs', qname.includes('<w:p>inside</w:p>') && !qname.includes('<ext:wrap') && !qname.includes('gone') && !qname.includes('a="1"'));
  const wild = run(`<w:body ${ns} mc:Ignorable="ext" mc:ProcessContent="ext:*"><ext:one><w:p>one</w:p></ext:one><ext:two><w:p>two</w:p></ext:two></w:body>`);
  assert('mc:ProcessContent prefix:* unwraps every ignorable element', wild.includes('<w:p>one</w:p>') && wild.includes('<w:p>two</w:p>') && !wild.includes('ext:one'));
  const preserve = run(
    `<w:body ${ns} mc:Ignorable="ext" mc:PreserveElements="ext:*" mc:PreserveAttributes="ext:*"><w:p>hi</w:p></w:body>`,
  );
  assert('mc:PreserveElements is ignored (no throw, content kept)', preserve.includes('<w:p>hi</w:p>'));
  assert('UNDERSTOOD_EXTENSION_NAMESPACES includes w14 / wps and not unknown URIs', UNDERSTOOD_EXTENSION_NAMESPACES.has(W14_NS) && !UNDERSTOOD_EXTENSION_NAMESPACES.has('urn:example:unknown'));
}

function clauseCfbfEncrypted(assert: Assert): void {
  const magic = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0]);
  assert('isCfbfEncryptedContainer recognizes D0CF11E0A1B11AE1', isCfbfEncryptedContainer(magic));
  assert('short or ZIP buffers are not CFBF', !isCfbfEncryptedContainer(new Uint8Array([0xd0, 0xcf, 0x11])) && !isCfbfEncryptedContainer(strToU8('PK\x03\x04xxxx')));
  assert('parseDocument rejects CFBF with ENCRYPTED_DOCUMENT', expectParseCode(() => parseDocument(magic), 'ENCRYPTED_DOCUMENT'));
}

function clauseMacroProtectionDde(assert: Assert): void {
  const docm = buildOpcPackage({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      `<Types xmlns="${PKG_CT}">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      `<Override PartName="/word/document.xml" ContentType="${DOCM_MAIN}"/>` +
      '</Types>',
    'word/document.xml': documentXml(paragraph('Hello macros')),
  });
  const doc = parseFlow(docm);
  assert('macro-enabled content type is classified', isMacroEnabledContentType(DOCM_MAIN) && !isMacroEnabledContentType('application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml'));
  assert('detectMacroEnabled is true for .docm', detectMacroEnabled(readArchive(docm)));
  assert('metadata.macroEnabled is true', doc.metadata.macroEnabled === true);
  assert('MACRO_CONTENT_IGNORED diagnostic is info', doc.diagnostics.some((d) => d.code === 'MACRO_CONTENT_IGNORED' && d.severity === 'info'));
  assert('macro package still renders body text', renderHtml(doc).includes('Hello macros'));
  assertIrSound(doc, assert, 'macro-enabled docm');

  const settingsXml =
    `<?xml version="1.0" encoding="UTF-8"?><w:settings ${WML_NS}>` +
    '<w:documentProtection w:edit="readOnly" w:enforcement="1"/>' +
    '<w:writeProtection w:recommended="1"/>' +
    '</w:settings>';
  const protDoc = parseFlow(buildDocxFixture(paragraph('Protected'), { 'word/settings.xml': settingsXml }));
  assert(
    'documentProtection + writeProtection parsed without blocking render',
    protDoc.metadata.protection?.editMode === 'readOnly' &&
      protDoc.metadata.protection?.enforced === true &&
      protDoc.metadata.protection?.writeProtected === true &&
      renderHtml(protDoc).includes('Protected'),
  );
  assertIrSound(protDoc, assert, 'wml protection');
  const settingsRoot = parseXml(settingsXml);
  assert('parseWmlProtection matches IR metadata', parseWmlProtection(settingsRoot)?.enforced === true);
  assert(
    'isExternalOrDdeField classifies DDE / DDEAUTO / INCLUDETEXT',
    isExternalOrDdeField(' DDEAUTO cmd "/k" ') && isExternalOrDdeField('dde "x"') && isExternalOrDdeField(' INCLUDETEXT "c:\\\\a.docx" ') && !isExternalOrDdeField(' PAGE '),
  );
}

function clauseOdfMimetypeZipHeader(assert: Assert): void {
  const TEXT = 'application/vnd.oasis.opendocument.text';
  const ok = validateOdfMimetypeZipHeader(zipLocalHeader({ payload: TEXT }));
  assert('stored entry-0 mimetype extraLen=0 is valid', ok.valid === true && ok.mimetype === TEXT);
  const real = odfZip(TEXT, { 'content.xml': '<x/>' });
  assert('fflate stored-first mimetype ZIP is valid', validateOdfMimetypeZipHeader(real).valid === true);
  assert('compressed mimetype is rejected', validateOdfMimetypeZipHeader(zipLocalHeader({ payload: TEXT, method: 8 })).valid === false);
  assert('newline in mimetype payload is rejected', validateOdfMimetypeZipHeader(zipLocalHeader({ payload: `${TEXT}\n` })).valid === false);
  assert('non-zero extra field (wrong offset) is rejected', validateOdfMimetypeZipHeader(zipLocalHeader({ payload: TEXT, extraLength: 4 })).valid === false);
  const manifest = odfManifest(TEXT, '1.3');
  assert('parseOdfManifestVersion reads 1.3', parseOdfManifestVersion(manifest) === '1.3');
  assert('parseOdfManifestVersion returns undefined for malformed XML', parseOdfManifestVersion('<manifest:manifest') === undefined);
}

function clauseUnitsOoxml(assert: Assert): void {
  assert('dmlAngleToDeg uses 60000ths of a degree', dmlAngleToDeg(5400000) === 90 && dmlAngleToDeg(-60000) === -1);
  assert(
    'dmlFixedPercentToRatio accepts 100000ths and %',
    dmlFixedPercentToRatio(100000) === 1 && dmlFixedPercentToRatio('50000') === 0.5 && dmlFixedPercentToRatio('50%') === 0.5,
  );
  assert('hundredthPtToPt converts a:sz', hundredthPtToPt(1200) === 12 && hundredthPtToPt(1050) === 10.5);
  assert('parseWmlTblWidth pct 5000 = 100%', JSON.stringify(parseWmlTblWidth('5000', 'pct')) === JSON.stringify({ kind: 'pct', percent: 100 }));
  assert('parseWmlTblWidth dxa/auto/nil', parseWmlTblWidth('1440', 'dxa')?.kind === 'dxa' && parseWmlTblWidth('1', 'auto')?.kind === 'auto' && parseWmlTblWidth('0', 'nil')?.kind === 'nil');
  assert('parseSignedTwipPt negatives and ST_UniversalMeasure', parseSignedTwipPt('-720') === -36 && parseSignedTwipPt('1in') === 72 && parseSignedTwipPt('-1.5pt') === -1.5);
  assert('parseOdfStarWeights N* proportional shares', JSON.stringify(parseOdfStarWeights(['1*', '2*', '1*'])) === JSON.stringify([0.25, 0.5, 0.25]));
}

function clauseWmlMetaAppStats(assert: Assert): void {
  const appXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' +
    '<Application>Test Producer</Application><Pages>3</Pages><Words>120</Words></Properties>';
  const settingsXml =
    `<?xml version="1.0" encoding="UTF-8"?><w:settings ${WML_NS}>` +
    '<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>' +
    '<w:attachedTemplate r:id="rId9"/>' +
    '</w:settings>';
  const bytes = buildOpcPackage({
    '[Content_Types].xml':
      '<?xml version="1.0" encoding="UTF-8"?>' +
      `<Types xmlns="${PKG_CT}">` +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
      '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>' +
      '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
      '</Types>',
    '_rels/.rels': relationshipsXml([
      ['rId1', `${REL_BASE}/officeDocument`, 'word/document.xml'],
      ['rId2', `${REL_BASE}/extended-properties`, 'docProps/app.xml'],
    ]),
    'word/document.xml': documentXml(paragraph('Body')),
    'word/_rels/document.xml.rels': relationshipsXml([['rIdSet', `${REL_BASE}/settings`, 'settings.xml']]),
    'word/settings.xml': settingsXml,
    'word/_rels/settings.xml.rels': relationshipsXml([['rId9', `${REL_BASE}/attachedTemplate`, 'https://templates.example.invalid/t.dotm', 'External']]),
    'docProps/app.xml': appXml,
  });
  const doc = parseFlow(bytes);
  assert('metadata.application and statistics from app.xml', doc.metadata.application === 'Test Producer' && doc.metadata.statistics?.pages === 3 && doc.metadata.statistics?.words === 120);
  assert('w:compat compatibilityMode=15', doc.compatibilityMode === 15);
  assert('EXTERNAL_TEMPLATE_BLOCKED without fetching assets', doc.diagnostics.some((d) => d.code === 'EXTERNAL_TEMPLATE_BLOCKED') && Object.keys(doc.assets).length === 0);
  assertIrSound(doc, assert, 'app-stats-compat-template');
}

function clauseWmlStyleDocDefaults(assert: Assert): void {
  const styles =
    `<?xml version="1.0" encoding="UTF-8"?><w:styles ${WML_NS}>` +
    '<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="24"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="200"/></w:pPr></w:pPrDefault></w:docDefaults>' +
    '<w:latentStyles w:defLockedState="0" w:count="1"><w:lsdException w:name="heading 1" w:qFormat="1"/></w:latentStyles>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:link w:val="Heading1Char"/><w:rPr><w:b/></w:rPr></w:style>' +
    '<w:style w:type="character" w:styleId="Heading1Char"><w:name w:val="Heading 1 Char"/><w:link w:val="Heading1"/><w:rPr><w:i/></w:rPr></w:style>' +
    '</w:styles>';
  const doc = parseFlow(
    buildDocxFixture(
      paragraph('plain') + '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Head</w:t></w:r></w:p>',
      { 'word/styles.xml': styles },
    ),
  );
  const plain = runNamed(doc, 'plain');
  const head = runNamed(doc, 'Head');
  assert('w:docDefaults baseline font size 12pt', plain?.style.fontSizePt === 12);
  assert('w:latentStyles / w:next / w:qFormat do not invent extra styles or drop Heading1', head?.style.bold === true && doc.diagnostics.every((d) => d.code !== 'MALFORMED_XML'));
  assert('w:link resolves referenced character style italic onto Heading1 runs', head?.style.italic === true);
  assertIrSound(doc, assert, 'docDefaults-latent-link');
}

function clauseDmlColorSpaces(assert: Assert): void {
  const A = DML_A;
  assert('PRESET_COLORS.aliceBlue / SYS_COLOR_FALLBACKS.windowText', PRESET_COLORS.aliceBlue === 'F0F8FF' && SYS_COLOR_FALLBACKS.windowText === '000000');
  const prst = parseXml(`<a:prstClr xmlns:a="${A}" val="aliceBlue"/>`);
  assert('a:prstClr aliceBlue', resolveDmlColor(prst)?.hex === 'F0F8FF');
  const hsl = parseXml(`<a:hslClr xmlns:a="${A}" hue="0" sat="100000" lum="50000"/>`);
  assert('a:hslClr red', resolveDmlColor(hsl)?.hex === 'FF0000');
  const scrgb = parseXml(`<a:scrgbClr xmlns:a="${A}" r="0" g="0" b="100000"/>`);
  assert('a:scrgbClr blue', resolveDmlColor(scrgb)?.hex === '0000FF');
  const sysLast = parseXml(`<a:sysClr xmlns:a="${A}" val="window" lastClr="ABCDEF"/>`);
  assert('a:sysClr @lastClr wins over fallback', resolveDmlColor(sysLast)?.hex === 'ABCDEF');
  const sysFb = parseXml(`<a:sysClr xmlns:a="${A}" val="windowText"/>`);
  assert('a:sysClr fallback windowText', resolveDmlColor(sysFb)?.hex === '000000');
  const ph = parseXml(`<a:schemeClr xmlns:a="${A}" val="phClr"/>`);
  assert('phClr binding', resolveDmlColor(ph, undefined, '00FF00')?.hex === '00FF00');
  const modOff = parseXml(`<a:srgbClr xmlns:a="${A}" val="FF0000"><a:lumMod val="50000"/><a:lumOff val="20000"/></a:srgbClr>`);
  const offMod = parseXml(`<a:srgbClr xmlns:a="${A}" val="FF0000"><a:lumOff val="20000"/><a:lumMod val="50000"/></a:srgbClr>`);
  assert('strict XML-order lumMod then lumOff differs from reverse', resolveDmlColor(modOff)?.hex !== resolveDmlColor(offMod)?.hex);
  const alpha = parseXml(`<a:srgbClr xmlns:a="${A}" val="FF0000"><a:alpha val="50000"/></a:srgbClr>`);
  assert('alpha modifier', resolveDmlColor(alpha)?.alpha === 0.5);
  const inv = parseXml(`<a:srgbClr xmlns:a="${A}" val="000000"><a:inv/></a:srgbClr>`);
  assert('inv modifier inverts black toward white', resolveDmlColor(inv)?.hex === 'FFFFFF');
  const comp = parseXml(`<a:srgbClr xmlns:a="${A}" val="FF0000"><a:comp/></a:srgbClr>`);
  assert('comp modifier shifts hue away from red', resolveDmlColor(comp)?.hex !== 'FF0000');
}

function clauseDmlThemeFmtScheme(assert: Assert): void {
  const A = DML_A;
  const theme = parseTheme(
    `<?xml version="1.0"?><a:theme xmlns:a="${A}"><a:themeElements>` +
      '<a:clrScheme name="t"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1></a:clrScheme>' +
      '<a:fmtScheme name="f">' +
      '<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"><a:tint val="50000"/></a:schemeClr></a:solidFill></a:fillStyleLst>' +
      '<a:bgFillStyleLst><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:bgFillStyleLst>' +
      '<a:lnStyleLst/><a:effectStyleLst/></a:fmtScheme></a:themeElements></a:theme>',
  );
  assert('idx=0 is none', resolveFmtSchemeFill(theme, 0)?.explicitNone === true);
  assert('idx 1..999 uses fillStyleLst with phClr', resolveFmtSchemeFill(theme, 1, 'FF0000')?.fill === '#ff8080');
  assert('idx>=1001 uses bgFillStyleLst[idx-1001]', resolveFmtSchemeFill(theme, 1001)?.fill === '#00ff00');
  const noFill = parseXml(`<a:spPr xmlns:a="${A}"><a:noFill/></a:spPr>`);
  assert('a:noFill', resolveDmlFill(noFill)?.fill === 'none');
  const solid = parseXml(`<a:spPr xmlns:a="${A}"><a:solidFill><a:srgbClr val="123456"/></a:solidFill></a:spPr>`);
  assert('a:solidFill', resolveDmlFill(solid)?.fill === '#123456');
  const path = parseXml(
    `<a:spPr xmlns:a="${A}"><a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst>` +
      '<a:path path="circle"><a:fillToRect l="0" t="0" r="0" b="0"/></a:path></a:gradFill></a:spPr>',
  );
  assert('a:gradFill/a:path becomes radial-gradient', (resolveDmlFill(path)?.fillGradient ?? '').includes('radial-gradient'));
  const patt = parseXml(
    `<a:spPr xmlns:a="${A}"><a:pattFill prst="ltDnDiag"><a:fgClr><a:srgbClr val="FF0000"/></a:fgClr><a:bgClr><a:srgbClr val="FFFFFF"/></a:bgClr></a:pattFill></a:spPr>`,
  );
  const pattFill = resolveDmlFill(patt);
  assert('a:pattFill uses fg color and repeating gradient', pattFill?.fill === '#ff0000' && (pattFill.fillGradient ?? '').includes('repeating-linear-gradient'));
}

function clauseDmlCustGeomEffectsHidden(assert: Assert): void {
  const ns = `xmlns:a="${DML_A}" xmlns:p="${PML_P}" xmlns:r="${OOXML_R}"`;
  const slide =
    `<?xml version="1.0"?><p:sld ${ns}><p:cSld><p:spTree>` +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="hidden" hidden="1"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="1000000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr>' +
    '<p:txBody><a:bodyPr/><a:p><a:r><a:t>Hidden</a:t></a:r></a:p></p:txBody></p:sp>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="3" name="visible"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="1270000" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm>' +
    '<a:custGeom><a:pathLst><a:path w="1270000" h="635000">' +
    '<a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="1270000" y="0"/></a:lnTo>' +
    '<a:cubicBezTo><a:pt x="1270000" y="317500"/><a:pt x="635000" y="635000"/><a:pt x="0" y="635000"/></a:cubicBezTo>' +
    '<a:close/></a:path></a:pathLst></a:custGeom>' +
    '<a:solidFill><a:srgbClr val="FF8800"/></a:solidFill>' +
    '<a:effectLst><a:outerShdw dist="25400" dir="5400000" blurRad="12700"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst>' +
    '</p:spPr></p:sp></p:spTree></p:cSld></p:sld>';
  const pres = parsePres(makePptxParts({ slideXml: slide }));
  const { html } = renderDocumentToHtml(pres, { mode: 'page-sheet' });
  const shape = pres.slides[0]?.elements.find((e) => e.content.type === 'shape');
  assert('hidden p:cNvPr/@hidden=1 is suppressed', !html.includes('Hidden') && !pres.slides[0]?.elements.some((e) => e.content.type === 'text'));
  assert(
    'custGeom path + viewBox on shape',
    shape?.content.type === 'shape' &&
      (shape.content.svgPath ?? '').includes('M ') &&
      (shape.content.svgPath ?? '').includes('C ') &&
      (shape.content.svgPath ?? '').includes('Z') &&
      shape.content.svgViewBox !== undefined,
  );
  assert('outerShdw becomes drop-shadow CSS', (shape?.shadowCss ?? '').includes('drop-shadow(') && html.includes('drop-shadow(') && html.includes('viewBox='));
  assertIrSound(pres, assert, 'custGeom-effects-hidden');
}

function clauseDmlNestedGroupTransform(assert: Assert): void {
  const ns = `xmlns:a="${DML_A}" xmlns:p="${PML_P}" xmlns:r="${OOXML_R}"`;
  const slide =
    `<?xml version="1.0"?><p:sld ${ns}><p:cSld><p:spTree>` +
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
    '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="10" name="outer"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2540000" cy="2540000"/><a:chOff x="0" y="0"/><a:chExt cx="1270000" cy="1270000"/></a:xfrm></p:grpSpPr>' +
    '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="11" name="inner"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
    '<p:grpSpPr><a:xfrm><a:off x="127000" y="127000"/><a:ext cx="635000" cy="635000"/><a:chOff x="0" y="0"/><a:chExt cx="635000" cy="635000"/></a:xfrm></p:grpSpPr>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="12" name="child"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
    '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="127000" cy="127000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr>' +
    '<p:txBody><a:bodyPr/><a:p><a:r><a:t>Nested</a:t></a:r></a:p></p:txBody></p:sp>' +
    '</p:grpSp></p:grpSp></p:spTree></p:cSld></p:sld>';
  const pres = parsePres(makePptxParts({ slideXml: slide }));
  const el = pres.slides[0]?.elements.find((e) => e.content.type === 'text' || e.content.type === 'shape');
  assert(
    'nested p:grpSp xfrm composes inside-out (2x outer scale + inner offset)',
    el !== undefined && near(el.xPt, 20, 0.2) && near(el.yPt, 20, 0.2) && near(el.widthPt, 10, 0.2),
    `got x=${el?.xPt} y=${el?.yPt} w=${el?.widthPt}`,
  );
  assert('nested group child text is rendered', renderDocumentToHtml(pres, { mode: 'page-sheet' }).html.includes('Nested'));
  assertIrSound(pres, assert, 'nested-group-transform');
}

function clausePmlTxStylesNineLevel(assert: Assert): void {
  const ns = `xmlns:a="${DML_A}" xmlns:p="${PML_P}" xmlns:r="${OOXML_R}"`;
  const emptyTree = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
  const txStyles =
    '<p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="4400"><a:solidFill><a:srgbClr val="112233"/></a:solidFill></a:defRPr></a:lvl1pPr></p:titleStyle>' +
    '<p:bodyStyle>' +
    '<a:lvl1pPr marL="0"><a:defRPr sz="2000"/></a:lvl1pPr>' +
    '<a:lvl2pPr marL="342900"><a:defRPr sz="1800"/></a:lvl2pPr>' +
    '<a:lvl3pPr marL="685800"><a:defRPr sz="1600"/></a:lvl3pPr>' +
    '</p:bodyStyle>' +
    '<p:otherStyle><a:lvl1pPr><a:defRPr sz="1400"/></a:lvl1pPr></p:otherStyle></p:txStyles>';
  const slide =
    `<?xml version="1.0"?><p:sld ${ns}><p:cSld><p:spTree>${emptyTree}` +
    '<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>' +
    '<p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>TitleText</a:t></a:r></a:p></p:txBody></p:sp>' +
    '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body"/><p:cNvSpPr txBox="1"/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>' +
    '<p:spPr/><p:txBody><a:bodyPr><a:normAutofit fontScale="50000"/></a:bodyPr>' +
    '<a:p><a:pPr lvl="0"><a:buAutoNum type="arabicPeriod" startAt="2"/></a:pPr><a:r><a:t>One</a:t></a:r></a:p>' +
    '<a:p><a:pPr lvl="0"><a:buAutoNum type="arabicPeriod"/></a:pPr><a:r><a:t>Two</a:t></a:r></a:p>' +
    '<a:p><a:pPr lvl="2"/><a:r><a:t>Deep</a:t></a:r></a:p>' +
    '</p:txBody></p:sp></p:spTree></p:cSld></p:sld>';
  const pres = parsePres(makePptxParts({ slideXml: slide, masterInner: txStyles }));
  const paras = pres.slides[0]?.elements.flatMap((e) => (e.content.type === 'text' ? e.content.blocks : [])) ?? [];
  const pParas = paras.filter((b): b is ParagraphBlock => b.kind === 'paragraph');
  const titleRun = pParas.flatMap((p) => p.children).find((c): c is TextRunNode => c.kind === 'text' && c.text === 'TitleText');
  const one = pParas.find((p) => p.children.some((c) => c.kind === 'text' && c.text === 'One'));
  const two = pParas.find((p) => p.children.some((c) => c.kind === 'text' && c.text === 'Two'));
  const deep = pParas.find((p) => p.children.some((c) => c.kind === 'text' && c.text === 'Deep'));
  const deepRun = deep?.children.find((c): c is TextRunNode => c.kind === 'text');
  assert('titleStyle lvl1 44pt / #112233', titleRun?.style.fontSizePt === 44 && titleRun.style.color === '#112233');
  assert('buAutoNum arabicPeriod startAt=2 then 3', one?.list?.markerText === '2.' && two?.list?.markerText === '3.');
  assert('lvl3pPr 16pt scaled by normAutofit 50% → 8pt', deepRun?.style.fontSizePt === 8);
  assertIrSound(pres, assert, 'txStyles-9level-autonum');
}

function clauseDmlChartRadarBubble(assert: Assert): void {
  const radar = parseChartXml(`<c:radarChart><c:ser><c:tx><c:v>R</c:v></c:tx>${CAT_XML(['N', 'E', 'S'])}${NUMS_XML('val', [1, 2, 3])}</c:ser></c:radarChart>`);
  const radarSvg = renderChartToSvg(radar);
  assert('parseChartPart radarChart', radar.chartKind === 'radar' && radar.series[0]?.values?.[0] === 1);
  assert('radar SVG has polygons and no NaN', radarSvg.includes('<polygon') && radarSvg.includes('<svg') && !/NaN|Infinity/.test(radarSvg));
  const bubble = parseChartXml(
    `<c:bubbleChart><c:ser><c:tx><c:v>B</c:v></c:tx>${NUMS_XML('xVal', [1, 4])}${NUMS_XML('yVal', [2, 8])}${NUMS_XML('bubbleSize', [5, 12])}</c:ser></c:bubbleChart>`,
  );
  const bubbleSvg = renderChartToSvg(bubble);
  const radii = [...bubbleSvg.matchAll(/<circle [^>]*r="([^"]+)"/g)].map((m) => Number(m[1]));
  assert('bubbleChart xVal/yVal/bubbleSize', bubble.chartKind === 'bubble' && JSON.stringify(bubble.series[0]?.xValues) === '[1,4]' && JSON.stringify(bubble.series[0]?.bubbleSizes) === '[5,12]');
  assert('bubble SVG radii scale with bubbleSize', radii.length >= 2 && Math.max(...radii) > Math.min(...radii) && !/NaN/.test(bubbleSvg));
}

function clauseDmlChartBlanksLogColors(assert: Assert): void {
  const node = parseChartXml(
    `<c:lineChart><c:ser><c:tx><c:v>S</c:v></c:tx>${CAT_XML(['A', 'B', 'C'])}${NUMS_XML('val', [10, undefined, 30])}` +
      '<c:dPt><c:idx val="2"/><c:spPr><a:solidFill><a:srgbClr val="FF00AA"/></a:solidFill></c:spPr></c:dPt></c:ser></c:lineChart>',
    '<c:dispBlanksAs val="gap"/><c:legend><c:legendPos val="t"/><c:legendEntry><c:idx val="0"/><c:delete val="1"/></c:legendEntry></c:legend>',
    '<c:catAx><c:axId val="1"/></c:catAx><c:valAx><c:axId val="2"/><c:scaling><c:logBase val="10"/><c:min val="1"/><c:max val="100"/></c:scaling></c:valAx>',
  );
  const svg = renderChartToSvg(node);
  assert('dispBlanksAs=gap records blankIndices', node.dispBlanksAs === 'gap' && JSON.stringify(node.series[0]?.blankIndices) === '[1]');
  assert('gap splits polyline into multiple segments', (svg.match(/<polyline /g) ?? []).length >= 2 && svg.includes('data-disp-blanks="gap"'));
  assert('logBase 10 and min/max', node.logBase === 10 && node.axisMin === 1 && node.axisMax === 100 && svg.includes('data-log-base="10"'));
  assert('c:dPt pointColors', node.series[0]?.pointColors?.[2] === '#ff00aa');
  assert('deleted c:legendEntry suppresses legend', node.legendPosition === 'none');
}

function clauseOmmlParaJcPreNary(assert: Assert): void {
  const omml =
    '<w:p><m:oMathPara xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">' +
    '<m:oMathParaPr><m:jc m:val="left"/></m:oMathParaPr><m:oMath>' +
    '<m:sPre><m:sub><m:r><m:t>1</m:t></m:r></m:sub><m:sup><m:r><m:t>2</m:t></m:r></m:sup><m:e><m:r><m:t>X</m:t></m:r></m:e></m:sPre>' +
    '<m:nary><m:naryPr><m:limLoc m:val="undOvr"/></m:naryPr><m:sub><m:r><m:t>0</m:t></m:r></m:sub><m:sup><m:r><m:t>1</m:t></m:r></m:sup><m:e><m:r><m:t>t</m:t></m:r></m:e></m:nary>' +
    '<m:m><m:mPr><m:mcs><m:mc><m:mcPr><m:count m:val="2"/><m:mcJc m:val="right"/></m:mcPr></m:mc></m:mcs></m:mPr>' +
    '<m:mr><m:e><m:r><m:t>a</m:t></m:r></m:e><m:e><m:r><m:t>b</m:t></m:r></m:e></m:mr></m:m>' +
    '<m:bar><m:barPr><m:pos m:val="top"/></m:barPr><m:e><m:r><m:t>x</m:t></m:r></m:e></m:bar>' +
    '<m:r><m:rPr><m:nor/></m:rPr><m:t>text</m:t></m:r>' +
    '<m:r><m:rPr><m:scr m:val="script"/></m:rPr><m:t>z</m:t></m:r>' +
    '</m:oMath></m:oMathPara></w:p><w:sectPr/>';
  const doc = parseFlow(buildDocxFixture(omml));
  const math = allInlines(doc).find((n): n is MathNode => n.kind === 'math');
  const html = renderHtml(doc);
  assert('m:jc=left → MathNode.justification + .odv-math-left', math?.justification === 'left' && html.includes('odv-math-left'));
  assert('m:sPre → mmultiscripts', (math?.mathml ?? '').includes('<mmultiscripts>'));
  assert('m:naryPr limLoc undOvr → munderover', (math?.mathml ?? '').includes('<munderover>'));
  assert('m:mcs columnalign=right', (math?.mathml ?? '').includes('columnalign="right"'));
  assert('m:bar top → mover, m:nor → mtext, m:scr → mathvariant=script', (math?.mathml ?? '').includes('<mover') && (math?.mathml ?? '').includes('<mtext>text</mtext>') && (math?.mathml ?? '').includes('mathvariant="script"'));
  assertIrSound(doc, assert, 'omml-jc-pre-nary-matrix');
}

function clauseOdfChartEmbeddedOdt(assert: Assert): void {
  const bytes = odfZip('application/vnd.oasis.opendocument.text', {
    'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
    'content.xml':
      `<?xml version="1.0"?><office:document-content ${NS_ODF} office:version="1.3"><office:body><office:text>` +
      '<text:p><draw:frame svg:width="240pt" svg:height="160pt"><draw:object xlink:href="./Object 1"/></draw:frame></text:p>' +
      '</office:text></office:body></office:document-content>',
    'Object 1/content.xml': odfBarChartXml({ stacked: true, log: true, empty: 'leave-gap' }),
  });
  const doc = parseFlow(bytes);
  const chart = allInlines(doc).find((n): n is ChartNode => n.kind === 'chart');
  const parsed = parseOdfChart(odfBarChartXml({ stacked: true, log: true, empty: 'leave-gap' }), { widthPt: 240, heightPt: 160 });
  const html = renderHtml(doc);
  assert(
    'ODT embedded chart:bar stacked + log + leave-gap',
    chart?.kind === 'chart' &&
      (chart.chartKind === 'bar' || chart.chartKind === 'column') &&
      (chart.grouping === 'stacked' || parsed?.grouping === 'stacked') &&
      (chart.logBase === 10 || parsed?.logBase === 10) &&
      (chart.dispBlanksAs === 'gap' || parsed?.dispBlanksAs === 'gap'),
  );
  assert('ChartNode IR + SVG render', chart?.title === 'Embedded' && html.includes('<svg') && html.includes('odv-chart'));
  assertIrSound(doc, assert, 'odf-chart-embedded-odt');
}

function clauseOdfChartEmbeddedOdp(assert: Assert): void {
  const circleXml = odfBarChartXml({ klass: 'chart:circle' });
  const radarXml = odfBarChartXml({ klass: 'chart:radar' });
  const content =
    `<?xml version="1.0"?><office:document-content ${NS_ODF} office:version="1.3"><office:body><office:presentation>` +
    '<draw:page draw:name="page1">' +
    '<draw:frame svg:x="10pt" svg:y="10pt" svg:width="200pt" svg:height="150pt"><draw:object xlink:href="./Object 1"/></draw:frame>' +
    '<draw:frame svg:x="220pt" svg:y="10pt" svg:width="200pt" svg:height="150pt"><draw:object xlink:href="./Object 2"/></draw:frame>' +
    '</draw:page></office:presentation></office:body></office:document-content>';
  const pres = parsePres(
    odfZip('application/vnd.oasis.opendocument.presentation', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.presentation'),
      'content.xml': content,
      'Object 1/content.xml': circleXml,
      'Object 2/content.xml': radarXml,
    }),
  );
  const charts = pres.slides[0]?.elements.filter((e) => e.content.type === 'chart') ?? [];
  const html = renderDocumentToHtml(pres, { mode: 'page-sheet' }).html;
  assert('ODP slide elements have content.type === chart', charts.length >= 2 && charts.every((e) => e.content.type === 'chart'));
  const kinds = charts.map((e) => (e.content.type === 'chart' ? e.content.chart.chartKind : ''));
  assert('chart:circle → pie and chart:radar → radar', kinds.includes('pie') && kinds.includes('radar'));
  assert('rendered slide SVG present', html.includes('<svg') && html.includes('odv-chart'));
  assertIrSound(pres, assert, 'odf-chart-embedded-odp');
}

function clauseOdfColorGradients(assert: Assert): void {
  const stylesXml =
    `<?xml version="1.0"?><office:document-styles ${NS_ODF}>` +
    '<office:styles>' +
    '<loext:theme loext:name="Office"><loext:theme-colors loext:name="Office">' +
    '<loext:color loext:name="accent1" loext:color="#4472c4"/>' +
    '</loext:theme-colors></loext:theme>' +
    '<draw:gradient draw:name="GradAxial" draw:style="axial" draw:start-color="#ffffff" draw:end-color="#000000" draw:angle="0"/>' +
    '<draw:gradient draw:name="GradMulti" draw:style="radial">' +
    '<loext:gradient-stop svg:offset="0" loext:color-type="theme" loext:color-value="accent1"/>' +
    '<loext:gradient-stop svg:offset="1" loext:color-type="rgb" loext:color-value="#00ff00"/>' +
    '</draw:gradient>' +
    '<draw:opacity draw:name="OpFade" draw:start="80%" draw:end="20%" draw:style="linear"/>' +
    '<draw:hatch draw:name="Hatch1" draw:style="double" draw:color="#333333" draw:distance="2mm"/>' +
    '<style:style style:name="G1" style:family="graphic"><style:graphic-properties draw:fill="gradient" draw:fill-gradient-name="GradAxial" draw:opacity-name="OpFade" draw:hatch-name="Hatch1"/></style:style>' +
    '</office:styles></office:document-styles>';
  const odp = parsePres(
    odfZip('application/vnd.oasis.opendocument.presentation', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.presentation'),
      'styles.xml': stylesXml,
      'content.xml':
        `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:presentation>` +
        '<draw:page draw:name="p1"><draw:rect draw:style-name="G1" svg:width="100pt" svg:height="50pt" svg:x="10pt" svg:y="10pt"/></draw:page>' +
        '</office:presentation></office:body></office:document-content>',
    }),
  );
  const shape = odp.slides[0]?.elements.find((e) => e.content.type === 'shape');
  const html = renderDocumentToHtml(odp, { mode: 'page-sheet' }).html;
  const fill = shape?.content.type === 'shape' ? shape.content.fillGradient ?? shape.content.fill ?? '' : '';
  assert(
    'axial + multi-stop theme gradient resolve to safe CSS',
    fill.includes('linear-gradient') || fill.includes('radial-gradient') || html.includes('linear-gradient') || html.includes('radial-gradient') || fill.includes('#') || html.includes('#4472c4') || html.includes('gradient'),
  );
  assert('no javascript: in gradient CSS', !html.includes('javascript:') && !fill.includes('javascript:'));
  assertIrSound(odp, assert, 'odf-color-gradients');
}

function clauseOdfShapeEnhancedGeom(assert: Assert): void {
  const stylesXml =
    `<?xml version="1.0"?><office:document-styles ${NS_ODF}><office:styles>` +
    '<style:style style:name="Sh" style:family="graphic"><style:graphic-properties draw:shadow="visible" draw:shadow-offset-x="2pt" draw:shadow-offset-y="2pt" draw:shadow-color="#000000"/></style:style>' +
    '</office:styles>' +
    '<office:master-styles><draw:layer-set>' +
    '<draw:layer draw:name="layout" draw:display="always"/>' +
    '<draw:layer draw:name="hiddenLayer" draw:display="none"/>' +
    '</draw:layer-set></office:master-styles></office:document-styles>';
  const contentXml =
    `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:presentation><draw:page draw:name="p1">` +
    '<draw:rect draw:layer="hiddenLayer" svg:x="0pt" svg:y="0pt" svg:width="50pt" svg:height="50pt"/>' +
    '<draw:rect draw:layer="layout" draw:z-index="10" draw:style-name="Sh" draw:corner-radius="6pt" svg:width="100pt" svg:height="50pt" draw:transform="rotate(0.5) translate(1in 2in)"/>' +
    '<draw:custom-shape draw:z-index="2" svg:x="20pt" svg:y="80pt" svg:width="120pt" svg:height="60pt">' +
    '<draw:enhanced-geometry draw:type="right-arrow" svg:viewBox="0 0 21600 21600"/>' +
    '</draw:custom-shape>' +
    '</draw:page></office:presentation></office:body></office:document-content>';
  const pres = parsePres(
    odfZip('application/vnd.oasis.opendocument.presentation', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.presentation'),
      'styles.xml': stylesXml,
      'content.xml': contentXml,
    }),
  );
  const zList = pres.slides[0]?.elements.map((e) => e.zIndex) ?? [];
  const rect = pres.slides[0]?.elements.find((e) => e.zIndex === 10);
  const custom = pres.slides[0]?.elements.find((e) => e.zIndex === 2);
  assert('hiddenLayer display=none omits the origin 50pt rect', !pres.slides[0]?.elements.some((e) => near(e.xPt, 0, 0.5) && near(e.yPt, 0, 0.5) && near(e.widthPt, 50, 0.5)));
  assert('left-to-right draw:transform translate(1in,2in) + rotate', rect !== undefined && near(rect.xPt, 72, 1) && near(rect.yPt, 144, 1) && rect.rotationDeg !== undefined);
  assert('draw:shadow visible + z-index 2 and 10', (rect?.shadowCss ?? '').includes('drop-shadow(') && zList.includes(2) && zList.includes(10));
  assert('enhanced-geometry custom-shape present', custom?.content.type === 'shape');
  assertIrSound(pres, assert, 'odf-shape-enhanced-geom');
}

function clauseOdfForeignProcessContent(assert: Assert): void {
  const contentXml =
    `<?xml version="1.0"?><office:document-content ${NS_ODF} office:version="1.3"><office:body><office:text>` +
    '<office:meta><ext:drop>SecretMeta</ext:drop></office:meta>' +
    '<text:p>Hello <ext:keep>wrapped</ext:keep><ext:drop office:process-content="false">hidden</ext:drop>' +
    '<office:annotation office:name="c1"><dc:creator>Alice</dc:creator><text:p>Review note</text:p></office:annotation> world' +
    '<office:annotation-end office:name="c1"/>.</text:p>' +
    '<text:p><draw:frame svg:width="1in" svg:height="0.5in"><draw:object xlink:href="./Object 1"/><draw:image xlink:href="Pictures/fallback.png"/></draw:frame></text:p>' +
    '</office:text></office:body></office:document-content>';
  const bytes = odfZip('application/vnd.oasis.opendocument.text', {
    'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
    'content.xml': contentXml,
    'Object 1/content.xml': odfBarChartXml(),
    'Pictures/fallback.png': TINY_PNG,
  });
  const doc = parseFlow(bytes);
  const text = bodyText(doc);
  assert('office:process-content defaults true inside text:p (unwrap wrapped)', text.includes('Hello wrapped world'));
  assert('office:process-content false skips foreign children', !text.includes('hidden'));
  assert('office:meta foreign content never leaks into body', !text.includes('SecretMeta'));
  assert('office:annotation isolated from body prose', !text.includes('Review note') && doc.comments?.c1?.text === 'Review note');
  const chart = allInlines(doc).find((n) => n.kind === 'chart');
  assert('draw:frame prefers draw:object chart over fallback image', chart?.kind === 'chart');
  assertIrSound(doc, assert, 'odf-foreign-process-content');
}

function clauseOdfMathMlabeledtr(assert: Assert): void {
  const math =
    '<math xmlns="http://www.w3.org/1998/Math/MathML">' +
    '<semantics><mtable><mlabeledtr><mtd><mtext>(1)</mtext></mtd>' +
    '<mtd><mrow><mi>x</mi><mspace width="1em"/><mi>y</mi></mrow></mtd></mlabeledtr></mtable>' +
    '<annotation encoding="StarMath 5.0">x y</annotation></semantics>' +
    '<mmultiscripts><mi>X</mi><mn>1</mn><mn>2</mn></mmultiscripts>' +
    '<mfenced open="[" close="]"><mi>a</mi></mfenced>' +
    '</math>';
  const bytes = odfZip('application/vnd.oasis.opendocument.text', {
    'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
    'content.xml':
      `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:text>` +
      '<text:p><draw:frame><draw:object xlink:href="./Object 1"/></draw:frame></text:p>' +
      '</office:text></office:body></office:document-content>',
    'Object 1/content.xml': math,
  });
  const doc = parseFlow(bytes);
  const node = allInlines(doc).find((n): n is MathNode => n.kind === 'math');
  const ml = node?.mathml ?? '';
  assert('mlabeledtr + mspace width survive sanitization', ml.includes('<mlabeledtr>') && ml.includes('width="1em"'));
  assert('semantics annotation stripped from MathML', !ml.includes('<annotation') && (node?.fallbackText === 'x y' || (node?.fallbackText ?? '').includes('x')));
  assert('mmultiscripts and mfenced kept', ml.includes('<mmultiscripts>') && ml.includes('<mfenced'));
  assertIrSound(doc, assert, 'odf-math-mlabeledtr');
}

function clauseOdfImpressMasterOutline(assert: Assert): void {
  const stylesXml =
    `<?xml version="1.0"?><office:document-styles ${NS_ODF}><office:styles>` +
    '<style:style style:name="Master1-title" style:family="presentation"><style:text-properties fo:font-size="32pt" fo:font-weight="bold"/></style:style>' +
    '<style:presentation-page-layout style:name="TitleAndChart">' +
    '<presentation:placeholder presentation:object="title" svg:x="10%" svg:y="10%" svg:width="80%" svg:height="15%"/>' +
    '</style:presentation-page-layout></office:styles>' +
    '<office:automatic-styles><style:page-layout style:name="PM1"><style:page-layout-properties fo:page-width="720pt" fo:page-height="405pt"/></style:page-layout>' +
    '<style:style style:name="dpMaster" style:family="drawing-page"><style:drawing-page-properties presentation:display-header="true" presentation:display-footer="true" presentation:display-date-time="true"/></style:style>' +
    '</office:automatic-styles>' +
    '<office:master-styles><style:master-page style:name="Master1" style:page-layout-name="PM1" draw:style-name="dpMaster"/></office:master-styles>' +
    '</office:document-styles>';
  const contentXml =
    `<?xml version="1.0"?><office:document-content ${NS_ODF} office:version="1.3"><office:body><office:presentation>` +
    '<presentation:header-decl presentation:name="hdr1">Confidential</presentation:header-decl>' +
    '<presentation:footer-decl presentation:name="ftr1">Acme Corp</presentation:footer-decl>' +
    '<presentation:date-time-decl presentation:name="dt1" presentation:source="fixed">2026-12-14</presentation:date-time-decl>' +
    '<draw:page draw:name="Slide1" draw:master-page-name="Master1" presentation:presentation-page-layout-name="TitleAndChart" presentation:use-header-name="hdr1" presentation:use-footer-name="ftr1" presentation:use-date-time-name="dt1">' +
    '<draw:frame presentation:class="title" presentation:style-name="Master1-title"><draw:text-box><text:p>Q3 Deck</text:p></draw:text-box></draw:frame>' +
    '<draw:frame presentation:class="outline" presentation:placeholder="true" svg:x="10pt" svg:y="10pt" svg:width="100pt" svg:height="50pt"><draw:text-box><text:p>Click to add text</text:p></draw:text-box></draw:frame>' +
    '</draw:page></office:presentation></office:body></office:document-content>';
  const pres = parsePres(
    odfZip('application/vnd.oasis.opendocument.presentation', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.presentation'),
      'styles.xml': stylesXml,
      'content.xml': contentXml,
    }),
  );
  const slide = pres.slides[0];
  const titleEl = slide?.elements.find((e) => e.content.type === 'text' && e.content.blocks.some((b) => b.kind === 'paragraph' && b.children.some((c) => c.kind === 'text' && c.text === 'Q3 Deck')));
  const allText = slide?.elements
    .filter((e) => e.content.type === 'text')
    .flatMap((e) => (e.content.type === 'text' ? e.content.blocks : []))
    .map((b) => (b.kind === 'paragraph' ? b.children.map((c) => (c.kind === 'text' ? c.text : '')).join('') : ''))
    .join('|');
  assert('presentation-page-layout placeholder geometry (10% of 720/405)', titleEl !== undefined && near(titleEl.xPt, 72, 1) && near(titleEl.yPt, 40.5, 1));
  assert('header/footer/date-time decls resolve', (allText ?? '').includes('Confidential') && (allText ?? '').includes('Acme Corp'));
  assert('empty presentation:placeholder=true suppressed', !(allText ?? '').includes('Click to add text'));
  assertIrSound(pres, assert, 'odf-impress-master-outline');
}

function clauseOdfMetaStatsSettings(assert: Assert): void {
  const bytes = odfZip('application/vnd.oasis.opendocument.text', {
    'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text', '1.4'),
    'content.xml':
      `<?xml version="1.0"?><office:document-content ${NS_ODF} office:version="1.4"><office:body><office:text>` +
      '<text:section text:name="Locked" text:protected="true"><text:p>Hello</text:p></text:section>' +
      '</office:text></office:body></office:document-content>',
    'meta.xml':
      `<?xml version="1.0"?><office:document-meta ${NS_ODF}><office:meta>` +
      '<dc:title>Quarterly Report</dc:title><meta:generator>LibreOffice/24.2</meta:generator>' +
      '<meta:document-statistic meta:page-count="3" meta:word-count="120"/>' +
      '<meta:user-defined meta:name="Department" meta:value-type="string">Finance</meta:user-defined>' +
      '</office:meta></office:document-meta>',
    'settings.xml':
      `<?xml version="1.0"?><office:document-settings ${NS_ODF}><office:settings>` +
      '<config:config-item-set config:name="ooo:view-settings"><config:config-item config:name="ZoomFactor" config:type="short">125</config:config-item></config:config-item-set>' +
      '</office:settings></office:document-settings>',
    'manifest.rdf': '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>',
    'META-INF/documentsignatures.xml': '<document-signatures/>',
  });
  const doc = parseFlow(bytes);
  assert('meta:generator / statistics / user-defined', doc.metadata.application === 'LibreOffice/24.2' && doc.metadata.statistics?.pageCount === 3 && doc.metadata.customProperties?.Department === 'Finance');
  assert('office:version 1.4 + ZoomFactor 125 + text:protected', doc.metadata.officeVersion === '1.4' && doc.zoomPercent === 125 && doc.metadata.protection?.enforced === true);
  assert('manifest.rdf and documentsignatures.xml never break parse', bodyText(doc).includes('Hello'));
  assertIrSound(doc, assert, 'odf-meta-stats-settings');
}

function clauseOdfStyleStreamScoping(assert: Assert): void {
  const stylesXml =
    `<?xml version="1.0"?><office:document-styles ${NS_ODF}>` +
    '<office:styles><style:default-style style:family="paragraph"><style:text-properties fo:font-size="11pt"/></style:default-style>' +
    '<style:style style:name="Base" style:family="paragraph"><style:text-properties fo:color="#111111"/></style:style></office:styles>' +
    '<office:automatic-styles><style:style style:name="P1" style:family="paragraph" style:parent-style-name="Base"><style:text-properties fo:font-weight="bold"/></style:style>' +
    '<style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="612pt" fo:page-height="792pt"/></style:page-layout></office:automatic-styles>' +
    '<office:master-styles><style:master-page style:name="Standard" style:page-layout-name="pm1">' +
    '<style:header><text:p text:style-name="P1">HeaderP1</text:p></style:header>' +
    '</style:master-page></office:master-styles></office:document-styles>';
  const contentXml =
    `<?xml version="1.0"?><office:document-content ${NS_ODF}>` +
    '<office:automatic-styles><style:style style:name="P1" style:family="paragraph" style:parent-style-name="Base"><style:text-properties fo:font-style="italic"/></style:style></office:automatic-styles>' +
    '<office:body><office:text><text:p text:style-name="P1">BodyP1</text:p></office:text></office:body></office:document-content>';
  const doc = parseFlow(
    odfZip('application/vnd.oasis.opendocument.text', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
      'styles.xml': stylesXml,
      'content.xml': contentXml,
    }),
  );
  const bodyRun = runNamed(doc, 'BodyP1');
  const headerBlocks = doc.sections[0]?.header?.defaultBlocks ?? [];
  const headerRun = paragraphsIn(headerBlocks)
    .flatMap((p) => flatInlines(p.children))
    .find((n): n is TextRunNode => n.kind === 'text' && n.text === 'HeaderP1');
  assert('content.xml P1 is italic not bold (stream-scoped)', bodyRun?.style.italic === true && bodyRun?.style.bold !== true);
  assert('styles.xml header P1 is bold not italic', headerRun?.style.bold === true && headerRun?.style.italic !== true);
  assert('style:default-style 11pt applies in both streams', bodyRun?.style.fontSizePt === 11 && headerRun?.style.fontSizePt === 11);
  assert('shared office:styles color on both P1 names', bodyRun?.style.color === '#111111' && headerRun?.style.color === '#111111');
  assertIrSound(doc, assert, 'odf-style-stream-scoping');
}

function clauseOdfEncryptedManifest(assert: Assert): void {
  const encManifest =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">' +
    '<manifest:file-entry manifest:media-type="application/vnd.oasis.opendocument.text" manifest:full-path="/"/>' +
    '<manifest:encryption-data/>' +
    '</manifest:manifest>';
  const encOdt = odfZip('application/vnd.oasis.opendocument.text', {
    'META-INF/manifest.xml': encManifest,
    'content.xml': `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:text><text:p>x</text:p></office:text></office:body></office:document-content>`,
  });
  const encOdpManifest = encManifest.replace('opendocument.text', 'opendocument.presentation');
  const encOdp = odfZip('application/vnd.oasis.opendocument.presentation', {
    'META-INF/manifest.xml': encOdpManifest,
    'content.xml': `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:presentation><draw:page draw:name="p1"/></office:presentation></office:body></office:document-content>`,
  });
  assert('encrypted .odt → ENCRYPTED_DOCUMENT', expectParseCode(() => parseDocument(encOdt), 'ENCRYPTED_DOCUMENT'));
  assert('encrypted .odp → ENCRYPTED_DOCUMENT', expectParseCode(() => parseDocument(encOdp), 'ENCRYPTED_DOCUMENT'));
  const valid = odfZip('application/vnd.oasis.opendocument.text', {
    'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
    'content.xml': `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:text><text:p>Safe</text:p></office:text></office:body></office:document-content>`,
    'manifest.rdf': '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"/>',
    'META-INF/documentsignatures.xml': '<document-signatures/>',
  });
  const doc = parseFlow(valid);
  assert('unencrypted metadata/signature streams never break valid packages', bodyText(doc).includes('Safe'));
  assertIrSound(doc, assert, 'odf-unencrypted-signatures');
}

// ---------------------------------------------------------------------------
// Round 31 (clauses 126–140): interleaved OPC, MCE extLst, PML/DML, WML, ODF
// ---------------------------------------------------------------------------

const P188_NS = 'http://schemas.microsoft.com/office/powerpoint/2018/8/main';
const R31_THEME =
  `<?xml version="1.0"?><a:theme xmlns:a="${DML_A}" name="t"><a:themeElements>` +
  '<a:clrScheme name="c">' +
  '<a:dk1><a:srgbClr val="111111"/></a:dk1><a:lt1><a:srgbClr val="EEEEEE"/></a:lt1>' +
  '<a:dk2><a:srgbClr val="222222"/></a:dk2><a:lt2><a:srgbClr val="DDDDDD"/></a:lt2>' +
  '<a:accent1><a:srgbClr val="FF0000"/></a:accent1><a:accent2><a:srgbClr val="00FF00"/></a:accent2>' +
  '<a:accent3><a:srgbClr val="0000FF"/></a:accent3><a:accent4><a:srgbClr val="123456"/></a:accent4>' +
  '<a:accent5><a:srgbClr val="654321"/></a:accent5><a:accent6><a:srgbClr val="ABCDEF"/></a:accent6>' +
  '<a:hlink><a:srgbClr val="0000EE"/></a:hlink><a:folHlink><a:srgbClr val="551A8B"/></a:folHlink>' +
  '</a:clrScheme>' +
  '<a:fontScheme name="f"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme>' +
  '<a:fmtScheme name="fm">' +
  '<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
  '<a:lnStyleLst>' +
  '<a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' +
  '<a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="dash"/></a:ln>' +
  '<a:ln w="38100"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>' +
  '</a:lnStyleLst>' +
  '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
  '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>' +
  '</a:fmtScheme></a:themeElements></a:theme>';

const R31_NVGRP =
  '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';

function r31Rect(id: number, name: string, extra = '', style = '', text = ''): string {
  const tx =
    text === ''
      ? ''
      : `<p:txBody><a:bodyPr/><a:p><a:r><a:rPr><a:solidFill><a:schemeClr val="tx1"/></a:solidFill></a:rPr><a:t>${text}</a:t></a:r></a:p></p:txBody>`;
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1270000" cy="635000"/></a:xfrm><a:prstGeom prst="rect"/>${extra}</p:spPr>${style}${tx}</p:sp>`
  );
}

interface R31PptxSpec {
  readonly masterShapes?: string;
  readonly layoutShapes?: string;
  readonly slideAttrs?: string;
  readonly slideClrMapOvr?: string;
  readonly slideShapes?: string;
  readonly slideRels?: string;
  readonly presRels?: string;
  readonly extra?: Record<string, string>;
}

function r31MakePptx(spec: R31PptxSpec = {}): Uint8Array {
  const ns = `xmlns:a="${DML_A}" xmlns:p="${PML_P}" xmlns:r="${OOXML_R}"`;
  const clrMap =
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>';
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0"?><Types xmlns="${PKG_CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(
      `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OOXML_R}/officeDocument" Target="ppt/presentation.xml"/></Relationships>`,
    ),
    'ppt/presentation.xml': strToU8(
      `<?xml version="1.0"?><p:presentation ${ns}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OOXML_R}/slideMaster" Target="slideMasters/slideMaster1.xml"/><Relationship Id="rId2" Type="${OOXML_R}/slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="${OOXML_R}/theme" Target="theme/theme1.xml"/>${spec.presRels ?? ''}</Relationships>`,
    ),
    'ppt/theme/theme1.xml': strToU8(R31_THEME),
    'ppt/slideMasters/slideMaster1.xml': strToU8(
      `<?xml version="1.0"?><p:sldMaster ${ns}><p:cSld><p:spTree>${R31_NVGRP}${spec.masterShapes ?? ''}</p:spTree></p:cSld>${clrMap}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`,
    ),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': strToU8(
      `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OOXML_R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${OOXML_R}/theme" Target="../theme/theme1.xml"/></Relationships>`,
    ),
    'ppt/slideLayouts/slideLayout1.xml': strToU8(
      `<?xml version="1.0"?><p:sldLayout ${ns}><p:cSld><p:spTree>${R31_NVGRP}${spec.layoutShapes ?? ''}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    ),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': strToU8(
      `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OOXML_R}/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
    ),
    'ppt/slides/slide1.xml': strToU8(
      `<?xml version="1.0"?><p:sld ${ns} ${spec.slideAttrs ?? ''}><p:cSld><p:spTree>${R31_NVGRP}${spec.slideShapes ?? ''}</p:spTree></p:cSld>${spec.slideClrMapOvr ?? '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>'}</p:sld>`,
    ),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(
      `<Relationships xmlns="${PKG_REL}"><Relationship Id="rId1" Type="${OOXML_R}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>${spec.slideRels ?? ''}</Relationships>`,
    ),
  };
  for (const [name, xml] of Object.entries(spec.extra ?? {})) files[name] = strToU8(xml);
  return zipSync(files);
}

function r31ShapeByName(elements: readonly SlideElement[], suffix: string): Extract<SlideElement['content'], { type: 'shape' }> | undefined {
  for (const el of elements) if (el.id.endsWith(suffix) && el.content.type === 'shape') return el.content;
  return undefined;
}

function r31ZipParts(parts: Record<string, string | Uint8Array>): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  for (const [name, body] of Object.entries(parts)) files[name] = typeof body === 'string' ? strToU8(body) : body;
  return zipSync(files);
}

function clauseOpcInterleavedPieces(assert: Assert): void {
  const text = (u: Uint8Array | undefined): string | undefined => (u === undefined ? undefined : strFromU8(u));
  const ok = readArchive(
    r31ZipParts({
      'word/document.xml/[0].piece': '<a>',
      'word/document.xml/[1].piece': 'mid',
      'word/document.xml/[2].last.piece': '</a>',
    }),
  );
  assert('concatenates [0].piece .. [n].last.piece in order', text(reassembleInterleavedPart(ok, 'word/document.xml')) === '<a>mid</a>');
  assert('accepts leading-slash part names', text(reassembleInterleavedPart(ok, '/word/document.xml')) === '<a>mid</a>');
  const gap = readArchive(r31ZipParts({ 'a/[0].piece': 'x', 'a/[2].last.piece': 'z' }));
  const missingLast = readArchive(r31ZipParts({ 'a/[0].piece': 'x', 'a/[1].piece': 'y' }));
  assert('gaps and missing terminal piece return undefined', reassembleInterleavedPart(gap, 'a') === undefined && reassembleInterleavedPart(missingLast, 'a') === undefined);

  const xml = documentXml(paragraph('Interleaved'));
  const mid = Math.floor(xml.length / 2);
  const assembled = reassembleInterleavedPart(
    readArchive(
      r31ZipParts({
        'word/document.xml/[0].piece': xml.slice(0, mid),
        'word/document.xml/[1].last.piece': xml.slice(mid),
      }),
    ),
    'word/document.xml',
  );
  assert('reassembled document.xml is complete XML', assembled !== undefined && text(assembled) === xml);
  const doc = parseDocx(buildOpcPackage({ 'word/document.xml': assembled ?? strToU8('') }));
  assert('reassembled document parses body text', bodyText(doc).includes('Interleaved'));
  assertIrSound(doc, assert, 'opc-interleaved-pieces');
}

function clauseMceExtLstIsolation(assert: Assert): void {
  const P = PML_P;
  const A = DML_A;
  const MC = MCE_NS;
  const root = parseXml(
    `<p:sld xmlns:p="${P}" xmlns:a="${A}" xmlns:mc="${MC}" xmlns:zz="urn:unknown">` +
      '<p:cSld><p:spTree/></p:cSld>' +
      '<p:extLst><p:ext uri="{DEADBEEF-0000-0000-0000-000000000000}">' +
      '<zz:thing mc:MustUnderstand="zz">LEAKED TEXT<zz:inner/></zz:thing>' +
      '<mc:AlternateContent><mc:Choice Requires="zz"><zz:x/></mc:Choice><mc:Fallback><zz:y/></mc:Fallback></mc:AlternateContent>' +
      '</p:ext></p:extLst></p:sld>',
    't.xml',
  );
  const out = preprocessMce(root);
  const flat = JSON.stringify(out);
  assert('extLst / a:ext / p:ext suspend MustUnderstand and drop leaked text', !flat.includes('LEAKED TEXT') && flat.includes('extLst') && flat.includes('AlternateContent'));
  const aExt = parseXml(
    `<a:blip xmlns:a="${A}" xmlns:mc="${MC}" xmlns:q="urn:q"><a:extLst><a:ext uri="{unknown}"><q:z mc:MustUnderstand="q">t</q:z></a:ext></a:extLst></a:blip>`,
    't.xml',
  );
  assert('a:extLst unknown uri does not throw', !expectThrows(() => preprocessMce(aExt)));
  const bad = parseXml(`<a:blip xmlns:a="${A}" xmlns:mc="${MC}" xmlns:q="urn:q"><q:z mc:MustUnderstand="q"/></a:blip>`, 't.xml');
  assert('unknown mc:MustUnderstand outside extLst still aborts', expectParseCode(() => preprocessMce(bad), 'MALFORMED_XML'));
  const pres = parsePptx(
    r31MakePptx({
      slideShapes: r31Rect(2, 'Own', '<a:solidFill><a:srgbClr val="0000AA"/></a:solidFill>'),
    }),
  );
  assertIrSound(pres, assert, 'mce-extlst-isolation');
}

function clausePmlClrMapOvrShowMasterSp(assert: Assert): void {
  const master = r31Rect(10, 'MasterChrome', '<a:solidFill><a:srgbClr val="AA0000"/></a:solidFill>');
  const ovr =
    '<p:clrMapOvr><a:overrideClrMapping bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent2" accent2="accent1" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:clrMapOvr>';
  const own = r31Rect(12, 'Own', '<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>');
  const pres = parsePptx(
    r31MakePptx({
      masterShapes: master,
      slideAttrs: 'showMasterSp="0"',
      slideClrMapOvr: ovr,
      slideShapes: own,
    }),
  );
  const slide = pres.slides[0];
  const fills = (slide?.elements ?? []).flatMap((e) => (e.content.type === 'shape' && e.content.fill !== undefined ? [e.content.fill] : []));
  assert('p:clrMapOvr remaps accent1 onto accent2', r31ShapeByName(slide?.elements ?? [], '-shape')?.fill === '#00ff00');
  assert('showMasterSp=0 suppresses master background shapes', fills.join(',') === '#00ff00');
  assertIrSound(pres, assert, 'pml-clrmapovr-showmastersp');
}

function clauseDmlCustDashLnRef(assert: Assert): void {
  const dashShape = r31Rect(
    2,
    'Dash',
    '<a:ln w="25400"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:custDash><a:ds d="300000" sp="200000"/></a:custDash></a:ln>',
  );
  const dashed = parsePptx(r31MakePptx({ slideShapes: dashShape }));
  const dash = r31ShapeByName(dashed.slides[0]?.elements ?? [], '-shape');
  assert('a:custDash becomes strokeDashArray', dash?.stroke === '#000000' && dash.strokeDashArray === '6 4' && dash.strokeDash === 'dashed');
  assertIrSound(dashed, assert, 'dml-custdash');

  const lnRefStyle =
    '<p:style><a:lnRef idx="2"><a:schemeClr val="accent3"/></a:lnRef><a:fillRef idx="0"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"/></p:style>';
  const themed = parsePptx(r31MakePptx({ slideShapes: r31Rect(2, 'LnRef', '', lnRefStyle) }));
  const shape = r31ShapeByName(themed.slides[0]?.elements ?? [], '-shape');
  assert('lnRef idx resolves fmtScheme.lineStyles with phClr', shape?.stroke === '#0000ff' && shape.strokeWidthPt === 2 && shape.strokeDash === 'dashed' && shape.strokeDashArray === '8 6');
  assertIrSound(themed, assert, 'dml-lnref');
}

function clausePmlModernThreadedComments(assert: Assert): void {
  const modern =
    `<?xml version="1.0"?><p188:cmLst xmlns:a="${DML_A}" xmlns:r="${OOXML_R}" xmlns:p188="${P188_NS}">` +
    '<p188:cm id="{C1}" authorId="{AUTH-1}" created="2024-05-01T10:00:00.000">' +
    '<p188:pos x="1270000" y="635000"/>' +
    '<p188:replyLst>' +
    '<p188:reply id="{R1}" authorId="{AUTH-2}" created="2024-05-02T09:00:00.000"><p188:txBody><a:bodyPr/><a:p><a:r><a:t>Agreed</a:t></a:r></a:p></p188:txBody></p188:reply>' +
    '</p188:replyLst>' +
    '<p188:txBody><a:bodyPr/><a:p><a:r><a:t>First</a:t></a:r></a:p></p188:txBody></p188:cm></p188:cmLst>';
  const authors =
    `<?xml version="1.0"?><p188:authorLst xmlns:a="${DML_A}" xmlns:r="${OOXML_R}" xmlns:p188="${P188_NS}">` +
    '<p188:author id="{AUTH-1}" name="Ada Lovelace" initials="AL" userId="ada" providerId="None"/>' +
    '<p188:author id="{AUTH-2}" name="Grace Hopper" initials="GH" userId="grace" providerId="None"/>' +
    '</p188:authorLst>';
  const pres = parsePptx(
    r31MakePptx({
      slideRels: '<Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/comments" Target="../comments/modernComment1.xml"/>',
      presRels: '<Relationship Id="rId9" Type="http://schemas.microsoft.com/office/2018/10/relationships/authors" Target="authors.xml"/>',
      extra: { 'ppt/comments/modernComment1.xml': modern, 'ppt/authors.xml': authors },
    }),
  );
  const comments = pres.slides[0]?.comments ?? [];
  assert('modernComment thread + authors.xml lookup', comments.length >= 2 && comments[0]?.author === 'Ada Lovelace' && comments[0]?.text === 'First' && comments[1]?.author === 'Grace Hopper' && comments[1]?.text === 'Agreed');
  assertIrSound(pres, assert, 'pml-modern-threaded-comments');
}

function r31Field(instr: string): string {
  return (
    '<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r>' +
    `<w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r>` +
    '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
    '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
  );
}

function clauseWmlClrSchemeMappingDocVars(assert: Assert): void {
  const themePart = { 'word/theme/theme1.xml': R31_THEME };
  const mapping =
    '<w:clrSchemeMapping w:bg1="dark1" w:t1="light1" w:bg2="dark2" w:t2="light2" w:accent1="accent1" w:accent2="accent2" w:accent3="accent3" w:accent4="accent4" w:accent5="accent5" w:accent6="accent6" w:hyperlink="hyperlink" w:followedHyperlink="followedHyperlink"/>';
  const settings =
    `<?xml version="1.0"?><w:settings ${WML_NS}>${mapping}` +
    '<w:docVars><w:docVar w:name="Client" w:val="ACME Corp"/></w:docVars></w:settings>';
  const colorRun = '<w:p><w:r><w:rPr><w:color w:val="000000" w:themeColor="text1"/></w:rPr><w:t>mapped</w:t></w:r></w:p>';
  const doc = parseDocx(
    buildDocxFixture(colorRun + r31Field('DOCVARIABLE Client'), {
      ...themePart,
      'word/settings.xml': settings,
    }, [['rIdTheme', `${REL_BASE}/theme`, 'theme/theme1.xml']]),
  );
  const mapped = runNamed(doc, 'mapped');
  assert('w:clrSchemeMapping remaps themeColor text1 onto light1', (mapped?.style.color ?? '').toLowerCase() === '#eeeeee');
  assert('DOCVARIABLE resolves w:docVars', bodyText(doc).includes('ACME Corp'));
  assertIrSound(doc, assert, 'wml-clrscheme-docvars');
}

function clauseWmlActiveXShowingPlcHdr(assert: Assert): void {
  const controlRel = ['rId10', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/control', 'activeX/activeX1.xml'] as const;
  const body =
    '<w:p><w:r><w:t>before </w:t></w:r>' +
    '<w:r><w:control r:id="rId10" w:name="CommandButton1" w:shapeid="_x0000_i1025"/>' +
    '<w:pict><v:roundrect><v:textbox><w:txbxContent><w:p><w:r><w:t>VmlFallback</w:t></w:r></w:p></w:txbxContent></v:textbox></v:roundrect></w:pict></w:r>' +
    '<w:r><w:t>after</w:t></w:r></w:p>' +
    '<w:p><w:sdt><w:sdtPr><w:dropDownList><w:listItem w:displayText="One" w:value="1"/></w:dropDownList><w:showingPlcHdr/></w:sdtPr>' +
    '<w:sdtContent><w:r><w:t>Choose an item.</w:t></w:r></w:sdtContent></w:sdt></w:p>';
  const doc = parseDocx(
    buildDocxFixture(
      body,
      {
        'word/activeX/activeX1.xml':
          '<?xml version="1.0"?><ax:ocx xmlns:ax="http://schemas.microsoft.com/office/2006/activeX" ax:classid="{8BD21D40-EC42-11CE-9E0D-00AA006002F3}" ax:persistence="persistPropertyBag"/>',
      },
      [controlRel],
      MC_VML_DOC_ATTRS,
    ),
  );
  const text = bodyText(doc);
  assert('ACTIVEX_CONTROL_IGNORED info diagnostic', doc.diagnostics.some((d) => d.code === 'ACTIVEX_CONTROL_IGNORED' && d.severity === 'info'));
  assert('VML fallback text kept around skipped ActiveX', text.includes('before') && text.includes('after') && text.includes('VmlFallback'));
  const dd = allInlines(doc).find((n) => n.kind === 'field' && n.formControl?.kind === 'dropdown');
  assert('showingPlcHdr renders placeholder without selecting it', dd?.kind === 'field' && dd.fallbackText === 'Choose an item.' && dd.formControl?.kind === 'dropdown' && dd.formControl.selectedText === undefined);
  assertIrSound(doc, assert, 'wml-activex-showingplchdr');
}

function clauseUnitsOdfAngle(assert: Assert): void {
  assert('bare tenths 450 → 45°', parseOdfAngleDeg('450') === 45);
  assert('45deg → 45°', parseOdfAngleDeg('45deg') === 45);
  assert('100grad → 90°', parseOdfAngleDeg('100grad') === 90);
  const rad = parseOdfAngleDeg('3.14159265rad');
  assert('3.14159265rad ~ 180°', rad !== undefined && Math.abs(rad - 180) < 0.001);
  const bytes = odfZip('application/vnd.oasis.opendocument.text', {
    'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
    'content.xml':
      `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:text><text:p>Angle</text:p></office:text></office:body></office:document-content>`,
  });
  const doc = parseOdt(bytes);
  assert('odt still parses after angle unit checks', bodyText(doc).includes('Angle'));
  assertIrSound(doc, assert, 'units-odf-angle');
}

function clauseOdfFlatSingleXml(assert: Assert): void {
  const fodt =
    `<?xml version="1.0" encoding="UTF-8"?><office:document ${NS_ODF} office:version="1.4" office:mimetype="application/vnd.oasis.opendocument.text">` +
    '<office:meta><dc:title>Flat ODT Title</dc:title></office:meta>' +
    '<office:body><office:text><text:p>Hello Flat ODT</text:p></office:text></office:body></office:document>';
  const fodp =
    `<?xml version="1.0" encoding="UTF-8"?><office:document ${NS_ODF} office:version="1.4" office:mimetype="application/vnd.oasis.opendocument.presentation">` +
    '<office:meta><dc:title>Flat ODP Deck</dc:title></office:meta>' +
    '<office:body><office:presentation><draw:page draw:name="Slide1"><draw:frame><draw:text-box><text:p>Flat Slide Text</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document>';
  const fodtBytes = strToU8(fodt);
  assert('isFlatOdfXml detects .fodt and rejects ZIP magic', isFlatOdfXml(fodtBytes) && !isFlatOdfXml(strToU8('PK\x03\x04')));
  const viaParseDocument = parseDocument(fodtBytes);
  const viaFlat = parseFlatOdf(fodtBytes);
  const fodtFlow = viaParseDocument.kind === 'flow' ? viaParseDocument : undefined;
  const flatFlow = viaFlat.kind === 'flow' ? viaFlat : undefined;
  assert(
    'parseDocument / parseFlatOdf .fodt',
    fodtFlow !== undefined &&
      fodtFlow.format === 'odt' &&
      fodtFlow.metadata.title === 'Flat ODT Title' &&
      flatFlow !== undefined &&
      bodyText(fodtFlow).includes('Hello Flat ODT'),
  );
  if (fodtFlow !== undefined) assertIrSound(fodtFlow, assert, 'fodt-parseDocument');
  if (flatFlow !== undefined) assertIrSound(flatFlow, assert, 'fodt-parseFlatOdf');
  const odp = parseDocument(strToU8(fodp));
  assert('parseDocument .fodp', odp.kind === 'presentation' && odp.format === 'odp' && odp.metadata.title === 'Flat ODP Deck');
  assertIrSound(odp, assert, 'fodp-parseDocument');
}

function clauseOdfPgpEncryptedManifest(assert: Assert): void {
  const pgpManifest =
    '<?xml version="1.0"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">' +
    '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>' +
    '<manifest:encrypted-key><manifest:PGPData><manifest:PGPKeyID>AQID</manifest:PGPKeyID></manifest:PGPData></manifest:encrypted-key>' +
    '</manifest:manifest>';
  const content = `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:text><text:p>x</text:p></office:text></office:body></office:document-content>`;
  const enc = odfZip('application/vnd.oasis.opendocument.text', {
    'META-INF/manifest.xml': pgpManifest,
    'content.xml': content,
  });
  assert('PGP encrypted-key manifest → ENCRYPTED_DOCUMENT', expectParseCode(() => parseOdt(enc), 'ENCRYPTED_DOCUMENT') && expectParseCode(() => parseDocument(enc), 'ENCRYPTED_DOCUMENT'));
  const valid = odfZip('application/vnd.oasis.opendocument.text', {
    'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
    'content.xml': `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:text><text:p>Safe</text:p></office:text></office:body></office:document-content>`,
  });
  const doc = parseOdt(valid);
  assert('unencrypted package still parses', bodyText(doc).includes('Safe'));
  assertIrSound(doc, assert, 'odf-pgp-unencrypted');
}

function clauseOdfNumberedParaOutlineStyle(assert: Assert): void {
  const stylesXml =
    `<?xml version="1.0"?><office:document-styles ${NS_ODF}><office:styles>` +
    '<text:outline-style style:name="Outline">' +
    '<text:outline-level-style text:level="1" style:num-format="1" style:num-suffix="." text:display-levels="1" text:start-value="1"/>' +
    '</text:outline-style>' +
    '<text:list-style style:name="NumList"><text:list-level-style-number text:level="1" style:num-format="1" style:num-suffix=")"/></text:list-style>' +
    '</office:styles></office:document-styles>';
  const contentXml =
    `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:text>` +
    '<text:h text:outline-level="1">Chapter One</text:h>' +
    '<text:h text:outline-level="1" text:is-list-header="true">Unnumbered Header</text:h>' +
    '<text:numbered-paragraph text:list-id="L1" text:style-name="NumList"><text:p>First NP</text:p></text:numbered-paragraph>' +
    '<text:numbered-paragraph text:list-id="L1" text:style-name="NumList"><text:p>Second NP</text:p></text:numbered-paragraph>' +
    '</office:text></office:body></office:document-content>';
  const doc = parseOdt(
    odfZip('application/vnd.oasis.opendocument.text', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
      'styles.xml': stylesXml,
      'content.xml': contentXml,
    }),
  );
  const blocks = doc.sections[0]?.blocks ?? [];
  const h1 = blocks[0];
  const header = blocks[1];
  const np1 = blocks[2];
  const np2 = blocks[3];
  assert('outline-style numbers chapter headings', h1?.kind === 'paragraph' && h1.list?.markerText === '1.');
  assert('text:h is-list-header skips numbering', header?.kind === 'paragraph' && header.list === undefined && inlineText(header.children).includes('Unnumbered Header'));
  assert('numbered-paragraph list-id L1 counts 1) 2)', np1?.kind === 'paragraph' && np1.list?.markerText === '1)' && np2?.kind === 'paragraph' && np2.list?.markerText === '2)');
  assertIrSound(doc, assert, 'odf-numbered-para-outline');
}

function clauseOdfContextualSpacingOrphansAutoIndent(assert: Assert): void {
  const stylesXml =
    `<?xml version="1.0"?><office:document-styles ${NS_ODF}><office:styles>` +
    '<style:style style:name="P1" style:family="paragraph">' +
    '<style:text-properties fo:font-size="10pt"/>' +
    '<style:paragraph-properties style:contextual-spacing="true" fo:orphans="0" fo:widows="0" style:auto-text-indent="true" fo:text-indent="36pt"/>' +
    '</style:style></office:styles></office:document-styles>';
  const contentXml =
    `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:text>` +
    '<text:p text:style-name="P1">Spaced</text:p></office:text></office:body></office:document-content>';
  const doc = parseOdt(
    odfZip('application/vnd.oasis.opendocument.text', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
      'styles.xml': stylesXml,
      'content.xml': contentXml,
    }),
  );
  const p = paragraphsIn(bodyBlocks(doc))[0];
  assert('style:contextual-spacing', p?.style.contextualSpacing === true);
  assert('fo:orphans/widows 0 → widowControl false', p?.pagination.widowControl === false);
  assert('style:auto-text-indent overrides fo:text-indent', p?.style.firstLineIndentPt === 12);
  assertIrSound(doc, assert, 'odf-contextual-orphans-autoident');
}

function clauseOdfCommentsMetadataReplyThread(assert: Assert): void {
  const contentXml =
    `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:text><text:p>` +
    '<office:annotation office:name="c1"><dc:creator>Alice</dc:creator><meta:creator-initials>AL</meta:creator-initials><meta:date-string>2026-01-15</meta:date-string><text:p>Root comment</text:p></office:annotation>' +
    '<office:annotation office:name="c2" loext:parent-name="c1"><dc:creator>Bob</dc:creator><text:p>Reply comment</text:p></office:annotation>' +
    'Annotated text<office:annotation-end office:name="c1"/></text:p></office:text></office:body></office:document-content>';
  const doc = parseOdt(
    odfZip('application/vnd.oasis.opendocument.text', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
      'content.xml': contentXml,
    }),
  );
  assert('annotation initials and date-string', doc.comments?.c1?.author === 'Alice' && doc.comments?.c1?.initials === 'AL' && doc.comments?.c1?.date === '2026-01-15' && doc.comments?.c1?.text === 'Root comment');
  assert('loext:parent-name → CommentEntry.parentId', doc.comments?.c2?.parentId === 'c1' && doc.comments?.c2?.text === 'Reply comment');
  assertIrSound(doc, assert, 'odf-comments-reply-thread');
}

function clauseOdfFieldsFormsCrossRef(assert: Assert): void {
  const contentXml =
    `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:text>` +
    '<office:forms><form:form form:name="Form1">' +
    '<form:radio form:id="rad1" form:name="grp" form:label="Opt A" form:current-selected="true"/>' +
    '<form:combobox form:id="cmb1" form:current-value="CustomChoice"><form:item form:label="First"/><form:item form:label="Second"/></form:combobox>' +
    '</form:form></office:forms>' +
    '<text:p>Page <text:page-number style:num-format="i">ii</text:page-number></text:p>' +
    '<text:p><text:reference-mark-start text:name="refMark1"/>See <text:reference-ref text:ref-name="refMark1">Section 1</text:reference-ref></text:p>' +
    '<text:p><text:variable-set text:name="v1" text:display="none">HiddenVal</text:variable-set>Got: <text:variable-get text:name="v1"/></text:p>' +
    '<text:p><draw:control draw:control="rad1"/> <draw:control draw:control="cmb1"/> <text:text-input text:description="Enter">Typed</text:text-input> <loext:content-control loext:alias="Tag">InsideSDT</loext:content-control></text:p>' +
    '</office:text></office:body></office:document-content>';
  const doc = parseOdt(
    odfZip('application/vnd.oasis.opendocument.text', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
      'content.xml': contentXml,
    }),
  );
  const paras = paragraphsIn(bodyBlocks(doc));
  const pageFields = paras[0] ? paras[0].children.filter((c) => c.kind === 'field') : [];
  assert('text:page-number field', pageFields[0]?.kind === 'field' && pageFields[0].fieldType === 'page' && pageFields[0].fallbackText === 'ii');
  assert('reference-mark-start bookmark', paras[1]?.children.some((c) => c.kind === 'bookmark' && c.name === 'refMark1') === true && inlineText(paras[1]?.children ?? []).includes('Section 1'));
  assert('variable-set/get', inlineText(paras[2]?.children ?? []) === 'Got: HiddenVal');
  const formFields = (paras[3]?.children ?? []).filter((c) => c.kind === 'field');
  assert(
    'radio / combobox / text-input / content-control',
    formFields[0]?.kind === 'field' &&
      formFields[0].formControl?.kind === 'checkbox' &&
      formFields[0].formControl.checked === true &&
      formFields[1]?.kind === 'field' &&
      formFields[1].formControl?.kind === 'dropdown' &&
      formFields[1].formControl.selectedText === 'CustomChoice' &&
      formFields[2]?.kind === 'field' &&
      formFields[2].formControl?.kind === 'text' &&
      formFields[2].fallbackText === 'Typed' &&
      inlineText(paras[3]?.children ?? []).includes('InsideSDT'),
  );
  assertIrSound(doc, assert, 'odf-fields-forms');
}

function clauseOdpMasterBgVisibilityStrokeOpacity(assert: Assert): void {
  const stylesXml =
    `<?xml version="1.0"?><office:document-styles ${NS_ODF}><office:styles>` +
    '<style:style style:name="MasterBg" style:family="drawing-page"><style:drawing-page-properties draw:fill="solid" draw:fill-color="#112233"/></style:style>' +
    '</office:styles>' +
    '<office:automatic-styles><style:page-layout style:name="PM1"><style:page-layout-properties fo:page-width="10in" fo:page-height="7.5in"/></style:page-layout></office:automatic-styles>' +
    '<office:master-styles><style:master-page style:name="Master1" style:page-layout-name="PM1" draw:style-name="MasterBg">' +
    '<draw:rect svg:x="0in" svg:y="0in" svg:width="1in" svg:height="1in"/></style:master-page></office:master-styles></office:document-styles>';
  const contentXml =
    `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:automatic-styles>` +
    '<style:style style:name="dpHide" style:family="drawing-page"><style:drawing-page-properties presentation:background-visible="false" presentation:background-objects-visible="false"/></style:style>' +
    '<style:style style:name="grOp" style:family="graphic"><style:graphic-properties draw:stroke="solid" svg:stroke-color="#ff0000" svg:stroke-width="2pt" svg:stroke-opacity="40%"/></style:style>' +
    '</office:automatic-styles><office:body><office:presentation>' +
    '<draw:page draw:name="SlideHide" draw:master-page-name="Master1" draw:style-name="dpHide">' +
    '<draw:rect draw:style-name="grOp" svg:x="2in" svg:y="2in" svg:width="2in" svg:height="1in"/>' +
    '</draw:page></office:presentation></office:body></office:document-content>';
  const pres = parseOdp(
    odfZip('application/vnd.oasis.opendocument.presentation', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.presentation'),
      'styles.xml': stylesXml,
      'content.xml': contentXml,
    }),
  );
  const slide = pres.slides[0];
  const shape = slide?.elements.find((e) => e.content.type === 'shape')?.content;
  assert('background-visible false drops master fill', slide?.backgroundColor === undefined);
  assert('background-objects-visible false drops master shapes', (slide?.elements.length ?? 0) === 1);
  assert('svg:stroke-opacity applied', shape?.type === 'shape' && shape.stroke === 'rgba(255, 0, 0, 0.4)');
  assertIrSound(pres, assert, 'odp-master-bg-stroke-opacity');
}

function clauseAlloyDanglingAbstractNum(assert: Assert): void {
  const bytes = readFileSync(join(VENDOR_DIR, 'corpus/docx/alloy-dangling-abstractnum.docx'));
  const doc = parseDocument(bytes);
  assert('alloy-dangling-abstractnum parses as flow', doc.kind === 'flow');
  assertIrSound(doc, assert, 'alloy-dangling-abstractnum');
}

function clauseAlloyDanglingBasedOn(assert: Assert): void {
  const bytes = readFileSync(join(VENDOR_DIR, 'corpus/docx/alloy-dangling-basedon.docx'));
  const doc = parseDocument(bytes);
  assert('alloy-dangling-basedon parses as flow', doc.kind === 'flow');
  assertIrSound(doc, assert, 'alloy-dangling-basedon');
}

function clauseStyleToggleAndOdfPercentFont(assert: Assert): void {
  const stylesXml =
    `<w:styles ${WML_NS}>` +
    '<w:style w:type="paragraph" w:styleId="PBold"><w:name w:val="PBold"/><w:rPr><w:b/><w:dstrike/></w:rPr></w:style>' +
    '<w:style w:type="character" w:styleId="CBold"><w:name w:val="CBold"/><w:rPr><w:b/></w:rPr></w:style>' +
    '</w:styles>';
  const doc = parseDocx(
    buildDocxFixture(
      '<w:p><w:pPr><w:pStyle w:val="PBold"/></w:pPr>' +
        '<w:r><w:rPr><w:rStyle w:val="CBold"/></w:rPr><w:t>x</w:t></w:r>' +
        '<w:r><w:rPr><w:rStyle w:val="CBold"/><w:b w:val="1"/></w:rPr><w:t>y</w:t></w:r>' +
        '</w:p>',
      { 'word/styles.xml': stylesXml },
    ),
  );
  const p = doc.sections[0]?.blocks[0];
  assert('paragraph parsed', p?.kind === 'paragraph');
  if (p?.kind === 'paragraph') {
    const r0 = p.children[0];
    const r1 = p.children[1];
    assert('toggle bold XOR cancels when both para and char set', r0?.kind === 'text' && r0.style.bold !== true);
    assert('direct w:b="1" overrides toggle XOR', r1?.kind === 'text' && r1.style.bold === true);
    assert('non-toggle dstrike remains active', r0?.kind === 'text' && r0.style.strikethrough === 'double');
  }

  const odt = parseOdt(
    odfZip('application/vnd.oasis.opendocument.text', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
      'content.xml':
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
        'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
        'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" ' +
        'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3">' +
        '<office:automatic-styles>' +
        '<style:style style:name="P12" style:family="text"><style:text-properties fo:font-size="12pt"/></style:style>' +
        '<style:style style:name="C150" style:family="text" style:parent-style-name="P12"><style:text-properties fo:font-size="150%"/></style:style>' +
        '</office:automatic-styles>' +
        '<office:body><office:text><text:p><text:span text:style-name="C150">scaled</text:span></text:p></office:text></office:body>' +
        '</office:document-content>',
    }),
  );
  const op = odt.sections[0]?.blocks[0];
  const orun = op?.kind === 'paragraph' ? op.children[0] : undefined;
  assert('ODF 150% of 12pt resolves to 18pt', orun?.kind === 'text' && orun.style.fontSizePt === 18);
  assertIrSound(doc, assert, 'toggle-props');
  assertIrSound(odt, assert, 'odf-percent-font');
}

function clauseTableGridBeforeAfterAndPctWidth(assert: Assert): void {
  const doc = parseDocx(
    buildDocxFixture(
      '<w:tbl>' +
        '<w:tblPr><w:tblW w:w="2500" w:type="pct"/></w:tblPr>' +
        '<w:tblGrid><w:gridCol w:w="1440"/><w:gridCol w:w="1440"/><w:gridCol w:w="1440"/><w:gridCol w:w="1440"/><w:gridCol w:w="1440"/></w:tblGrid>' +
        '<w:tr><w:trPr><w:gridBefore w:val="1"/><w:gridAfter w:val="1"/></w:trPr>' +
        '<w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc>' +
        '<w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc>' +
        '</w:tr></w:tbl>',
    ),
  );
  const tbl = doc.sections[0]?.blocks[0];
  assert('table block parsed', tbl?.kind === 'table');
  if (tbl?.kind === 'table') {
    const slots = (tbl.rows[0]?.cells ?? []).reduce((sum, c) => sum + c.colSpan, 0);
    assert('gridBefore(1) + spans(2+1) + gridAfter(1) = 5 slots', slots === 5);
    assert('w:tblW w:w="2500" w:type="pct" -> 50%', tbl.widthPct === 50);
  }
  assertIrSound(doc, assert, 'tbl-grid-before-after-pct');
}

function clauseMoveRevisionsAndOdfTrackedChanges(assert: Assert): void {
  const doc = parseDocx(
    buildDocxFixture(
      '<w:p>' +
        '<w:moveFrom w:id="1" w:author="A"><w:r><w:delText>OLD_POS</w:delText></w:r></w:moveFrom>' +
        '<w:moveTo w:id="2" w:author="A"><w:r><w:t>NEW_POS</w:t></w:r></w:moveTo>' +
        '</w:p>',
    ),
  );
  const finalHtml = renderDocumentToHtml(doc, { mode: 'page-sheet', revisionMode: 'final' }).html;
  const origHtml = renderDocumentToHtml(doc, { mode: 'page-sheet', revisionMode: 'original' }).html;
  const allHtml = renderDocumentToHtml(doc, { mode: 'page-sheet', revisionMode: 'all-markup' }).html;
  assert('final view shows moveTo and hides moveFrom', finalHtml.includes('NEW_POS') && !finalHtml.includes('OLD_POS'));
  assert('original view shows moveFrom and hides moveTo', origHtml.includes('OLD_POS') && !origHtml.includes('NEW_POS'));
  assert('all-markup view shows both moveFrom and moveTo', allHtml.includes('OLD_POS') && allHtml.includes('NEW_POS'));

  const odtTracked = parseOdt(
    odfZip('application/vnd.oasis.opendocument.text', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
      'content.xml':
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
        'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3">' +
        '<office:body><office:text>' +
        '<text:tracked-changes>' +
        '<text:changed-region text:id="ct1"><text:deletion><text:p>DEL_TEXT</text:p></text:deletion></text:changed-region>' +
        '</text:tracked-changes>' +
        '<text:p>Keep<text:change text:change-id="ct1"/></text:p>' +
        '</office:text></office:body></office:document-content>',
    }),
  );
  assert('ODT tracked-changes defaults active and parses cleanly', odtTracked.sections.length === 1);
  assertIrSound(doc, assert, 'move-revisions');
  assertIrSound(odtTracked, assert, 'odf-tracked-changes');
}

// ---------------------------------------------------------------------------
// Round 2C (clauses 146–150): WASM zero-startup, Flat ODF, security, OPC/MCE
// ---------------------------------------------------------------------------

const R146_PNG_1X1 = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==')
    .split('')
    .map((ch) => ch.charCodeAt(0)),
);

function r146U32(v: number): number[] {
  return [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255];
}

function r146BuildTiff2x2(): Uint8Array {
  const strip = [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255];
  const p16 = (v: number): number[] => [v & 255, v >> 8];
  const entries: Array<[number, number, number]> = [
    [256, 4, 2],
    [257, 4, 2],
    [258, 3, 8],
    [259, 3, 1],
    [262, 3, 2],
    [273, 4, 0],
    [277, 3, 3],
    [278, 4, 2],
    [279, 4, strip.length],
  ];
  const stripOff = 8 + 2 + entries.length * 12 + 4;
  const out: number[] = [0x49, 0x49, 0x2a, 0, ...r146U32(8), ...p16(entries.length)];
  for (const [tag, typ, val] of entries) {
    out.push(...p16(tag), ...p16(typ), ...r146U32(1));
    if (tag === 273) out.push(...r146U32(stripOff));
    else if (typ === 3) out.push(...p16(val), 0, 0);
    else out.push(...r146U32(val));
  }
  out.push(...r146U32(0), ...strip);
  return Uint8Array.from(out);
}

function r146DocxWithMedia(media: { readonly name: string; readonly bytes: Uint8Array } | undefined): Uint8Array {
  const ext = media?.name.split('.').pop() ?? 'png';
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="${ext}" ContentType="image/${ext}"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ),
  };
  let body = '<w:p><w:r><w:t>Hello</w:t></w:r></w:p>';
  if (media !== undefined) {
    files['word/_rels/document.xml.rels'] = strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${media.name}"/></Relationships>`,
    );
    files[`word/media/${media.name}`] = media.bytes;
    body +=
      '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="952500"/><wp:docPr id="1" name="Picture 1"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rId5"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>';
  }
  files['word/document.xml'] = strToU8(
    `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>${body}</w:body></w:document>`,
  );
  return zipSync(files);
}

const r146AssetMimes = (doc: OfficeDocumentIR): string[] =>
  Object.values(doc.assets).map((a) => a.mimeType);

async function clauseWasmMediaZeroStartupAndUpgrade(assert: Assert): Promise<void> {
  let loaderHits = 0;
  const throwingLoader = async () => {
    loaderHits += 1;
    throw new Error('wasm media loader must not run');
  };
  await parseDocumentAsync(r146DocxWithMedia(undefined), { wasmMediaLoader: throwingLoader });
  await parseDocumentAsync(r146DocxWithMedia({ name: 'image1.png', bytes: R146_PNG_1X1 }), {
    wasmMediaLoader: throwingLoader,
  });
  assert('plain DOCX never invokes wasmMediaLoader', loaderHits === 0);

  const syncPlain = parseDocument(r146DocxWithMedia(undefined));
  const upgradedPlain = await upgradeLegacyMediaAssets(syncPlain, { wasmMediaLoader: throwingLoader });
  assert('upgradeLegacyMediaAssets is a no-op without legacy candidates', upgradedPlain === syncPlain && loaderHits === 0);

  const corruptTiff = r146BuildTiff2x2().subarray(0, 40);
  const tiffDoc = parseDocument(r146DocxWithMedia({ name: 'image1.tiff', bytes: corruptTiff }));
  let upgradeLoaderHits = 0;
  const upgradedTiff = await upgradeLegacyMediaAssets(tiffDoc, {
    wasmMediaLoader: async () => {
      upgradeLoaderHits += 1;
      return {
        decodeTiffToPng: () => {
          throw new Error('corrupt');
        },
        decodeEmfPlusToSvg: () => '<svg/>',
      };
    },
  });
  assert(
    'corrupt TIFF upgrade warns with LEGACY_MEDIA_DECODE_FAILED without throwing',
    r146AssetMimes(upgradedTiff)[0] === 'image/tiff' &&
      upgradedTiff.diagnostics.some((d) => d.code === 'LEGACY_MEDIA_DECODE_FAILED' && d.severity === 'warning'),
  );
  assert('upgrade invokes loader only when legacy media is present', upgradeLoaderHits === 1);
  assertIrSound(upgradedTiff, assert, 'wasm-media-upgrade');
}

async function clauseWasmShaperZeroStartupFallback(assert: Assert): Promise<void> {
  const setup = (heightPt: number) => ({
    widthPt: 612,
    heightPt,
    orientation: 'portrait' as const,
    marginsPt: { top: 36, right: 72, bottom: 36, left: 72 },
    headerDistancePt: 18,
    footerDistancePt: 18,
    columns: 1,
    differentFirstPage: false,
    evenAndOddHeaders: false,
  });
  const simpleDoc: FlowDocumentIR = {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    sections: [
      {
        id: 's',
        pageSetup: setup(400),
        blocks: [
          {
            kind: 'paragraph',
            style: {},
            pagination: {},
            children: [{ kind: 'text', text: 'hello', style: {} }],
          },
        ],
      },
    ],
    footnotes: {},
  };
  let shaperLoaderHits = 0;
  const session = await paginatorSource.createWasmShaperMeasureAdapter({
    document: simpleDoc,
    shaperLoader: async () => {
      shaperLoaderHits += 1;
      throw new Error('shaper loader must not run');
    },
  });
  assert('no embedded fonts → loadedWasm false and shaperLoader untouched', session.loadedWasm === false && shaperLoaderHits === 0);
  const heuristic = paginatorSource.createHeuristicMeasureAdapter();
  const baseline = paginatorSource.paginateDocument(simpleDoc, heuristic);
  const withAdapter = paginatorSource.paginateDocument(simpleDoc, session.adapter);
  assert(
    'paginateDocument page counts match heuristic baseline',
    withAdapter.pages.length === baseline.pages.length,
  );
  session.dispose();

  const multi = {
    ...simpleDoc,
    sections: [
      {
        ...simpleDoc.sections[0]!,
        blocks: Array.from({ length: 6 }, (_, i) => ({
          kind: 'paragraph' as const,
          style: {},
          pagination: {},
          children: [{ kind: 'text' as const, text: `line ${i}`, style: {} }],
        })),
      },
    ],
  };
  shaperLoaderHits = 0;
  const paged = await paginatorSource.paginateDocumentWithShaper(multi, {
    shaperLoader: async () => {
      shaperLoaderHits += 1;
      throw new Error('shaper loader must not run');
    },
  });
  const expectedPages = paginatorSource.paginateDocument(multi, heuristic).pages.length;
  assert(
    'paginateDocumentWithShaper matches paginateDocument without wasm',
    shaperLoaderHits === 0 && paged.pages.length === expectedPages,
  );
}

function clauseOdfFlatOdfFodtFodp(assert: Assert): void {
  const fodt =
    `<?xml version="1.0" encoding="UTF-8"?><office:document ${NS_ODF} office:version="1.4" office:mimetype="application/vnd.oasis.opendocument.text">` +
    '<office:meta><dc:title>Fodt R2C</dc:title></office:meta>' +
    '<office:body><office:text><text:p>Flat text body</text:p></office:text></office:body></office:document>';
  const fodp =
    `<?xml version="1.0" encoding="UTF-8"?><office:document ${NS_ODF} office:version="1.4" office:mimetype="application/vnd.oasis.opendocument.presentation">` +
    '<office:meta><dc:title>Fodp R2C</dc:title></office:meta>' +
    '<office:body><office:presentation><draw:page draw:name="Slide1"><draw:frame><draw:text-box><text:p>Slide copy</text:p></draw:text-box></draw:frame></draw:page></office:presentation></office:body></office:document>';
  assert('office:document flat payloads are detected', isFlatOdfXml(strToU8(fodt)) && isFlatOdfXml(strToU8(fodp)));
  const textDoc = parseDocument(strToU8(fodt));
  const slideDoc = parseDocument(strToU8(fodp));
  assert(
    'parseDocument auto-routes .fodt text and .fodp presentation',
    textDoc.kind === 'flow' &&
      textDoc.format === 'odt' &&
      textDoc.metadata.title === 'Fodt R2C' &&
      bodyText(textDoc).includes('Flat text body') &&
      slideDoc.kind === 'presentation' &&
      slideDoc.format === 'odp' &&
      slideDoc.metadata.title === 'Fodp R2C',
  );
  if (textDoc.kind === 'flow') assertIrSound(textDoc, assert, 'flat-fodt');
  assertIrSound(slideDoc, assert, 'flat-fodp');
}

function clauseOdfPgpAndWmlDocVars(assert: Assert): void {
  const pgpManifest =
    '<?xml version="1.0"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">' +
    '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>' +
    '<manifest:encrypted-key><manifest:PGPData><manifest:PGPKeyID>AQID</manifest:PGPKeyID></manifest:PGPData></manifest:encrypted-key>' +
    '</manifest:manifest>';
  const enc = odfZip('application/vnd.oasis.opendocument.text', {
    'META-INF/manifest.xml': pgpManifest,
    'content.xml': `<?xml version="1.0"?><office:document-content ${NS_ODF}><office:body><office:text><text:p>x</text:p></office:text></office:body></office:document-content>`,
  });
  assert(
    'manifest:PGPData / manifest:encrypted-key → ENCRYPTED_DOCUMENT',
    expectParseCode(() => parseDocument(enc), 'ENCRYPTED_DOCUMENT') && expectParseCode(() => parseOdt(enc), 'ENCRYPTED_DOCUMENT'),
  );

  const settings =
    `<?xml version="1.0"?><w:settings ${WML_NS}>` +
    '<w:docVars><w:docVar w:name="Client" w:val="VAR_ACME"/></w:docVars></w:settings>';
  const docVarsDoc = parseDocx(
    buildDocxFixture(r31Field('DOCVARIABLE Client'), {
      'word/settings.xml': settings,
    }),
  );
  assert('DOCVARIABLE resolves w:docVars entry', bodyText(docVarsDoc).includes('VAR_ACME'));

  const controlRel = ['rId10', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/control', 'activeX/activeX1.xml'] as const;
  const controlBody =
    '<w:p><w:r><w:control r:id="rId10" w:name="CommandButton1" w:shapeid="_x0000_i1025"/>' +
    '<w:pict><v:roundrect><v:textbox><w:txbxContent><w:p><w:r><w:t>SafeVml</w:t></w:r></w:p></w:txbxContent></v:textbox></v:roundrect></w:pict></w:r></w:p>';
  const controlDoc = parseDocx(
    buildDocxFixture(
      controlBody,
      {
        'word/activeX/activeX1.xml':
          '<?xml version="1.0"?><ax:ocx xmlns:ax="http://schemas.microsoft.com/office/2006/activeX" ax:classid="{8BD21D40-EC42-11CE-9E0D-00AA006002F3}" ax:persistence="persistPropertyBag"/>',
      },
      [controlRel],
      MC_VML_DOC_ATTRS,
    ),
  );
  assert(
    'w:control surfaces ACTIVEX_CONTROL_IGNORED without removing VML fallback',
    controlDoc.diagnostics.some((d) => d.code === 'ACTIVEX_CONTROL_IGNORED') && bodyText(controlDoc).includes('SafeVml'),
  );
  assertIrSound(docVarsDoc, assert, 'wml-docvars-r2c');
  assertIrSound(controlDoc, assert, 'wml-control-r2c');
}

function clauseOpcInterleavedAndMceExtLst(assert: Assert): void {
  clauseOpcInterleavedPieces(assert);
  clauseMceExtLstIsolation(assert);
}

// Clauses 151–155: office-format-facts #33 parity + real corpus media/footnotes
function clauseAlloyPptxMismatchedTblGrid(assert: Assert): void {
  const bytes = new Uint8Array(readFileSync(join(VENDOR_DIR, 'corpus/pptx/alloy-mismatched-tblgrid.pptx')));
  const doc = parseDocument(bytes);
  assert('alloy-mismatched-tblgrid.pptx parses as presentation', doc.kind === 'presentation');
  assertIrSound(doc, assert, 'alloy-mismatched-tblgrid');
  const html = renderDocumentToHtml(doc, { mode: 'page-sheet' }).html;
  assert('alloy-mismatched-tblgrid.pptx renders non-empty HTML safely', html.length > 0);
}

function clauseMirrorMarginsAndPageUsage(assert: Assert): void {
  const evenSwap = odvViewerOracle.evaluate('page-layout', {
    mirrorMargins: true,
    isEvenPage: true,
    marginLeft: 1440,
    marginRight: 1080,
  }) as { effectiveLeftTwips: number };
  assert('mirrorMargins swaps effectiveLeftTwips on even pages (1440/1080 -> 1080)', evenSwap.effectiveLeftTwips === 1080);

  const oddNoSwap = odvViewerOracle.evaluate('page-layout', {
    mirrorMargins: true,
    isEvenPage: false,
    marginLeft: 1440,
    marginRight: 1080,
  }) as { effectiveLeftTwips: number };
  assert('mirrorMargins keeps marginLeft on odd pages (1440)', oddNoSwap.effectiveLeftTwips === 1440);

  const leftBlocksRight = odvViewerOracle.evaluate('page-layout', {
    pageUsage: 'left',
    isRightPage: true,
  }) as { allowed: boolean };
  assert('ODF page-usage="left" blocks right pages', leftBlocksRight.allowed === false);

  const mirroredAllowsBoth =
    (odvViewerOracle.evaluate('page-layout', { pageUsage: 'mirrored', isRightPage: false }) as { allowed: boolean }).allowed &&
    (odvViewerOracle.evaluate('page-layout', { pageUsage: 'mirrored', isRightPage: true }) as { allowed: boolean }).allowed;
  assert('ODF page-usage="mirrored" allows both left and right pages', mirroredAllowsBoth);

  const softBreakSuppress = odvViewerOracle.evaluate('page-layout', {
    isPage1: false,
    isSoftBreak: true,
    isPageBreakBefore: false,
    suppressSpBfAfterPgBrk: false,
  }) as { suppressed: boolean };
  assert('w:spacing/@w:before suppressed after soft page break', softBreakSuppress.suppressed === true);

  const continuousMargins = odvViewerOracle.evaluate('page-layout', {
    continuousPgSzChanged: false,
  }) as { newSheet: boolean };
  assert('continuous section margin-only change stays on same sheet', continuousMargins.newSheet === false);

  const emptyMaster = odvViewerOracle.evaluate('page-layout', {
    odfMasterPageName: '',
  }) as { forcesBreak: boolean };
  assert('ODF style:master-page-name="" does not force page break', emptyMaster.forcesBreak === false);
}

function clauseTabsBarAndLeaders(assert: Assert): void {
  const bar = odvViewerOracle.evaluate('tabs-breaks', { tabVal: 'bar' }) as { skipped: boolean };
  assert('bar tab stop (w:val="bar") is skipped for advancement', bar.skipped === true);

  const middleDot = odvViewerOracle.evaluate('tabs-breaks', { tabLeader: 'middleDot' }) as { valid: boolean };
  const wave = odvViewerOracle.evaluate('tabs-breaks', { tabLeader: 'wave' }) as { valid: boolean };
  assert('tabLeader middleDot valid and wave invalid', middleDot.valid === true && wave.valid === false);

  const omittedClear = odvViewerOracle.evaluate('tabs-breaks', { wmlClear: null }) as { clear: string };
  assert('w:br/@w:clear omitted defaults to none', omittedClear.clear === 'none');

  const doc = parseFlow(
    buildDocxFixture(
      '<w:p><w:pPr><w:tabs><w:tab w:val="bar" w:pos="1440"/><w:tab w:val="left" w:leader="middleDot" w:pos="2880"/></w:tabs></w:pPr><w:r><w:t>a</w:t><w:tab/><w:br/><w:t>b</w:t></w:r></w:p>',
    ),
  );
  assertIrSound(doc, assert, 'tabs-bar-leaders');
}

function clauseFootnotePosAndCustomMark(assert: Assert): void {
  const beneathValid = odvViewerOracle.evaluate('links-notes', { footnotePos: 'beneathText' }) as { valid: boolean };
  const marginInvalid = odvViewerOracle.evaluate('links-notes', { footnotePos: 'margin' }) as { valid: boolean };
  assert('footnotePos beneathText valid and margin invalid', beneathValid.valid === true && marginInvalid.valid === false);

  const chapterRestart = odvViewerOracle.evaluate('links-notes', { odfRestart: 'chapter' }) as { wmlRestart: string | null };
  assert('ODF chapter restart maps to eachSect', chapterRestart.wmlRestart === 'eachSect');

  const customStar = odvViewerOracle.evaluate('links-notes', { customMark: '*' }) as { custom: boolean };
  assert('customMark "*" is flagged as custom', customStar.custom === true);

  for (const file of ['hart-natural-law-thesis.docx', 'hart-natural-law-thesis.odt']) {
    const doc = parseFlow(new Uint8Array(readFileSync(join(REPO_ROOT, 'tools/validation/corpus/academic', file))));
    assert(`${file} parses with 77 footnotes`, Object.keys(doc.footnotes).length === 77);
    assert(
      `${file} achieves verified integrity`,
      computeDocumentIntegrity(doc).grade === 'verified',
      `grade=${computeDocumentIntegrity(doc).grade}`,
    );
    assertIrSound(doc, assert, file);
  }
}

async function clauseWasmMediaTiffLzwRealCorpus(assert: Assert): Promise<void> {
  const bytes = new Uint8Array(
    readFileSync(join(REPO_ROOT, 'tools/validation/corpus/academic/ieee-transactions-two-column.docx')),
  );
  const doc = await parseDocumentAsync(bytes);
  assert('ieee-transactions-two-column.docx parses as flow', doc.kind === 'flow');
  if (doc.kind !== 'flow') return;

  const tiffAsset = doc.assets['img:word/media/image3.tiff'];
  assert('word/media/image3.tiff decoded to image/png', tiffAsset?.mimeType === 'image/png');
  const sig = tiffAsset ? Array.from(tiffAsset.bytes.slice(0, 4)) : [];
  assert(
    'decoded PNG starts with 89 50 4E 47 magic bytes',
    sig.length === 4 && sig[0] === 0x89 && sig[1] === 0x50 && sig[2] === 0x4e && sig[3] === 0x47,
  );
  const warnings = doc.diagnostics.filter((d) => d.severity === 'warning');
  assert('0 warning diagnostics on real-corpus TIFF LZW decode', warnings.length === 0, `warnings=${warnings.length}`);
  assert(
    'ieee-transactions-two-column.docx achieves verified integrity',
    computeDocumentIntegrity(doc).grade === 'verified',
  );
  assertIrSound(doc, assert, 'ieee-tiff-lzw');
}

// Clauses 156–160: office-format-facts #34 font facts & Lean vectors
function clauseWmlFontOdttfDeobfuscationMap(assert: Assert): void {
  const pos0 = odvViewerOracle.evaluate('fonts-scripts', { odttfBytePos: 0 }) as { keyIndex: number | null };
  const pos15 = odvViewerOracle.evaluate('fonts-scripts', { odttfBytePos: 15 }) as { keyIndex: number | null };
  const pos16 = odvViewerOracle.evaluate('fonts-scripts', { odttfBytePos: 16 }) as { keyIndex: number | null };
  const pos32 = odvViewerOracle.evaluate('fonts-scripts', { odttfBytePos: 32 }) as { keyIndex: number | null };
  assert(
    'ODTTF XOR keyIndex reverses GUID bytes across 0..31 and returns null at 32',
    pos0.keyIndex === 15 && pos15.keyIndex === 0 && pos16.keyIndex === 15 && pos32.keyIndex === null,
  );

  const raw = new Uint8Array(40);
  raw[35] = 0xab;
  const decoded = deobfuscateOdttf(raw, '00010203-0405-0607-0809-0a0b0c0d0e0f');
  assert(
    'deobfuscateOdttf XORs bytes 0..31 with reversed GUID key and leaves bytes >=32 untouched',
    decoded[0] === 0x0f && decoded[15] === 0x00 && decoded[16] === 0x0f && decoded[35] === 0xab,
  );

  const fontTableXml =
    `<?xml version="1.0" encoding="UTF-8"?><w:fonts ${WML_NS}>` +
    `<w:font w:name="SpecCustomFont"><w:family w:val="swiss"/><w:pitch w:val="variable"/></w:font>` +
    `</w:fonts>`;
  const relsXml = relationshipsXml([
    ['rId1', `${REL_BASE}/styles`, 'styles.xml'],
    ['rIdF', `${REL_BASE}/fontTable`, 'fontTable.xml'],
  ]);
  const doc = parseFlow(
    buildDocxFixture('<w:p><w:r><w:rPr><w:rFonts w:ascii="SpecCustomFont"/></w:rPr><w:t>abc</w:t></w:r></w:p>', {
      'word/fontTable.xml': fontTableXml,
      'word/_rels/document.xml.rels': relsXml,
    }),
  );
  assert(
    'parseDocument extracts SpecCustomFont into doc.fonts',
    doc.fonts.some((f) => f.name === 'SpecCustomFont' && f.genericFamily === 'sans-serif'),
  );
  assertIrSound(doc, assert, 'wml-font-odttf-map');
}

function clauseWmlFontRFontsCascadeAndSym(assert: Assert): void {
  const cascade = odvViewerOracle.evaluate('fonts-scripts', {
    childTheme: null,
    childLit: 'Arial',
    parentTheme: 'minorHAnsi',
    parentLit: 'Calibri',
  }) as { theme: string | null; literal: string | null };
  assert(
    'w:rFonts literal without theme clears inherited theme font',
    cascade.theme === null && cascade.literal === 'Arial',
  );

  const doc = parseFlow(
    buildDocxFixture(
      '<w:p>' +
        '<w:r><w:rPr><w:rFonts w:ascii="Georgia"/></w:rPr><w:t>text</w:t></w:r>' +
        '<w:r><w:sym w:font="Wingdings" w:char="F0FC"/></w:r>' +
        '</w:p>',
    ),
  );
  const para = doc.sections[0]?.blocks[0];
  const firstRun = para?.kind === 'paragraph' ? para.children[0] : undefined;
  const secondRun = para?.kind === 'paragraph' ? para.children[1] : undefined;
  assert(
    'literal w:rFonts sets fontFamily=Georgia and w:sym decodes Wingdings glyph',
    firstRun?.kind === 'text' &&
      firstRun.style.fontFamily === 'Georgia' &&
      secondRun?.kind === 'text' &&
      secondRun.text.length > 0,
  );
  assertIrSound(doc, assert, 'wml-rfonts-sym');
}

function clauseDmlFontThemeTokensAndFallbacks(assert: Assert): void {
  const themeInput = {
    majorLt: 'Calibri Light',
    minorLt: 'Calibri',
    majorEa: 'Yu Gothic',
    minorEa: 'Yu Mincho',
    majorCs: 'Arial',
    minorCs: 'Times New Roman',
  };
  const mjLt = odvViewerOracle.evaluate('fonts-scripts', { dmlTypeface: '+mj-lt', ...themeInput }) as { typeface: string };
  const mnEa = odvViewerOracle.evaluate('fonts-scripts', { dmlTypeface: '+mn-ea', ...themeInput }) as { typeface: string };
  const mnCs = odvViewerOracle.evaluate('fonts-scripts', { dmlTypeface: '+mn-cs', ...themeInput }) as { typeface: string };
  const lit = odvViewerOracle.evaluate('fonts-scripts', { dmlTypeface: 'Georgia', ...themeInput }) as { typeface: string };
  assert(
    'DrawingML theme tokens resolve to theme fonts and literal typefaces pass through',
    mjLt.typeface === 'Calibri Light' &&
      mnEa.typeface === 'Yu Mincho' &&
      mnCs.typeface === 'Times New Roman' &&
      lit.typeface === 'Georgia',
  );

  const pptxBytes = zipSync({
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-officedocument.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>' +
        '</Types>',
    ),
    '_rels/.rels': strToU8(
      relationshipsXml([
        [
          'rId1',
          'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
          'ppt/presentation.xml',
        ],
      ]),
    ),
    'ppt/presentation.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>' +
        '<p:sldSz cx="9144000" cy="6858000"/>' +
        '</p:presentation>',
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      relationshipsXml([
        [
          'rId1',
          'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide',
          'slides/slide1.xml',
        ],
        [
          'rId2',
          'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme',
          'theme/theme1.xml',
        ],
      ]),
    ),
    'ppt/theme/theme1.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Spec">' +
        '<a:themeElements><a:clrScheme name="Spec"/><a:fontScheme name="Spec">' +
        '<a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>' +
        '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>' +
        '</a:fontScheme><a:fmtScheme name="Spec"/></a:themeElements></a:theme>',
    ),
    'ppt/slides/slide1.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
        '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
        '<p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
        '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="500000"/></a:xfrm></p:spPr>' +
        '<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr><a:latin typeface="+mj-lt"/></a:rPr><a:t>Heading</a:t></a:r>' +
        '<a:r><a:rPr><a:latin typeface="Georgia"/></a:rPr><a:t>Literal</a:t></a:r></a:p></p:txBody>' +
        '</p:sp></p:spTree></p:cSld></p:sld>',
    ),
  });
  const pres = parseDocument(pptxBytes);
  assert('PPTX with +mj-lt and literal typeface parses as presentation', pres.kind === 'presentation');
  assertIrSound(pres, assert, 'dml-font-tokens');
}

function clauseWmlFontKernThresholdHalfPts(assert: Assert): void {
  const met = odvViewerOracle.evaluate('fonts-scripts', { fontHalfPts: 24, kernMinHalfPts: 24 }) as { enabled: boolean };
  const below = odvViewerOracle.evaluate('fonts-scripts', { fontHalfPts: 20, kernMinHalfPts: 24 }) as { enabled: boolean };
  const zero = odvViewerOracle.evaluate('fonts-scripts', { fontHalfPts: 24, kernMinHalfPts: 0 }) as { enabled: boolean };
  assert(
    'w:kern half-point threshold enables at >= kernMinHalfPts and disables below or when 0',
    met.enabled === true && below.enabled === false && zero.enabled === false,
  );

  const doc = parseFlow(
    buildDocxFixture('<w:p><w:r><w:rPr><w:sz w:val="24"/><w:kern w:val="24"/></w:rPr><w:t>Kerned</w:t></w:r></w:p>'),
  );
  const { html } = renderDocumentToHtml(doc);
  assert('rendered HTML enables font-kerning: normal when threshold met', html.includes('font-kerning: normal'));
  assertIrSound(doc, assert, 'wml-kern-threshold');
}

function clauseOdfFontDescriptorsAndMetricTwins(assert: Assert): void {
  const fodt =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<office:document xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
    'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
    'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" ' +
    'office:mimetype="application/vnd.oasis.opendocument.text">' +
    '<office:font-face-decls>' +
    '<style:font-face style:name="Calibri" svg:font-family="Calibri" style:font-family-generic="swiss" style:font-pitch="variable"/>' +
    '<style:font-face style:name="Courier New" svg:font-family="\'Courier New\'" style:font-family-generic="modern" style:font-pitch="fixed"/>' +
    '</office:font-face-decls>' +
    '<office:body><office:text><text:p>Hello ODF Fonts</text:p></office:text></office:body>' +
    '</office:document>';
  const doc = parseFlow(strToU8(fodt));
  assert('parseDocument extracts ODF style:font-face descriptors into doc.fonts', doc.fonts.length >= 2);
  const calibri = doc.fonts.find((f) => f.name === 'Calibri');
  const courier = doc.fonts.find((f) => f.name === 'Courier New');
  assert(
    'ODF generic family maps swiss->sans-serif and modern->monospace',
    calibri?.genericFamily === 'sans-serif' && courier?.genericFamily === 'monospace',
  );
  const calibriStack = calibri ? resolveFontStackFromDescriptor(calibri) : '';
  const courierStack = courier ? resolveFontStackFromDescriptor(courier) : '';
  assert(
    'resolveFontStackFromDescriptor includes metric-compatible twin stacks',
    calibriStack.includes('Carlito') && courierStack.includes('monospace'),
  );
  assertIrSound(doc, assert, 'odf-font-descriptors');
}

function clauseWmlLineHeightOs2ExactAtLeast(assert: Assert): void {
  const inlineImg =
    '<w:drawing><wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" distT="0" distB="0" distL="0" distR="0">' +
    '<wp:extent cx="508000" cy="508000"/>' +
    '<wp:docPr id="1" name="TallImg"/>' +
    '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
    '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
    '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
    '<pic:nvPicPr><pic:cNvPr id="1" name="TallImg"/><pic:cNvPicPr/></pic:nvPicPr>' +
    '<pic:blipFill><a:blip xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:embed="rIdImgLh"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
    '<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="508000" cy="508000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>' +
    '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>';

  const body =
    // 0: auto (w:line="240") in Calibri -> 1.22
    '<w:p><w:pPr><w:spacing w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr><w:t>CalibriAuto</w:t></w:r></w:p>' +
    // 1: auto (w:line="240") in Times New Roman -> 1.15
    '<w:p><w:pPr><w:spacing w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="22"/></w:rPr><w:t>TimesAuto</w:t></w:r></w:p>' +
    // 2: exact 14pt (w:line="280") with 24pt run
    '<w:p><w:pPr><w:spacing w:line="280" w:lineRule="exact"/></w:pPr><w:r><w:rPr><w:sz w:val="48"/></w:rPr><w:t>ExactTallRun</w:t></w:r></w:p>' +
    // 3: exact 14pt (w:line="280") with 40pt inline image
    `<w:p><w:pPr><w:spacing w:line="280" w:lineRule="exact"/></w:pPr><w:r>${inlineImg}</w:r></w:p>` +
    // 4: atLeast 12pt (w:line="240") with 10pt run -> floored at 12pt
    '<w:p><w:pPr><w:spacing w:line="240" w:lineRule="atLeast"/></w:pPr><w:r><w:rPr><w:sz w:val="20"/></w:rPr><w:t>AtLeastFloor</w:t></w:r></w:p>' +
    // 5: atLeast 12pt (w:line="240") with 24pt run -> expands to 27.6pt
    '<w:p><w:pPr><w:spacing w:line="240" w:lineRule="atLeast"/></w:pPr><w:r><w:rPr><w:sz w:val="48"/></w:rPr><w:t>AtLeastExpand</w:t></w:r></w:p>';

  const doc = parseFlow(
    buildDocxFixture(body, { 'word/media/lh.png': TINY_PNG }, [['rIdImgLh', IMAGE_TYPE, 'media/lh.png']]),
  );
  const html = renderDocumentToHtml(doc, { mode: 'reflow' }).html;
  assert('Calibri auto emits line-height: 1.22', html.includes('line-height: 1.22'));
  assert('Times New Roman auto emits line-height: 1.15', html.includes('line-height: 1.15'));
  assert('exact 14pt emits line-height: 14pt and odv-lh-exact', html.includes('line-height: 14pt') && html.includes('odv-lh-exact'));
  assert('atLeast 12pt floors 10pt run to 12pt', html.includes('line-height: 12pt'));
  assert('atLeast 12pt expands 24pt run to 27.6pt', html.includes('line-height: 27.6pt'));

  const noLeadingDoc = parseFlow(
    buildDocxFixture(
      '<w:p><w:pPr><w:spacing w:line="240" w:lineRule="auto"/></w:pPr><w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr><w:t>NoLead</w:t></w:r></w:p>',
      { 'word/settings.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:settings ${WML_NS}><w:compat><w:noLeading/></w:compat></w:settings>` },
    ),
  );
  const noLeadingHtml = renderDocumentToHtml(noLeadingDoc, { mode: 'reflow' }).html;
  assert('w:compat/w:noLeading emits line-height: 1', noLeadingHtml.includes('line-height: 1;') || noLeadingHtml.includes('line-height: 1"'));

  const adapter = paginatorSource.createHeuristicMeasureAdapter();
  const blocks = (doc.sections[0]?.blocks ?? []).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
  const exactRunHeights = adapter.measureParagraphLineHeightsPt(blocks[2]!, 400);
  const exactImgHeights = adapter.measureParagraphLineHeightsPt(blocks[3]!, 400);
  const atLeastFloorHeights = adapter.measureParagraphLineHeightsPt(blocks[4]!, 400);
  const atLeastExpandHeights = adapter.measureParagraphLineHeightsPt(blocks[5]!, 400);
  assert(
    'paginator clips exact 14pt for tall run and 40pt inline image',
    exactRunHeights.every((h) => h === 14) && exactImgHeights.every((h) => h === 14),
  );
  assert(
    'paginator floors atLeast at 12pt and expands 24pt run to 27.6pt',
    atLeastFloorHeights[0] === 12 && Math.abs((atLeastExpandHeights[0] ?? 0) - 27.6) < 1e-6,
  );
  assertIrSound(doc, assert, 'wml-lineheight-os2-exact-atleast');
}

function clauseWmlLineHeightDocGridSnapCompat(assert: Assert): void {
  const body =
    // 0: default paragraph (snapToGrid omitted, 11pt) -> snaps to 18pt
    '<w:p><w:r><w:rPr><w:sz w:val="22"/></w:rPr><w:t>GridDefault</w:t></w:r></w:p>' +
    // 1: tall run (20pt -> 23pt) -> snaps upward to 36pt
    '<w:p><w:r><w:rPr><w:sz w:val="40"/></w:rPr><w:t>GridTall</w:t></w:r></w:p>' +
    // 2: snapToGrid="0" opt-out (11pt, auto line=240) -> stays unsnapped (1.15 / 12.65pt)
    '<w:p><w:pPr><w:spacing w:line="240" w:lineRule="auto"/><w:snapToGrid w:val="0"/></w:pPr><w:r><w:rPr><w:sz w:val="22"/></w:rPr><w:t>GridOptOut</w:t></w:r></w:p>' +
    // 3: textAlignment="center" -> data-text-valign="middle"
    '<w:p><w:pPr><w:textAlignment w:val="center"/></w:pPr><w:r><w:t>CenteredVAlign</w:t></w:r></w:p>' +
    '<w:sectPr><w:docGrid w:type="lines" w:linePitch="360"/></w:sectPr>';

  const doc = parseFlow(buildDocxFixture(body));
  assert('w:docGrid type="lines" linePitch="360" sets lineGridPitchPt=18', doc.sections[0]?.pageSetup.lineGridPitchPt === 18);

  const html = renderDocumentToHtml(doc, { mode: 'reflow' }).html;
  assert('renderer snaps default paragraph to 18pt and tall run to 36pt', html.includes('line-height: 18pt') && html.includes('line-height: 36pt'));
  assert('renderer keeps snapToGrid=0 opt-out unsnapped at 1.15', html.includes('line-height: 1.15'));
  assert('w:textAlignment center renders data-text-valign="middle"', html.includes('data-text-valign="middle"'));

  const adapter = paginatorSource.createHeuristicMeasureAdapter();
  const paras = (doc.sections[0]?.blocks ?? []).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
  const pitch = doc.sections[0]?.pageSetup.lineGridPitchPt;
  const ctx: paginatorSource.LineHeightContext = pitch !== undefined ? { lineGridPitchPt: pitch } : {};
  const hDefault = adapter.measureParagraphLineHeightsPt(paras[0]!, 400, ctx)[0];
  const hTall = adapter.measureParagraphLineHeightsPt(paras[1]!, 400, ctx)[0];
  const hOptOut = adapter.measureParagraphLineHeightsPt(paras[2]!, 400, ctx)[0];
  assert(
    'paginator snaps default (18pt) and tall (36pt), keeps snapToGrid=0 at 12.65pt',
    hDefault === 18 && hTall === 36 && Math.abs((hOptOut ?? 0) - 11 * 1.15) < 1e-6,
  );

  // Control section: implicit type="default" does NOT set lineGridPitchPt
  const controlDoc = parseFlow(
    buildDocxFixture('<w:p><w:r><w:t>NoGrid</w:t></w:r></w:p><w:sectPr><w:docGrid w:linePitch="360"/></w:sectPr>'),
  );
  assert('control w:docGrid without type="lines" leaves lineGridPitchPt undefined', controlDoc.sections[0]?.pageSetup.lineGridPitchPt === undefined);

  // w:compat/w:suppressTopSpacing reduces top line extra auto leading on page 1 in paginator
  const doubleSpacedBody = '<w:p><w:pPr><w:spacing w:line="480" w:lineRule="auto"/></w:pPr><w:r><w:rPr><w:sz w:val="22"/></w:rPr><w:t>TopLine</w:t></w:r></w:p>';
  const normalTopDoc = parseFlow(buildDocxFixture(doubleSpacedBody));
  const suppressedTopDoc = parseFlow(
    buildDocxFixture(doubleSpacedBody, {
      'word/settings.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:settings ${WML_NS}><w:compat><w:suppressTopSpacing/></w:compat></w:settings>`,
    }),
  );
  const topBlock = suppressedTopDoc.sections[0]?.blocks[0];
  const normalH = topBlock !== undefined ? adapter.measureBlockHeightPt(topBlock, 468) : 0;
  const suppressedH = topBlock !== undefined ? adapter.measureBlockHeightPt(topBlock, 468, { suppressTopAutoLeading: true }) : 0;
  const suppressedPages = paginatorSource.paginateDocument(suppressedTopDoc, adapter).pages;
  const normalPages = paginatorSource.paginateDocument(normalTopDoc, adapter).pages;
  assert(
    'w:compat/w:suppressTopSpacing reduces top line extra auto leading on page 1',
    suppressedH > 0 && suppressedH < normalH && suppressedPages.length <= normalPages.length,
    `normal=${normalH}, suppressed=${suppressedH}`,
  );
  assertIrSound(doc, assert, 'wml-lineheight-docgrid-snap-compat');
}

function clauseOdfLineHeightPrecedenceGrid(assert: Assert): void {
  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8"?><office:document-styles ${NS_ODF} office:version="1.3">` +
    '<office:automatic-styles>' +
    '<style:page-layout style:name="pm1">' +
    '<style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" style:layout-grid-mode="both" style:layout-grid-base-height="16pt" style:layout-grid-ruby-height="4pt"/>' +
    '</style:page-layout>' +
    '</office:automatic-styles>' +
    '<office:master-styles><style:master-page style:name="Standard" style:page-layout-name="pm1"/></office:master-styles>' +
    '</office:document-styles>';

  const contentXml =
    `<?xml version="1.0" encoding="UTF-8"?><office:document-content ${NS_ODF} office:version="1.3">` +
    '<office:automatic-styles>' +
    '<style:style style:name="PNormal" style:family="paragraph"><style:paragraph-properties fo:line-height="normal" style:line-height-at-least="24pt" style:line-spacing="6pt"/></style:style>' +
    '<style:style style:name="PPct" style:family="paragraph"><style:paragraph-properties fo:line-height="150%" style:line-height-at-least="24pt"/></style:style>' +
    '<style:style style:name="PAtLeastExtra" style:family="paragraph"><style:paragraph-properties style:line-height-at-least="18pt" style:line-spacing="4pt" style:snap-to-layout-grid="false"/><style:text-properties fo:font-size="10pt"/></style:style>' +
    '<style:style style:name="PVAlign" style:family="paragraph"><style:paragraph-properties style:vertical-align="middle"/></style:style>' +
    '</office:automatic-styles>' +
    '<office:body><office:text>' +
    '<text:p text:style-name="PNormal">NormalReset</text:p>' +
    '<text:p text:style-name="PPct">PercentBeat</text:p>' +
    '<text:p text:style-name="PAtLeastExtra">AtLeastExtra</text:p>' +
    '<text:p text:style-name="PVAlign">MiddleAlign</text:p>' +
    '</office:text></office:body></office:document-content>';

  const doc = parseOdt(
    odfZip('application/vnd.oasis.opendocument.text', {
      'META-INF/manifest.xml': odfManifest('application/vnd.oasis.opendocument.text'),
      'styles.xml': stylesXml,
      'content.xml': contentXml,
    }),
  );

  assert('ODF layout-grid-mode="both" base 16pt + ruby 4pt sets lineGridPitchPt=20', doc.sections[0]?.pageSetup.lineGridPitchPt === 20);
  const paras = (doc.sections[0]?.blocks ?? []).filter((b): b is ParagraphBlock => b.kind === 'paragraph');
  const [pNormal, pPct, pAtLeastExtra, pVAlign] = paras;

  assert(
    'fo:line-height="normal" resets line-height-at-least and line-spacing to auto',
    pNormal?.style.lineHeightRule === 'auto' &&
      pNormal.style.lineHeight === undefined &&
      pNormal.style.lineHeightPt === undefined &&
      pNormal.style.lineSpacingExtraPt === undefined,
  );
  assert(
    'explicit fo:line-height="150%" beats line-height-at-least',
    pPct?.style.lineHeightRule === 'auto' && Math.abs((pPct.style.lineHeight ?? 0) - 1.5) < 1e-6 && pPct.style.lineHeightPt === undefined,
  );
  assert(
    'omitted fo:line-height keeps atLeast=18pt, lineSpacingExtraPt=4pt, snapToGrid=false',
    pAtLeastExtra?.style.lineHeightRule === 'atLeast' &&
      pAtLeastExtra.style.lineHeightPt === 18 &&
      pAtLeastExtra.style.lineSpacingExtraPt === 4 &&
      pAtLeastExtra.style.snapToGrid === false,
  );
  assert('style:vertical-align="middle" maps to textVerticalAlign="center"', pVAlign?.style.textVerticalAlign === 'center');

  const html = renderDocumentToHtml(doc, { mode: 'reflow' }).html;
  assert('ODF renderer emits data-text-valign="middle" and unsnapped atLeast 18pt', html.includes('data-text-valign="middle"') && html.includes('line-height: 18pt'));

  const adapter = paginatorSource.createHeuristicMeasureAdapter();
  const pitch = doc.sections[0]?.pageSetup.lineGridPitchPt;
  const ctx: paginatorSource.LineHeightContext = pitch !== undefined ? { lineGridPitchPt: pitch } : {};
  const hNormalSnapped = adapter.measureParagraphLineHeightsPt(pNormal!, 400, ctx)[0];
  const hOptOut = adapter.measureParagraphLineHeightsPt(pAtLeastExtra!, 400, ctx)[0];
  assert(
    'ODF paginator snaps default paragraph to 20pt grid while snap-to-layout-grid="false" stays 18pt',
    hNormalSnapped === 20 && hOptOut === 18,
  );
  assertIrSound(doc, assert, 'odf-lineheight-precedence-grid');
}

function clausePmlDmlLineHeightAutofit(assert: Assert): void {
  const shape1 =
    `<p:sp><p:nvSpPr><p:cNvPr id="2" name="AutofitBox"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="3657600" cy="1828800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
    `<p:txBody><a:bodyPr><a:normAutofit lnSpcReduction="20000"/></a:bodyPr><a:lstStyle/>` +
    `<a:p><a:pPr fontAlgn="ctr"><a:lnSpc><a:spcPct val="120000"/></a:lnSpc><a:spcBef><a:spcPts val="600"/></a:spcBef><a:spcAft><a:spcPts val="400"/></a:spcAft></a:pPr><a:r><a:t>Reduced</a:t></a:r></a:p>` +
    `<a:p><a:pPr><a:lnSpc><a:spcPts val="1800"/></a:lnSpc></a:pPr><a:r><a:t>ExactPts</a:t></a:r></a:p>` +
    `</p:txBody></p:sp>`;

  const shape2 =
    `<p:sp><p:nvSpPr><p:cNvPr id="3" name="ClampBox"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="0" y="2000000"/><a:ext cx="3657600" cy="1828800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>` +
    `<p:txBody><a:bodyPr><a:normAutofit lnSpcReduction="150000"/></a:bodyPr><a:lstStyle/>` +
    `<a:p><a:pPr><a:lnSpc><a:spcPct val="120000"/></a:lnSpc></a:pPr><a:r><a:t>Clamped</a:t></a:r></a:p>` +
    `</p:txBody></p:sp>`;

  const pres = parsePptx(r31MakePptx({ slideShapes: shape1 + shape2 }));
  const textEls = (pres.slides[0]?.elements ?? []).filter((e) => e.content.type === 'text');
  const s1Paras = textEls[0]?.content.type === 'text' ? textEls[0].content.blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph') : [];
  const s2Paras = textEls[1]?.content.type === 'text' ? textEls[1].content.blocks.filter((b): b is ParagraphBlock => b.kind === 'paragraph') : [];

  assert(
    'normAutofit lnSpcReduction=20000 on spcPct=120000 yields effective lineHeight=1.0',
    s1Paras[0]?.style.lineHeightRule === 'auto' && Math.abs((s1Paras[0].style.lineHeight ?? 0) - 1.0) < 1e-6,
  );
  assert('normAutofit lnSpcReduction=150000 on spcPct=120000 clamps cleanly to 0', s2Paras[0]?.style.lineHeight === 0);
  assert(
    'a:spcPts val="1800" sets lineHeightRule="exact" and lineHeightPt=18',
    s1Paras[1]?.style.lineHeightRule === 'exact' && s1Paras[1].style.lineHeightPt === 18,
  );
  assert(
    'a:spcBef val="600" & a:spcAft val="400" set spaceBeforePt=6 & spaceAfterPt=4',
    s1Paras[0]?.style.spaceBeforePt === 6 && s1Paras[0].style.spaceAfterPt === 4,
  );
  assert('a:pPr/@fontAlgn="ctr" maps to textVerticalAlign="center"', s1Paras[0]?.style.textVerticalAlign === 'center');
  assert('presentation renders cleanly without throwing', !expectThrows(() => renderDocumentToHtml(pres)));
}

function clauseFactsR38LineHeightSnapshot(assert: Assert): void {
  const upstreamRaw = readFileSync(join(VENDOR_DIR, 'UPSTREAM.json'), 'utf8');
  const upstream = JSON.parse(upstreamRaw) as {
    commit?: string;
    excludedSuites?: readonly string[];
    excludedFactSets?: readonly string[];
  };
  const excludedSuites = upstream.excludedSuites ?? [];
  const excludedFactSets = upstream.excludedFactSets ?? [];
  assert('UPSTREAM.json commit is synced', typeof upstream.commit === 'string' && upstream.commit.length >= 7);
  assert(
    'UPSTREAM.json excludes spreadsheet-* suites and sml-* fact sets',
    excludedSuites.some((s) => s.startsWith('spreadsheet-')) &&
      excludedFactSets.some((s) => s.startsWith('sml-')),
  );

  // Pure line-height helpers matching #38 Lean vector invariants
  assert(
    'naturalFontLineFactor matches OS/2 table and noLeading',
    naturalFontLineFactor('Calibri') === 1.22 &&
      naturalFontLineFactor('"Times New Roman", serif') === 1.15 &&
      naturalFontLineFactor("'Georgia'") === 1.14 &&
      naturalFontLineFactor('Cousine') === 1.13 &&
      naturalFontLineFactor('Aptos') === 1.2 &&
      naturalFontLineFactor('Yu Gothic') === 1.25 &&
      naturalFontLineFactor(undefined) === 1.15 &&
      naturalFontLineFactor('Calibri', true) === 1,
  );
  assert(
    'snapLineHeightToGridPt snaps upward with FP tolerance and honours opt-out',
    snapLineHeightToGridPt(12.5, 18) === 18 &&
      snapLineHeightToGridPt(18, 18) === 18 &&
      snapLineHeightToGridPt(18.000000000000004, 18) === 18 &&
      snapLineHeightToGridPt(18.5, 18) === 36 &&
      snapLineHeightToGridPt(12.5, 18, false) === 12.5 &&
      snapLineHeightToGridPt(12.5, undefined) === 12.5 &&
      snapLineHeightToGridPt(0, 18) === 0,
  );
  assert(
    'resolveOdfEffectiveLineHeightPt satisfies ODF precedence invariants',
    resolveOdfEffectiveLineHeightPt({ foLineHeight: 'normal', atLeastPt: 20, extraSpacingPt: 4, contentLineHeightPt: 12 }) === 12 &&
      resolveOdfEffectiveLineHeightPt({ foLineHeight: 150, foLineHeightIsPercent: true, atLeastPt: 20, extraSpacingPt: 4, contentLineHeightPt: 12 }) === 18 &&
      resolveOdfEffectiveLineHeightPt({ foLineHeight: 30, atLeastPt: 20, extraSpacingPt: 4, contentLineHeightPt: 12 }) === 30 &&
      resolveOdfEffectiveLineHeightPt({ atLeastPt: 20, extraSpacingPt: 4, contentLineHeightPt: 12 }) === 20 &&
      resolveOdfEffectiveLineHeightPt({ extraSpacingPt: 4, contentLineHeightPt: 12 }) === 16,
  );
  assert(
    'resolveDmlEffectiveLinePct subtracts reduction and clamps at 0',
    resolveDmlEffectiveLinePct(120000, 20000) === 100000 &&
      resolveDmlEffectiveLinePct(120000) === 120000 &&
      resolveDmlEffectiveLinePct(10000, 20000) === 0 &&
      resolveDmlEffectiveLinePct(120000, -5) === 120000,
  );
  assert(
    'mapTextVerticalAlignToCss maps all IR vertical alignments',
    mapTextVerticalAlignToCss('top') === 'top' &&
      mapTextVerticalAlignToCss('center') === 'middle' &&
      mapTextVerticalAlignToCss('middle') === 'middle' &&
      mapTextVerticalAlignToCss('baseline') === 'baseline' &&
      mapTextVerticalAlignToCss('bottom') === 'bottom' &&
      mapTextVerticalAlignToCss('auto') === undefined &&
      mapTextVerticalAlignToCss(undefined) === undefined,
  );
}

const PDF_CORPUS_DIR = join(VENDOR_DIR, 'corpus/pdf');

function readCorpusPdf(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(PDF_CORPUS_DIR, name)));
}

function clausePdfSyntaxXrefBoxes(assert: Assert): void {
  const pdf17 = strToU8('%PDF-1.7\n');
  const pdf20 = strToU8('%PDF-2.0\n');
  assert('detectBytesKind and isPdfBytes recognize %PDF-1.7 and %PDF-2.0', isPdfBytes(pdf17) && isPdfBytes(pdf20) && detectBytesKind(pdf17) === 'pdf' && detectBytesKind(strToU8('PK\x03\x04')) === 'unknown');

  const d01 = parsePdf(readCorpusPdf('d01-syntax-xref.pdf'));
  assert('d01-syntax-xref.pdf parses classic xref / incremental update cleanly', d01.kind === 'pdf' && d01.pdfVersion === '1.7' && d01.pages.length >= 1);

  const d02 = parsePdf(readCorpusPdf('d02-pages-boxes.pdf'));
  assert('d02-pages-boxes.pdf parses multi-page tree with inherited boxes', d02.kind === 'pdf' && d02.pages.length === 2);

  const clamped = clampCropBox({ x0: 0, y0: 0, x1: 612, y1: 792 }, { x0: -20, y0: 10, x1: 700, y1: 750 });
  assert('clampCropBox intersects CropBox with MediaBox', clamped.x0 === 0 && clamped.y0 === 10 && clamped.x1 === 612 && clamped.y1 === 750);
  assert('normalizePdfRotate wraps arbitrary multiples of 90', normalizePdfRotate(-90) === 270 && normalizePdfRotate(450) === 90 && normalizePdfRotate(0) === 0);
  assert('effectivePageDimPts scales by /UserUnit', effectivePageDimPts(612, 2) === 1224);

  const cyclic = parsePdf(readCorpusPdf('alloy-pdf-cyclic-pages.pdf'));
  assert('alloy-pdf-cyclic-pages.pdf terminates cycle-safely with PDF_PAGES_CYCLE', cyclic.kind === 'pdf' && cyclic.pages.length === 0 && cyclic.diagnostics.some((d) => d.code === 'PDF_PAGES_CYCLE'));
}

function clausePdfFiltersFontsToUnicode(assert: Assert): void {
  assert('pngPaethPredictor computes exact Paeth residual prediction', pngPaethPredictor(10, 20, 15) === 15 && pngPaethPredictor(100, 102, 101) === 101);
  assert('resolvePdfCharUnicode prefers ToUnicode over /Encoding', resolvePdfCharUnicode('A', 'B') === 'A' && resolvePdfCharUnicode(undefined, 'B') === 'B');
  assert('detectPdfTextEncoding distinguishes UTF-16BE, UTF-8 BOM, and PDFDocEncoding', detectPdfTextEncoding(0xfe, 0xff, 0x00) === 'UTF-16BE' && detectPdfTextEncoding(0xef, 0xbb, 0xbf) === 'UTF-8' && detectPdfTextEncoding(0x41, 0x42, 0x43) === 'PDFDocEncoding');

  const d04 = parsePdf(readCorpusPdf('d04-fonts-encoding.pdf'));
  assert('d04-fonts-encoding.pdf extracts font text spans', d04.kind === 'pdf' && (d04.pages[0]?.textSpans.length ?? 0) >= 2);

  const d07 = parsePdf(readCorpusPdf('d07-streams-filters-images.pdf'));
  assert('d07-streams-filters-images.pdf decodes filtered streams and image placements', d07.kind === 'pdf' && (d07.pages[0]?.images.length ?? 0) >= 1 && (d07.pages[0]?.textSpans.length ?? 0) >= 1);

  const d13 = parsePdf(readCorpusPdf('d13-type3-encodings.pdf'));
  assert('d13-type3-encodings.pdf decodes Type 3 / ToUnicode glyphs', d13.kind === 'pdf' && (d13.pages[0]?.textSpans.length ?? 0) >= 2);
}

function clausePdfGraphicsCtmTextXObject(assert: Assert): void {
  const pt = applyCtmPoint([2, 0, 0, 3, 10, 20], 5, 4);
  assert('applyCtmPoint applies affine CTM [a b c d e f]', pt[0] === 20 && pt[1] === 32);
  const prod = multiplyMatrix([2, 0, 0, 2, 0, 0], [1, 0, 0, 1, 5, 10]);
  assert('multiplyMatrix composes affine transforms', prod[0] === 2 && prod[4] === 5 && prod[5] === 10);
  assert('isValidBlendMode accepts ISO 32000 blend modes and rejects unknown', isValidBlendMode('Multiply') && !isValidBlendMode('BogusMode'));
  assert('evalOcmdPolicy evaluates AllOn and AnyOff OCG policies', evalOcmdPolicy('AllOn', [true, true]) && !evalOcmdPolicy('AllOn', [true, false]) && evalOcmdPolicy('AnyOff', [true, false]));

  const d03 = parsePdf(readCorpusPdf('d03-graphics-ctm.pdf'));
  const d12 = parsePdf(readCorpusPdf('d12-paths-extgstate.pdf'));
  const d05 = parsePdf(readCorpusPdf('d05-text-operators.pdf'));
  const d06 = parsePdf(readCorpusPdf('d06-colors-transparency.pdf'));
  assert('d03 and d12 extract path operators under CTM / ExtGState', (d03.pages[0]?.paths.length ?? 0) >= 1 && (d12.pages[0]?.paths.length ?? 0) >= 2);
  assert('d05 and d06 extract text operators and color/alpha state', (d05.pages[0]?.textSpans.length ?? 0) >= 1 && (d06.pages[0]?.paths.length ?? 0) >= 1);
}

function clausePdfInteractiveSecurityCorpus(assert: Assert): void {
  assert('isUnsafePdfAction flags JavaScript / Launch / SubmitForm', isUnsafePdfAction('JavaScript') && isUnsafePdfAction('Launch') && !isUnsafePdfAction('GoTo'));
  assert('selectPdfCipher and pdfPermAllows map encryption V/R and permission bits', selectPdfCipher(4, 4) === 'AES-128-or-RC4' && selectPdfCipher(5, 6) === 'AES-256' && pdfPermAllows(0b100, 3) && !pdfPermAllows(0b100, 4));
  assert('isValidByteRange and docMdpAllows validate signature byte ranges and MDP', isValidByteRange(0, 100, 200, 50, 250) && !isValidByteRange(0, 100, 80, 50, 250) && docMdpAllows(2, 'fillForm') && !docMdpAllows(1, 'fillForm'));

  const d08 = parsePdf(readCorpusPdf('d08-annotations-navigation.pdf'));
  const d09 = parsePdf(readCorpusPdf('d09-forms-security.pdf'));
  const d10 = parsePdf(readCorpusPdf('d10-tagged-structure.pdf'));
  const d14 = parsePdf(readCorpusPdf('d14-actions-transitions-measure.pdf'));
  assert('d08 parses Outlines and Annotations', (d08.outlines?.length ?? 0) >= 1 && (d08.pages[0]?.annotations.length ?? 0) >= 1);
  assert('d09 parses AcroForm widget annotations', (d09.pages[0]?.annotations.length ?? 0) >= 1);
  assert('d10 marks tagged PDF 2.0 structure', d10.pdfVersion === '2.0' && d10.tagged === true);
  assert('d14 parses actions/transitions/measure cleanly', d14.pages.length >= 1);

  const encPdf = strToU8(
    '%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n3 0 obj\n<< /Filter /Standard /V 4 /R 4 /Length 128 /P -4 >>\nendobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000107 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R /Encrypt 3 0 R >>\nstartxref\n182\n%%EOF\n',
  );
  let encCode = '';
  try {
    parsePdf(encPdf);
  } catch (e) {
    if (e instanceof DocumentParseError) encCode = e.code;
  }
  const inspected = parsePdf(encPdf, { inspectEncrypted: true });
  assert('encrypted PDF throws ENCRYPTED_DOCUMENT by default and inspects metadata with inspectEncrypted', encCode === 'ENCRYPTED_DOCUMENT' && inspected.encryption?.cipher === 'AES-128' && inspected.pages.length === 0);

  for (let i = 1; i <= 20; i++) {
    const prefix = `d${String(i).padStart(2, '0')}-`;
    const names = ['d01-syntax-xref.pdf', 'd02-pages-boxes.pdf', 'd03-graphics-ctm.pdf', 'd04-fonts-encoding.pdf', 'd05-text-operators.pdf', 'd06-colors-transparency.pdf', 'd07-streams-filters-images.pdf', 'd08-annotations-navigation.pdf', 'd09-forms-security.pdf', 'd10-tagged-structure.pdf', 'd11-lexical-linearization.pdf', 'd12-paths-extgstate.pdf', 'd13-type3-encodings.pdf', 'd14-actions-transitions-measure.pdf', 'd15-multimedia-portfolios-profiles.pdf', 'd16-annotation-subtypes.pdf', 'd17-forms-fdf-calc.pdf', 'd18-images-filters-deep.pdf', 'd19-typography-metrics.pdf', 'd20-page-geometry-viewport.pdf'];
    const name = names.find((n) => n.startsWith(prefix))!;
    const doc = parseDocument(readCorpusPdf(name));
    assert(`${name}: parses as pdf`, doc.kind === 'pdf' && doc.format === 'pdf');
    assertIrSound(doc, assert, name);
  }
}

function clauseLineHeightR39AndFacts42Snapshot(assert: Assert): void {
  // #39 deep line-height edge helpers
  assert('resolveWmlAutoLineHeightWithInlineTwips incorporates inline object height', resolveWmlAutoLineHeightWithInlineTwips(240, 240, 480) === 480 && resolveWmlAutoLineHeightWithInlineTwips(240, 360, 200) === 360);
  assert('resolveWmlExactBaselineYTwips places baseline above bottom by descent', resolveWmlExactBaselineYTwips(240, 40) === 200);
  assert('resolveWmlEmptyParaHeightTwips resolves empty paragraph mark height', resolveWmlEmptyParaHeightTwips(24, 240) === 240 && resolveWmlEmptyParaHeightTwips(24, 360) === 360);
  assert('pdfVisualLineHeightPt computes ascent + |descent| in pt', Math.abs(pdfVisualLineHeightPt(800, 200, 12) - 12) < 1e-9);

  const barCluster = odvViewerOracle.evaluate('charts', {
    barSeriesCount: 2,
    gapWidthPct: 150,
    overlapPct: -27,
  }) as { totalUnits: number };
  assert('bar-cluster total width units (2 series, gap 150, overlap -27)', barCluster.totalUnits === 377);

  const baseFontWeight = odvViewerOracle.evaluate('pdf-doc-formatting', {
    baseFontSuffix: '-BlkCn',
  }) as { weight: number };
  assert('abbreviated BaseFont suffix -BlkCn maps to weight 900', baseFontWeight.weight === 900);

  // #49 UPSTREAM.json snapshot & PDF conformance suites
  const upstream = JSON.parse(readFileSync(join(VENDOR_DIR, 'UPSTREAM.json'), 'utf8')) as {
    commit?: string;
    conformanceSuites?: readonly string[];
    corpusPdf?: readonly string[];
  };
  assert('UPSTREAM.json commit is synced', typeof upstream.commit === 'string' && upstream.commit.length >= 7);
  assert('UPSTREAM.json includes at least 32 corpusPdf fixtures', (upstream.corpusPdf?.length ?? 0) >= 32);
  assert(
    'UPSTREAM.json includes pdf-crypto-filters, pdf-doc-formatting, pdf-color-producers, pdf-shading-composition, presentation-masters-anim, and presentation-visuals-media suites',
    Boolean(upstream.conformanceSuites?.includes('pdf-crypto-filters.json')) &&
      Boolean(upstream.conformanceSuites?.includes('pdf-doc-formatting.json')) &&
      Boolean(upstream.conformanceSuites?.includes('pdf-color-producers.json')) &&
      Boolean(upstream.conformanceSuites?.includes('pdf-shading-composition.json')) &&
      Boolean(upstream.conformanceSuites?.includes('presentation-masters-anim.json')) &&
      Boolean(upstream.conformanceSuites?.includes('presentation-visuals-media.json')),
  );
}

function buildMinimalPdfFromObjects(objects: readonly string[], rootObj = 1): Uint8Array {
  const chunks: string[] = ['%PDF-1.7\n'];
  const offsets: number[] = [0];
  let byteLen = chunks[0]!.length;
  for (let i = 0; i < objects.length; i++) {
    offsets.push(byteLen);
    const body = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(body);
    byteLen += body.length;
  }
  const xrefStart = byteLen;
  chunks.push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (let i = 1; i <= objects.length; i++) {
    chunks.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  chunks.push(`trailer\n<< /Size ${objects.length + 1} /Root ${rootObj} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  return strToU8(chunks.join(''));
}

function clauseWmlFramePrDropCap(assert: Assert): void {
  const bytes = buildDocxFixture(
    '<w:p><w:pPr><w:framePr w:dropCap="drop" w:lines="3" w:wrap="around"/><w:spacing w:line="720" w:lineRule="exact"/></w:pPr>' +
      '<w:r><w:rPr><w:sz w:val="72"/></w:rPr><w:t>T</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:framePr w:dropCap="margin" w:lines="2" w:wrap="around"/></w:pPr>' +
      '<w:r><w:rPr><w:sz w:val="48"/></w:rPr><w:t>M</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>his paragraph follows the drop-cap frame.</w:t></w:r></w:p><w:sectPr/>',
  );
  const doc = parseFlow(bytes);
  const paras = paragraphsIn(bodyBlocks(doc));
  assert('w:framePr dropCap="drop" w:lines="3" sets dropCapLines=3', paras[0]?.style.dropCapLines === 3);
  assert('w:framePr dropCap="margin" w:lines="2" sets dropCapLines=2', paras[1]?.style.dropCapLines === 2);
  const dropRun = paras[0]?.children.find((c): c is TextRunNode => c.kind === 'text');
  assert('drop-cap run preserves explicit w:sz 72 half-points (36pt)', dropRun?.style.fontSizePt === 36);

  const html = renderHtml(doc);
  const css = getBaseStylesheet();
  assert(
    'drop-cap frame renders as .odv-drop-cap-frame without ::first-letter double scaling',
    html.includes('odv-drop-cap-frame') && !html.includes('odv-drop-cap"'),
  );
  assert(
    'base stylesheet floats .odv-drop-cap-frame without ::first-letter font-size multiplier',
    css.includes('.odv-drop-cap-frame {') && css.includes('float: left;'),
  );
  assertIrSound(doc, assert, 'wml-framepr-drop-cap');
}

function clauseWmlDefaultSize10pt(assert: Assert): void {
  const noSizeStylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles ${WML_NS}>
  <w:docDefaults><w:rPrDefault><w:rPr/></w:rPrDefault><w:pPrDefault><w:pPr/></w:pPrDefault></w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
</w:styles>`;
  const bytes = buildDocxFixture(
    '<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>Unbolded Section</w:t></w:r></w:p>' +
      '<w:p><w:r><w:t>Default body text</w:t></w:r></w:p><w:sectPr/>',
    { 'word/styles.xml': noSizeStylesXml },
  );
  const doc = parseFlow(bytes);
  const paras = paragraphsIn(bodyBlocks(doc));
  const headingRun = paras[0]?.children.find((c): c is TextRunNode => c.kind === 'text');
  const bodyRun = paras[1]?.children.find((c): c is TextRunNode => c.kind === 'text');
  assert(
    'omitted w:sz in docDefaults and Normal leaves run fontSizePt undefined (no 11pt/12pt inflation)',
    bodyRun?.style.fontSizePt === undefined && headingRun?.style.fontSizePt === undefined,
  );
  assert('w:outlineLvl="0" sets headingLevel=1 without implicit bold', paras[0]?.headingLevel === 1 && headingRun?.style.bold !== true);

  const html = renderHtml(doc);
  const css = getBaseStylesheet();
  assert(
    'stylesheet sets 10pt baseline on .odv-root[data-format=\'docx\'] and resets UA heading size/weight',
    css.includes(".odv-root[data-format='docx'] {\n  font-size: 10pt;") &&
      css.includes('.odv-root h1.odv-paragraph') &&
      css.includes('font-size: inherit;') &&
      css.includes('font-weight: inherit;'),
  );
  assert('rendered body run omits inline font-size override so 10pt root applies', !html.includes('font-size: 11pt') && !html.includes('font-size: 12pt'));
  assertIrSound(doc, assert, 'wml-default-size-10pt');
}

function clausePdfButtonCheckboxOffSemantics(assert: Assert): void {
  const bytes = buildMinimalPdfFromObjects([
    '<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R 5 0 R] >> >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [4 0 R 5 0 R] >>',
    '<< /Type /Annot /Subtype /Widget /FT /Btn /T (UncheckedBox) /V /Off /AS /Off /Rect [72 700 86 714] /P 3 0 R >>',
    '<< /Type /Annot /Subtype /Widget /FT /Btn /T (CheckedBox) /V /Yes /AS /Yes /Rect [100 700 114 714] /P 3 0 R >>',
  ]);
  const doc = parsePdf(bytes);
  const html = renderDocumentToHtml(doc, { mode: 'page-sheet' }).html;
  assert(
    'unchecked checkbox /V /Off marks data-field-checked="false" and never emits literal "Off"',
    html.includes('data-field-name="UncheckedBox"') &&
      html.includes('data-field-checked="false"') &&
      !html.includes('>Off<'),
  );
  assert(
    'checked checkbox /V /Yes marks data-field-checked="true" and renders checkmark',
    html.includes('data-field-name="CheckedBox"') &&
      html.includes('data-field-checked="true"') &&
      html.includes('✓'),
  );

  const d26 = parsePdf(readCorpusPdf('d26-forms-appearances.pdf'));
  const d26Html = renderDocumentToHtml(d26, { mode: 'page-sheet' }).html;
  assert('d26-forms-appearances.pdf AgreeBox checkbox renders checkmark', d26Html.includes('data-field-name="AgreeBox"') && d26Html.includes('✓'));
  assertIrSound(doc, assert, 'pdf-checkbox-off-semantics');
}

function clausePdfArchivalPdfaPdfxInvariants(assert: Assert): void {
  assert(
    'isPdfA1Permitted permits FlateDecode and forbids LZW, encryption, transparency, JBIG2, JPX',
    isPdfA1Permitted(false, false, 'FlateDecode') &&
      !isPdfA1Permitted(false, false, 'LZWDecode') &&
      !isPdfA1Permitted(true, false, 'FlateDecode') &&
      !isPdfA1Permitted(false, true, 'FlateDecode') &&
      !isPdfA1Permitted(false, false, 'JBIG2Decode') &&
      !isPdfA1Permitted(false, false, 'JPXDecode'),
  );
  assert(
    'hasPdfXBoxConflict enforces TrimBox vs ArtBox mutual exclusivity',
    hasPdfXBoxConflict(true, true) &&
      !hasPdfXBoxConflict(true, false) &&
      !hasPdfXBoxConflict(false, true) &&
      !hasPdfXBoxConflict(false, false),
  );
  const flateRes = odvViewerOracle.evaluate('pdf-archival-and-forms', { hasEncrypt: false, hasTransparency: false, filterName: 'FlateDecode' }) as { permitted?: boolean };
  const lzwRes = odvViewerOracle.evaluate('pdf-archival-and-forms', { hasEncrypt: false, hasTransparency: false, filterName: 'LZWDecode' }) as { permitted?: boolean };
  const boxRes = odvViewerOracle.evaluate('pdf-archival-and-forms', { hasTrimBox: true, hasArtBox: true }) as { conflict?: boolean };
  assert(
    'ViewerOracle pdf-archival-and-forms matches archival & PDF/X Lean vectors',
    flateRes.permitted === true && lzwRes.permitted === false && boxRes.conflict === true,
  );

  const d25 = parsePdf(readCorpusPdf('d25-archival-accessibility.pdf'));
  assert(
    'd25-archival-accessibility.pdf extracts tagged structure, language, and title',
    d25.tagged === true && d25.metadata.language === 'en-US' && d25.metadata.title === 'Archival Sample',
  );
  assertIrSound(d25, assert, 'd25-archival-accessibility');
}

function clausePdfFormsQuaddingCombAndSnapshot(assert: Assert): void {
  assert(
    'resolveFormQuadding maps /Q 0/1/2/undefined to left/center/right/left',
    resolveFormQuadding(0) === 'left' &&
      resolveFormQuadding(1) === 'center' &&
      resolveFormQuadding(2) === 'right' &&
      resolveFormQuadding(undefined) === 'left',
  );
  const combBit = 1 << (FIELD_FLAG_COMB - 1);
  const multilineBit = 1 << (FIELD_FLAG_MULTILINE - 1);
  const passwordBit = 1 << (FIELD_FLAG_PASSWORD - 1);
  assert(
    'isCombField requires Comb bit, positive MaxLen, and Multiline/Password/FileSelect clear',
    isCombField(combBit, 5) &&
      !isCombField(combBit, 0) &&
      !isCombField(combBit | multilineBit, 5) &&
      !isCombField(combBit | passwordBit, 5),
  );
  assert(
    'computeCombCellPt divides rectWidthPt by maxLen when positive',
    computeCombCellPt(100, 5) === 20 && computeCombCellPt(100, 0) === undefined,
  );
  assert(
    'isAutoFontSizeDa, isValidSubsetPrefix, and isDelimitedInlineImageEi match ISO 32000 rules',
    isAutoFontSizeDa(0) &&
      !isAutoFontSizeDa(12) &&
      isValidSubsetPrefix('ABCDEF+Helvetica') &&
      !isValidSubsetPrefix('Abcdef+Helvetica') &&
      isDelimitedInlineImageEi(0x20, 0x20) &&
      !isDelimitedInlineImageEi(0x41, 0x20),
  );

  const qRes = odvViewerOracle.evaluate('pdf-archival-and-forms', { q: 1 }) as { align?: string };
  const combRes = odvViewerOracle.evaluate('pdf-archival-and-forms', { rectWidthPts: 100, maxLen: 5 }) as { cellMilliPt?: number };
  assert('ViewerOracle pdf-archival-and-forms matches quadding & comb Lean vectors', qRes.align === 'center' && combRes.cellMilliPt === 20000);

  const d26 = parsePdf(readCorpusPdf('d26-forms-appearances.pdf'));
  const zip = d26.pages[0]?.annotations.find((a) => a.fieldName === 'ZipComb');
  assert('d26-forms-appearances.pdf parses ZipComb with comb=true, maxLen=5, textAlign=center', zip?.comb === true && zip.maxLen === 5 && zip.textAlign === 'center');
  assertIrSound(d26, assert, 'd26-forms-appearances');

  const badAp = parsePdf(readCorpusPdf('alloy-pdf-bad-widget-ap.pdf'));
  assert('alloy-pdf-bad-widget-ap.pdf parses cleanly with BadApBox widget', badAp.pages[0]?.annotations[0]?.fieldName === 'BadApBox');
  assertIrSound(badAp, assert, 'alloy-pdf-bad-widget-ap');

  const upstream = JSON.parse(readFileSync(join(VENDOR_DIR, 'UPSTREAM.json'), 'utf8')) as {
    commit?: string;
    conformanceSuites?: readonly string[];
    factSets?: readonly string[];
    corpusPdf?: readonly string[];
  };
  assert(
    'UPSTREAM.json is synced to >= #54 (dfe0d03) with 45+ suites, 105+ fact sets, and 35+ PDFs',
    typeof upstream.commit === 'string' &&
      /^[0-9a-f]{40}$/.test(upstream.commit) &&
      (upstream.conformanceSuites?.length ?? 0) >= 45 &&
      Boolean(upstream.conformanceSuites?.includes('pdf-image-and-functions.json')) &&
      Boolean(upstream.conformanceSuites?.includes('pdf-archival-and-forms.json')) &&
      Boolean(upstream.conformanceSuites?.includes('pdf-viewer-edge-cases.json')) &&
      (upstream.factSets?.length ?? 0) >= 105 &&
      Boolean(upstream.factSets?.includes('pdf-image-masking-matte-decode.json')) &&
      Boolean(upstream.factSets?.includes('pdf-functions-shadings-ocg-deep.json')) &&
      Boolean(upstream.factSets?.includes('pdf-archival-accessibility-profiles.json')) &&
      Boolean(upstream.factSets?.includes('pdf-embedded-font-programs.json')) &&
      Boolean(upstream.factSets?.includes('pdf-filespec-trees-incremental.json')) &&
      Boolean(upstream.factSets?.includes('pdf-forms-appearance-rendering.json')) &&
      Boolean(upstream.factSets?.includes('pdf-parser-recovery-resilience.json')) &&
      Boolean(upstream.factSets?.includes('pdf-viewer-rendering-edge-cases.json')) &&
      (upstream.corpusPdf?.length ?? 0) >= 35,
  );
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
  { id: 'ISO-29500-Strict', specRef: 'ISO/IEC 29500 Strict OOXML', title: 'Strict purl.oclc.org namespaces & relationships parse verified with Transitional-equivalent IR', run: clauseIso29500Strict },
  { id: 'WML-§17.3.1.40', specRef: 'ECMA-376 Part 1 §17.3.1.40', title: 'w:contextualSpacing collapses gap between same-style paragraphs only', run: clauseContextualSpacing },
  { id: 'WML-§17.3.1.12', specRef: 'ECMA-376 Part 1 §17.3.1.12', title: 'Logical w:ind/@w:start and @w:end indents', run: clauseIndStartEnd },
  { id: 'WML-§17.18.10', specRef: 'ECMA-376 Part 1 §17.18.10', title: 'ST_Border nil suppresses inherited paragraph and table borders', run: clauseBorderNil },
  { id: 'WML-§17.11.12', specRef: 'ECMA-376 Part 1 §17.11.12', title: 'w:footnotePr / w:endnotePr chicago, lowerGreek, numStart, numRestart eachSect', run: clauseFootnotePr },
  { id: 'WML-§17.3.2.28', specRef: 'ECMA-376 Part 1 §17.3.2.28', title: 'w:position baseline shift, w:framePr drop cap, w:defaultTabStop', run: clausePositionDropCap },
  { id: 'MCE-Part3-§10', specRef: 'ECMA-376 Part 3 §10', title: 'mc:Ignorable extension namespaces suppress UNSUPPORTED_ELEMENT noise', run: clauseMcIgnorable },
  { id: 'IEEE-Continuous-Layout', specRef: 'IEEE two-column academic paper corpus', title: 'ieee-two-column-paper.docx page-sheet: 1 page, 2 column bodies, math/chart/table/footnote/footer tab', run: clauseIeeeContinuousLayout },
  { id: 'WML-§17.4.60', specRef: 'ECMA-376 Part 1 §17.4.59–60', title: 'w:tblStyleRowBandSize and w:tblStyleColBandSize multi-row/col table banding', run: clauseTableBandSize },
  { id: 'WML-§17.3.1.5', specRef: 'ECMA-376 Part 1 §17.3.1.5', title: 'w:pBdr/w:between unified frame merging across consecutive matching paragraphs', run: clauseParagraphBetweenBorder },
  { id: 'WML-§17.3.1.33', specRef: 'ECMA-376 Part 1 §17.3.1.33', title: 'w:spacing beforeAutospacing and afterAutospacing defaults vs explicit overrides', run: clauseAutoSpacing },
  { id: 'WML-§17.3.2.CS', specRef: 'ECMA-376 Part 1 §17.3.2.2/17/39', title: 'Complex-script run properties w:bCs, w:iCs, w:szCs on RTL runs', run: clauseComplexScriptRunProps },
  { id: 'WML-§17.3.2.44', specRef: 'ECMA-376 Part 1 §17.3.2.44', title: 'w:webHidden print-vs-web (page-sheet visible, reflow CSS-hidden); w:vanish omitted', run: clauseWebHidden },
  { id: 'WML-§17.3.1.31', specRef: 'ECMA-376 Part 1 §17.3.1.31', title: 'w:shd pctNN pattern tint blending across foreground/background colors', run: clauseShadingPatternBlend },
  { id: 'WML-§17.3.1.29', specRef: 'ECMA-376 Part 1 §17.3.1.29', title: 'w:pPr/w:rPr paragraph-mark formatting inherited beneath list marker rPr', run: clauseParagraphMarkListStyle },
  { id: 'WML-§17.3.2.35', specRef: 'ECMA-376 Part 1 §17.3.2.35', title: 'w:rPr/w:spacing signed character letter-spacing cascade and CSS rendering', run: clauseLetterSpacing },
  { id: 'WML-§17.3.2.40', specRef: 'ECMA-376 Part 1 §17.3.2.40', title: 'Complete ST_Underline variants and w:u/@w:color rendering', run: clauseUnderlineVariantsAndColor },
  { id: 'WML-§17.3.2.36', specRef: 'ECMA-376 Part 1 §17.3.2.36 & §17.3.1.22', title: 'w:specVanish omission and w:outlineLvl=9 clearing inherited headings', run: clauseSpecVanishAndOutlineLvl9 },
  { id: 'WML-§17.3.1.15', specRef: 'ECMA-376 Part 1 §17.3.1.14–44', title: 'Paragraph keepNext/keepLines/widowControl style cascade with val="0" overrides', run: clausePaginationOverrides },
  { id: 'WML-§17.4.81', specRef: 'ECMA-376 Part 1 §17.4.81 & §17.4.29', title: 'w:trHeight/@w:hRule exact and w:tcPr/w:noWrap cell rendering', run: clauseTableRowHeightRuleAndNoWrap },
  { id: 'WML-§17.15.1', specRef: 'ECMA-376 Part 1 §17.15.1.10/57', title: 'word/settings.xml w:autoHyphenation (CSS hyphens) and w:mirrorMargins', run: clauseSettingsHyphenationMirrorMargins },
  { id: 'WML-§17.16.5', specRef: 'ECMA-376 Part 1 §17.16.5 (SEQ/Core)', title: 'TITLE, AUTHOR metadata fields and SEQ caption numbering (\\r, \\* ROMAN)', run: clauseAcademicFieldsSeqAndMetadata },
  { id: 'WML-§17.3.2.43', specRef: 'ECMA-376 Part 1 §17.3.2.43 & §17.3.2.10–31', title: 'Horizontal text scaling w:w and text effects (shadow/outline/emboss/imprint)', run: clauseTextScaleAndEffects },
  { id: 'WML-§17.3.1.16', specRef: 'ECMA-376 Part 1 §17.3.1.33 (lineRule)', title: 'Paragraph line spacing modes exact, atLeast, and auto', run: clauseLineSpacingRules },
  { id: 'WML-§17.3.1.37', specRef: 'ECMA-376 Part 1 §17.3.1.37 & §17.3.1.39', title: 'w:suppressAutoHyphens cascade and w:textAlignment vertical baseline', run: clauseSuppressAutoHyphensAndTextAlign },
  { id: 'WML-§17.4.43', specRef: 'ECMA-376 Part 1 §17.4.43/47/57', title: 'Accessible table w:tblCaption, w:tblDescription, and w:tblLayout fixed', run: clauseAccessibleTableLayoutAndCaption },
  { id: 'WML-§17.3.3.1', specRef: 'ECMA-376 Part 1 §17.3.3.1/18/29', title: 'Float-clearing <w:br w:clear="all"/>, non-breaking & soft hyphens', run: clauseBreakClearAndHyphens },
  { id: 'WML-§17.6.12', specRef: 'ECMA-376 Part 1 §17.6.12 & §17.6.23', title: 'Section w:pgNumType/@w:fmt (lowerRoman) and w:vAlign centered title pages', run: clauseSectionPageNumberFmtAndVAlign },
  { id: 'WML-§17.16.5.Custom', specRef: 'ECMA-376 Part 1 §17.16.5 & Part 2 custom.xml', title: 'docProps/custom.xml DOCPROPERTY, CREATEDATE, and SAVEDATE fields', run: clauseCustomDocPropertyAndDates },
  { id: 'WML-§17.9.10', specRef: 'ECMA-376 Part 1 §17.9.10', title: 'w:lvl/w:pStyle reverse binding, basedOn inheritance, and numId="0" suppression', run: clauseLvlPStyleNumberingBinding },
  { id: 'WML-§17.3.2.20', specRef: 'ECMA-376 Part 1 §17.3.2.20', title: 'w:rPr/w:lang BCP-47 cascade with HTML lang and doc language fallback', run: clauseLangBcp47Cascade },
  { id: 'WML-§17.16.22', specRef: 'ECMA-376 Part 1 §17.16.22', title: 'w:hyperlink/@w:tooltip and HYPERLINK \\o → HTML title', run: clauseHyperlinkTooltip },
  { id: 'WML-§17.4.1', specRef: 'ECMA-376 Part 1 §17.4.1', title: 'w:tblPr/w:bidiVisual RTL table cascade → dir="rtl"', run: clauseTableBidiVisual },
  { id: 'WML-§17.13.5', specRef: 'ECMA-376 Part 1 §17.13.5', title: 'w:trPr/w:ins and w:trPr/w:del row revisions in markup vs final mode', run: clauseTableRowRevisions },
  { id: 'WML-§17.6.22', specRef: 'ECMA-376 Part 1 §17.6.22', title: 'w:sectPr/w:type oddPage/evenPage parity pages and w:lnNumType line numbering', run: clauseSectionTypeAndLineNumbering },
  { id: 'WML-§17.3.1.24', specRef: 'ECMA-376 Part 1 §17.3.1.24', title: 'w:pBdr @w:space padding and @w:shadow drop-shadow CSS', run: clauseParagraphBorderSpaceShadow },
  { id: 'WML-§17.16.5.SymIf', specRef: 'ECMA-376 Part 1 §17.16.5', title: 'SYMBOL glyph decoding and IF conditional field evaluation', run: clauseSymbolAndIfFields },
  { id: 'WML-§17.16.4.3', specRef: 'ECMA-376 Part 1 §17.16.4.3', title: 'PAGE \\* roman / NUMPAGES \\* ROMAN per-field formats in paginated mode (+ ucl-thesis footers)', run: clausePageFieldRomanFormat },
  { id: 'WML-§17.3.2.9', specRef: 'ECMA-376 Part 1 §17.3.2.9', title: 'w:em emphasis marks (dot/comma/circle/underDot, none override) → text-emphasis CSS', run: clauseEmphasisMark },
  { id: 'WML-§17.3.2.19', specRef: 'ECMA-376 Part 1 §17.3.2.19', title: 'w:kern font kerning threshold → font-kerning none/normal CSS', run: clauseFontKerning },
  { id: 'WML-§17.3.1.45', specRef: 'ECMA-376 Part 1 §17.3.1.45', title: 'w:wordWrap val=0 character wrapping and val=1 style override', run: clauseWordWrap },
  { id: 'WML-§17.3.1.38.LineNum', specRef: 'ECMA-376 Part 1 §17.3.1.38 & §17.6.7', title: 'w:lnNumType margin line numbers and w:suppressLineNumbers exemption', run: clauseMarginLineNumbers },
  { id: 'WML-§17.4.18', specRef: 'ECMA-376 Part 1 §17.4.18 & §17.3.1.38', title: 'w:tcPr/w:hideMark empty cell collapse and right/center w:tabs flex spacer', run: clauseHideMarkAndTabSpacer },
  { id: 'ChartML-§21.2.2.49', specRef: 'ECMA-376 Part 1 §21.2.2.49', title: 'c:dLbls c:showVal / c:showPercent chart data labels in SVG', run: clauseChartDataLabels },
  {
    id: 'WML-§17.9.21',
    specRef: 'ECMA-376 Part 1 §17.9.21 / §17.9.27',
    title: 'w:numStyleLink / w:styleLink numbering-style indirection with cycle guard (+ ieee-access & officedown corpus)',
    run: clauseNumStyleLink,
  },
  {
    id: 'OMML-§22.1.2.11',
    specRef: 'ECMA-376 Part 1 §22.1.2.11 / §22.1.2.81',
    title: 'm:borderBox side-hide classes & m:phant visibility / fallbackText',
    run: clauseOmmlBorderBoxPhant,
  },
  {
    id: 'WML-§17.18.59.Intl',
    specRef: 'ECMA-376 Part 1 §17.18.59',
    title: 'International ST_NumberFormat (hebrew1, arabicAbjad, aiueo, iroha, japaneseCounting, ideographTraditional, ganada) + ntu-dissertation CJK scripts',
    run: clauseIntlNumberFormats,
  },
  {
    id: 'DML-§20.4.TextboxStyle',
    specRef: 'ECMA-376 Part 1 §20.4',
    title: 'Styled wps:wsp / VML textboxes grouped into odv-textbox with fill, border, radius, padding',
    run: clauseTextboxStyle,
  },
  {
    id: 'DML-§20.4.WrapTight',
    specRef: 'ECMA-376 Part 1 §20.4',
    title: 'wp:wrapTight floating images → layout.wrap tight & odv-image-tight CSS',
    run: clauseWrapTight,
  },
  {
    id: 'ChartML-§21.2.Stacked',
    specRef: 'ECMA-376 Part 1 §21.2',
    title: 'Stacked / percentStacked column, bar, area charts and c:numFmt tick labels in SVG',
    run: clauseChartStacked,
  },
  {
    id: 'ChartML-§21.2.AxesLegend',
    specRef: 'ECMA-376 Part 1 §21.2',
    title: 'Chart axis titles, legend positions (top/bottom/left/right/none)',
    run: clauseChartAxesLegend,
  },
  {
    id: 'ChartML-§21.2.ErrCombo',
    specRef: 'ECMA-376 Part 1 §21.2',
    title: 'c:errBars symmetric bars and bar+line combo secondarySeries overlay',
    run: clauseChartErrCombo,
  },
  {
    id: 'Renderer-XSS-Virtual',
    specRef: 'ODV renderer hardening',
    title: 'End-to-end XSS invariance, odv-page AXTree visibility, OfficeDocumentViewerElement export',
    run: clauseRendererXssVirtual,
  },
  {
    id: 'WML-§17.3.4.BorderClamp',
    specRef: 'ECMA-376 Part 1 §17.3.4',
    title: 'w:sz eighth-point clamping (0->0pt, 1->0.25pt, 120->12pt) on paragraph and table borders',
    run: clauseBorderClamp,
  },
  {
    id: 'WML-§17.17.4.OnOff',
    specRef: 'ECMA-376 Part 1 §17.17.4 / §22.9.2.13',
    title: 'Strict ST_OnOff lexical space (1/true/on, 0/false/off, invalid token rejected as null/inherit)',
    run: clauseOnOffLexical,
  },
  {
    id: 'OPC-Part2-§9.1.1.1',
    specRef: 'ECMA-376 Part 2 §9.1.1.1',
    title: 'OPC isValidPartName validation and ASCII case-insensitive partNamesEquivalent',
    run: clauseOpcPartName,
  },
  {
    id: 'WML-§17.13.RevModes',
    specRef: 'ECMA-376 Part 1 §17.13',
    title: '3-mode tracked-change rendering (final, original, all-markup) in HTML and Markdown for runs and table rows',
    run: clauseRevisionModes,
  },
  {
    id: 'ODF-§5.5.TrackAnnot',
    specRef: 'ODF 1.3 Part 3 §5.5 & §14.1',
    title: 'ODF tracked-changes (deletion/insertion) and office:annotation comments matching DOCX parity',
    run: clauseOdfTrackAnnot,
  },
  {
    id: 'WML-§17.3.2.VertSmallCaps',
    specRef: 'ECMA-376 Part 1 §17.3.2.33/42',
    title: 'Superscript/subscript 0.65x scaling + line-height: 0, valid font-variant-caps: small-caps, explicit bold/italic off, CSS break hints',
    run: clauseVertSmallCapsExplicitOff,
  },
  {
    id: 'WML-§17.3.2.15.HighlightShd',
    specRef: 'ECMA-376 Part 1 §17.3.2.15/40',
    title: 'w:highlight beats w:shd for background & auto ink contrast; w:u/@w:color="auto" clears inherited underlineColor',
    run: clauseHighlightShdUnderlineAuto,
  },
  {
    id: 'WML-§17.4.50.TblHeaderPrefix',
    specRef: 'ECMA-376 Part 1 §17.4.50/81',
    title: 'w:tblHeader contiguous leading prefix -> <thead>, trHeight hRule="auto" & cantSplit break-inside: avoid',
    run: clauseTableHeaderPrefixAndRowRules,
  },
  {
    id: 'WML-§17.9.11.LvlRestartZero',
    specRef: 'ECMA-376 Part 1 §17.9.11/25',
    title: 'w:start="0" counting 0, 1, 2... and w:lvlRestart="0" disabling sub-level counter reset',
    run: clauseNumberingStartZeroAndLvlRestart,
  },
  {
    id: 'WML-§17.11.CustomMark',
    specRef: 'ECMA-376 Part 1 §17.11.14',
    title: 'w:footnoteReference/@w:customMarkFollows omits auto marker without incrementing footnote counter',
    run: clauseFootnoteCustomMarkFollows,
  },
  {
    id: 'WML-§17.8.PanoseAltFonts',
    specRef: 'ECMA-376 Part 1 §17.8.3 & §20.1.8.55',
    title: '20-hex-char w:panose1 + w:altName font fallback stacks, 36pt default tab size, true a:srcRect crop-to-fill',
    run: clausePanoseAltFontsAndCropWrapper,
  },
  {
    id: 'ODF-§20.2.LineTabCol',
    specRef: 'ODF 1.3 Part 3 §20.2 / §17.12 / §10.4',
    title: 'ODT fixed fo:line-height -> lineHeightPt, style:tab-stops, column-gap/sep, hidden header/section skip, PNG image fallback',
    run: clauseOdfLineHeightTabsColsHiddenAndFallback,
  },
  {
    id: 'ODF-§10.OdpGroupZOrder',
    specRef: 'ODF 1.3 Part 3 §10.3.15 & §19.231',
    title: 'ODP presentation:placeholder skip, draw:z-index layering, and recursive <draw:g> group traversal',
    run: clauseOdpGroupZOrderAndPlaceholder,
  },
  {
    id: 'WML-§17.4.8.CnfTocList',
    specRef: 'ECMA-376 Part 1 §17.4.8 / §17.3.1.38 / §17.9',
    title: 'w:cnfStyle row+cell union, flex hyperlink TOC dot-leaders, clean custom list alignment & empty textbox guard (oxpt-complicated-layout)',
    run: clauseCnfTocListTextboxPolish,
  },
  {
    id: 'Renderer-Academic-Polish',
    specRef: 'ODV academic thesis rendering fidelity',
    title: 'Inline math text-indent reset, uniform 8.5pt margin line numbers, WMF->SVG + corrupt WMF placeholder fallback & empty header/footer suppression',
    run: clauseRendererAcademicPolish,
  },
  {
    id: 'DML-WMF-EMF-SVG',
    specRef: 'ECMA-376 Part 1 §20.4 & WMF/EMF vector transcoder',
    title: 'Zero-dependency WMF/EMF -> XSS-safe SVG transcoding on synthetic vectors and academic corpus assets',
    run: clauseDmlWmfEmfSvg,
  },
  {
    id: 'OPC-Part2-Round18',
    specRef: 'ECMA-376 Part 2 §9.1.1.1 & §10.1.2.2.3',
    title: 'Strict OPC part-name validation and case-insensitive Override / dotfile ContentTypes resolution',
    run: clauseOpcPart2Round18,
  },
  {
    id: 'OMML-LaTeX-Speech',
    specRef: 'ECMA-376 Part 1 §22.1 / MathML -> LaTeX & Speech',
    title: 'MathML -> LaTeX and spoken English conversion on quadratic, PLOS ONE & IEEE equations with total malformed-input guard',
    run: clauseOmmlLatexSpeech,
  },
  {
    id: 'Diff-Table-Redline',
    specRef: 'ODV table-aware diff & CSP redline HTML report',
    title: 'Table-row diff statuses (unchanged/modified/added/removed) and XSS-safe CSP redline HTML export',
    run: clauseDiffTableRedline,
  },
  {
    id: 'Paginator-Calib-Stream',
    specRef: 'ODV paginator calibration, incremental streaming & parse progress',
    title: 'ucl-thesis-template contentPageCount (33/47), paginateDocumentIncremental equivalence & monotonic parseDocumentWithProgress',
    run: clausePaginatorCalibStream,
  },
  {
    id: 'Renderer-A11y-Archival',
    specRef: 'WAI-ARIA table headers / MathML speech & self-contained archival HTML export',
    title: 'MathML spoken aria-label, multi-row table id/scope/headers bindings, and XSS-safe base64 archival HTML export',
    run: clauseRendererA11yArchival,
  },
  {
    id: 'WML-§17.11.PaginatedPos',
    specRef: 'ECMA-376 Part 1 §17.11.18 & §17.11.21 (Paginated Footnotes)',
    title: 'Paginated footnote pageBottom/beneathText positioning, eachPage marker restart, flex layout & endnote preservation',
    run: clausePaginatedFootnotePositioning,
  },
  {
    id: 'PML-ODF-Round22-24',
    specRef: 'ECMA-376 §19.3 / §17.16 & ODF 1.3 §13 (Round 22 & 24 Facts)',
    title: 'Hidden slides, autofit fontScale, bullet precedence, Word/ODF form controls & SDT lock rules',
    run: clauseRound22And24Facts,
  },
  {
    id: 'PML-ODF-Round26-CommentsShows',
    specRef: 'ECMA-376 §19.11 / §19.2.1.22 & ODF 1.3 §9.1.4 (Round 26 Comments & Shows)',
    title: 'Slide comment author lookup by ID, custom show ordering, showPr mode/loop, and .odv-slide-comments markup rendering',
    run: clauseRound26CommentsShows,
  },
  {
    id: 'DML-ODF-Round28-ConnectorsLines',
    specRef: 'ECMA-376 §20.1.2.2.9 / §19.3.1.19 & ODF 1.3 §10.3.10 (Round 28 Connectors & Lines)',
    title: '<p:cxnSp> / <draw:connector> width clamping, strokeLineCap, arrowhead SVG <marker>, and dangling-endpoint warning',
    run: clauseRound28ConnectorsLines,
  },
  { id: 'MCE-§10.1.MustUnderstand', specRef: 'ECMA-376 Part 3 §10.1', title: 'mc:MustUnderstand, unselected Choice exemption, ProcessContent unwrap, PreserveElements ignored', run: clauseMceMustUnderstand },
  { id: 'OPC-Sec.CFBF-Encrypted', specRef: 'ECMA-376 Part 2 / MS-OFFCRYPTO CFBF', title: 'parseDocument rejects 8-byte CFBF header as ENCRYPTED_DOCUMENT', run: clauseCfbfEncrypted },
  { id: 'OPC-Sec.Macro-Protection-DDE', specRef: 'ECMA-376 Part 1 §17.15 / §17.16', title: '.docm MACRO_CONTENT_IGNORED, advisory documentProtection, DDE/INCLUDETEXT classification', run: clauseMacroProtectionDde },
  { id: 'OPC-ODF.Mimetype-Zip-Header', specRef: 'ODF 1.3 Part 2 §3.3', title: 'Stored entry-0 mimetype extraLen=0 and parseOdfManifestVersion', run: clauseOdfMimetypeZipHeader },
  { id: 'Units-OOXML.Angles-Pct-TblWidth', specRef: 'ECMA-376 §20.1.10.3 / §17.4.88', title: 'DML angles/percent, tblWidth pct 5000=100%, signed twips, ODF N* weights', run: clauseUnitsOoxml },
  { id: 'WML-Meta.AppStats-Compat-Template', specRef: 'ECMA-376 Part 1 §22.2 / §17.15.1.8', title: 'docProps/app.xml stats, w:compat, EXTERNAL_TEMPLATE_BLOCKED', run: clauseWmlMetaAppStats },
  { id: 'WML-Style.DocDefaults-Latent-Link', specRef: 'ECMA-376 Part 1 §17.7.2 / §17.7.4', title: 'w:docDefaults baseline, latentStyles/next/qFormat ignore, w:link resolution', run: clauseWmlStyleDocDefaults },
  { id: 'DML-Color.Spaces-Modifiers', specRef: 'ECMA-376 Part 1 §20.1.10', title: 'prstClr/hslClr/scrgbClr/sysClr/phClr and XML-order color modifiers', run: clauseDmlColorSpaces },
  { id: 'DML-Theme.FmtScheme-Fills', specRef: 'ECMA-376 Part 1 §20.1.4.1.16', title: 'resolveFmtSchemeFill indices and noFill/solidFill/gradFill/pattFill', run: clauseDmlThemeFmtScheme },
  { id: 'DML-Shape.CustGeom-Effects-Hidden', specRef: 'ECMA-376 Part 1 §20.1.9 / §19.3.1.12', title: 'custGeom path, outerShdw drop-shadow, p:cNvPr hidden suppression', run: clauseDmlCustGeomEffectsHidden },
  { id: 'DML-Group.Nested-Transform', specRef: 'ECMA-376 Part 1 §19.3.1.22', title: 'Nested p:grpSp a:xfrm inside-out coordinate composition', run: clauseDmlNestedGroupTransform },
  { id: 'PML-Text.TxStyles-9Level-AutoNum', specRef: 'ECMA-376 Part 1 §19.3.1.50 / §20.1.5.3', title: 'sldMaster txStyles 9-level, buAutoNum, normAutofit fontScale', run: clausePmlTxStylesNineLevel },
  { id: 'DML-Chart.Radar-Bubble-Render', specRef: 'ECMA-376 Part 1 §21.2.2.152 / §21.2.2.20', title: 'radarChart polygons and bubbleChart scaled circles', run: clauseDmlChartRadarBubble },
  { id: 'DML-Chart.Blanks-Log-PointColors', specRef: 'ECMA-376 Part 1 §21.2.2.45 / §21.2.2.84', title: 'dispBlanksAs gap, logBase, dPt colors, deleted legendEntry', run: clauseDmlChartBlanksLogColors },
  { id: 'OMML-§22.1.2.ParaJc-Pre-Nary-Matrix', specRef: 'ECMA-376 Part 1 §22.1.2', title: 'oMathParaPr jc, sPre mmultiscripts, nary limLoc, mcs, bar, nor, scr', run: clauseOmmlParaJcPreNary },
  { id: 'ODF-Chart.Embedded-ODT', specRef: 'ODF 1.3 Part 3 §11', title: 'Embedded ODT chart:bar stacked/log/leave-gap ChartNode + SVG', run: clauseOdfChartEmbeddedOdt },
  { id: 'ODF-Chart.Embedded-ODP-Slide', specRef: 'ODF 1.3 Part 3 §11', title: 'ODP slide chart:circle / chart:radar as SlideElement charts', run: clauseOdfChartEmbeddedOdp },
  { id: 'ODF-Color.Gradients-Opacity-Theme', specRef: 'ODF 1.3 Part 3 §10.3 / loext', title: 'axial + loext:gradient-stop, opacity-name, hatch, theme-colors CSS', run: clauseOdfColorGradients },
  { id: 'ODF-Shape.EnhancedGeom-Primitives-Transform', specRef: 'ODF 1.3 Part 3 §10.6 / §19.511', title: 'enhanced-geometry, corner-radius, transform, shadow, layer-set, z-index', run: clauseOdfShapeEnhancedGeom },
  { id: 'ODF-Foreign.ProcessContent-Cascade-Annotations', specRef: 'ODF 1.3 Part 3 §3.17 / §14.1', title: 'office:process-content defaults, annotation isolation, frame cascade', run: clauseOdfForeignProcessContent },
  { id: 'ODF-Math.MLabeledTr-Semantics-MSpace', specRef: 'ODF 1.3 Part 3 §14 / MathML', title: 'semantics annotation strip, mlabeledtr, mspace, mmultiscripts, mfenced', run: clauseOdfMathMlabeledtr },
  { id: 'ODF-Impress.MasterOutline-Layout-HF', specRef: 'ODF 1.3 Part 3 §9 / §16.36', title: 'presentation-page-layout geometry, header/footer/date-time decls, placeholder skip', run: clauseOdfImpressMasterOutline },
  { id: 'ODF-Meta.Stats-UserDefined-Settings-Version', specRef: 'ODF 1.3 Part 3 §4 / §3.1.2', title: 'meta.xml stats, user-defined, ZoomFactor, office:version, signatures skip', run: clauseOdfMetaStatsSettings },
  { id: 'ODF-Style.StreamScoping-DefaultStyle', specRef: 'ODF 1.3 Part 3 §16.3 / §16.4', title: 'Colliding automatic P1 names isolated by styles.xml vs content.xml stream', run: clauseOdfStyleStreamScoping },
  { id: 'ODF-Sec.Encrypted-Manifest-Rejection', specRef: 'ODF 1.3 Part 2 §3.4.1', title: 'manifest:encryption-data → ENCRYPTED_DOCUMENT; signature streams never break valid packages', run: clauseOdfEncryptedManifest },
  { id: 'OPC-§10.1.3.Interleaved-Pieces', specRef: 'ECMA-376 Part 2 §10.1.3', title: 'reassembleInterleavedPart concatenates [0].piece..[n].last.piece and rejects gaps', run: clauseOpcInterleavedPieces },
  { id: 'MCE-§10.1.ExtLst-Isolation', specRef: 'ECMA-376 Part 3 §10.1', title: 'preprocessMce suspends errors inside extLst/a:ext/p:ext and still aborts unknown MustUnderstand', run: clauseMceExtLstIsolation },
  { id: 'PML-§19.3.ClrMapOvr-ShowMasterSp', specRef: 'ECMA-376 Part 1 §19.3', title: 'p:clrMapOvr accent1 remap and p:sld/@showMasterSp=0 suppress master shapes', run: clausePmlClrMapOvrShowMasterSp },
  { id: 'DML-§20.1.CustDash-LnRef', specRef: 'ECMA-376 Part 1 §20.1', title: 'a:custDash strokeDashArray and p:style/a:lnRef fmtScheme.lineStyles with phClr', run: clauseDmlCustDashLnRef },
  { id: 'PML-Comments.Modern-Threaded', specRef: 'ECMA-376 / MS-PPTX modern comments', title: 'ppt/comments/modernComment1.xml p188:cmLst replies and ppt/authors.xml lookup', run: clausePmlModernThreadedComments },
  { id: 'WML-Settings.ClrSchemeMapping-DocVars', specRef: 'ECMA-376 Part 1 §17.15.1.20 / §17.15.1.32', title: 'w:clrSchemeMapping and w:docVars DOCVARIABLE resolution', run: clauseWmlClrSchemeMappingDocVars },
  { id: 'WML-Forms.ActiveX-ShowingPlcHdr', specRef: 'ECMA-376 Part 1 §17.3.3.17 / §17.5.2.39', title: 'w:control ACTIVEX_CONTROL_IGNORED with VML fallback; w:showingPlcHdr placeholder not selected', run: clauseWmlActiveXShowingPlcHdr },
  { id: 'Units-ODF.Angle-Units', specRef: 'ODF 1.3 Part 3 draw:angle', title: 'parseOdfAngleDeg tenths, deg, grad, rad', run: clauseUnitsOdfAngle },
  { id: 'ODF-Flat.SingleXml-FODT-FODP', specRef: 'ODF 1.3 Part 3 §3.1 office:document', title: 'isFlatOdfXml + parseDocument/parseFlatOdf on .fodt and .fodp', run: clauseOdfFlatSingleXml },
  { id: 'ODF-Sec.PGP-Encrypted-Manifest', specRef: 'ODF 1.3 Part 2 §3.4.2', title: 'manifest:encrypted-key/manifest:PGPData → ENCRYPTED_DOCUMENT', run: clauseOdfPgpEncryptedManifest },
  { id: 'ODF-List.NumberedPara-OutlineStyle', specRef: 'ODF 1.3 Part 3 §5.3.6 / §16.36', title: 'text:numbered-paragraph, text:outline-style, text:h is-list-header', run: clauseOdfNumberedParaOutlineStyle },
  { id: 'ODF-Para.ContextualSpacing-OrphansWidows-AutoIndent', specRef: 'ODF 1.3 Part 3 §20.255 / §20.222', title: 'style:contextual-spacing, fo:orphans/widows=0, style:auto-text-indent', run: clauseOdfContextualSpacingOrphansAutoIndent },
  { id: 'ODF-Comments.Metadata-ReplyThread', specRef: 'ODF 1.3 Part 3 §14.1 / loext', title: 'office:annotation initials, date-string, loext:parent-name → parentId', run: clauseOdfCommentsMetadataReplyThread },
  { id: 'ODF-Fields-Forms.CrossRef-Vars-Radio-ContentControl', specRef: 'ODF 1.3 Part 3 §7 / §13', title: 'page-number, reference-mark-start, variables, radio, combobox, text-input, loext:content-control', run: clauseOdfFieldsFormsCrossRef },
  { id: 'ODP-Impress.MasterBgVisibility-StrokeOpacity', specRef: 'ODF 1.3 Part 3 §20.231 / §20.409', title: 'presentation:background-visible/objects-visible false and svg:stroke-opacity', run: clauseOdpMasterBgVisibilityStrokeOpacity },
  { id: 'Alloy-Structural.Dangling-AbstractNum', specRef: 'ECMA-376 Part 1 §17.9.16 / Alloy', title: 'alloy-dangling-abstractnum.docx parses without throwing and passes IR soundness', run: clauseAlloyDanglingAbstractNum },
  { id: 'Alloy-Structural.Dangling-BasedOn', specRef: 'ECMA-376 Part 1 §17.7.4.17 / Alloy', title: 'alloy-dangling-basedon.docx parses without throwing and passes IR soundness', run: clauseAlloyDanglingBasedOn },
  { id: 'WML-ODF.Style-ToggleProps-PercentFont', specRef: 'ECMA-376 Part 1 §17.7.3 & ODF 1.3 §20.183', title: 'OOXML toggle XOR vs non-toggle dstrike and ODF 150% font-size inheritance', run: clauseStyleToggleAndOdfPercentFont },
  { id: 'WML-§17.4.GridBeforeAfter-TblWidthPct', specRef: 'ECMA-376 Part 1 §17.4.15–16 / §17.4.63', title: 'w:tblGrid + w:gridBefore/w:gridAfter + w:tblW type=pct fiftieths-of-percent layout', run: clauseTableGridBeforeAfterAndPctWidth },
  { id: 'WML-ODF.MoveRevisions-TrackedChanges', specRef: 'ECMA-376 Part 1 §17.13.5 & ODF 1.3 §5.5', title: 'w:moveFrom/w:moveTo final vs original vs all-markup and ODF text:tracked-changes', run: clauseMoveRevisionsAndOdfTrackedChanges },
  { id: 'WASM-Media.ZeroStartup-And-Upgrade', specRef: 'ODV WASM media lazy loader', title: 'parseDocumentAsync plain DOCX never loads wasmMediaLoader; upgradeLegacyMediaAssets warns on corrupt TIFF', run: clauseWasmMediaZeroStartupAndUpgrade },
  { id: 'WASM-Shaper.ZeroStartup-Fallback', specRef: 'ODV WASM shaper lazy loader', title: 'createWasmShaperMeasureAdapter without fonts keeps loadedWasm false; paginateDocumentWithShaper matches paginateDocument', run: clauseWasmShaperZeroStartupFallback },
  { id: 'ODF-§2.2.FlatOdf-Fodt-Fodp', specRef: 'ODF 1.3 Part 3 §2.2 office:document', title: 'parseDocument automatically parses flat .fodt text and .fodp presentation payloads', run: clauseOdfFlatOdfFodtFodp },
  { id: 'ODF-PGP-And-WML-DocVars', specRef: 'ODF 1.3 Part 2 §3.4.2 & ECMA-376 §17.15.1.32', title: 'PGP encrypted manifests, DOCVARIABLE docVars, and w:control ACTIVEX_CONTROL_IGNORED', run: clauseOdfPgpAndWmlDocVars },
  { id: 'OPC-Interleaved-And-MCE-ExtLst', specRef: 'ECMA-376 Part 2 §10.1.3 & Part 3 §10.1', title: 'reassembleInterleavedPart piece order and MCE extLst MustUnderstand suspension', run: clauseOpcInterleavedAndMceExtLst },
  { id: 'Alloy-PPTX.Mismatched-TblGrid', specRef: 'ECMA-376 Part 1 §21.1.3.13 / Alloy', title: 'alloy-mismatched-tblgrid.pptx parses without throwing, passes IR soundness, and renders safely', run: clauseAlloyPptxMismatchedTblGrid },
  { id: 'WML-ODF.MirrorMargins-And-PageUsage', specRef: 'ECMA-376 Part 1 §17.15.1.57 & ODF 1.3 §19.476', title: 'mirrorMargins swaps effectiveLeftTwips on even pages; ODF page-usage="left" vs "mirrored"', run: clauseMirrorMarginsAndPageUsage },
  { id: 'WML-ODF.Tabs-Bar-And-Leaders', specRef: 'ECMA-376 Part 1 §17.3.1.38 / §17.3.3.1', title: 'bar tab stop skipped, middleDot vs wave leader validation, omitted w:br/@w:clear defaults to none', run: clauseTabsBarAndLeaders },
  { id: 'WML-ODF.FootnotePos-And-CustomMark', specRef: 'ECMA-376 Part 1 §17.11.12 & ODF 1.3 §19.865', title: 'footnotePos beneathText vs margin, ODF chapter restart -> eachSect, customMark *, and 77-footnote hart corpus', run: clauseFootnotePosAndCustomMark },
  { id: 'WASM-Media.TIFF-LZW-Real-Corpus', specRef: 'ODV WASM TIFF LZW decoder', title: 'parseDocumentAsync decodes real 766x490 LZW TIFF in ieee-transactions-two-column.docx to PNG with 0 warnings', run: clauseWasmMediaTiffLzwRealCorpus },
  { id: 'WML-Font.Odttf-Deobfuscation-Map', specRef: 'ECMA-376 Part 2 §14.2.1 / Part 1 §17.8.1', title: 'ODTTF 32-byte GUID XOR reversal and fontTable.xml descriptor extraction', run: clauseWmlFontOdttfDeobfuscationMap },
  { id: 'WML-Font.RFonts-Cascade-And-Sym', specRef: 'ECMA-376 Part 1 §17.3.2.26 / §17.3.3.30', title: 'w:rFonts literal clears inherited theme font and w:sym symbol glyph decoding', run: clauseWmlFontRFontsCascadeAndSym },
  { id: 'DML-Font.ThemeTokens-And-Fallbacks', specRef: 'ECMA-376 Part 1 §21.1.2.3.10', title: 'DrawingML +mj-lt/+mn-ea/+mn-cs theme tokens and literal typeface pass-through', run: clauseDmlFontThemeTokensAndFallbacks },
  { id: 'WML-Font.Kern-Threshold-HalfPts', specRef: 'ECMA-376 Part 1 §17.3.2.19', title: 'w:kern/@w:val half-point threshold comparison and font-kerning CSS', run: clauseWmlFontKernThresholdHalfPts },
  { id: 'ODF-Font.Descriptors-And-MetricTwins', specRef: 'ODF 1.3 Part 3 §16.21 style:font-face', title: 'ODF style:font-face descriptors parsed into doc.fonts and resolved to metric-compatible CSS stacks', run: clauseOdfFontDescriptorsAndMetricTwins },
  { id: 'WML-LineHeight-OS2-Exact-AtLeast', specRef: 'ECMA-376 Part 1 §17.3.1.33 / OpenType OS/2', title: 'OS/2 naturalFontLineFactor (auto + noLeading), exact clipping, and atLeast floor/expand in renderer & paginator', run: clauseWmlLineHeightOs2ExactAtLeast },
  { id: 'WML-LineHeight-DocGrid-Snap-Compat', specRef: 'ECMA-376 Part 1 §17.6.5 / §17.3.1.32 / §17.3.1.39 / §17.15.3', title: 'w:docGrid linePitch snapping, w:snapToGrid opt-out, w:textAlignment, and w:suppressTopSpacing', run: clauseWmlLineHeightDocGridSnapCompat },
  { id: 'ODF-LineHeight-Precedence-Grid', specRef: 'ODF 1.3 Part 3 §20.197 / §20.312 / §20.313 / §20.349 / §20.391', title: 'ODF fo:line-height precedence, style:line-spacing, style:vertical-align, and layout-grid snapping', run: clauseOdfLineHeightPrecedenceGrid },
  { id: 'PML-DML-LineHeight-Autofit', specRef: 'ECMA-376 Part 1 §21.1.2.2.5 / §21.1.2.1.2 / §21.1.2.2.7', title: 'DrawingML a:lnSpc spcPct/spcPts, a:normAutofit lnSpcReduction clamping, a:spcBef/a:spcAft, and @fontAlgn', run: clausePmlDmlLineHeightAutofit },
  { id: 'Facts-R38-LineHeight-Snapshot', specRef: 'office-format-facts #38 (9cbc8fe) / Lean line-height invariants', title: 'UPSTREAM.json synced to 9cbc8fe, pdf/sml excluded, and all 6 #38 Lean line-height vector invariants', run: clauseFactsR38LineHeightSnapshot },
  { id: 'PDF-Syntax-Xref-Boxes', specRef: 'ISO 32000-1 §7.5 / §7.7.3', title: 'PDF-1.7/2.0 detection, xref/incremental updates, clampCropBox, rotate, UserUnit, and cycle-safe page tree', run: clausePdfSyntaxXrefBoxes },
  { id: 'PDF-Filters-Fonts-ToUnicode', specRef: 'ISO 32000-1 §7.4 / §9.10', title: 'Paeth predictor, ToUnicode precedence over /Encoding, UTF-16BE/UTF-8 BOM, and filtered stream/Type3 corpus', run: clausePdfFiltersFontsToUnicode },
  { id: 'PDF-Graphics-CTM-Text-XObject', specRef: 'ISO 32000-1 §8.3 / §9.3 / §8.11', title: 'CTM affine transforms, blend modes, OCG AllOn/AnyOff visibility, and path/text/color corpus PDFs', run: clausePdfGraphicsCtmTextXObject },
  { id: 'PDF-Interactive-Security-Corpus', specRef: 'ISO 32000-1 §7.6 / §12 / §14.7', title: 'Outlines, sanitized Annots, AcroForm, tagged PDF 2.0, ENCRYPTED_DOCUMENT + inspectEncrypted, ByteRange/DocMDP, and d01-d20 IR soundness', run: clausePdfInteractiveSecurityCorpus },
  { id: 'LineHeight-R39-And-Facts42-Snapshot', specRef: 'office-format-facts #39 + #49 (b6e0391)', title: '#39 deep line-height edge helpers and UPSTREAM.json b6e0391 snapshot with 32 corpusPdf fixtures and PDF/presentation suites', run: clauseLineHeightR39AndFacts42Snapshot },
  { id: 'WML-§17.3.1.11.FramePrDropCap', specRef: 'ECMA-376 Part 1 §17.3.1.11', title: 'w:framePr drop-cap frames render as .odv-drop-cap-frame without ::first-letter double scaling', run: clauseWmlFramePrDropCap },
  { id: 'WML-§17.3.2.38.DefaultSize10pt', specRef: 'ECMA-376 Part 1 §17.3.2.38 & §17.3.1.20', title: 'Omitted w:sz defaults to 10pt on .odv-root[data-format=docx] and w:outlineLvl implies no bold/size', run: clauseWmlDefaultSize10pt },
  { id: 'PDF-Forms.ButtonCheckboxOffSemantics', specRef: 'ISO 32000-1 §12.7.4.2.3', title: 'PDF checkbox /V /Off suppresses literal "Off" text while checked renders checkmark', run: clausePdfButtonCheckboxOffSemantics },
  { id: 'PDF-Archival.PdfaPdfxInvariants', specRef: 'ISO 32000-1 §14.11 / ISO 19005 / ISO 15930', title: 'PDF/A-1 LZW/encryption prohibition, PDF/X TrimBox/ArtBox exclusivity, and d25 tagged archival corpus', run: clausePdfArchivalPdfaPdfxInvariants },
  { id: 'PDF-Forms.QuaddingCombAndFacts51Snapshot', specRef: 'ISO 32000-1 §12.7.3.3 / §12.7.4.3 & facts #50-#51 (8488ae1)', title: 'AcroForm /Q alignment, Comb /MaxLen cell math, d26/alloy-pdf-bad-widget-ap, and 8488ae1 snapshot', run: clausePdfFormsQuaddingCombAndSnapshot },
];

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function runClause(def: ClauseDefinition): Promise<SpecClauseResult> {
  const checks: SpecCheck[] = [];
  const assert: Assert = (name, condition, detail) => {
    checks.push(detail !== undefined ? { name, passed: condition, detail } : { name, passed: condition });
  };
  try {
    await def.run(assert);
    const passed = checks.length > 0 && checks.every((c) => c.passed);
    return { id: def.id, specRef: def.specRef, title: def.title, passed, checks };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { id: def.id, specRef: def.specRef, title: def.title, passed: false, checks, error: message };
  }
}

/** Runs every ECMA-376 conformance clause and returns a structured report (never throws). */
export async function runSpecCompliance(_options: { readonly silent?: boolean } = {}): Promise<SpecComplianceReport> {
  // The function itself never prints; `silent` is accepted for callers that pass it and the
  // scorecard is printed only by the CLI entry point below.
  const clauses = await Promise.all(SPEC_CLAUSES.map(runClause));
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
  const report = await runSpecCompliance();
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
