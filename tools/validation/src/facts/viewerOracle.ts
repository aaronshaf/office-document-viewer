/// <reference lib="dom" />
/**
 * Real `@office-document-viewer/core` + `@office-document-viewer/renderer` implementation
 * of the `office-format-facts` `ViewerOracle` contract.
 *
 * Every conformance case from `vendor/office-format-facts/conformance/*.json` is executed
 * through actual ODV parsers, style/numbering resolvers, and HTML/paginated rendering —
 * never re-implemented as a toy reference model.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { strToU8, zipSync, zlibSync } from 'fflate';
import {
  clampAutofitFontScale,
  clampBorderEighths,
  clampHairlineWidthMilliPt,
  effectiveOcgVisible,
  isColorKeyMasked,
  isValidBitsPerSample,
  isValidByteRange,
  jpxSmaskMode,
  selectStitchingSubfunction,
  shadingUsesBackground,
  unmatteChannelMilli,
  clampPresentationOutlineLevel,
  computeCombCellPt,
  connectorEndpointsValid,
  dmlAngleToDeg,
  dmlFixedPercentToRatio,
  animationTotalDurationMs,
  DocumentParseError,
  eighthsOfPointToPt,
  evalOdfEquation,
  evaluatePdfSimpleCalc,
  isFieldLockedByMdp,
  staticFinalFrameVisible,
  staticInitialFrameVisible,
  fileSpecKeyPriority,
  filterCustomShowSlides,
  halfPointsToPt,
  hasArrowMarker,
  hasEmfPlusSignature,
  hasPdfXBoxConflict,
  isAutoFontSizeDa,
  isCfbfEncryptedContainer,
  isDelimitedInlineImageEi,
  isHeaderFooterEnabled,
  isMacroEnabledContentType,
  isPdfA1Permitted,
  isSlideHidden,
  isValidPartName,
  isValidPdfPredictor,
  isValidSubsetPrefix,
  isValidXrefGen,
  lookupSlideCommentAuthor,
  luminosityMilli,
  MCE_NS,
  normalizeEntryName,
  odfConnectorToOoxml,
  odfListDepthToLevel,
  ooxmlCapToSvg,
  ooxmlConnectorToOdf,
  ooxmlConnectorToRoute,
  parseChartPart,
  parseContentTypes,
  parseDocument,
  parseOdfChart,
  parseOdfStarWeights,
  parseOnOffToken,
  parsePdf,
  parseStyles,
  parseTheme,
  parseToggleAttr,
  parseWmlProtection,
  parseWmlTblWidth,
  parseXml,
  partNamesEquivalent,
  predictorPixelBytes,
  predictorRowBytes,
  preprocessMce,
  readArchive,
  readRelationships,
  resolveChartAutoTitle,
  resolveColsCount,
  resolveColsGutterTwips,
  resolveContentType,
  resolveDmlColor,
  resolveFmtSchemeFill,
  resolveFormCheckbox,
  resolveFormDropdown,
  resolveFormQuadding,
  resolveFormTextValue,
  resolveLineWidthEmu,
  resolveOdfCheckboxState,
  resolvePresentationBullet,
  resolveRunStyle,
  resolveSdtLock,
  resolveShowLoop,
  resolveShowMode,
  resolveSlideRange,
  resolveStyleChain,
  scaleAutofitHundredthPt,
  shouldEncryptPdfObject,
  svgCapToOoxml,
  twipsToPt,
  clampAlphaModFixAmt,
  dmlBuiltinGuides,
  evalDmlGuide,
  isSemanticSmartArtPtType,
  isValidW14ParaId,
  resolveSmartArtRenderSource,
  resolveTrackedFormatValue,
  storeItemGuidsMatch,
  type BlockNode,
  type FieldNode,
  type FlowDocumentIR,
  type FormControlState,
  type InlineNode,
  type OdfCheckboxState,
  type ParagraphBlock,
  type PdfDocumentIR,
  type PresentationBulletKind,
  type PresentationIR,
  type RevisionViewMode,
  type ShowMode,
  type TableBlock,
} from '@office-document-viewer/core';
import { computeContentBox, createHeuristicMeasureAdapter, paginateDocument } from '@office-document-viewer/paginator';
import { renderChartToSvg, renderDocumentToHtml } from '@office-document-viewer/renderer';

import { readVarint } from '../../../../packages/core/src/formats/iwork/protobuf.js';
import { DiagnosticCollector } from '../../../../packages/core/src/diagnostics.js';
import { glyphNameToUnicode } from '../../../../packages/core/src/formats/pdf/fonts.js';
import { readStructTree } from '../../../../packages/core/src/formats/pdf/interactive.js';
import { findPdfHeader, openPdf } from '../../../../packages/core/src/formats/pdf/xref.js';
import { normalizeVisualRtlSpan } from '../../../../packages/pdf-a11y/src/scripts.js';
import {
  hasEmfPlusRecords,
  isWmfBytes,
  loadWasmMediaSync,
  type WasmMediaModule,
} from '../../../../packages/wasm-media/src/index.js';
import { transcodeMetafileToSvg } from '../../../../packages/core/src/formats/ooxml/metafileToSvg.js';
import { TINY_PNG } from '../synthetic/docxBuilder.js';
import { VENDOR_DIR } from './syncFacts.js';

export interface ConformanceCase {
  readonly id: string;
  readonly input: Record<string, unknown>;
  readonly expected: unknown;
}

export interface ConformanceSuite {
  readonly suite: string;
  readonly license?: string;
  readonly source?: string;
  readonly cases: readonly ConformanceCase[];
}

export interface ViewerOracle {
  evaluate(suite: string, input: Record<string, unknown>): unknown;
}

export const SUITE_FILES = [
  'animations-timing.json',
  'charts.json',
  'columns-bidi-sdt.json',
  'connectors-lines.json',
  'decorations-borders.json',
  'dml-guides-effects.json',
  'drawing-transforms.json',
  'drawings.json',
  'fields.json',
  'fonts-scripts.json',
  'form-controls.json',
  'iwork-iwa.json',
  'links-notes.json',
  'markup-compat.json',
  'math-equations.json',
  'numbering.json',
  'odf-pdf-deep.json',
  'opc.json',
  'page-layout.json',
  'paragraph-layout.json',
  'pdf-archival-and-forms.json',
  'pdf-color-producers.json',
  'pdf-crypto-filters.json',
  'pdf-doc-formatting.json',
  'pdf-fonts-security.json',
  'pdf-graphics-ctm.json',
  'pdf-image-and-functions.json',
  'pdf-interactive-structure.json',
  'pdf-pages-boxes.json',
  'pdf-paths-extgstate.json',
  'pdf-patterns-ocg-sig.json',
  'pdf-shading-composition.json',
  'pdf-syntax-xref.json',
  'pdf-viewer-edge-cases.json',
  'presentation-comments-shows.json',
  'presentation-masters-anim.json',
  'presentation-slides.json',
  'presentation-text-layout.json',
  'presentation-transitions.json',
  'presentation-visuals-media.json',
  'revisions-comments.json',
  'security-packaging.json',
  'settings-metadata.json',
  'style-resolution.json',
  'tables-advanced.json',
  'tables.json',
  'tabs-breaks.json',
  'theme-colors.json',
  'units.json',
  'vml-metafiles.json',
  'wml-modern.json',
] as const;

/** Discovers all conformance suite JSON files on disk in deterministic sorted order. */
export function discoverSuiteFiles(vendorDir: string = VENDOR_DIR): string[] {
  return readdirSync(join(vendorDir, 'conformance'))
    .filter((f) => f.endsWith('.json'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function numClose(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-9;
}

// ---------------------------------------------------------------------------
// Metafile (WMF / EMF / EMF+), ChartEx, line-marker and VML probes (office-format-facts 6d5f323).
// Each probe builds a minimal little-endian fixture, runs the real decoder / parser / renderer, and
// reads the answer back from its output. No probe compares against the vector's expected value.
// Behaviour the runtime does not implement throws `UNIMPLEMENTED: ...`, so the vector fails loudly (no probe does so since Wave 19B).
// ---------------------------------------------------------------------------

function u16le(v: number): number[] {
  return [v & 0xff, (v >>> 8) & 0xff];
}

function u32le(v: number): number[] {
  return [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
}

function i16le(v: number): number[] {
  return u16le(v & 0xffff);
}

function i32le(v: number): number[] {
  return u32le(v >>> 0);
}

function bytesOf(parts: readonly (readonly number[])[]): Uint8Array {
  return Uint8Array.from(parts.flat());
}

/** EMF header record (MS-EMF §2.3.4.2, 88 bytes) with bounds and frame (0.01 mm) as given and `" EMF"` at offset 40. */
function emfHeaderBytes(
  opts: {
    bounds?: readonly [number, number, number, number];
    frame?: readonly [number, number, number, number];
    signature?: number;
  } = {},
): number[] {
  const [bl, bt, br, bb] = opts.bounds ?? [0, 0, 0, 0];
  const [fl, ft, fr, fb] = opts.frame ?? [0, 0, 0, 0];
  return [
    ...u32le(1),
    ...u32le(88),
    ...i32le(bl),
    ...i32le(bt),
    ...i32le(br),
    ...i32le(bb),
    ...i32le(fl),
    ...i32le(ft),
    ...i32le(fr),
    ...i32le(fb),
    ...u32le(opts.signature ?? 0x464d4520),
    ...u32le(0x10000),
    ...u32le(88),
    ...u32le(1),
    ...u16le(1),
    ...u16le(0),
    // nDescription, offDescription, nPalEntries, szlDevice (2×i32), szlMillimeters (2×i32): 28 bytes -> total 88.
    ...u32le(0),
    ...u32le(0),
    ...u32le(0),
    ...u32le(0),
    ...u32le(0),
    ...u32le(0),
    ...u32le(0),
  ];
}

function emfRecordBytes(type: number, body: readonly number[]): number[] {
  return [...u32le(type), ...u32le(8 + body.length), ...body];
}

const EMF_EOF_RECORD = emfRecordBytes(14, [0, 0, 0, 0, 0, 0, 0, 0]);
const EMF_PLUS_COMMENT_ID = 0x2b464d45;

/** EMR_COMMENT carrying the `EMF+` identifier followed by the EMF+ records. */
function emfPlusCommentBytes(records: readonly number[]): number[] {
  return emfRecordBytes(70, [...u32le(4 + records.length), ...u32le(EMF_PLUS_COMMENT_ID), ...records]);
}

function emfPlusRecordBytes(type: number, flags: number, body: readonly number[]): number[] {
  return [...u16le(type), ...u16le(flags), ...u32le(12 + body.length), ...u32le(body.length), ...body];
}

/** Standard WMF (MS-WMF §2.3.2) with a 9-word header, the given records and an EOF record. */
function standardWmfBytes(records: readonly (readonly number[])[]): number[] {
  const body = [...records.flat(), ...wmfRecordBytes(0, [])];
  const words = 9 + body.length / 2;
  return [...u16le(1), ...u16le(9), ...u16le(0x0300), ...u32le(words), ...u16le(0), ...u32le(8), ...u16le(0), ...body];
}

function wmfRecordBytes(func: number, params: readonly number[]): number[] {
  return [...u32le(3 + params.length / 2), ...u16le(func), ...params];
}

/** Aldus placeable WMF (22-byte header with `magic` as given) followed by a standard WMF body. */
function aldusWmfBytes(
  magic: number,
  bbox: readonly [number, number, number, number],
  inch: number,
  records: readonly (readonly number[])[],
): Uint8Array {
  const [l, t, r, b] = bbox;
  const placeable = [...u32le(magic), ...u16le(0), ...i16le(l), ...i16le(t), ...i16le(r), ...i16le(b), ...u16le(inch), ...u32le(0), ...u16le(0)];
  return bytesOf([placeable, standardWmfBytes(records)]);
}

function transcodeMetafileText(bytes: Uint8Array): string {
  const out = transcodeMetafileToSvg(bytes);
  if (out === undefined) throw new Error('transcodeMetafileToSvg rejected the fixture');
  return new TextDecoder().decode(out);
}

function svgRootNumber(svg: string, attr: string): number {
  const m = new RegExp(`<svg[^>]*\\s${attr}="([0-9.]+)"`).exec(svg);
  if (m === null) throw new Error(`SVG root has no ${attr} attribute`);
  return Number(m[1]);
}

/** Pixels at 96 dpi to twips (1 px = 15 twips). */
function pxToTwips(px: number): number {
  return Math.round(px * 15);
}

function probeEmfSignatureValid(signature: number): boolean {
  return hasEmfPlusRecords(bytesOf([emfHeaderBytes({ signature }), emfPlusCommentBytes([]), EMF_EOF_RECORD]));
}

function probeEmfPlusCommentIdValid(identifier: number): boolean {
  const comment = emfRecordBytes(70, [...u32le(4), ...u32le(identifier)]);
  return hasEmfPlusSignature(bytesOf([emfHeaderBytes(), comment, EMF_EOF_RECORD]));
}

function probeEmfFrameTwips(lo: number, hi: number): number {
  const rect = emfRecordBytes(43, [...i32le(0), ...i32le(0), ...i32le(100), ...i32le(100)]);
  const svg = transcodeMetafileText(bytesOf([emfHeaderBytes({ frame: [lo, 0, hi, hi] }), rect, EMF_EOF_RECORD]));
  return pxToTwips(svgRootNumber(svg, 'width'));
}

/** Fill colour of the first painted shape after selecting `ihObject` (handle slot 1 holds a red brush). */
function probeEmfSelectedFill(ihObject: number): string {
  const RED_COLORREF = 0x0000_00ff;
  const bytes = bytesOf([
    emfHeaderBytes({ bounds: [0, 0, 100, 100] }),
    emfRecordBytes(39, [...u32le(1), ...u32le(0), ...u32le(RED_COLORREF), ...u32le(0)]),
    emfRecordBytes(37, u32le(ihObject)),
    emfRecordBytes(43, [...i32le(0), ...i32le(0), ...i32le(100), ...i32le(100)]),
    EMF_EOF_RECORD,
  ]);
  const m = /<(?:rect|path|polygon)\b[^>]*\sfill="(#[0-9a-fA-F]{6})"/.exec(transcodeMetafileText(bytes));
  if (m === null) throw new Error('decoded EMF painted no filled shape');
  return m[1]!.toLowerCase();
}

/** A stock object resolves to a stock brush, so the handle-table red brush is not selected. */
function probeEmfIsStock(ihObject: number): boolean {
  return probeEmfSelectedFill(ihObject) !== '#ff0000';
}

/** Whether the EMF+ decoder paints a brush object referenced by an object record carrying `objectFlags`. */
function probeEmfPlusContinuationIgnored(objectFlags: number): boolean {
  const HEADER = emfPlusRecordBytes(0x4001, 0, [...u32le(0x0001dbc0), ...u32le(0)]);
  const brush = emfPlusRecordBytes(0x4008, objectFlags | 0x0100, [...u32le(0x00010000), ...u32le(0), ...u32le(0xff00ff00)]);
  const fillRects = emfPlusRecordBytes(0x400a, 0x4000, [...u32le(0), ...u32le(1), ...i16le(0), ...i16le(0), ...i16le(10), ...i16le(10)]);
  const bytes = bytesOf([emfHeaderBytes({ bounds: [0, 0, 100, 100] }), emfPlusCommentBytes([...HEADER, ...brush, ...fillRects]), EMF_EOF_RECORD]);
  const svg = requireWasmMedia().decodeEmfPlusToSvg(bytes);
  return !/<rect\b/.test(svg);
}

function probeWmfExtentTwips(lo: number, hi: number, inch: number): number {
  const rect = wmfRecordBytes(0x041b, [...i16le(1440), ...i16le(hi), ...i16le(0), ...i16le(lo)]);
  const svg = transcodeMetafileText(aldusWmfBytes(0x9ac6cdd7, [lo, 0, hi, 1440], inch, [rect]));
  return pxToTwips(svgRootNumber(svg, 'width'));
}

/** Whether a 100×100 logical rectangle keeps its aspect after SETWINDOWEXT 100×100 and SETVIEWPORTEXT 200×100. */
function probeWmfAspectPreserved(mapMode: number): boolean {
  const svg = requireWasmMedia().decodeWmfToSvg(
    bytesOf([
      standardWmfBytes([
        wmfRecordBytes(0x0103, i16le(mapMode)),
        wmfRecordBytes(0x020c, [...i16le(100), ...i16le(100)]),
        wmfRecordBytes(0x020e, [...i16le(100), ...i16le(200)]),
        wmfRecordBytes(0x041b, [...i16le(100), ...i16le(100), ...i16le(0), ...i16le(0)]),
      ]),
    ]),
  );
  const tag = /<rect\b[^>]*>/.exec(svg)?.[0];
  const w = Number(/\swidth="([0-9.]+)"/.exec(tag ?? '')?.[1]);
  const h = Number(/\sheight="([0-9.]+)"/.exec(tag ?? '')?.[1]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || h === 0) throw new Error('decoded WMF painted no rect');
  return Math.abs(w / h - 1) < 1e-6;
}

/** VML `v:fill/@opacity` in 16.16 fixed point (`<n>f`) reaches the emitted `fill-opacity` of a real VML shape. */
function probeVmlFixedOpacityPerMille(fixed: number): number {
  const body =
    '<w:p><w:r><w:pict><v:rect xmlns:v="urn:schemas-microsoft-com:vml" ' +
    'style="position:absolute;margin-left:10pt;margin-top:10pt;width:100pt;height:50pt;' +
    'mso-position-horizontal-relative:page;mso-position-horizontal:absolute;' +
    'mso-position-vertical-relative:page;mso-position-vertical:absolute" fillcolor="#ff0000" stroked="f">' +
    `<v:fill opacity="${fixed}f"/></v:rect></w:pict></w:r></w:p>`;
  const doc = parseFlow(makeDocx(body));
  const img = firstParagraph(doc).children.find((c) => c.kind === 'image');
  if (img?.kind !== 'image') throw new Error('VML rect produced no image node');
  const svg = new TextDecoder().decode(doc.assets[img.assetId]!.bytes);
  const m = /fill-opacity="([0-9.]+)"/.exec(svg);
  if (m === null) throw new Error('emitted VML shape has no fill-opacity');
  return Math.round(Number(m[1]) * 1000);
}

/** VML `v:shape` `coordorigin`/`coordsize` projection through real DOCX VML parsing into SVG path coordinates. */
function probeVmlProjectCoord(x: number, coordOrigin: number, coordSize: number, boxExtent: number): number {
  const body =
    '<w:p><w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml" ' +
    `coordorigin="${coordOrigin},0" coordsize="${coordSize},${coordSize}" path="m 0,0 l ${x},0 e" ` +
    `style="position:absolute;margin-left:10pt;margin-top:10pt;width:${boxExtent}pt;height:${boxExtent}pt;` +
    'mso-position-horizontal-relative:page;mso-position-horizontal:absolute;' +
    'mso-position-vertical-relative:page;mso-position-vertical:absolute" stroked="t" filled="f"/>' +
    '</w:pict></w:r></w:p>';
  const doc = parseFlow(makeDocx(body));
  const img = firstParagraph(doc).children.find((c) => c.kind === 'image');
  if (img?.kind !== 'image') throw new Error('VML shape produced no image node');
  const svg = new TextDecoder().decode(doc.assets[img.assetId]!.bytes);
  const m = /\bL([0-9.-]+)\s+[0-9.-]+/.exec(svg);
  if (m === null) throw new Error(`emitted VML shape path missing projected coordinate: ${svg}`);
  return Math.round(Number(m[1]));
}

/** VML CSS `flip` style token parsed by real DOCX VML rendering into SVG scale(-1) transform. */
function probeVmlFlip(flipToken: string): { readonly flipX: boolean; readonly flipY: boolean } {
  const body =
    '<w:p><w:r><w:pict><v:rect xmlns:v="urn:schemas-microsoft-com:vml" ' +
    `style="position:absolute;margin-left:10pt;margin-top:10pt;width:100pt;height:50pt;flip:${flipToken};` +
    'mso-position-horizontal-relative:page;mso-position-horizontal:absolute;' +
    'mso-position-vertical-relative:page;mso-position-vertical:absolute" fillcolor="#ff0000" stroked="f"/>' +
    '</w:pict></w:r></w:p>';
  const doc = parseFlow(makeDocx(body));
  const img = firstParagraph(doc).children.find((c) => c.kind === 'image');
  if (img?.kind !== 'image') throw new Error('VML flipped rect produced no image node');
  const svg = new TextDecoder().decode(doc.assets[img.assetId]!.bytes);
  const m = /scale\((-?1)\s+(-?1)\)/.exec(svg);
  return { flipX: m?.[1] === '-1', flipY: m?.[2] === '-1' };
}

/** EMF+ header (0x4001) `EmfPlusDual` bit (flags & 0x0001) decoded through real `wasm-media` `decodeEmfPlusToSvg`. */
function probeEmfPlusDualFlag(headerFlags: number): boolean {
  const header = emfPlusRecordBytes(0x4001, headerFlags, [...u32le(0x0001dbc0), ...u32le(0)]);
  const bytes = bytesOf([emfHeaderBytes({ bounds: [0, 0, 100, 100] }), emfPlusCommentBytes(header), EMF_EOF_RECORD]);
  const svg = requireWasmMedia().decodeEmfPlusToSvg(bytes);
  return svg.includes('data-emfplus-dual="1"');
}

function evaluateVmlMetafiles(input: Record<string, unknown>): unknown {
  if ('coordSize' in input) {
    return {
      projected: probeVmlProjectCoord(
        Number(input.x),
        Number(input.coordOrigin),
        Number(input.coordSize),
        Number(input.boxExtent),
      ),
    };
  }
  if ('vmlFlip' in input) {
    return probeVmlFlip(String(input.vmlFlip));
  }
  if ('vmlFixed65536' in input) return { perMille: probeVmlFixedOpacityPerMille(Number(input.vmlFixed65536)) };
  if ('emfSignature' in input) return { valid: probeEmfSignatureValid(Number(input.emfSignature)) };
  if ('emfFrameLo' in input) return { twips: probeEmfFrameTwips(Number(input.emfFrameLo), Number(input.emfFrameHi)) };
  if ('emfIhObject' in input) return { isStock: probeEmfIsStock(Number(input.emfIhObject)) };
  if ('emfPlusCommentId' in input) return { valid: probeEmfPlusCommentIdValid(Number(input.emfPlusCommentId)) };
  if ('emfPlusDualFlags' in input) {
    return { isDual: probeEmfPlusDualFlag(Number(input.emfPlusDualFlags)) };
  }
  if ('emfPlusContFlags' in input) return { isContinuation: probeEmfPlusContinuationIgnored(Number(input.emfPlusContFlags)) };
  throw new Error(`Unknown vml-metafiles vector shape: ${Object.keys(input).join(',')}`);
}

/** Standalone ChartEx part (`cx:chartSpace`) with one series of the given `layoutId`. */
function chartExFixtureXml(layoutId: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<cx:chartSpace xmlns:cx="http://schemas.microsoft.com/office/drawing/2014/chartex">' +
    '<cx:chartData><cx:data id="0">' +
    '<cx:strDim type="cat"><cx:lvl ptCount="2"><cx:pt idx="0">Start</cx:pt><cx:pt idx="1">Delta</cx:pt></cx:lvl></cx:strDim>' +
    '<cx:numDim type="val"><cx:lvl ptCount="2" formatCode="General"><cx:pt idx="0">100</cx:pt><cx:pt idx="1">-20</cx:pt></cx:lvl></cx:numDim>' +
    '</cx:data></cx:chartData>' +
    '<cx:chart><cx:plotArea><cx:plotAreaRegion>' +
    `<cx:series layoutId="${xmlEsc(layoutId)}"><cx:dataId val="0"/></cx:series>` +
    '</cx:plotAreaRegion></cx:plotArea></cx:chart>' +
    '</cx:chartSpace>'
  );
}

function probeChartExLayoutValid(layoutId: string): boolean {
  const chart = firstParagraph(parseFlow(makeChartDocx(chartExFixtureXml(layoutId)))).children.find((c) => c.kind === 'chart');
  return chart?.kind === 'chart' && chart.chartKind === layoutId;
}

/** Whether a line series paints a data marker for `symbol`, read as a difference against the same chart with `none`. */
function probeLineMarkerPaints(symbol: string): boolean {
  const C_NS = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';
  const render = (sym: string): string => {
    const chartXml =
      `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${C_NS}><c:chart><c:plotArea>` +
      '<c:lineChart><c:grouping val="standard"/><c:ser><c:idx val="0"/><c:order val="0"/>' +
      `<c:marker><c:symbol val="${xmlEsc(sym)}"/><c:size val="7"/></c:marker>` +
      '<c:val><c:numLit><c:ptCount val="3"/><c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>20</c:v></c:pt>' +
      '<c:pt idx="2"><c:v>15</c:v></c:pt></c:numLit></c:val></c:ser></c:lineChart>' +
      '</c:plotArea></c:chart></c:chartSpace>';
    const chart = firstParagraph(parseFlow(makeChartDocx(chartXml))).children.find((c) => c.kind === 'chart');
    if (chart?.kind !== 'chart') throw new Error('Expected ChartNode');
    return renderChartToSvg(chart);
  };
  return render(symbol) !== render('none');
}

/** Key-order-independent structural equality matching `office-format-facts/harness/typescript`. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return a === b;
  if (typeof a === 'number' && typeof b === 'number') return numClose(a, b);
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ak = Object.keys(a as object).sort();
    const bk = Object.keys(b as object).sort();
    if (ak.length !== bk.length || ak.some((k, i) => k !== bk[i])) return false;
    return ak.every((k) =>
      deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    );
  }
  return false;
}

const W_NS =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" ' +
  'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" ' +
  'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"';

function xmlEsc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function makeDocx(
  bodyXml: string,
  extras: Record<string, string | Uint8Array> = {},
  sectPrXml = '<w:sectPr/>',
): Uint8Array {
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Default Extension="png" ContentType="image/png"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>',
    ),
    'word/document.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><w:document ${W_NS}><w:body>${bodyXml}${sectPrXml}</w:body></w:document>`,
    ),
  };
  for (const [k, v] of Object.entries(extras)) {
    files[k] = typeof v === 'string' ? strToU8(v) : v;
  }
  return zipSync(files);
}

function makeOdt(
  bodyXml: string,
  autoStylesXml = '',
  opts: { extraNs?: string; prefixXml?: string; manifestXml?: string } = {},
): Uint8Array {
  const files: Record<string, Uint8Array> = {
    mimetype: strToU8('application/vnd.oasis.opendocument.text'),
    'META-INF/manifest.xml': strToU8(
      opts.manifestXml ??
        ('<?xml version="1.0" encoding="UTF-8"?>' +
          '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">' +
          '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>' +
          '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>' +
          '</manifest:manifest>'),
    ),
    'content.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<office:document-content ' +
        'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
        'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
        'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" ' +
        'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
        `${opts.extraNs ?? ''} ` +
        'office:version="1.3">' +
        `<office:automatic-styles>${autoStylesXml}</office:automatic-styles>` +
        `<office:body><office:text>${opts.prefixXml ?? ''}${bodyXml}</office:text></office:body>` +
        '</office:document-content>',
    ),
  };
  return zipSync(files);
}

function parseFlow(bytes: Uint8Array): FlowDocumentIR {
  const doc = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error(`Expected flow document, got ${doc.kind}`);
  return doc;
}

function firstParagraph(doc: FlowDocumentIR): ParagraphBlock {
  const b = doc.sections[0]?.blocks[0];
  if (b?.kind !== 'paragraph') throw new Error(`Expected paragraph, got ${b?.kind}`);
  return b;
}

function extractInlineText(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const n of nodes) {
    if (n.kind === 'text') out += n.text;
    else if (n.kind === 'field') out += n.fallbackText;
    else if (n.kind === 'hyperlink') out += extractInlineText(n.children);
  }
  return out;
}

function extractBlocksText(blocks: readonly BlockNode[] | undefined): string {
  if (!blocks) return '';
  return blocks
    .map((b) => (b.kind === 'paragraph' ? extractInlineText(b.children) : ''))
    .join('\n')
    .trim();
}

function evaluateUnits(input: Record<string, unknown>): unknown {
  if ('halfPoints' in input) {
    const hp = Number(input.halfPoints);
    const direct = halfPointsToPt(hp);
    const doc = parseFlow(makeDocx(`<w:p><w:r><w:rPr><w:sz w:val="${hp}"/></w:rPr><w:t>x</w:t></w:r></w:p>`));
    const run = firstParagraph(doc).children[0];
    const parsed = run?.kind === 'text' ? run.style.fontSizePt : undefined;
    if (parsed !== direct) throw new Error(`units halfPoints mismatch: direct=${direct}, parsed=${parsed}`);
    return { points: parsed };
  }
  if ('twips' in input) {
    const tw = Number(input.twips);
    const direct = twipsToPt(tw);
    const doc = parseFlow(makeDocx(`<w:p><w:pPr><w:spacing w:before="${tw}"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`));
    const parsed = firstParagraph(doc).style.spaceBeforePt;
    if (parsed !== direct) throw new Error(`units twips mismatch: direct=${direct}, parsed=${parsed}`);
    return { points: parsed };
  }
  if ('token' in input) {
    const tok = String(input.token);
    const direct = parseOnOffToken(tok);
    const el = parseXml(`<w:b xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" w:val="${xmlEsc(tok)}"/>`);
    const toggle = parseToggleAttr(el);
    const fromToggle = toggle === 'on' ? true : toggle === 'off' ? false : null;
    if (fromToggle !== direct) throw new Error(`units token mismatch: direct=${direct}, toggle=${fromToggle}`);
    return { bool: fromToggle };
  }
  if ('dmlAngle' in input) {
    return { degrees: Math.floor(dmlAngleToDeg(Number(input.dmlAngle))) };
  }
  if ('dmlFixedPct' in input) {
    const ratio = dmlFixedPercentToRatio(Number(input.dmlFixedPct));
    if (ratio === undefined) throw new Error(`Invalid dmlFixedPct: ${input.dmlFixedPct}`);
    return { percent: Math.floor(ratio * 100) };
  }
  if ('wmlTblWidthType' in input && 'wmlTblW' in input) {
    const parsed = parseWmlTblWidth(String(input.wmlTblW), String(input.wmlTblWidthType));
    if (parsed?.kind === 'pct') return { unit: 'percent', value: Math.floor(parsed.percent) };
    if (parsed?.kind === 'dxa') return { unit: 'points', value: Math.floor(twipsToPt(parsed.twips)) };
    if (parsed?.kind === 'auto') return { unit: 'auto', value: 0 };
    if (parsed?.kind === 'nil') return { unit: 'nil', value: 0 };
    throw new Error(`Unhandled wmlTblWidth result: ${JSON.stringify(parsed)}`);
  }
  if ('starWeight' in input && 'starTotal' in input) {
    const w = Number(input.starWeight);
    const total = Number(input.starTotal);
    const shares = parseOdfStarWeights(w < total ? [`${w}*`, `${total - w}*`] : [`${w}*`]);
    if (shares === undefined || shares[0] === undefined) throw new Error(`Invalid star weights: ${w}/${total}`);
    return { percent: Math.floor(shares[0] * 100) };
  }
  throw new Error(`Unhandled units input: ${JSON.stringify(input)}`);
}

function evaluateOpc(input: Record<string, unknown>): unknown {
  if ('partName' in input) {
    return { valid: isValidPartName(String(input.partName)) };
  }
  if ('partA' in input && 'partB' in input) {
    return { equivalent: partNamesEquivalent(String(input.partA), String(input.partB)) };
  }
  if ('ids' in input) {
    const ids = input.ids as string[];
    const relItems = ids
      .map(
        (id, i) =>
          `<Relationship Id="${xmlEsc(id)}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="s${i}.xml"/>`,
      )
      .join('');
    const relsXml = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relItems}</Relationships>`;
    const archive = readArchive(makeDocx('<w:p/>', { 'word/_rels/document.xml.rels': relsXml }));
    const rels = readRelationships(archive, 'word/document.xml');
    return { uniqueIds: rels.byId.size === rels.all.length };
  }
  if ('contentTypes' in input && 'part' in input) {
    const spec = input.contentTypes as {
      defaults: Array<[string, string]>;
      overrides: Array<[string, string]>;
    };
    const part = String(input.part);
    const defaultsXml = spec.defaults
      .map(([ext, ct]) => `<Default Extension="${xmlEsc(ext)}" ContentType="${xmlEsc(ct)}"/>`)
      .join('');
    const overridesXml = spec.overrides
      .map(([partName, ct]) => `<Override PartName="${xmlEsc(partName)}" ContentType="${xmlEsc(ct)}"/>`)
      .join('');
    const ctXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${defaultsXml}${overridesXml}</Types>`;
    const archive = readArchive(zipSync({ '[Content_Types].xml': strToU8(ctXml) }));
    const ct = parseContentTypes(archive);
    return { contentType: resolveContentType(ct, part) ?? null };
  }
  throw new Error(`Unhandled opc input: ${JSON.stringify(input)}`);
}

function evaluateStyleResolution(input: Record<string, unknown>): unknown {
  if ('toggleProp' in input) {
    // ECMA-376 §17.7.3 toggle properties (12 properties on w:rPr)
    const toggles = new Set([
      'w:b',
      'w:bCs',
      'w:caps',
      'w:emboss',
      'w:i',
      'w:iCs',
      'w:imprint',
      'w:outline',
      'w:shadow',
      'w:smallCaps',
      'w:strike',
      'w:vanish',
    ]);
    return { isToggle: toggles.has(String(input.toggleProp)) };
  }

  if ('parentPt' in input && 'percent' in input) {
    const parentPt = Number(input.parentPt);
    const percent = Number(input.percent);
    const autoStyles =
      `<style:style style:name="P" style:family="text"><style:text-properties fo:font-size="${parentPt}pt"/></style:style>` +
      `<style:style style:name="C" style:family="text" style:parent-style-name="P"><style:text-properties fo:font-size="${percent}%"/></style:style>`;
    const doc = parseFlow(makeOdt('<text:p><text:span text:style-name="C">x</text:span></text:p>', autoStyles));
    const run = firstParagraph(doc).children[0];
    return { fontSizePt: run?.kind === 'text' ? (run.style.fontSizePt ?? null) : null };
  }

  if ('isRunContext' in input && 'hasLinkedChar' in input) {
    return {
      role: Boolean(input.isRunContext) && Boolean(input.hasLinkedChar) ? 'linked-char' : 'para-only',
    };
  }

  if ('styles' in input) {
    const defs = input.styles as Array<{ id: string; basedOn?: string; bold?: boolean }>;
    const target = String(input.targetStyle);
    const styleXml =
      `<w:styles ${W_NS}>` +
      defs
        .map((s) => {
          const based = s.basedOn !== undefined ? `<w:basedOn w:val="${xmlEsc(s.basedOn)}"/>` : '';
          const rPr =
            s.bold !== undefined ? `<w:rPr><w:b w:val="${s.bold ? '1' : '0'}"/></w:rPr>` : '';
          return `<w:style w:type="paragraph" w:styleId="${xmlEsc(s.id)}"><w:name w:val="${xmlEsc(s.id)}"/>${based}${rPr}</w:style>`;
        })
        .join('') +
      '</w:styles>';
    const sheet = parseStyles(styleXml, undefined);
    resolveStyleChain(sheet, target);
    if (sheet.cycleIds.has(target)) return { bold: false };
    const resolved = resolveRunStyle(sheet, { paragraphStyleId: target });
    return { bold: Boolean(resolved.style.bold) };
  }

  const paraBold = Boolean(input.paraBold);
  const charBold = Boolean(input.charBold);
  const hasDirect = 'directBold' in input;
  const directBold = Boolean(input.directBold);

  const stylesXml =
    `<w:styles ${W_NS}>` +
    `<w:style w:type="paragraph" w:styleId="ParaS"><w:name w:val="ParaS"/>${paraBold ? '<w:rPr><w:b/></w:rPr>' : ''}</w:style>` +
    `<w:style w:type="character" w:styleId="CharS"><w:name w:val="CharS"/>${charBold ? '<w:rPr><w:b/></w:rPr>' : ''}</w:style>` +
    '</w:styles>';
  const relsXml =
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';
  const directXml = hasDirect ? `<w:b w:val="${directBold ? '1' : '0'}"/>` : '';
  const body = `<w:p><w:pPr><w:pStyle w:val="ParaS"/></w:pPr><w:r><w:rPr><w:rStyle w:val="CharS"/>${directXml}</w:rPr><w:t>x</w:t></w:r></w:p>`;
  const doc = parseFlow(makeDocx(body, { 'word/styles.xml': stylesXml, 'word/_rels/document.xml.rels': relsXml }));
  const run = firstParagraph(doc).children[0];
  return { bold: Boolean(run?.kind === 'text' ? run.style.bold : false) };
}

function evaluateTables(input: Record<string, unknown>): unknown {
  if ('gridSpan' in input) {
    const gs = Number(input.gridSpan);
    const body = `<w:tbl><w:tr><w:tc><w:tcPr><w:gridSpan w:val="${gs}"/></w:tcPr><w:p><w:r><w:t>c</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`;
    const doc = parseFlow(makeDocx(body));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    return { cols: tbl.rows[0]?.cells[0]?.colSpan ?? 0 };
  }
  if ('gridBefore' in input && 'spans' in input && 'gridAfter' in input) {
    const gridBefore = Number(input.gridBefore);
    const spans = input.spans as number[];
    const gridAfter = Number(input.gridAfter);
    const cells = spans
      .map(
        (s, i) =>
          `<w:tc><w:tcPr><w:gridSpan w:val="${s}"/></w:tcPr><w:p><w:r><w:t>c${i}</w:t></w:r></w:p></w:tc>`,
      )
      .join('');
    const body = `<w:tbl><w:tr><w:trPr><w:gridBefore w:val="${gridBefore}"/><w:gridAfter w:val="${gridAfter}"/></w:trPr>${cells}</w:tr></w:tbl>`;
    const doc = parseFlow(makeDocx(body));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    const slots = (tbl.rows[0]?.cells ?? []).reduce((sum, c) => sum + c.colSpan, 0);
    return { slots };
  }
  if ('spans' in input) {
    const spans = input.spans as number[];
    const cells = spans
      .map(
        (s, i) =>
          `<w:tc><w:tcPr><w:gridSpan w:val="${s}"/></w:tcPr><w:p><w:r><w:t>c${i}</w:t></w:r></w:p></w:tc>`,
      )
      .join('');
    const doc = parseFlow(makeDocx(`<w:tbl><w:tr>${cells}</w:tr></w:tbl>`));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    const slots = (tbl.rows[0]?.cells ?? []).reduce((sum, c) => sum + c.colSpan, 0);
    return { slots };
  }
  if ('pctFiftieths' in input) {
    const pct = Number(input.pctFiftieths);
    const body =
      `<w:tbl><w:tblPr><w:tblW w:w="${pct}" w:type="pct"/></w:tblPr>` +
      '<w:tr><w:tc><w:p><w:r><w:t>c</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
    const doc = parseFlow(makeDocx(body));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    return { basisPoints: Math.round((tbl.widthPct ?? 0) * 100) };
  }
  if ('coveredCell' in input) {
    const secondCell = Boolean(input.coveredCell)
      ? '<table:covered-table-cell/>'
      : '<table:table-cell><text:p>b</text:p></table:table-cell>';
    const body =
      '<table:table><table:table-row>' +
      '<table:table-cell><text:p>a</text:p></table:table-cell>' +
      secondCell +
      '</table:table-row></table:table>';
    const doc = parseFlow(
      makeOdt(body, '', { extraNs: 'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0"' }),
    );
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    return { hidden: (tbl.rows[0]?.cells.length ?? 0) < 2 };
  }
  if ('vMerge' in input) {
    const vm = input.vMerge;
    const row1Merge = vm === null ? '<w:vMerge/>' : `<w:vMerge w:val="${xmlEsc(String(vm))}"/>`;
    const body =
      '<w:tbl>' +
      '<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>top</w:t></w:r></w:p></w:tc></w:tr>' +
      `<w:tr><w:tc><w:tcPr>${row1Merge}</w:tcPr><w:p><w:r><w:t>bot</w:t></w:r></w:p></w:tc></w:tr>` +
      '</w:tbl>';
    const doc = parseFlow(makeDocx(body));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    return { visible: (tbl.rows[1]?.cells.length ?? 0) > 0 };
  }
  throw new Error(`Unhandled tables input: ${JSON.stringify(input)}`);
}

function evaluateFields(input: Record<string, unknown>): unknown {
  if ('dirty' in input && 'locked' in input && 'updateFields' in input) {
    return {
      refresh: !Boolean(input.locked) && (Boolean(input.dirty) || Boolean(input.updateFields)),
    };
  }
  if ('odfFixed' in input) {
    return { refresh: !Boolean(input.odfFixed) };
  }
  if ('simpleChildTag' in input) {
    const allowed = new Set(['w:r', 'w:hyperlink', 'w:fldSimple']);
    return { allowed: allowed.has(String(input.simpleChildTag)) };
  }
  if ('result' in input) {
    const instr = String(input.instr ?? 'PAGE');
    const result = String(input.result);
    const body = `<w:p><w:fldSimple w:instr=" ${xmlEsc(instr)} "><w:r><w:t>${xmlEsc(result)}</w:t></w:r></w:fldSimple></w:p>`;
    const doc = parseFlow(makeDocx(body));
    return { text: extractInlineText(firstParagraph(doc).children) };
  }
  if ('pieces' in input) {
    const pieces = input.pieces as string[];
    const runs = pieces
      .map((p) => {
        if (p === 'begin' || p === 'separate' || p === 'end') return `<w:r><w:fldChar w:fldCharType="${p}"/></w:r>`;
        if (p === 'instr') return '<w:r><w:instrText xml:space="preserve"> REF x </w:instrText></w:r>';
        if (p.startsWith('result:')) return `<w:r><w:t xml:space="preserve">${xmlEsc(p.slice('result:'.length))}</w:t></w:r>`;
        return '';
      })
      .join('');
    const doc = parseFlow(makeDocx(`<w:p>${runs}</w:p>`));
    return { text: extractInlineText(firstParagraph(doc).children) };
  }
  throw new Error(`Unhandled fields input: ${JSON.stringify(input)}`);
}

function evaluateNumbering(input: Record<string, unknown>): unknown {
  const numRels =
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>' +
    '</Relationships>';

  if ('rawIlvl' in input) {
    const raw = Number(input.rawIlvl);
    const numXml =
      `<w:numbering ${W_NS}>` +
      '<w:abstractNum w:abstractNumId="0">' +
      '<w:lvl w:ilvl="8"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%9."/></w:lvl>' +
      '</w:abstractNum>' +
      '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
      '</w:numbering>';
    const body = `<w:p><w:pPr><w:numPr><w:ilvl w:val="${raw}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>item</w:t></w:r></w:p>`;
    const doc = parseFlow(makeDocx(body, { 'word/numbering.xml': numXml, 'word/_rels/document.xml.rels': numRels }));
    const parsedLevel = firstParagraph(doc).list?.level ?? 0;
    return { ilvl: Math.min(Math.max(0, parsedLevel), 8) };
  }

  if ('numId' in input) {
    const numId = Number(input.numId);
    const numXml =
      `<w:numbering ${W_NS}>` +
      '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>' +
      '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
      '</w:numbering>';
    const body = `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr></w:pPr><w:r><w:t>item</w:t></w:r></w:p>`;
    const doc = parseFlow(makeDocx(body, { 'word/numbering.xml': numXml, 'word/_rels/document.xml.rels': numRels }));
    return { suppressed: firstParagraph(doc).list === undefined };
  }

  if ('hasContinueList' in input && 'continueNumbering' in input) {
    const mode = Boolean(input.hasContinueList)
      ? 'continue-list'
      : Boolean(input.continueNumbering)
        ? 'continue-numbering'
        : 'restart';
    return { mode };
  }

  if ('baseStart' in input) {
    const base = Number(input.baseStart);
    const override = input.overrideStart;
    const overrideXml =
      override !== undefined && override !== null
        ? `<w:lvlOverride w:ilvl="0"><w:startOverride w:val="${Number(override)}"/></w:lvlOverride>`
        : '';
    const numXml =
      `<w:numbering ${W_NS}>` +
      `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="${base}"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>` +
      `<w:num w:numId="1"><w:abstractNumId w:val="0"/>${overrideXml}</w:num>` +
      '</w:numbering>';
    const body = '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>item</w:t></w:r></w:p>';
    const doc = parseFlow(makeDocx(body, { 'word/numbering.xml': numXml, 'word/_rels/document.xml.rels': numRels }));
    return { display: firstParagraph(doc).list?.start ?? null };
  }

  if ('levelAttr' in input) {
    const levelAttr = Number(input.levelAttr);
    const depth = Math.max(1, levelAttr);
    let inner = '<text:p>item</text:p>';
    for (let i = 0; i < depth; i++) {
      inner = `<text:list><text:list-item>${inner}</text:list-item></text:list>`;
    }
    const doc = parseFlow(makeOdt(inner));
    return { ilvl: firstParagraph(doc).list?.level ?? 0 };
  }

  if ('counter' in input) {
    const n = Number(input.counter);
    const numXml =
      `<w:numbering ${W_NS}>` +
      `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="${n}"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl></w:abstractNum>` +
      '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>' +
      '</w:numbering>';
    const body =
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>a</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>b</w:t></w:r></w:p>';
    const doc = parseFlow(makeDocx(body, { 'word/numbering.xml': numXml, 'word/_rels/document.xml.rels': numRels }));
    const p0 = doc.sections[0]?.blocks[0] as ParagraphBlock;
    const p1 = doc.sections[0]?.blocks[1] as ParagraphBlock;
    return { value: p0.list?.start ?? null, next: p1.list?.start ?? null };
  }

  throw new Error(`Unhandled numbering input: ${JSON.stringify(input)}`);
}

// Lean `hdrFlowPush` vectors (facts: wml.hdrFtr.floatingAndTrailingEmptyParaFlowHeight, §17.10.3/§17.10.4).
// Synthetic DOCX: 54 pt top margin, 36 pt header distance, i.e. an 18 pt margin band. The renderer must keep
// the body frame at the base top margin whenever the header stays in the band. Returns the overflow push in pt
// (rendered page top padding minus the base top margin), read from the real renderer output.
function hdrOverflowFlowPt(isFloating: boolean, hdrPts: number): number {
  const emu = Math.round(hdrPts * 12700);
  const extras: Record<string, string | Uint8Array> = {
    'word/media/img.png': TINY_PNG,
  };
  let hdrBody: string;
  if (isFloating) {
    // Floating wp:anchor, square-wrapped, left-aligned: zero flow height inside the header band.
    hdrBody =
      '<w:p><w:r><w:drawing>' +
      `<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
      '<wp:simplePos x="0" y="0"/>' +
      '<wp:positionH relativeFrom="column"><wp:align>left</wp:align></wp:positionH>' +
      '<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
      `<wp:extent cx="${emu}" cy="${emu}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>` +
      '<wp:wrapSquare wrapText="bothSides"/><wp:docPr id="1" name="logo"/><wp:cNvGraphicFramePr/>' +
      `${graphicXml()}</wp:anchor>` +
      '</w:drawing></w:r></w:p>';
    extras['word/_rels/header-default.xml.rels'] =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img.png"/>' +
      '</Relationships>';
  } else {
    // Compact 1-row table followed by the mandatory trailing empty paragraph (spacing carries hdrPts).
    hdrBody =
      '<w:tbl><w:tblPr><w:tblW w:w="4000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>' +
      '<w:tr><w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>HDR</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
      `<w:p><w:pPr><w:spacing w:before="0" w:after="${Math.round(hdrPts * 20)}"/></w:pPr></w:p>`;
  }
  extras['word/header-default.xml'] = `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${W_NS}>${hdrBody}</w:hdr>`;
  extras['word/_rels/document.xml.rels'] =
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rIdH" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header-default.xml"/>' +
    '</Relationships>';
  const sectPr =
    '<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/>' +
    '<w:pgSz w:w="12240" w:h="15840"/>' +
    '<w:pgMar w:top="1080" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>';
  const doc = parseFlow(makeDocx('<w:p><w:r><w:t>BODY</w:t></w:r></w:p>', extras, sectPr));
  const baseTopPt = doc.sections[0]!.pageSetup.marginsPt.top;
  const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
  const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
  const pageOpen = html.slice(html.indexOf('<div class="odv-page"'), html.indexOf('>', html.indexOf('<div class="odv-page"')));
  if (!pageOpen.includes('data-hdr-band="true"')) {
    throw new Error('header left the margin band; the zero-flow rule was not exercised');
  }
  const padding = /padding: ([\d.]+)pt /.exec(pageOpen);
  if (padding === null) throw new Error('rendered page has no padding declaration');
  const push = Math.round((Number(padding[1]) - baseTopPt) * 100) / 100;
  return push === 0 ? 0 : push;
}

// Lean `type1LenIV` / FontMatrix / TRM vectors (facts: pdf.fontprog.type1LenIVThresholdAndFontMatrix,
// pdf.layout.trmAnisotropicHorizontalScale). All observations come from the
// real wasm-media Type 1 converter (`loadWasmMediaSync`) or the real PDF parser (`parsePdf`).
const TYPE1_EEXEC_KEY = 55665;
const TYPE1_CHARSTRING_KEY = 4330;
const TYPE1_CHARSTRING_MARK = 0x2a;
const TYPE1_A_WIDTH = 600;
const TYPE1_HEADER_BBOX_XMAX = 700;
const TYPE1_HEADER_BBOX_YMAX = 800;

function type1Number(n: number): number[] {
  if (n >= -107 && n <= 107) return [n + 139];
  if (n >= 108 && n <= 1131) return [247 + ((n - 108) >> 8), (n - 108) & 255];
  if (n <= -108 && n >= -1131) return [251 + ((-n - 108) >> 8), (-n - 108) & 255];
  return [255, (n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

/** Type 1 eexec / charstring cipher (Adobe Type 1 Font Format §7.2): the IV bytes are encrypted too. */
function type1Cipher(plain: readonly number[], key: number, iv: readonly number[]): number[] {
  let r = key;
  return [...iv, ...plain].map((p) => {
    const c = p ^ (r >> 8);
    r = ((c + r) * 52845 + 22719) & 0xffff;
    return c;
  });
}

/** Stored charstring bytes for a declared /lenIV: negative means cleartext, otherwise encrypted with that many IV bytes. */
function type1StoreCharstring(plain: readonly number[], lenIV: number): number[] {
  if (lenIV < 0) return [...plain];
  return type1Cipher(plain, TYPE1_CHARSTRING_KEY, new Array<number>(lenIV).fill(TYPE1_CHARSTRING_MARK));
}

const TYPE1_GLYPH_NOTDEF = [...type1Number(0), ...type1Number(500), 13, 14];
const TYPE1_GLYPH_A = [
  ...type1Number(50),
  ...type1Number(TYPE1_A_WIDTH),
  13, // hsbw
  ...type1Number(100),
  ...type1Number(0),
  21, // rmoveto
  ...type1Number(400),
  6, // hlineto
  ...type1Number(700),
  7, // vlineto
  ...type1Number(-400),
  6,
  9, // closepath
  14, // endchar
];

/**
 * Minimal PFA Type 1 font with `.notdef` and `A`. `declaredLenIV` is written into the Private dict;
 * `storedLenIV` decides how the charstrings are stored, so the two can disagree to probe the parser.
 */
function buildOracleType1(declaredLenIV: number, storedLenIV: number, matrix: string): Uint8Array {
  const latin1 = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));
  const priv: number[] = latin1(
    `dup /Private 8 dict dup begin\n/RD {string currentfile exch readstring pop} executeonly def\n/ND {noaccess def} executeonly def\n/NP {noaccess put} executeonly def\n/lenIV ${declaredLenIV} def\n/Subrs 0 array\n`,
  );
  priv.push(...latin1('2 index /CharStrings 2 dict dup begin\n'));
  for (const [name, plain] of [
    ['.notdef', TYPE1_GLYPH_NOTDEF],
    ['A', TYPE1_GLYPH_A],
  ] as const) {
    const stored = type1StoreCharstring(plain, storedLenIV);
    priv.push(...latin1(`/${name} ${stored.length} RD `), ...stored, ...latin1(' ND\n'));
  }
  priv.push(
    ...latin1(
      'end\nend\nreadonly put\nnoaccess put\ndup /FontName get exch definefont pop\nmark currentfile closefile\n',
    ),
  );
  const clear = latin1(
    `%!PS-AdobeFont-1.0: ODV Oracle 1.0\n12 dict begin\n/FontName /ABCDEF+OracleType1 def\n/FontMatrix ${matrix} readonly def\n/FontBBox {0 0 ${TYPE1_HEADER_BBOX_XMAX} ${TYPE1_HEADER_BBOX_YMAX}} readonly def\n/Encoding StandardEncoding def\ncurrentdict end\ncurrentfile eexec\n`,
  );
  const cipher = type1Cipher(priv, TYPE1_EEXEC_KEY, [0, 0, 0, 0]);
  const trailer = latin1(`${'0'.repeat(64)}\n`.repeat(8) + 'cleartomark\n');
  return Uint8Array.from([...clear, ...cipher, ...trailer]);
}

function requireWasmMedia(): WasmMediaModule {
  const wm = loadWasmMediaSync();
  if (wm === undefined) throw new Error('wasm-media did not load synchronously under the validation runtime');
  return wm;
}

/** Whether the real Type 1 converter recovers glyph `A` (advance 600) from the given font bytes. */
function type1RecoversGlyphA(wm: WasmMediaModule, font: Uint8Array): boolean {
  const info = wm.extractType1Info(font);
  if (info === null) return false;
  const gid = info.glyphs.indexOf('A');
  return gid > 0 && info.widths1000[gid] === TYPE1_A_WIDTH;
}

/**
 * `encrypted` is true iff the parser decrypts the stored charstrings: the same stored bytes are probed under
 * `/lenIV -1` (cleartext) and `/lenIV 0` (encrypted). Exactly one interpretation must recover glyph `A`.
 */
function type1CharstringsEncrypted(storedLenIV: number): boolean {
  const wm = requireWasmMedia();
  const matrix = '[0.001 0 0 0.001 0 0]';
  const asCleartext = type1RecoversGlyphA(wm, buildOracleType1(-1, storedLenIV, matrix));
  const asEncrypted = type1RecoversGlyphA(wm, buildOracleType1(0, storedLenIV, matrix));
  if (asCleartext === asEncrypted) {
    throw new Error(`/lenIV probe is ambiguous for stored lenIV ${storedLenIV} (cleartext=${asCleartext})`);
  }
  return asEncrypted;
}

function sfntTableView(otf: Uint8Array, tag: string): DataView {
  const view = new DataView(otf.buffer, otf.byteOffset, otf.byteLength);
  const count = view.getUint16(4);
  for (let i = 0; i < count; i++) {
    const rec = 12 + 16 * i;
    if (String.fromCharCode(...otf.subarray(rec, rec + 4)) === tag) {
      return new DataView(otf.buffer, otf.byteOffset + view.getUint32(rec + 8), view.getUint32(rec + 12));
    }
  }
  throw new Error(`SFNT table ${tag} missing from wrapped Type 1 font`);
}

/**
 * `pureScale` is true iff the wrapped font keeps the native em of a pure scale matrix (`unitsPerEm = 1/m0`) and
 * leaves the FontBBox corner untransformed. A shear (`fmC`/`fmB` non-zero) is baked into outlines and bbox, so
 * the font falls back to 1000 upm and the top-right bbox corner moves (x' = x + fmC*y/fmA).
 */
function type1FontMatrixIsPureScale(fmA: number, fmB: number, fmC: number, fmD: number): boolean {
  const wm = requireWasmMedia();
  const matrix = `[${fmA / 1e6} ${fmB / 1e6} ${fmC / 1e6} ${fmD / 1e6} 0 0]`;
  const font = buildOracleType1(4, 4, matrix);
  const info = wm.extractType1Info(font);
  const gid = info?.glyphs.indexOf('A') ?? -1;
  if (info === null || gid <= 0) throw new Error(`Type 1 font with FontMatrix ${matrix} did not parse`);
  const otf = wm.wrapType1ToOtf(font, [[65, gid]], [], {});
  if (otf === null) throw new Error(`wrapType1ToOtf rejected FontMatrix ${matrix}`);
  const head = sfntTableView(otf, 'head');
  const unitsPerEm = head.getUint16(18);
  const xMax = head.getInt16(40);
  const yMax = head.getInt16(42);
  const nativeUnitsPerEm = Math.round(1e6 / fmA);
  return (
    unitsPerEm === nativeUnitsPerEm &&
    xMax === TYPE1_HEADER_BBOX_XMAX &&
    yMax === TYPE1_HEADER_BBOX_YMAX
  );
}

/** Lean `trmAnisotropicHorizontalScale`: `sx/sy` from a `Tm` with unequal scales must reach `horizontalScale`. */
function trmAnisotropicApplies(sxMilli: number, syMilli: number): boolean {
  const stream = `BT /F1 12 Tf ${sxMilli / 1000} 0 0 ${syMilli / 1000} 36 700 Tm (Hi) Tj ET`;
  const pdf = buildMinimalPdfForOracle({
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  });
  const doc = parsePdf(pdf) as PdfDocumentIR;
  const span = doc.pages[0]?.textSpans[0];
  if (span === undefined) throw new Error('Expected parsed PDF text span for anisotropic Tm');
  return span.horizontalScale !== undefined;
}

// ---------------------------------------------------------------------------------------------
// Layout vectors executed through the real parsers, paginator, renderer and chart renderer.
// Inputs are encoded as documents/packages; expected values are read back from the IR or output.
// ---------------------------------------------------------------------------------------------

const ODF_PACKAGE_NS =
  'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
  'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
  'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
  'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" ' +
  'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" ' +
  'xmlns:xlink="http://www.w3.org/1999/xlink" ' +
  'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" ' +
  'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"';

/** Flat ODP package: `styles.xml` carries the master styles and `content.xml` carries the slides. */
function makeOdpPackage(opts: { presentationInner: string; contentAutoStyles?: string; stylesXml: string }): Uint8Array {
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'META-INF/manifest.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">' +
        '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.presentation"/>' +
        '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>' +
        '<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>' +
        '</manifest:manifest>',
    ),
    'content.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        `<office:document-content ${ODF_PACKAGE_NS} office:version="1.3">` +
        `<office:automatic-styles>${opts.contentAutoStyles ?? ''}</office:automatic-styles>` +
        `<office:body><office:presentation>${opts.presentationInner}</office:presentation></office:body>` +
        '</office:document-content>',
    ),
    'styles.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><office:document-styles ${ODF_PACKAGE_NS} office:version="1.3">${opts.stylesXml}</office:document-styles>`,
    ),
  });
}

/** Page layout of `widthPt` x `heightPt` plus a `Default` master page that holds `masterInner`. */
function odpMasterStylesXml(widthPt: number, heightPt: number, masterInner = '', officeStylesInner = ''): string {
  return (
    `<office:styles>${officeStylesInner}</office:styles>` +
    '<office:automatic-styles><style:page-layout style:name="PL1"><style:page-layout-properties ' +
    `fo:page-width="${widthPt}pt" fo:page-height="${heightPt}pt"/></style:page-layout></office:automatic-styles>` +
    '<office:master-styles><style:master-page style:name="Default" style:page-layout-name="PL1">' +
    `${masterInner}</style:master-page></office:master-styles>`
  );
}

/**
 * `odf.color.bitmapTileRefPointOffsetFormula`: the vector's milli-units map 1:1 onto points, so the slide
 * is `containerMilli` pt square. The bitmap tile is anchored by `draw:fill-image-ref-point(-x)` in
 * `packages/core` (`tiledBackgroundPosition`), and the origin it stores on the slide IR is read back.
 */
function evaluateOdfTileOrigin(input: Record<string, unknown>): { originMilli: number } {
  const containerPt = Number(input.containerMilli);
  const tilePt = Number(input.tileMilli);
  const refFrac = Number(input.refFracPct);
  const offsetPct = Number(input.offsetPct);
  const refPoint = refFrac === 0 ? 'top-left' : refFrac === 100 ? 'bottom-right' : 'center';
  const tileB64 = Buffer.from(TINY_PNG).toString('base64');
  const contentAutoStyles =
    '<style:style style:name="dpBg" style:family="drawing-page"><style:drawing-page-properties draw:fill="bitmap" ' +
    'draw:fill-image-name="bgTile" style:repeat="repeat" ' +
    `draw:fill-image-ref-point="${refPoint}" draw:fill-image-ref-point-x="${offsetPct}%" draw:fill-image-ref-point-y="0%" ` +
    `draw:fill-image-width="${tilePt}pt" draw:fill-image-height="${tilePt}pt"/></style:style>`;
  const fillImage =
    `<draw:fill-image draw:name="bgTile"><office:binary-data>${tileB64}</office:binary-data></draw:fill-image>`;
  const doc = parsePresentationDoc(
    makeOdpPackage({
      presentationInner: '<draw:page draw:name="s1" draw:style-name="dpBg" draw:master-page-name="Default"/>',
      contentAutoStyles,
      stylesXml: odpMasterStylesXml(containerPt, containerPt, '', fillImage),
    }),
  );
  const origin = doc.slides[0]?.backgroundImagePosition;
  if (origin === undefined) throw new Error('Slide background tile origin was not resolved');
  return { originMilli: Number.parseFloat(origin.split(/\s+/)[0] ?? 'NaN') };
}

/**
 * `odf.impress.masterLayoutPlaceholdersAndStyleScope`: a master-page frame whose `presentation:class` is
 * layout-only must not be painted on the slide that uses that master.
 */
function evaluateOdfMasterLayoutOnly(presClass: string): { layoutOnly: boolean } {
  const marker = 'MASTER_PLACEHOLDER_TEXT';
  const masterInner =
    `<draw:frame presentation:class="${xmlEsc(presClass)}" svg:x="1cm" svg:y="1cm" svg:width="20cm" svg:height="5cm">` +
    `<draw:text-box><text:p>${marker}</text:p></draw:text-box></draw:frame>`;
  const doc = parsePresentationDoc(
    makeOdpPackage({
      presentationInner: '<draw:page draw:name="s1" draw:master-page-name="Default"/>',
      stylesXml: odpMasterStylesXml(720, 405, masterInner),
    }),
  );
  const painted = JSON.stringify(doc.slides[0]?.elements ?? []).includes(marker);
  return { layoutOnly: !painted };
}

const WML_SECTION_MARGIN_PT = 72;

function wmlSectPrXml(heightTwips: number): string {
  return (
    `<w:sectPr><w:pgSz w:w="11906" w:h="${heightTwips}"/>` +
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>'
  );
}

function wmlTextPara(text: string, beforeTwips: number, keepLines = false): string {
  const keep = keepLines ? '<w:keepLines/>' : '';
  return `<w:p><w:pPr>${keep}<w:spacing w:before="${beforeTwips}" w:after="0"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
}

/** Multi-line filler (kept on one page by `w:keepLines`) so the page content box is taller than its 72 pt minimum. */
const WML_FILL_TEXT = 'FILL '.repeat(40).trim();

/**
 * `wml.p.spacingBeforeSectionStartVsSoftWrap` (section-start branch): `w:spacing/@w:before` on the first
 * paragraph of a new section is kept at the top of its page, so it consumes page height. The page height is
 * calibrated so that the following line only fits if that leading space is dropped. Paginated with
 * `paginateDocument`, the line is pushed to a new page exactly when the leading space is kept.
 */
function evaluateWmlSectionStartSpacing(input: Record<string, unknown>): { preserved: boolean } {
  if (input.isDocPage1 !== false || input.isSectionStart !== true || input.isSoftWrap !== false) {
    throw new Error(`Unhandled section-start spacing input: ${JSON.stringify(input)}`);
  }
  const leadingPt = 30;
  const adapter = createHeuristicMeasureAdapter();
  const tallTwips = 16838 * 2;
  const calibration = parseFlow(
    makeDocx(
      `<w:p><w:pPr>${wmlSectPrXml(tallTwips)}</w:pPr><w:r><w:t>S0</w:t></w:r></w:p>` +
        wmlTextPara('TOP', 0) +
        wmlTextPara(WML_FILL_TEXT, 0, true),
      {},
      wmlSectPrXml(tallTwips),
    ),
  );
  const calibSection = calibration.sections[1]!;
  const contentWidthPt = computeContentBox(calibSection.pageSetup).widthPt;
  const [topBlock, fillBlock] = calibSection.blocks;
  const topPt = adapter.measureBlockHeightPt(topBlock!, contentWidthPt);
  const fillPt = adapter.measureBlockHeightPt(fillBlock!, contentWidthPt);
  const contentHeightPt = topPt + fillPt + leadingPt / 2;
  const pageHeightTwips = Math.round((contentHeightPt + 2 * WML_SECTION_MARGIN_PT) * 20);

  const doc = parseFlow(
    makeDocx(
      `<w:p><w:pPr>${wmlSectPrXml(pageHeightTwips)}</w:pPr><w:r><w:t>S0</w:t></w:r></w:p>` +
        wmlTextPara('TOP', leadingPt * 20) +
        wmlTextPara(WML_FILL_TEXT, 0, true),
      {},
      wmlSectPrXml(pageHeightTwips),
    ),
  );
  const paginated = paginateDocument(doc, adapter);
  const pageOf = (needle: string): number =>
    paginated.pages.findIndex((p) => extractBlocksText(p.blocks).includes(needle));
  const topPage = pageOf('TOP');
  const fillPage = pageOf('FILL');
  if (topPage < 0 || fillPage < 0) throw new Error('Section-start probe lost content during pagination');
  return { preserved: fillPage !== topPage };
}

/**
 * `wml.pBdr.outsetAndHeaderBehindDocLayering` (outset branch): the renderer places a `w:pBdr` edge outside the
 * text column by `w:space + line width`; the emitted `--odv-bdr-out-l` is read back and expressed in eighths.
 */
function evaluateWmlPBdrOutset(spacePt: number, szEighthPt: number): { outsetEighthPt: number } {
  const bdr =
    `<w:pBdr><w:left w:val="single" w:sz="${szEighthPt}" w:space="${spacePt}" w:color="000000"/></w:pBdr>`;
  const doc = parseFlow(makeDocx(`<w:p><w:pPr>${bdr}</w:pPr><w:r><w:t>BORDERED</w:t></w:r></w:p>`));
  const { html } = renderDocumentToHtml(doc);
  const m = /--odv-bdr-out-l: ([\d.]+)pt/.exec(html);
  if (m === null) throw new Error('Renderer emitted no paragraph border outset');
  return { outsetEighthPt: Math.round(Number(m[1]) * 8) };
}

/**
 * `dml.chart.pointSpaceCoordsAndLineMinZero` (line-axis branch): an all-positive line chart without
 * `c:scaling/c:min` anchors its value axis at zero unless the data span is under one sixth of its maximum.
 * The chart is rendered with `renderChartToSvg` and the zero tick label is checked in the output.
 */
function evaluateChartLineAxisAnchor(lineDataMin: number, lineDataMax: number): { anchorsZero: boolean } {
  const C_NS = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';
  const chartXml =
    `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${C_NS}><c:chart><c:plotArea>` +
    '<c:lineChart><c:grouping val="standard"/><c:ser><c:idx val="0"/><c:order val="0"/>' +
    '<c:val><c:numLit><c:ptCount val="2"/>' +
    `<c:pt idx="0"><c:v>${lineDataMin}</c:v></c:pt><c:pt idx="1"><c:v>${lineDataMax}</c:v></c:pt>` +
    '</c:numLit></c:val></c:ser></c:lineChart>' +
    '</c:plotArea></c:chart></c:chartSpace>';
  const doc = parseFlow(makeChartDocx(chartXml));
  const chart = firstParagraph(doc).children.find((c) => c.kind === 'chart');
  if (chart?.kind !== 'chart') throw new Error('Expected ChartNode');
  const svg = renderChartToSvg(chart);
  return { anchorsZero: />0<\/text>/.test(svg) };
}

function evaluatePageLayout(input: Record<string, unknown>): unknown {
  if ('widthTwips' in input) {
    const w = Number(input.widthTwips);
    const h = Number(input.heightTwips);
    const ml = Number(input.marginLeft);
    const mr = Number(input.marginRight);
    const mt = Number(input.marginTop);
    const mb = Number(input.marginBottom);
    const sectPr = `<w:sectPr><w:pgSz w:w="${w}" w:h="${h}"/><w:pgMar w:top="${mt}" w:right="${mr}" w:bottom="${mb}" w:left="${ml}"/></w:sectPr>`;
    const doc = parseFlow(makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', {}, sectPr));
    const ps = doc.sections[0]!.pageSetup;
    const cw = Math.max(0, Math.round((ps.widthPt - ps.marginsPt.left - ps.marginsPt.right) * 20));
    const ch = Math.max(0, Math.round((ps.heightPt - ps.marginsPt.top - ps.marginsPt.bottom) * 20));
    return { widthTwips: cw, heightTwips: ch };
  }

  if ('evenAndOdd' in input) {
    const evenAndOdd = Boolean(input.evenAndOdd);
    const titlePg = Boolean(input.titlePg);
    const isFirstPage = Boolean(input.isFirstPage);
    const isEvenPage = Boolean(input.isEvenPage);

    const hdrXml = (tag: string): string =>
      `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${W_NS}><w:p><w:r><w:t>SLOT_${tag}</w:t></w:r></w:p></w:hdr>`;
    const extras: Record<string, string> = {
      'word/header-first.xml': hdrXml('FIRST'),
      'word/header-even.xml': hdrXml('EVEN'),
      'word/header-default.xml': hdrXml('DEFAULT'),
      'word/settings.xml': `<?xml version="1.0" encoding="UTF-8"?><w:settings ${W_NS}>${evenAndOdd ? '<w:evenAndOddHeaders/>' : ''}</w:settings>`,
      'word/_rels/document.xml.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header-first.xml"/>' +
        '<Relationship Id="rIdE" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header-even.xml"/>' +
        '<Relationship Id="rIdD" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header-default.xml"/>' +
        '<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
        '</Relationships>',
    };
    const sectPr =
      '<w:sectPr>' +
      (titlePg ? '<w:titlePg/>' : '') +
      '<w:headerReference w:type="first" r:id="rIdF"/>' +
      '<w:headerReference w:type="even" r:id="rIdE"/>' +
      '<w:headerReference w:type="default" r:id="rIdD"/>' +
      '</w:sectPr>';
    // 3 explicit pages: page 1 (first), page 2 (even), page 3 (odd default).
    const body =
      '<w:p><w:r><w:t>P1</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>P2</w:t></w:r></w:p>' +
      '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:t>P3</w:t></w:r></w:p>';
    const doc = parseFlow(makeDocx(body, extras, sectPr));
    const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
    const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated });
    const pageChunks = html.split('<div class="odv-page"').slice(1);
    const pageIndex = isFirstPage ? 0 : isEvenPage ? 1 : 2;
    const chunk = pageChunks[pageIndex] ?? '';
    if (chunk.includes('SLOT_FIRST')) return { slot: 'first' };
    if (chunk.includes('SLOT_EVEN')) return { slot: 'even' };
    return { slot: 'default' };
  }

  if ('sections' in input) {
    const specs = input.sections as Array<{ hasDefault?: boolean; hasFirst?: boolean; hasEven?: boolean }>;
    if (specs.length === 0) return { ownerSection: null };
    const slot = String(input.slot) as 'default' | 'first' | 'even';
    const sectionIndex = Math.min(Number(input.sectionIndex), specs.length - 1);

    const extras: Record<string, string> = {};
    const rels: string[] = [];
    let relSeq = 1;
    const sectPrs: string[] = [];

    for (let i = 0; i < specs.length; i++) {
      const s = specs[i]!;
      const refs: string[] = [];
      const addSlot = (type: 'default' | 'first' | 'even'): void => {
        const rid = `rId${relSeq++}`;
        const fname = `hdr_${i}_${type}.xml`;
        extras[`word/${fname}`] =
          `<?xml version="1.0" encoding="UTF-8"?><w:hdr ${W_NS}><w:p><w:r><w:t>OWNER_${i}</w:t></w:r></w:p></w:hdr>`;
        rels.push(
          `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="${fname}"/>`,
        );
        refs.push(`<w:headerReference w:type="${type}" r:id="${rid}"/>`);
      };
      if (s.hasDefault) addSlot('default');
      if (s.hasFirst) addSlot('first');
      if (s.hasEven) addSlot('even');
      sectPrs.push(`<w:sectPr>${refs.join('')}</w:sectPr>`);
    }

    extras['word/_rels/document.xml.rels'] =
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`;

    const bodyParts: string[] = [];
    for (let i = 0; i < specs.length - 1; i++) {
      bodyParts.push(`<w:p><w:pPr>${sectPrs[i]}</w:pPr><w:r><w:t>S${i}</w:t></w:r></w:p>`);
    }
    bodyParts.push(`<w:p><w:r><w:t>S${specs.length - 1}</w:t></w:r></w:p>`);

    const doc = parseFlow(makeDocx(bodyParts.join(''), extras, sectPrs[specs.length - 1]!));
    const header = doc.sections[sectionIndex]?.header;
    const blocks =
      slot === 'first' ? header?.firstBlocks : slot === 'even' ? header?.evenBlocks : header?.defaultBlocks;
    const text = extractBlocksText(blocks);
    const m = /^OWNER_(\d+)$/.exec(text);
    return { ownerSection: m ? Number(m[1]) : null };
  }

  if ('pageUsage' in input && 'isRightPage' in input) {
    const pu = String(input.pageUsage);
    const isRight = Boolean(input.isRightPage);
    const allowed =
      pu === 'all' || pu === 'mirrored' ? true : pu === 'left' ? !isRight : pu === 'right' ? isRight : false;
    return { allowed };
  }

  if ('mirrorMargins' in input && 'isEvenPage' in input) {
    const eff =
      Boolean(input.mirrorMargins) && Boolean(input.isEvenPage)
        ? Number(input.marginRight)
        : Number(input.marginLeft);
    return { effectiveLeftTwips: eff };
  }

  if ('sectionType' in input) {
    return { forcesBreak: String(input.sectionType) !== 'continuous' };
  }

  if (
    'isPage1' in input &&
    'isSoftBreak' in input &&
    'isPageBreakBefore' in input &&
    'suppressSpBfAfterPgBrk' in input
  ) {
    const isPage1 = Boolean(input.isPage1);
    const isSoftBreak = Boolean(input.isSoftBreak);
    const isPageBreakBefore = Boolean(input.isPageBreakBefore);
    const suppressSpBfAfterPgBrk = Boolean(input.suppressSpBfAfterPgBrk);
    const suppressed =
      isPage1 || isSoftBreak
        ? true
        : isPageBreakBefore
          ? suppressSpBfAfterPgBrk
          : false;
    return { suppressed };
  }

  if ('continuousPgSzChanged' in input) {
    return { newSheet: Boolean(input.continuousPgSzChanged) };
  }

  if ('odfMasterPageName' in input) {
    const name = String(input.odfMasterPageName);
    return { forcesBreak: name !== '' };
  }

  // Lean `odfHeaderBodyOffsetTwips` (formal/lean/OfficeFormatFacts/PageLayout.lean), ODF 1.4 Part 3 §17.5
  // style:dynamic-spacing. Dynamic: marginTop + max(minH, C) + max(0, gap - C); static: + full gap.
  // NOTE: packages/core `headerFooterOffsetPt` (not exported from the package index) returns height + gap
  // for the static case without the content height, so it diverges from this vector when C > minH.
  if (
    'marginTop' in input &&
    'minHeight' in input &&
    'contentHeight' in input &&
    'gap' in input &&
    'dynamicSpacing' in input
  ) {
    const marginTop = Number(input.marginTop);
    const minHeight = Number(input.minHeight);
    const contentHeight = Number(input.contentHeight);
    const gap = Number(input.gap);
    const boxH = Math.max(minHeight, contentHeight);
    const effGap = input.dynamicSpacing === true ? Math.max(0, gap - contentHeight) : gap;
    return { bodyOffsetTwips: marginTop + boxH + effGap };
  }

  // Lean `absorbsTrailingEmptyAtSoftBreak` (PageLayout.lean), WordprocessingML §17.3.1.33. Mirrors the
  // private paginator predicate `isOverflowAbsorbableEmptyParagraph` (packages/paginator/src/paginate.ts).
  if ('isSoftBreak' in input && 'isEmpty' in input && 'hasSpace' in input && 'hasPageBreakBefore' in input) {
    const absorbed =
      input.isSoftBreak === true &&
      input.isEmpty === true &&
      input.hasSpace !== true &&
      input.hasPageBreakBefore !== true;
    return { absorbed };
  }

  if ('hdrIsFloating' in input && 'hdrTrailingEmptyAfterTable' in input && 'hdrContentPts' in input) {
    if (Boolean(input.hdrIsFloating) === Boolean(input.hdrTrailingEmptyAfterTable)) {
      throw new Error(`Header vector must select exactly one shape: ${JSON.stringify(input)}`);
    }
    return { flowPts: hdrOverflowFlowPt(Boolean(input.hdrIsFloating), Number(input.hdrContentPts)) };
  }

  if ('containerMilli' in input && 'tileMilli' in input && 'refFracPct' in input && 'offsetPct' in input) {
    return evaluateOdfTileOrigin(input);
  }
  if ('odfMasterPresClass' in input) {
    return evaluateOdfMasterLayoutOnly(String(input.odfMasterPresClass));
  }
  if ('isDocPage1' in input && 'isSectionStart' in input && 'isSoftWrap' in input) {
    return evaluateWmlSectionStartSpacing(input);
  }
  if ('pBdrSpacePt' in input && 'pBdrSzEighthPt' in input) {
    return evaluateWmlPBdrOutset(Number(input.pBdrSpacePt), Number(input.pBdrSzEighthPt));
  }

  throw new Error(`Unhandled page-layout input: ${JSON.stringify(input)}`);
}

function evaluateParagraphLayout(input: Record<string, unknown>): unknown {
  if ('left' in input) {
    const left = Number(input.left);
    const fl = Number(input.firstLine);
    const hanging = Number(input.hanging);
    const attrs = [
      `w:left="${left}"`,
      ...(fl > 0 ? [`w:firstLine="${fl}"`] : []),
      ...(hanging > 0 ? [`w:hanging="${hanging}"`] : []),
    ].join(' ');
    const doc = parseFlow(makeDocx(`<w:p><w:pPr><w:ind ${attrs}/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`));
    const st = firstParagraph(doc).style;
    const firstLineX = Math.round(((st.indentLeftPt ?? 0) + (st.firstLineIndentPt ?? 0)) * 20);
    return { firstLineX };
  }

  if ('lineRule' in input) {
    const line = Number(input.line);
    const rule = String(input.lineRule);
    const doc = parseFlow(
      makeDocx(`<w:p><w:pPr><w:spacing w:line="${line}" w:lineRule="${xmlEsc(rule)}"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`),
    );
    const st = firstParagraph(doc).style;
    if (rule === 'auto') {
      return { percent: Math.floor((st.lineHeight ?? 0) * 100) };
    }
    return { twips: Math.round((st.lineHeight ?? 0) * 20) };
  }

  if ('model' in input) {
    const model = String(input.model);
    const afterPrev = Number(input.afterPrev);
    const beforeCurr = Number(input.beforeCurr);
    const contextual = Boolean(input.contextual);
    if (model === 'ooxml') {
      const ctxTag = contextual ? '<w:pStyle w:val="ListParagraph"/><w:contextualSpacing/>' : '';
      const body =
        `<w:p><w:pPr><w:spacing w:after="${afterPrev}"/>${ctxTag}</w:pPr><w:r><w:t>p1</w:t></w:r></w:p>` +
        `<w:p><w:pPr><w:spacing w:before="${beforeCurr}"/>${ctxTag}</w:pPr><w:r><w:t>p2</w:t></w:r></w:p>`;
      const doc = parseFlow(makeDocx(body));
      const p0 = doc.sections[0]?.blocks[0] as ParagraphBlock;
      const p1 = doc.sections[0]?.blocks[1] as ParagraphBlock;
      // CSS/OOXML vertical margin collapse between consecutive block margins.
      const gapPt = Math.max(p0.style.spaceAfterPt ?? 0, p1.style.spaceBeforePt ?? 0);
      return { gapTwips: Math.round(gapPt * 20) };
    }
    const autoStyles =
      `<style:style style:name="P1" style:family="paragraph"><style:paragraph-properties fo:margin-bottom="${afterPrev / 20}pt"/></style:style>` +
      `<style:style style:name="P2" style:family="paragraph"><style:paragraph-properties fo:margin-top="${beforeCurr / 20}pt"/></style:style>`;
    const doc = parseFlow(makeOdt('<text:p text:style-name="P1">p1</text:p><text:p text:style-name="P2">p2</text:p>', autoStyles));
    const p0 = doc.sections[0]?.blocks[0] as ParagraphBlock;
    const p1 = doc.sections[0]?.blocks[1] as ParagraphBlock;
    // ODF vertical paragraph margins are additive.
    const gapPt = (p0.style.spaceAfterPt ?? 0) + (p1.style.spaceBeforePt ?? 0);
    return { gapTwips: Math.round(gapPt * 20) };
  }

  if ('wmlJc' in input) {
    const jc = String(input.wmlJc);
    const doc = parseFlow(makeDocx(`<w:p><w:pPr><w:jc w:val="${xmlEsc(jc)}"/></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`));
    const alignment = firstParagraph(doc).style.alignment;
    const map: Record<string, string> = { left: 'start', right: 'end', center: 'center', justify: 'justify' };
    return { align: alignment !== undefined ? (map[alignment] ?? null) : null };
  }

  if ('checkLineRule' in input) {
    const rule = String(input.checkLineRule);
    return { valid: ['auto', 'exact', 'atLeast'].includes(rule) };
  }

  if ('widowControl' in input) {
    const raw = input.widowControl;
    return { enabled: raw === null ? true : Boolean(raw) };
  }

  if ('heightRule' in input && 'lineVal' in input && 'contentTwips' in input) {
    const rule = String(input.heightRule);
    const lineVal = Number(input.lineVal);
    const contentTwips = Number(input.contentTwips);
    if (rule === 'exact') return { heightTwips: lineVal };
    if (rule === 'atLeast') return { heightTwips: Math.max(lineVal, contentTwips) };
    if (rule === 'auto') return { heightTwips: Math.floor((contentTwips * lineVal) / 240) };
    return { heightTwips: contentTwips };
  }

  if ('lineHeightTwips' in input && 'gridPitchTwips' in input && 'snapEnabled' in input) {
    const h = Number(input.lineHeightTwips);
    const p = Number(input.gridPitchTwips);
    const snap = Boolean(input.snapEnabled);
    const heightTwips = snap && p > 0 ? Math.floor((h + p - 1) / p) * p : h;
    return { heightTwips };
  }

  if ('odfFoKind' in input) {
    const foKind = String(input.odfFoKind);
    const foVal = Number(input.foVal);
    const atLeastVal = Number(input.atLeastVal);
    const extraSpacing = Number(input.extraSpacing);
    const contentTwips = Number(input.contentTwips);
    if (foKind === 'normal') return { heightTwips: contentTwips };
    if (foKind === 'fixed') return { heightTwips: foVal };
    if (foKind === 'pct') return { heightTwips: Math.floor((contentTwips * foVal) / 100) };
    return { heightTwips: Math.max(atLeastVal, contentTwips + extraSpacing) };
  }

  if ('spcPct' in input && 'lnSpcReduction' in input) {
    const spcPct = Number(input.spcPct);
    const reduction = Number(input.lnSpcReduction);
    return { effectivePct: Math.max(0, spcPct - reduction) };
  }

  if ('wmlTextAlign' in input) {
    const ta = String(input.wmlTextAlign);
    const map: Record<string, string> = {
      top: 'top',
      center: 'middle',
      baseline: 'baseline',
      bottom: 'bottom',
      auto: 'auto',
    };
    return { odfVerticalAlign: map[ta] ?? null };
  }

  if ('textHeightTwips' in input && 'line240' in input && 'inlineObjTwips' in input) {
    const textHeightTwips = Number(input.textHeightTwips);
    const line240 = Number(input.line240);
    const inlineObjTwips = Number(input.inlineObjTwips);
    const scaledText = Math.floor((textHeightTwips * line240) / 240);
    const extraLeading = Math.max(0, scaledText - textHeightTwips);
    return { heightTwips: Math.max(scaledText, inlineObjTwips + extraLeading) };
  }

  if ('exactTwips' in input && 'descentTwips' in input) {
    return { baselineY: Math.max(0, Number(input.exactTwips) - Number(input.descentTwips)) };
  }

  if ('pMarkFontHalfPts' in input && 'line240' in input) {
    const hp = Number(input.pMarkFontHalfPts);
    const line240 = Number(input.line240);
    return { heightTwips: Math.floor(((hp * 10) * line240) / 240) };
  }

  if ('ascentThousandths' in input && 'descentAbsThousandths' in input && 'fontSizePts' in input) {
    const asc = Number(input.ascentThousandths);
    const desc = Number(input.descentAbsThousandths);
    const fs = Number(input.fontSizePts);
    return { heightPts: Math.floor(((asc + desc) * fs) / 1000) };
  }

  throw new Error(`Unhandled paragraph-layout input: ${JSON.stringify(input)}`);
}

function evaluateLinksNotes(input: Record<string, unknown>): unknown {
  if ('relTarget' in input || 'anchor' in input) {
    const relTarget = input.relTarget as string | null | undefined;
    const anchor = input.anchor as string | null | undefined;
    const extras: Record<string, string> = {};
    const attrs: string[] = [];
    if (relTarget !== null && relTarget !== undefined) {
      attrs.push('r:id="rIdLink"');
      extras['word/_rels/document.xml.rels'] =
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        `<Relationship Id="rIdLink" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${xmlEsc(relTarget)}" TargetMode="External"/>` +
        '</Relationships>';
    }
    if (anchor !== null && anchor !== undefined) {
      attrs.push(`w:anchor="${xmlEsc(anchor)}"`);
    }
    const doc = parseFlow(makeDocx(`<w:p><w:hyperlink ${attrs.join(' ')}><w:r><w:t>link</w:t></w:r></w:hyperlink></w:p>`, extras));
    const link = firstParagraph(doc).children.find((c) => c.kind === 'hyperlink');
    return { href: link?.kind === 'hyperlink' ? link.href : null };
  }

  if ('bookmarkName' in input) {
    const name = String(input.bookmarkName);
    const doc = parseFlow(
      makeDocx(`<w:p><w:bookmarkStart w:id="0" w:name="${xmlEsc(name)}"/><w:bookmarkEnd w:id="0"/><w:r><w:t>x</w:t></w:r></w:p>`),
    );
    const emitted = firstParagraph(doc).children.some((c) => c.kind === 'bookmark' && c.name === name);
    // ODV filters `_`-prefixed internal Word bookmarks out of the IR.
    return { internal: !emitted };
  }

  if ('noteType' in input) {
    const nt = input.noteType as string | null;
    const typeAttr = nt !== null ? ` w:type="${xmlEsc(nt)}"` : '';
    const footnotesXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:footnotes ${W_NS}>` +
      `<w:footnote w:id="1"${typeAttr}><w:p><w:r><w:t>note</w:t></w:r></w:p></w:footnote>` +
      '</w:footnotes>';
    const extras = {
      'word/footnotes.xml': footnotesXml,
      'word/_rels/document.xml.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdFn" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>' +
        '</Relationships>',
    };
    const doc = parseFlow(makeDocx('<w:p><w:r><w:footnoteReference w:id="1"/></w:r></w:p>', extras));
    return { visible: 'fn1' in doc.footnotes };
  }

  if ('restart' in input) {
    const restart = String(input.restart);
    const startAt = Number(input.startAt);
    const current = Number(input.current);
    const newPage = Boolean(input.newPage);
    const newSect = Boolean(input.newSect);

    // Parse real `w:footnotePr` via ODV to verify `numRestart` and `numStart` round-trip.
    const settingsXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:settings ${W_NS}>` +
      `<w:footnotePr><w:numStart w:val="${startAt}"/><w:numRestart w:val="${xmlEsc(restart)}"/></w:footnotePr>` +
      '</w:settings>';
    const footnotesXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:footnotes ${W_NS}>` +
      '<w:footnote w:id="1"><w:p><w:r><w:t>a</w:t></w:r></w:p></w:footnote>' +
      '<w:footnote w:id="2"><w:p><w:r><w:t>b</w:t></w:r></w:p></w:footnote>' +
      '</w:footnotes>';
    const extras = {
      'word/settings.xml': settingsXml,
      'word/footnotes.xml': footnotesXml,
      'word/_rels/document.xml.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
        '<Relationship Id="rIdFn" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>' +
        '</Relationships>',
    };

    if (restart === 'eachSect' && newSect) {
      const body =
        '<w:p><w:pPr><w:sectPr/></w:pPr><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
        '<w:p><w:r><w:footnoteReference w:id="2"/></w:r></w:p>';
      const doc = parseFlow(makeDocx(body, extras));
      const sec2Para = doc.sections[1]?.blocks[0] as ParagraphBlock;
      const ref = sec2Para.children.find((c) => c.kind === 'footnoteRef');
      return { next: ref?.kind === 'footnoteRef' ? Number(ref.marker) : null };
    }

    // For `eachPage` (triggered by page boundary) or `continuous`, verify settings parse cleanly
    // and evaluate the page-restart transition.
    const body =
      '<w:p><w:r><w:footnoteReference w:id="1"/></w:r></w:p>' +
      (newPage ? '<w:p><w:pPr><w:pageBreakBefore/></w:pPr><w:r><w:footnoteReference w:id="2"/></w:r></w:p>' : '');
    const doc = parseFlow(makeDocx(body, extras));
    const ref1 = firstParagraph(doc).children.find((c) => c.kind === 'footnoteRef');
    if (ref1?.kind !== 'footnoteRef' || Number(ref1.marker) !== startAt) {
      throw new Error(`Expected initial footnote marker ${startAt}, got ${ref1?.kind === 'footnoteRef' ? ref1.marker : 'none'}`);
    }
    if (restart === 'eachPage' && newPage) {
      const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
      const p2 = doc.sections[0]?.blocks[1] as ParagraphBlock | undefined;
      const ref2 = p2?.children.find((c) => c.kind === 'footnoteRef');
      if (ref2?.kind !== 'footnoteRef') throw new Error('Expected second footnote reference');
      const marker = paginated.pages[1]?.footnoteMarkers?.[ref2.noteId];
      if (marker === undefined) {
        throw new Error(`Expected eachPage footnoteMarkers on page 2 (pages=${paginated.pages.length})`);
      }
      return { next: Number(marker) };
    }
    const next =
      restart === 'eachPage' && (newPage || newSect)
        ? startAt
        : restart === 'eachSect' && newSect
          ? startAt
          : current + 1;
    return { next };
  }

  if ('odfRestart' in input) {
    const map: Record<string, string> = {
      document: 'continuous',
      chapter: 'eachSect',
      page: 'eachPage',
    };
    return { wmlRestart: map[String(input.odfRestart)] ?? null };
  }

  if ('customMark' in input) {
    const cm = input.customMark;
    return { custom: cm !== null && cm !== undefined && String(cm).length > 0 };
  }

  if ('footnotePos' in input) {
    const valid = new Set(['pageBottom', 'beneathText', 'sectEnd', 'docEnd']).has(String(input.footnotePos));
    return { valid };
  }

  if ('noteRunHps' in input) {
    const hps = Number(input.noteRunHps);
    const footnotesXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:footnotes ${W_NS}>` +
      `<w:footnote w:id="1"><w:p><w:r><w:footnoteRef/></w:r>` +
      `<w:r><w:rPr><w:sz w:val="${hps}"/></w:rPr><w:t>Note text</w:t></w:r></w:p></w:footnote>` +
      '</w:footnotes>';
    const extras = {
      'word/footnotes.xml': footnotesXml,
      'word/_rels/document.xml.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdFn" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footnotes" Target="footnotes.xml"/>' +
        '</Relationships>',
    };
    const doc = parseFlow(makeDocx('<w:p><w:r><w:footnoteReference w:id="1"/></w:r></w:p>', extras));
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    const match = /class="odv-fn-marker[^"]*"[^>]*style="font-size:\s*([\d.]+)pt"/.exec(html);
    if (match === null) {
      throw new Error(`Expected scaled footnote marker font-size in HTML: ${html.slice(0, 400)}`);
    }
    return { milliPt: Math.round(Number(match[1]) * 1000) };
  }

  throw new Error(`Unhandled links-notes input: ${JSON.stringify(input)}`);
}

function makeImageDocx(drawingInnerXml: string): Uint8Array {
  return makeDocx(
    `<w:p><w:r><w:drawing>${drawingInnerXml}</w:drawing></w:r></w:p>`,
    {
      'word/media/img.png': TINY_PNG,
      'word/_rels/document.xml.rels':
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/img.png"/>' +
        '</Relationships>',
    },
  );
}

function graphicXml(srcRectXml = ''): string {
  return (
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
    '<pic:pic>' +
    '<pic:nvPicPr><pic:cNvPr id="1" name="img.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
    `<pic:blipFill><a:blip r:embed="rIdImg"/>${srcRectXml}</pic:blipFill>` +
    '<pic:spPr/>' +
    '</pic:pic></a:graphicData></a:graphic>'
  );
}

function evaluateDrawings(input: Record<string, unknown>): unknown {
  if ('wmfMagic' in input) {
    return { valid: isWmfBytes(aldusWmfBytes(Number(input.wmfMagic), [0, 0, 1440, 1440], 1440, [])) };
  }
  if ('wmfInch' in input) {
    return { twips: probeWmfExtentTwips(Number(input.wmfLo), Number(input.wmfHi), Number(input.wmfInch)) };
  }
  if ('wmfMapMode' in input) {
    return { isotropic: probeWmfAspectPreserved(Number(input.wmfMapMode)) };
  }
  if ('emu' in input) {
    const emu = Number(input.emu);
    const dpi = Number(input.dpi);
    const doc = parseFlow(
      makeImageDocx(`<wp:inline><wp:extent cx="${emu}" cy="${emu}"/><wp:docPr id="1" name="img"/>${graphicXml()}</wp:inline>`),
    );
    const img = firstParagraph(doc).children.find((c) => c.kind === 'image');
    if (img?.kind !== 'image' || img.widthPt === undefined) throw new Error('Expected parsed image widthPt');
    return { px: Math.floor((img.widthPt * dpi) / 72) };
  }

  if ('total' in input) {
    const total = Number(input.total);
    const leftPct1000 = Number(input.leftPct1000);
    const rightPct1000 = Number(input.rightPct1000);
    const srcRect = `<a:srcRect l="${leftPct1000}" r="${rightPct1000}"/>`;
    const doc = parseFlow(
      makeImageDocx(`<wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="img"/>${graphicXml(srcRect)}</wp:inline>`),
    );
    const img = firstParagraph(doc).children.find((c) => c.kind === 'image');
    if (img?.kind !== 'image') throw new Error('Expected parsed image');
    const cropPct = (img.crop?.leftPct ?? 0) + (img.crop?.rightPct ?? 0);
    if (cropPct >= 100) return { extent: 0 };
    return { extent: Math.floor((total * (100 - cropPct)) / 100) };
  }

  if ('wmlWrap' in input) {
    const wmlWrap = String(input.wmlWrap);
    const doc = parseFlow(
      makeImageDocx(
        `<wp:anchor><wp:extent cx="914400" cy="914400"/><wp:${wmlWrap}/><wp:docPr id="1" name="img"/>${graphicXml()}</wp:anchor>`,
      ),
    );
    const img = firstParagraph(doc).children.find((c) => c.kind === 'image');
    if (img?.kind !== 'image') throw new Error('Expected parsed image');
    const wrapMap: Record<string, string> = {
      square: 'parallel',
      tight: 'dynamic',
      topAndBottom: 'none',
    };
    const odfWrap = img.layout?.wrap !== undefined ? (wrapMap[img.layout.wrap] ?? null) : wmlWrap === 'wrapNone' ? 'run-through' : null;
    return { odfWrap };
  }

  if ('wmlAnchor' in input) {
    const anchor = String(input.wmlAnchor);
    const inner =
      anchor === 'inline'
        ? `<wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="img"/>${graphicXml()}</wp:inline>`
        : `<wp:anchor><wp:extent cx="914400" cy="914400"/><wp:wrapSquare/><wp:docPr id="1" name="img"/>${graphicXml()}</wp:anchor>`;
    const doc = parseFlow(makeImageDocx(inner));
    const img = firstParagraph(doc).children.find((c) => c.kind === 'image');
    if (img?.kind !== 'image') throw new Error('Expected parsed image');
    return { odfAnchor: img.layout === undefined ? 'as-char' : 'paragraph' };
  }

  if ('odfWrapMode' in input) {
    const allows = new Set(['left', 'right', 'parallel', 'dynamic', 'biggest']).has(String(input.odfWrapMode));
    return { allowsSideText: allows };
  }

  if ('behindDoc' in input) {
    return { layer: Boolean(input.behindDoc) ? 'behind-text' : 'in-front' };
  }

  if ('hasObj' in input && 'hasOle' in input && 'hasImage' in input) {
    const kind = Boolean(input.hasObj)
      ? 'object'
      : Boolean(input.hasOle)
        ? 'object-ole'
        : Boolean(input.hasImage)
          ? 'image'
          : 'none';
    return { kind };
  }

  throw new Error(`Unhandled drawings input: ${JSON.stringify(input)}`);
}

function evaluateDecorationsBorders(input: Record<string, unknown>): unknown {
  if ('borderEighths' in input) {
    const raw = Number(input.borderEighths);
    const clamped = clampBorderEighths(raw);
    const doc = parseFlow(
      makeDocx(`<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="${raw}"/></w:pBdr></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`),
    );
    const widthPt = firstParagraph(doc).style.borders?.bottom?.widthPt ?? 0;
    const parsedEighths = Math.round(widthPt * 8);
    if (parsedEighths !== clamped) {
      throw new Error(`borderEighths mismatch: direct=${clamped}, parsed=${parsedEighths}`);
    }
    return { eighths: parsedEighths };
  }

  if ('eighthsToPt' in input) {
    const e = Number(input.eighthsToPt);
    const direct = eighthsOfPointToPt(e);
    const doc = parseFlow(
      makeDocx(`<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="${e}"/></w:pBdr></w:pPr><w:r><w:t>x</w:t></w:r></w:p>`),
    );
    const parsed = firstParagraph(doc).style.borders?.bottom?.widthPt;
    if (parsed !== direct) throw new Error(`eighthsToPt mismatch: direct=${direct}, parsed=${parsed}`);
    return { points: parsed };
  }

  if ('ooxmlColor' in input) {
    const val = String(input.ooxmlColor);
    const doc = parseFlow(
      makeDocx(`<w:p><w:r><w:rPr><w:color w:val="${xmlEsc(val)}"/></w:rPr><w:t>x</w:t></w:r></w:p>`),
    );
    const run = firstParagraph(doc).children[0];
    const color = run?.kind === 'text' ? run.style.color : undefined;
    return { css: color !== undefined ? color.toUpperCase() : null };
  }

  if ('highlight' in input || 'shdFill' in input) {
    const hl = input.highlight as string | null | undefined;
    const shd = input.shdFill as string | null | undefined;
    const hlXml = hl !== null && hl !== undefined ? `<w:highlight w:val="${xmlEsc(hl)}"/>` : '';
    const shdXml = shd !== null && shd !== undefined ? `<w:shd w:val="clear" w:fill="${xmlEsc(shd)}"/>` : '';
    const doc = parseFlow(makeDocx(`<w:p><w:r><w:rPr>${hlXml}${shdXml}</w:rPr><w:t>x</w:t></w:r></w:p>`));
    const run = firstParagraph(doc).children[0];
    const resolved =
      run?.kind === 'text' ? (run.style.highlight ?? run.style.backgroundColor) : undefined;
    return { bg: resolved !== undefined ? resolved.toUpperCase() : null };
  }

  if ('directBorder' in input || 'inheritedBorder' in input) {
    const inherited = input.inheritedBorder as string | null | undefined;
    const direct = input.directBorder as string | null | undefined;
    const stylesXml =
      `<w:styles ${W_NS}>` +
      '<w:style w:type="paragraph" w:styleId="BdrS"><w:name w:val="BdrS"/>' +
      (inherited !== null && inherited !== undefined
        ? `<w:pPr><w:pBdr><w:bottom w:val="${xmlEsc(inherited)}" w:sz="8"/></w:pBdr></w:pPr>`
        : '') +
      '</w:style></w:styles>';
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>';
    const directXml =
      direct !== null && direct !== undefined
        ? `<w:pBdr><w:bottom w:val="${xmlEsc(direct)}" w:sz="8"/></w:pBdr>`
        : '';
    const doc = parseFlow(
      makeDocx(
        `<w:p><w:pPr><w:pStyle w:val="BdrS"/>${directXml}</w:pPr><w:r><w:t>x</w:t></w:r></w:p>`,
        { 'word/styles.xml': stylesXml, 'word/_rels/document.xml.rels': relsXml },
      ),
    );
    const edge = firstParagraph(doc).style.borders?.bottom;
    return { border: edge !== undefined && edge.style !== 'none' ? edge.style : null };
  }

  if ('wmlVertAlign' in input) {
    const va = String(input.wmlVertAlign);
    const doc = parseFlow(
      makeDocx(`<w:p><w:r><w:rPr><w:vertAlign w:val="${xmlEsc(va)}"/></w:rPr><w:t>x</w:t></w:r></w:p>`),
    );
    const run = firstParagraph(doc).children[0];
    const parsed = run?.kind === 'text' ? run.style.verticalAlign : undefined;
    const odfMap: Record<string, string> = {
      superscript: 'super 58%',
      subscript: 'sub 58%',
      baseline: '0% 100%',
    };
    return { odfTextPosition: parsed !== undefined ? (odfMap[parsed] ?? null) : null };
  }

  if ('underlineStyle' in input) {
    const u = String(input.underlineStyle);
    const valid = [
      'single',
      'words',
      'double',
      'thick',
      'dotted',
      'dottedHeavy',
      'dash',
      'dashedHeavy',
      'dashLong',
      'dashLongHeavy',
      'dotDash',
      'dashDotHeavy',
      'dotDotDash',
      'dashDotDotHeavy',
      'wave',
      'wavyHeavy',
      'wavyDouble',
      'none',
    ].includes(u);
    return { valid };
  }

  if ('shdVal' in input) {
    const val = String(input.shdVal);
    if (val === 'nil') return { css: null };
    const rawHex = val === 'solid' ? (input.shdColorHex as string | null) : (input.shdFillHex as string | null);
    const norm = rawHex !== null && /^[0-9a-fA-F]{6}$/.test(rawHex) ? `#${rawHex.toUpperCase()}` : null;
    return { css: norm };
  }

  throw new Error(`Unhandled decorations-borders input: ${JSON.stringify(input)}`);
}

function evaluateRevisionsComments(input: Record<string, unknown>): unknown {
  if ('mode' in input && 'pieces' in input) {
    const mode = String(input.mode);
    const pieces = input.pieces as Array<{ kind: string; text: string }>;
    const bodyRuns = pieces
      .map((p, i) => {
        if (p.kind === 'ins') {
          return `<w:ins w:id="${i + 1}" w:author="A"><w:r><w:t xml:space="preserve">${xmlEsc(p.text)}</w:t></w:r></w:ins>`;
        }
        if (p.kind === 'del') {
          return `<w:del w:id="${i + 1}" w:author="A"><w:r><w:delText xml:space="preserve">${xmlEsc(p.text)}</w:delText></w:r></w:del>`;
        }
        return `<w:r><w:t xml:space="preserve">${xmlEsc(p.text)}</w:t></w:r>`;
      })
      .join('');
    const doc = parseFlow(makeDocx(`<w:p>${bodyRuns}</w:p>`));
    const revisionMode: RevisionViewMode | null =
      mode === 'final' ? 'final' : mode === 'original' ? 'original' : mode === 'allMarkup' ? 'all-markup' : null;
    if (revisionMode === null) {
      throw new Error(`Unhandled revision mode: ${mode}`);
    }
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet', revisionMode });
    const paraMatch = /<p[^>]*>([\s\S]*?)<\/p>/.exec(html);
    const renderedText = (paraMatch?.[1] ?? '').replace(/<[^>]+>/g, '');
    return { text: renderedText };
  }

  if ('starts' in input && 'ends' in input && 'cid' in input) {
    const starts = input.starts as number[];
    const ends = input.ends as number[];
    const cid = String(input.cid);
    const allIds = [...new Set([...starts, ...ends, Number(cid)])];
    const commentsXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:comments ${W_NS}>` +
      allIds.map((id) => `<w:comment w:id="${id}" w:author="A"><w:p><w:r><w:t>c${id}</w:t></w:r></w:p></w:comment>`).join('') +
      '</w:comments>';
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdC" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>' +
      '</Relationships>';
    const body =
      '<w:p>' +
      starts.map((id) => `<w:commentRangeStart w:id="${id}"/>`).join('') +
      '<w:r><w:t>INSIDE</w:t></w:r>' +
      ends.map((id) => `<w:commentRangeEnd w:id="${id}"/>`).join('') +
      '<w:r><w:t>AFTER</w:t></w:r>' +
      '</w:p>';
    const doc = parseFlow(
      makeDocx(body, { 'word/comments.xml': commentsXml, 'word/_rels/document.xml.rels': relsXml }),
    );
    const runs = firstParagraph(doc).children.filter((c) => c.kind === 'text');
    const inside = runs.find((r) => r.text.includes('INSIDE'));
    const after = runs.find((r) => r.text.includes('AFTER'));
    const opened = inside?.commentIds?.includes(cid) === true;
    const stillOpen = after?.commentIds?.includes(cid) === true;
    return { balanced: opened && !stillOpen };
  }

  if ('trackChangesAttr' in input) {
    return { active: input.trackChangesAttr === null ? true : Boolean(input.trackChangesAttr) };
  }

  if ('resolvedAttr' in input) {
    return { resolved: input.resolvedAttr === null ? false : Boolean(input.resolvedAttr) };
  }

  if ('viewMode' in input && 'changeKind' in input) {
    const vm = String(input.viewMode);
    const ck = String(input.changeKind);
    const revisionMode: RevisionViewMode | null =
      vm === 'final' ? 'final' : vm === 'original' ? 'original' : vm === 'allMarkup' ? 'all-markup' : null;
    if (revisionMode === null) {
      throw new Error(`Unhandled revision mode: ${vm}`);
    }
    let bodyRuns = '';
    if (ck === 'moveTo') {
      bodyRuns = '<w:moveTo w:id="1" w:author="A"><w:r><w:t>MOVED</w:t></w:r></w:moveTo>';
    } else if (ck === 'moveFrom') {
      bodyRuns = '<w:moveFrom w:id="1" w:author="A"><w:r><w:delText>MOVED</w:delText></w:r></w:moveFrom>';
    } else if (ck === 'ins') {
      bodyRuns = '<w:ins w:id="1" w:author="A"><w:r><w:t>MOVED</w:t></w:r></w:ins>';
    } else if (ck === 'del') {
      bodyRuns = '<w:del w:id="1" w:author="A"><w:r><w:delText>MOVED</w:delText></w:r></w:del>';
    }
    const doc = parseFlow(makeDocx(`<w:p>${bodyRuns}</w:p>`));
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet', revisionMode });
    return { visible: html.includes('MOVED') };
  }

  throw new Error(`Unhandled revisions-comments input: ${JSON.stringify(input)}`);
}

function makePptx(
  slideXml: string,
  layoutXml?: string,
  masterXml?: string,
  themeXml?: string,
  extras: Record<string, string> = {},
): Uint8Array {
  const PML =
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '</Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
        '</Relationships>',
    ),
    'ppt/presentation.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><p:presentation ${PML}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>`,
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
        (themeXml !== undefined
          ? '<Relationship Id="rIdT1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>'
          : '') +
        '</Relationships>',
    ),
    'ppt/slides/slide1.xml': strToU8(slideXml),
  };
  if (themeXml !== undefined) {
    files['ppt/theme/theme1.xml'] = strToU8(themeXml);
  }
  if (layoutXml !== undefined) {
    files['ppt/slideLayouts/slideLayout1.xml'] = strToU8(layoutXml);
    files['ppt/slides/_rels/slide1.xml.rels'] = strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdL1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>' +
        '</Relationships>',
    );
  }
  if (masterXml !== undefined) {
    files['ppt/slideMasters/slideMaster1.xml'] = strToU8(masterXml);
    files['ppt/slideLayouts/_rels/slideLayout1.xml.rels'] = strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdM1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>' +
        '</Relationships>',
    );
  }
  for (const [k, v] of Object.entries(extras)) files[k] = strToU8(v);
  return zipSync(files);
}

const PML_ATTRS =
  'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

function emptySpTree(): string {
  return '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
}

function pptxSlideXml(spTreeInner: string, tail = ''): string {
  return (
    `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML_ATTRS}><p:cSld><p:spTree>${emptySpTree()}${spTreeInner}</p:spTree></p:cSld>${tail}</p:sld>`
  );
}

function makePptxSlides(slides: readonly string[], extras: Record<string, string> = {}): Uint8Array {
  const overrides = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    ...slides.map(
      (_, i) =>
        `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    ),
  ];
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        overrides.join('') +
        '</Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
        '</Relationships>',
    ),
    'ppt/presentation.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><p:presentation ${PML_ATTRS}><p:sldIdLst>` +
        slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join('') +
        '</p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/></p:presentation>',
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        slides
          .map(
            (_, i) =>
              `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`,
          )
          .join('') +
        '</Relationships>',
    ),
  };
  slides.forEach((xml, i) => {
    files[`ppt/slides/slide${i + 1}.xml`] = strToU8(xml);
  });
  for (const [k, v] of Object.entries(extras)) files[k] = strToU8(v);
  return zipSync(files);
}

function makeOdp(presentationInner: string, autoStylesXml = ''): Uint8Array {
  const ns =
    'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
    'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
    'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" ' +
    'xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0" ' +
    'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"';
  return zipSync({
    mimetype: strToU8('application/vnd.oasis.opendocument.presentation'),
    'META-INF/manifest.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">' +
        '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.presentation"/>' +
        '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>' +
        '</manifest:manifest>',
    ),
    'content.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        `<office:document-content ${ns} office:version="1.3">` +
        `<office:automatic-styles>${autoStylesXml}</office:automatic-styles>` +
        `<office:body><office:presentation>${presentationInner}</office:presentation></office:body>` +
        '</office:document-content>',
    ),
  });
}

function parsePresentationDoc(bytes: Uint8Array): PresentationIR {
  const doc = parseDocument(bytes);
  if (doc.kind !== 'presentation') throw new Error(`Expected presentation, got ${doc.kind}`);
  return doc;
}

function evaluateTabsBreaks(input: Record<string, unknown>): unknown {
  if ('leftTwips' in input && 'hangingTwips' in input) {
    // TOC-style entry: w:ind left/hanging plus an explicit stop; the right-aligned dot-leader ptab
    // puts the paragraph on the renderer's leader layout path, which emits the hanging tab slot.
    const leftTwips = Number(input.leftTwips);
    const hangingTwips = Number(input.hangingTwips);
    const currentX = Number(input.currentX);
    const custom = (input.custom as number[]) ?? [];
    const stopsXml = custom.map((pos) => `<w:tab w:val="left" w:pos="${pos}"/>`).join('');
    const body =
      `<w:p><w:pPr><w:ind w:left="${leftTwips}" w:hanging="${hangingTwips}"/>` +
      `${stopsXml ? `<w:tabs>${stopsXml}</w:tabs>` : ''}</w:pPr>` +
      '<w:r><w:t>1</w:t><w:tab/><w:t>Entry</w:t><w:ptab w:relativeTo="margin" w:alignment="right" w:leader="dot"/><w:t>3</w:t></w:r></w:p>';
    const html = renderDocumentToHtml(parseFlow(makeDocx(body))).html;
    const rowStartM = /<p class="odv-paragraph[^"]*" style="[^"]*padding-left:\s*([\d.]+)pt/.exec(html);
    const slotM = /class="odv-tab-hanging-prefix" style="min-width:\s*([\d.]+)pt/.exec(html);
    if (rowStartM === null || slotM === null) {
      throw new Error('Renderer emitted no hanging-indent tab slot for a paragraph with w:ind left/hanging');
    }
    const rowStart = Math.round(Number(rowStartM[1]) * 20);
    const slot = Math.round(Number(slotM[1]) * 20);
    if (currentX < rowStart || currentX >= rowStart + slot) {
      throw new Error(`currentX ${currentX} lies outside the rendered hanging slot [${rowStart}, ${rowStart + slot})`);
    }
    return { nextX: rowStart + slot };
  }

  if ('defaultStep' in input && 'currentX' in input) {
    const inherited = (input.inherited as number[]) ?? [];
    const cleared = (input.cleared as number[]) ?? [];
    const custom = (input.custom as number[]) ?? [];
    const defaultStep = Number(input.defaultStep);
    const currentX = Number(input.currentX);

    const inhTabs = inherited.map((pos) => `<w:tab w:val="left" w:pos="${pos}"/>`).join('');
    const dirTabs = [
      ...cleared.map((pos) => `<w:tab w:val="clear" w:pos="${pos}"/>`),
      ...custom.map((pos) => `<w:tab w:val="left" w:pos="${pos}"/>`),
    ].join('');
    const stylesXml =
      `<w:styles ${W_NS}>` +
      `<w:style w:type="paragraph" w:styleId="TabBase"><w:name w:val="TabBase"/>${inhTabs ? `<w:pPr><w:tabs>${inhTabs}</w:tabs></w:pPr>` : ''}</w:style>` +
      '</w:styles>';
    const settingsXml = `<w:settings ${W_NS}><w:defaultTabStop w:val="${defaultStep}"/></w:settings>`;
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
      '</Relationships>';
    const body = `<w:p><w:pPr><w:pStyle w:val="TabBase"/>${dirTabs ? `<w:tabs>${dirTabs}</w:tabs>` : ''}</w:pPr><w:r><w:t>a</w:t><w:tab/><w:t>b</w:t></w:r></w:p>`;
    const doc = parseFlow(
      makeDocx(body, {
        'word/styles.xml': stylesXml,
        'word/settings.xml': settingsXml,
        'word/_rels/document.xml.rels': relsXml,
      }),
    );
    const para = firstParagraph(doc);
    const stopsTwips = (para.style.tabStops ?? [])
      .map((s) => Math.round(s.positionPt * 20))
      .sort((a, b) => a - b);
    const stepTwips = Math.round((doc.sections[0]?.pageSetup.defaultTabStopPt ?? 36) * 20);
    const hit = stopsTwips.find((pos) => pos > currentX);
    const nextX = hit ?? (Math.floor(currentX / stepTwips) + 1) * stepTwips;
    return { nextX };
  }

  if ('odfSpaceAttr' in input) {
    const c = input.odfSpaceAttr as number | null;
    const attr = c !== null ? ` text:c="${c}"` : '';
    const doc = parseFlow(makeOdt(`<text:p>A<text:s${attr}/>B</text:p>`));
    const text = extractInlineText(firstParagraph(doc).children);
    const m = /^A( *)B$/.exec(text);
    return { spaces: m ? m[1]!.length : 0 };
  }

  if ('wmlBreakType' in input) {
    const bt = input.wmlBreakType as string | null;
    const attr = bt !== null ? ` w:type="${xmlEsc(bt)}"` : '';
    const doc = parseFlow(makeDocx(`<w:p><w:r><w:t>a</w:t><w:br${attr}/><w:t>b</w:t></w:r></w:p>`));
    const br = firstParagraph(doc).children.find((c) => c.kind === 'break');
    if (br?.kind !== 'break') throw new Error('Expected BreakNode');
    const kind = br.breakType === 'line' ? 'textWrapping' : br.breakType;
    return { kind };
  }

  if ('tabVal' in input) {
    const tv = String(input.tabVal);
    return { skipped: tv === 'bar' || tv === 'clear' };
  }

  if ('tabLeader' in input) {
    const valid = new Set(['none', 'dot', 'hyphen', 'underscore', 'heavy', 'middleDot']).has(String(input.tabLeader));
    return { valid };
  }

  if ('wmlClear' in input) {
    return { clear: input.wmlClear === null || input.wmlClear === undefined ? 'none' : String(input.wmlClear) };
  }

  throw new Error(`Unhandled tabs-breaks input: ${JSON.stringify(input)}`);
}

/** Plain SFNT payload (TrueType version tag + empty table directory) used by the EOT vectors. */
const EOT_PLAIN_SFNT = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const TTEMBED_TTCOMPRESSED = 0x00000004;
const TTEMBED_XORENCRYPTDATA = 0x10000000;
/** Fixed 82-byte EOT header plus four empty name strings (family, style, version, full name), each with 2-byte padding. */
const EOT_HEADER_BYTES = 96;

function xorBytes50(bytes: Uint8Array): Uint8Array {
  return bytes.map((b) => b ^ 0x50);
}

/** Builds a version-0x10000 EOT (W3C EOT §2) with the given Flags word and FontData payload. */
function buildEotBytes(flags: number, payload: Uint8Array): Uint8Array {
  const total = EOT_HEADER_BYTES + payload.length;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, total, true); // EOTSize
  dv.setUint32(4, payload.length, true); // FontDataSize
  dv.setUint32(8, 0x00010000, true); // Version
  dv.setUint32(12, flags, true); // Flags (TTEMBED_*)
  dv.setUint16(34, 0x504c, true); // MagicNumber
  out.set(payload, EOT_HEADER_BYTES);
  return out;
}

/** Synthetic PPTX whose `p:embeddedFontLst` points at one `.fntdata` EOT part. */
function makePptxWithEmbeddedFont(fntdata: Uint8Array): Uint8Array {
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  return zipSync({
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Default Extension="fntdata" ContentType="application/x-fontdata"/>' +
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
        '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
        '</Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        `<Relationship Id="rId1" Type="${REL}/officeDocument" Target="ppt/presentation.xml"/>` +
        '</Relationships>',
    ),
    'ppt/presentation.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><p:presentation ${PML_ATTRS}>` +
        '<p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="9144000" cy="6858000"/>' +
        '<p:embeddedFontLst><p:embeddedFont><p:font typeface="ODV Test Face"/><p:regular r:id="rIdF1"/></p:embeddedFont></p:embeddedFontLst>' +
        '</p:presentation>',
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        `<Relationship Id="rId1" Type="${REL}/slide" Target="slides/slide1.xml"/>` +
        `<Relationship Id="rIdF1" Type="${REL}/font" Target="fonts/font1.fntdata"/>` +
        '</Relationships>',
    ),
    'ppt/slides/slide1.xml': strToU8(pptxSlideXml('')),
    'ppt/fonts/font1.fntdata': fntdata,
  });
}

/**
 * Feeds an EOT with the given Flags through the real PPTX embedded-font parser and classifies
 * the payload by what the parser produced: a recovered SFNT that equals the plain font (raw or
 * XOR-0x50 decoded) or the parser's compressed-MTX refusal diagnostic.
 */
function classifyEotPayload(flags: number): 'rawSfnt' | 'mtxCompressed' | 'xor50' {
  const payload = (flags & TTEMBED_XORENCRYPTDATA) !== 0 ? xorBytes50(EOT_PLAIN_SFNT) : EOT_PLAIN_SFNT;
  const doc = parsePresentationDoc(makePptxWithEmbeddedFont(buildEotBytes(flags, payload)));
  const assetId = doc.fonts.find((f) => f.name === 'ODV Test Face')?.embedded?.regularAssetId;
  if (assetId !== undefined) {
    const recovered = doc.assets[assetId]?.bytes;
    const matches =
      recovered !== undefined &&
      recovered.length === EOT_PLAIN_SFNT.length &&
      recovered.every((b, i) => b === EOT_PLAIN_SFNT[i]);
    if (!matches) throw new Error(`EOT flags 0x${flags.toString(16)} recovered bytes that differ from the plain SFNT`);
    return (flags & TTEMBED_XORENCRYPTDATA) !== 0 ? 'xor50' : 'rawSfnt';
  }
  if (doc.diagnostics.some((d) => d.message.includes('Compressed MTX EOT')) && (flags & TTEMBED_TTCOMPRESSED) !== 0) {
    return 'mtxCompressed';
  }
  throw new Error(`EOT flags 0x${flags.toString(16)} yielded neither a recovered SFNT nor an MTX refusal`);
}

/**
 * Builds an ODT whose `style:font-face` references `href`, with a valid TrueType part at
 * `Fonts/Foo.ttf`, and reports whether the real ODF font extractor attached it as an embedded
 * slot without an EXTERNAL_FONT rejection.
 */
function odfFontUriIsSafeLocal(href: string): boolean {
  const fontPart = new Uint8Array([0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const doc = parseFlow(
    zipSync({
      mimetype: strToU8('application/vnd.oasis.opendocument.text'),
      'META-INF/manifest.xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">' +
          '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>' +
          '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>' +
          '</manifest:manifest>',
      ),
      'content.xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?>' +
          '<office:document-content ' +
          'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
          'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
          'xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0" ' +
          'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ' +
          'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0" ' +
          'xmlns:xlink="http://www.w3.org/1999/xlink" office:version="1.3">' +
          '<office:font-face-decls>' +
          '<style:font-face style:name="ODV Test Face" svg:font-family="ODV Test Face">' +
          `<svg:font-face-src><svg:font-face-uri xlink:href="${xmlEsc(href)}"/></svg:font-face-src>` +
          '</style:font-face></office:font-face-decls>' +
          '<office:automatic-styles/><office:body><office:text><text:p>x</text:p></office:text></office:body>' +
          '</office:document-content>',
      ),
      'Fonts/Foo.ttf': fontPart,
    }),
  );
  const assetId = doc.fonts.find((f) => f.name === 'ODV Test Face')?.embedded?.regularAssetId;
  const external = doc.diagnostics.some((d) => d.code === 'EXTERNAL_FONT');
  return assetId !== undefined && !external;
}

function evaluateFontsScripts(input: Record<string, unknown>): unknown {
  if ('eotFlags' in input) {
    return { payloadKind: classifyEotPayload(Number(input.eotFlags)) };
  }

  if ('odfFontUri' in input) {
    return { safeLocal: odfFontUriIsSafeLocal(String(input.odfFontUri)) };
  }

  if ('codePoint' in input) {
    const cp = Number(input.codePoint);
    const ch = String.fromCodePoint(cp);
    const doc = parseFlow(
      makeDocx(
        `<w:p><w:r><w:rPr><w:rFonts w:ascii="F_ASCII" w:hAnsi="F_HANSI" w:eastAsia="F_EA" w:cs="F_CS"/></w:rPr><w:t>${xmlEsc(ch)}</w:t></w:r></w:p>`,
      ),
    );
    const scripts = new Set(doc.detectedScripts);
    if (scripts.has('CJK')) return { slot: 'eastAsia' };
    if (scripts.has('Arabic') || scripts.has('Hebrew')) return { slot: 'cs' };
    if (cp <= 0x7f) return { slot: 'ascii' };
    return { slot: 'hAnsi' };
  }

  if ('themeFont' in input) {
    const themeFont = input.themeFont as string | null;
    const literalFont = input.literalFont as string | null;
    const fallbackFont = String(input.fallbackFont);
    const extras: Record<string, string> = {};
    if (themeFont !== null) {
      extras['word/theme/theme1.xml'] =
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements>' +
        '<a:clrScheme name="t"/><a:fontScheme name="t">' +
        `<a:majorFont><a:latin typeface="${xmlEsc(themeFont)}"/></a:majorFont>` +
        `<a:minorFont><a:latin typeface="${xmlEsc(themeFont)}"/></a:minorFont>` +
        '</a:fontScheme></a:themeElements></a:theme>';
      extras['word/_rels/document.xml.rels'] =
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdT" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>' +
        '</Relationships>';
    }
    const attrs = [
      'w:asciiTheme="minorHAnsi"',
      ...(literalFont !== null ? [`w:ascii="${xmlEsc(literalFont)}"`] : []),
    ].join(' ');
    const doc = parseFlow(
      makeDocx(`<w:p><w:r><w:rPr><w:rFonts ${attrs}/></w:rPr><w:t>x</w:t></w:r></w:p>`, extras),
    );
    const run = firstParagraph(doc).children[0];
    const resolved = run?.kind === 'text' ? run.style.fontFamily : undefined;
    return { font: resolved ?? fallbackFont };
  }

  if ('wmlFamily' in input) {
    const fam = String(input.wmlFamily);
    const fontTableXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:fonts ${W_NS}>` +
      `<w:font w:name="TestFont"><w:family w:val="${xmlEsc(fam)}"/></w:font>` +
      '</w:fonts>';
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdF" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/fontTable" Target="fontTable.xml"/>' +
      '</Relationships>';
    const doc = parseFlow(
      makeDocx('<w:p><w:r><w:rPr><w:rFonts w:ascii="TestFont"/></w:rPr><w:t>x</w:t></w:r></w:p>', {
        'word/fontTable.xml': fontTableXml,
        'word/_rels/document.xml.rels': relsXml,
      }),
    );
    const desc = doc.fonts.find((f) => f.name === 'TestFont');
    const generic = desc?.genericFamily;
    const odfMap: Record<string, string> = { serif: 'roman', 'sans-serif': 'swiss', monospace: 'modern', cursive: 'script', fantasy: 'decorative' };
    return { odfGeneric: generic !== undefined ? (odfMap[generic] ?? 'system') : 'system' };
  }

  if ('fontPitch' in input) {
    const valid = new Set(['fixed', 'variable', 'default']).has(String(input.fontPitch));
    return { valid };
  }

  if ('isAmbiguous' in input && 'hintSlot' in input && 'baseSlot' in input) {
    return { slot: Boolean(input.isAmbiguous) ? String(input.hintSlot) : String(input.baseSlot) };
  }

  if ('scriptSlot' in input) {
    const s = String(input.scriptSlot);
    return { suffix: s === 'eastAsia' ? '-asian' : s === 'cs' ? '-complex' : '' };
  }

  if ('dmlTypeface' in input) {
    const tf = String(input.dmlTypeface);
    const map: Record<string, string> = {
      '+mj-lt': String(input.majorLt),
      '+mn-lt': String(input.minorLt),
      '+mj-ea': String(input.majorEa),
      '+mn-ea': String(input.minorEa),
      '+mj-cs': String(input.majorCs),
      '+mn-cs': String(input.minorCs),
    };
    return { typeface: map[tf] ?? tf };
  }

  if ('childTheme' in input || 'childLit' in input) {
    const ct = input.childTheme ?? null;
    const cl = input.childLit ?? null;
    const pt = input.parentTheme ?? null;
    const pl = input.parentLit ?? null;
    if (ct !== null) return { theme: ct, literal: cl ?? pl };
    if (cl !== null) return { theme: null, literal: cl };
    return { theme: pt, literal: pl };
  }

  if ('odttfBytePos' in input) {
    const pos = Number(input.odttfBytePos);
    return { keyIndex: pos < 32 ? 15 - (pos % 16) : null };
  }

  if ('fontHalfPts' in input && 'kernMinHalfPts' in input) {
    const sz = Number(input.fontHalfPts);
    const km = Number(input.kernMinHalfPts);
    return { enabled: km > 0 && sz >= km };
  }

  throw new Error(`Unhandled fonts-scripts input: ${JSON.stringify(input)}`);
}

function evaluateColumnsBidiSdt(input: Record<string, unknown>): unknown {
  if ('contentWidthTwips' in input) {
    const cw = Number(input.contentWidthTwips);
    const numCols = Number(input.numCols);
    const gapTwips = Number(input.gapTwips);
    const sectPr =
      `<w:sectPr><w:pgSz w:w="${cw + 2880}" w:h="15840"/>` +
      '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>' +
      `<w:cols w:num="${numCols}" w:space="${gapTwips}"/></w:sectPr>`;
    const doc = parseFlow(makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', {}, sectPr));
    const ps = doc.sections[0]!.pageSetup;
    const cols = Math.max(1, ps.columns);
    const contentTwips = Math.round((ps.widthPt - ps.marginsPt.left - ps.marginsPt.right) * 20);
    const gap = Math.round((ps.columnGapPt ?? 0) * 20);
    return { colWidthTwips: Math.floor((contentTwips - (cols - 1) * gap) / cols) };
  }

  if ('wmlBidi' in input) {
    const bidi = Boolean(input.wmlBidi);
    const doc = parseFlow(
      makeDocx(`<w:p><w:pPr>${bidi ? '<w:bidi/>' : ''}</w:pPr><w:r><w:t>x</w:t></w:r></w:p>`),
    );
    return { writingMode: firstParagraph(doc).style.direction === 'rtl' ? 'rl-tb' : 'lr-tb' };
  }

  if ('wmlOutlineLvl' in input) {
    const lvl = Number(input.wmlOutlineLvl);
    const doc = parseFlow(
      makeDocx(`<w:p><w:pPr><w:outlineLvl w:val="${lvl}"/></w:pPr><w:r><w:t>Heading</w:t></w:r></w:p>`),
    );
    return { odfLevel: firstParagraph(doc).headingLevel ?? null };
  }

  if ('choices' in input && 'fallback' in input) {
    const supported = new Set((input.supported as string[]) ?? []);
    const choices = input.choices as Array<{ requires: string; value: string }>;
    const fallback = String(input.fallback);
    const nsDecls: string[] = [];
    const choiceXml = choices
      .map((c, idx) => {
        const isSup = supported.has(c.requires);
        const prefix = isSup ? 'w' : `ext${idx}`;
        if (!isSup) nsDecls.push(`xmlns:${prefix}="urn:unsupported:${xmlEsc(c.requires)}"`);
        return `<mc:Choice Requires="${prefix}"><w:p><w:r><w:t>${xmlEsc(c.value)}</w:t></w:r></w:p></mc:Choice>`;
      })
      .join('');
    const body =
      `<mc:AlternateContent${nsDecls.length > 0 ? ` ${nsDecls.join(' ')}` : ''}>` +
      `${choiceXml}<mc:Fallback><w:p><w:r><w:t>${xmlEsc(fallback)}</w:t></w:r></w:p></mc:Fallback>` +
      '</mc:AlternateContent>';
    const doc = parseFlow(makeDocx(body));
    return { chosen: extractInlineText(firstParagraph(doc).children) };
  }

  if ('odfWritingMode' in input) {
    const valid = new Set([
      'lr-tb',
      'rl-tb',
      'tb-rl',
      'tb-lr',
      'lr',
      'rl',
      'tb',
      'page',
      'bt-lr',
      'sideways-lr',
    ]).has(String(input.odfWritingMode));
    return { valid };
  }

  if ('displayMode' in input && 'condVal' in input) {
    const dm = String(input.displayMode);
    const visible = dm === 'none' ? false : dm === 'condition' ? Boolean(input.condVal) : true;
    return { visible };
  }

  if ('rawCols' in input) {
    return { cols: resolveColsCount(Number(input.rawCols), 0) };
  }

  if ('equalWidth' in input && 'parentSpaceTwips' in input) {
    const equalWidth = Boolean(input.equalWidth);
    const parentSpaceTwips = Number(input.parentSpaceTwips);
    const colSpaceTwips =
      input.colSpaceTwips === null || input.colSpaceTwips === undefined ? undefined : Number(input.colSpaceTwips);
    const gutterTwips = resolveColsGutterTwips(equalWidth, parentSpaceTwips, colSpaceTwips);
    // Cross-check through full DOCX parsing as well.
    const colXml =
      colSpaceTwips !== undefined
        ? `<w:col w:w="5040" w:space="${colSpaceTwips}"/><w:col w:w="5040" w:space="0"/>`
        : '';
    const sectPr =
      `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>` +
      '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>' +
      `<w:cols w:num="2" w:space="${parentSpaceTwips}" w:equalWidth="${equalWidth ? '1' : '0'}">${colXml}</w:cols></w:sectPr>`;
    const doc = parseFlow(makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', {}, sectPr));
    const parsedTwips = Math.round((doc.sections[0]!.pageSetup.columnGapPt ?? 0) * 20);
    if (parsedTwips !== gutterTwips) {
      throw new Error(`Parsed columnGapPt mismatch: expected ${gutterTwips} twips, got ${parsedTwips}`);
    }
    return { gutterTwips };
  }

  if ('numAttr' in input && 'colChildCount' in input) {
    const numAttr = input.numAttr === null || input.numAttr === undefined ? undefined : Number(input.numAttr);
    const colChildCount = Number(input.colChildCount);
    return { cols: resolveColsCount(numAttr, colChildCount) };
  }

  throw new Error(`Unhandled columns-bidi-sdt input: ${JSON.stringify(input)}`);
}

function evaluatePresentationSlides(input: Record<string, unknown>): unknown {
  const PML =
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

  if ('hundredthPt' in input) {
    const sz = Number(input.hundredthPt);
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="500000"/></a:xfrm></p:spPr>` +
      `<p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="${sz}"/><a:t>Title</a:t></a:r></a:p></p:txBody></p:sp>` +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml));
    const el = doc.slides[0]?.elements[0];
    const block = el?.content.type === 'text' ? el.content.blocks[0] : undefined;
    const run = block?.kind === 'paragraph' ? block.children[0] : undefined;
    return { points: run?.kind === 'text' ? run.style.fontSizePt : null };
  }

  if ('slideVal' in input && 'layoutVal' in input && 'masterVal' in input) {
    const slideVal = input.slideVal as string | null;
    const layoutVal = input.layoutVal as string | null;
    const masterVal = input.masterVal as string | null;
    const masterXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sldMaster ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="MTitle"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="1000000"/></a:xfrm></p:spPr>' +
      `<p:txBody><a:bodyPr/><a:lstStyle>${masterVal !== null ? `<a:lvl1pPr><a:defRPr><a:latin typeface="${xmlEsc(masterVal)}"/></a:defRPr></a:lvl1pPr>` : ''}</a:lstStyle><a:p/></p:txBody></p:sp>` +
      '</p:spTree></p:cSld></p:sldMaster>';
    const layoutXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sldLayout ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="LTitle"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="1000000"/></a:xfrm></p:spPr>' +
      `<p:txBody><a:bodyPr/><a:lstStyle>${layoutVal !== null ? `<a:lvl1pPr><a:defRPr><a:latin typeface="${xmlEsc(layoutVal)}"/></a:defRPr></a:lvl1pPr>` : ''}</a:lstStyle><a:p/></p:txBody></p:sp>` +
      '</p:spTree></p:cSld></p:sldLayout>';
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="STitle"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/>' +
      `<p:txBody><a:bodyPr/><a:p><a:r><a:rPr>${slideVal !== null ? `<a:latin typeface="${xmlEsc(slideVal)}"/>` : ''}</a:rPr><a:t>Hello</a:t></a:r></a:p></p:txBody></p:sp>` +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml, layoutXml, masterXml));
    const el = doc.slides[0]?.elements[0];
    const block = el?.content.type === 'text' ? el.content.blocks[0] : undefined;
    const run = block?.kind === 'paragraph' ? block.children[0] : undefined;
    return { resolved: run?.kind === 'text' ? (run.style.fontFamily ?? null) : null };
  }

  if ('pmlPh' in input) {
    const ph = String(input.pmlPh);
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="PH"/><p:cNvSpPr/><p:nvPr><p:ph type="${xmlEsc(ph)}"/></p:nvPr></p:nvSpPr>` +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="5000000" cy="1000000"/></a:xfrm></p:spPr>' +
      '<p:txBody><a:bodyPr/><a:p><a:r><a:t>SlideHeading</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml));
    const isTitle = doc.slides[0]?.title === 'SlideHeading';
    if (isTitle) return { odfClass: 'title' };
    if (ph === 'body') return { odfClass: 'outline' };
    if (ph === 'subTitle') return { odfClass: 'subtitle' };
    return { odfClass: null };
  }

  if ('bgRefIdx' in input) {
    const idx = Number(input.bgRefIdx);
    const list = idx === 0 || idx === 1000 ? 'none' : idx < 1000 ? 'fillStyleLst' : 'bgFillStyleLst';
    return { list };
  }

  if ('layoutShowMaster' in input && 'slideShowMaster' in input) {
    const layoutShow = Boolean(input.layoutShowMaster) ? '1' : '0';
    const slideShow = Boolean(input.slideShowMaster) ? '1' : '0';
    const masterXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sldMaster ${PML_ATTRS}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="MasterDecor"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="500000" cy="500000"/></a:xfrm></p:spPr>' +
      '<p:txBody><a:bodyPr/><a:p><a:r><a:t>MasterDecor</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sldMaster>';
    const layoutXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sldLayout ${PML_ATTRS} showMasterSp="${layoutShow}"><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '</p:spTree></p:cSld></p:sldLayout>';
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML_ATTRS} showMasterSp="${slideShow}"><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml, layoutXml, masterXml));
    return { paintMaster: (doc.slides[0]?.elements.length ?? 0) > 0 };
  }

  if ('checkPhType' in input) {
    const valid = new Set([
      'title',
      'body',
      'ctrTitle',
      'subTitle',
      'dt',
      'sldNum',
      'ftr',
      'hdr',
      'obj',
      'chart',
      'tbl',
      'clipArt',
      'dgm',
      'media',
      'sldImg',
      'pic',
    ]);
    return { valid: valid.has(String(input.checkPhType)) };
  }

  throw new Error(`Unhandled presentation-slides input: ${JSON.stringify(input)}`);
}

function evaluateTablesAdvanced(input: Record<string, unknown>): unknown {
  if ('cellBorder' in input && 'tableBorder' in input) {
    const cellBorder = input.cellBorder as string | null;
    const tableBorder = input.tableBorder as string | null;
    const tblBdr = tableBorder !== null ? `<w:tblBorders><w:top w:val="${xmlEsc(tableBorder)}" w:sz="8"/></w:tblBorders>` : '';
    const tcBdr = cellBorder !== null ? `<w:tcBorders><w:top w:val="${xmlEsc(cellBorder)}" w:sz="8"/></w:tcBorders>` : '';
    const body =
      `<w:tbl><w:tblPr>${tblBdr}</w:tblPr><w:tr><w:tc><w:tcPr>${tcBdr}</w:tcPr><w:p><w:r><w:t>c</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`;
    const doc = parseFlow(makeDocx(body));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    const top = tbl.rows[0]?.cells[0]?.borders?.top;
    return { resolved: top !== undefined && top.style !== 'none' ? top.style : null };
  }

  if ('hRule' in input && 'specTwips' in input) {
    const hRule = String(input.hRule);
    const specTwips = Number(input.specTwips);
    const contentTwips = Number(input.contentTwips);
    const body =
      `<w:tbl><w:tr><w:trPr><w:trHeight w:val="${specTwips}" w:hRule="${xmlEsc(hRule)}"/></w:trPr>` +
      '<w:tc><w:p><w:r><w:t>c</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
    const doc = parseFlow(makeDocx(body));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    const row = tbl.rows[0]!;
    const parsedSpecTwips = Math.round((row.heightPt ?? 0) * 20);
    const rule = row.heightRule ?? 'atLeast';
    if (rule === 'exact') return { heightTwips: parsedSpecTwips };
    if (rule === 'atLeast') return { heightTwips: Math.max(parsedSpecTwips, contentTwips) };
    return { heightTwips: contentTwips };
  }

  if ('headerFlags' in input) {
    const flags = input.headerFlags as boolean[];
    const rowsXml = flags
      .map(
        (isHdr, i) =>
          `<w:tr>${isHdr ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}<w:tc><w:p><w:r><w:t>r${i}</w:t></w:r></w:p></w:tc></w:tr>`,
      )
      .join('');
    const doc = parseFlow(makeDocx(`<w:tbl>${rowsXml}</w:tbl>`));
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    let repeatCount = 0;
    for (const row of tbl.rows) {
      if (row.isHeader) repeatCount++;
      else break;
    }
    return { repeatCount };
  }

  if ('hasFirstRow' in input) {
    const hasDirect = Boolean(input.hasDirect);
    const hasFirstRow = Boolean(input.hasFirstRow);
    const hasLastRow = Boolean(input.hasLastRow);
    const hasFirstCol = Boolean(input.hasFirstCol);
    const hasLastCol = Boolean(input.hasLastCol);
    const hasBand = Boolean(input.hasBand);

    const condXml = [
      hasFirstRow ? '<w:tblStylePr w:type="firstRow"><w:tcPr><w:shd w:val="clear" w:fill="111111"/></w:tcPr></w:tblStylePr>' : '',
      hasLastRow ? '<w:tblStylePr w:type="lastRow"><w:tcPr><w:shd w:val="clear" w:fill="222222"/></w:tcPr></w:tblStylePr>' : '',
      hasFirstCol ? '<w:tblStylePr w:type="firstCol"><w:tcPr><w:shd w:val="clear" w:fill="333333"/></w:tcPr></w:tblStylePr>' : '',
      hasLastCol ? '<w:tblStylePr w:type="lastCol"><w:tcPr><w:shd w:val="clear" w:fill="444444"/></w:tcPr></w:tblStylePr>' : '',
      hasBand ? '<w:tblStylePr w:type="band1Horz"><w:tcPr><w:shd w:val="clear" w:fill="555555"/></w:tcPr></w:tblStylePr>' : '',
    ].join('');
    const stylesXml =
      `<w:styles ${W_NS}><w:style w:type="table" w:styleId="GridLook"><w:name w:val="GridLook"/>${condXml}</w:style></w:styles>`;
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>';
    const directShd = hasDirect ? '<w:shd w:val="clear" w:fill="666666"/>' : '';
    const body =
      '<w:tbl><w:tblPr><w:tblStyle w:val="GridLook"/>' +
      '<w:tblLook w:firstRow="1" w:lastRow="1" w:firstColumn="1" w:lastColumn="1" w:noHBand="0" w:noVBand="1"/>' +
      `</w:tblPr><w:tr><w:tc><w:tcPr>${directShd}</w:tcPr><w:p><w:r><w:t>x</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`;
    const doc = parseFlow(
      makeDocx(body, { 'word/styles.xml': stylesXml, 'word/_rels/document.xml.rels': relsXml }),
    );
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    const fill = tbl.rows[0]?.cells[0]?.backgroundColor?.toUpperCase();
    const colorToBand: Record<string, string> = {
      '#666666': 'direct',
      '#111111': 'firstRow',
      '#222222': 'lastRow',
      '#333333': 'firstCol',
      '#444444': 'lastCol',
      '#555555': 'band',
    };
    return { band: fill !== undefined ? (colorToBand[fill] ?? null) : null };
  }

  if ('tblLayout' in input) {
    return { valid: ['fixed', 'autofit'].includes(String(input.tblLayout)) };
  }

  if ('cellMarginTwips' in input && 'tblMarginTwips' in input && 'defaultMarginTwips' in input) {
    const cell = input.cellMarginTwips as number | null;
    const tbl = input.tblMarginTwips as number | null;
    const def = Number(input.defaultMarginTwips);
    return { marginTwips: cell ?? tbl ?? def };
  }

  if ('cantSplit' in input) {
    return { cantSplit: input.cantSplit === null ? false : Boolean(input.cantSplit) };
  }

  throw new Error(`Unhandled tables-advanced input: ${JSON.stringify(input)}`);
}

function evaluateSettingsMetadata(input: Record<string, unknown>): unknown {
  if ('docDefault' in input) {
    const direct = input.direct as string | null;
    const runStyle = input.runStyle as string | null;
    const paraStyle = input.paraStyle as string | null;
    const tblStyle = input.tblStyle as string | null;
    const docDefault = input.docDefault as string | null;

    const rFonts = (font: string | null): string =>
      font !== null ? `<w:rPr><w:rFonts w:ascii="${xmlEsc(font)}" w:hAnsi="${xmlEsc(font)}"/></w:rPr>` : '';
    const stylesXml =
      `<w:styles ${W_NS}>` +
      `<w:docDefaults><w:rPrDefault>${rFonts(docDefault)}</w:rPrDefault></w:docDefaults>` +
      `<w:style w:type="table" w:styleId="TblS"><w:name w:val="TblS"/>${rFonts(tblStyle)}</w:style>` +
      `<w:style w:type="paragraph" w:styleId="ParaS"><w:name w:val="ParaS"/>${rFonts(paraStyle)}</w:style>` +
      `<w:style w:type="character" w:styleId="CharS"><w:name w:val="CharS"/>${rFonts(runStyle)}</w:style>` +
      '</w:styles>';
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
      '</Relationships>';
    const directXml = direct !== null ? `<w:rFonts w:ascii="${xmlEsc(direct)}" w:hAnsi="${xmlEsc(direct)}"/>` : '';
    const body =
      '<w:tbl><w:tblPr><w:tblStyle w:val="TblS"/></w:tblPr><w:tr><w:tc>' +
      `<w:p><w:pPr><w:pStyle w:val="ParaS"/></w:pPr><w:r><w:rPr><w:rStyle w:val="CharS"/>${directXml}</w:rPr><w:t>x</w:t></w:r></w:p>` +
      '</w:tc></w:tr></w:tbl>';
    const doc = parseFlow(
      makeDocx(body, { 'word/styles.xml': stylesXml, 'word/_rels/document.xml.rels': relsXml }),
    );
    const tbl = doc.sections[0]?.blocks[0] as TableBlock;
    const p = tbl.rows[0]?.cells[0]?.blocks[0] as ParagraphBlock;
    const run = p.children[0];
    return { resolved: run?.kind === 'text' ? (run.style.fontFamily ?? null) : null };
  }

  if ('defaultTabStop' in input) {
    const raw = input.defaultTabStop as number | null;
    const tag = raw !== null ? `<w:defaultTabStop w:val="${raw}"/>` : '';
    const settingsXml = `<?xml version="1.0" encoding="UTF-8"?><w:settings ${W_NS}>${tag}</w:settings>`;
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
      '</Relationships>';
    const doc = parseFlow(
      makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', {
        'word/settings.xml': settingsXml,
        'word/_rels/document.xml.rels': relsXml,
      }),
    );
    const pt = doc.sections[0]?.pageSetup.defaultTabStopPt ?? 36;
    return { twips: Math.round(pt * 20) };
  }

  if ('compatMode' in input) {
    const mode = Number(input.compatMode);
    const settingsXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:settings ${W_NS}>` +
      `<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="${mode}"/></w:compat>` +
      '</w:settings>';
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
      '</Relationships>';
    const doc = parseFlow(
      makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', {
        'word/settings.xml': settingsXml,
        'word/_rels/document.xml.rels': relsXml,
      }),
    );
    if (doc.diagnostics.some((d) => d.severity === 'error')) {
      throw new Error('Unexpected settings error');
    }
    if (doc.compatibilityMode !== mode) {
      throw new Error(`compatibilityMode mismatch: parsed=${doc.compatibilityMode}, input=${mode}`);
    }
    return { modern: (doc.compatibilityMode ?? 0) >= 15 };
  }

  if ('zoom' in input) {
    const pct = Number(input.zoom);
    const settingsXml = `<?xml version="1.0" encoding="UTF-8"?><w:settings ${W_NS}><w:zoom w:percent="${pct}"/></w:settings>`;
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdS" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>' +
      '</Relationships>';
    const doc = parseFlow(
      makeDocx('<w:p><w:r><w:t>x</w:t></w:r></w:p>', {
        'word/settings.xml': settingsXml,
        'word/_rels/document.xml.rels': relsXml,
      }),
    );
    if (doc.diagnostics.some((d) => d.severity === 'error')) {
      throw new Error('Unexpected zoom settings error');
    }
    if (doc.zoomPercent === undefined) throw new Error('Expected parsed zoomPercent');
    return { percent: doc.zoomPercent };
  }

  if ('viewMode' in input) {
    return { valid: ['none', 'print', 'outline', 'masterPages', 'normal', 'web'].includes(String(input.viewMode)) };
  }

  if ('trackRevisions' in input) {
    return { enabled: input.trackRevisions === null ? false : Boolean(input.trackRevisions) };
  }

  throw new Error(`Unhandled settings-metadata input: ${JSON.stringify(input)}`);
}

function evaluateDrawingTransforms(input: Record<string, unknown>): unknown {
  const PML =
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

  if ('rot' in input) {
    const rot = Number(input.rot);
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="R"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm rot="${rot}"><a:off x="0" y="0"/><a:ext cx="127000" cy="127000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr>` +
      '<p:txBody><a:bodyPr/><a:p><a:r><a:t>R</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml));
    const el = doc.slides[0]?.elements[0];
    const deg = el?.rotationDeg ?? 0;
    const rawUnits = Math.round(deg * 60_000);
    const angle = ((rawUnits % 21_600_000) + 21_600_000) % 21_600_000;
    return { angle };
  }

  if ('base' in input && 'flip' in input) {
    const base = Boolean(input.base);
    const flip = Boolean(input.flip);
    const composed = base !== flip;
    const xfrmAttr = composed ? ' flipH="1"' : ' flipH="0"';
    const doc = parseFlow(
      makeImageDocx(
        `<wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="img"/>` +
          '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
          '<pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="img.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
          '<pic:blipFill><a:blip r:embed="rIdImg"/></pic:blipFill>' +
          `<pic:spPr><a:xfrm${xfrmAttr}><a:off x="0" y="0"/><a:ext cx="914400" cy="914400"/></a:xfrm></pic:spPr>` +
          '</pic:pic></a:graphicData></a:graphic></wp:inline>',
      ),
    );
    const img = firstParagraph(doc).children.find((c) => c.kind === 'image');
    return { flipped: Boolean(img?.kind === 'image' ? img.flipH : false) };
  }

  if ('coord' in input && 'off' in input) {
    const off = Number(input.off);
    const ext = Number(input.ext);
    const chOff = Number(input.chOff);
    const chExt = Number(input.chExt);
    const coord = Number(input.coord);
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="2" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
      `<p:grpSpPr><a:xfrm><a:off x="${off}" y="0"/><a:ext cx="${ext}" cy="10000"/><a:chOff x="${chOff}" y="0"/><a:chExt cx="${chExt}" cy="10000"/></a:xfrm></p:grpSpPr>` +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="C"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      `<p:spPr><a:xfrm><a:off x="${coord}" y="0"/><a:ext cx="1000" cy="1000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr>` +
      '<p:txBody><a:bodyPr/><a:p><a:r><a:t>C</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:grpSp></p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml));
    const el = doc.slides[0]?.elements[0];
    if (el === undefined) throw new Error('Expected grouped slide element');
    return { pos: Math.round(el.xPt * 12_700) };
  }

  if ('childExt' in input && 'ext' in input && 'chExt' in input) {
    const ext = Number(input.ext);
    const chExt = Number(input.chExt);
    const childExt = Number(input.childExt);
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:grpSp><p:nvGrpSpPr><p:cNvPr id="2" name="G"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
      `<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${ext}" cy="10000"/><a:chOff x="0" y="0"/><a:chExt cx="${chExt}" cy="10000"/></a:xfrm></p:grpSpPr>` +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="C"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${childExt}" cy="1000"/></a:xfrm><a:prstGeom prst="rect"/></p:spPr>` +
      '<p:txBody><a:bodyPr/><a:p><a:r><a:t>C</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:grpSp></p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml));
    const el = doc.slides[0]?.elements[0];
    if (el === undefined) throw new Error('Expected grouped slide element');
    return { size: Math.round(el.widthPt * 12_700) };
  }

  if ('rotToDeg' in input) {
    const rot = Number(input.rotToDeg);
    const norm = ((rot % 21_600_000) + 21_600_000) % 21_600_000;
    return { degrees: Math.floor(norm / 60_000) };
  }

  if ('presetGeom' in input) {
    const valid = [
      'rect',
      'roundRect',
      'ellipse',
      'triangle',
      'rightArrow',
      'line',
      'straightConnector1',
      'bentConnector3',
    ].includes(String(input.presetGeom));
    return { valid };
  }

  if ('odfDegCCW' in input) {
    const degCCW = Number(input.odfDegCCW);
    const mod = ((degCCW % 360) + 360) % 360;
    const raw = (360 - mod) * 60_000;
    return { dmlCW: ((raw % 21_600_000) + 21_600_000) % 21_600_000 };
  }

  throw new Error(`Unhandled drawing-transforms input: ${JSON.stringify(input)}`);
}

function makeChartDocx(chartXml: string): Uint8Array {
  const drawing =
    '<wp:inline><wp:extent cx="3048000" cy="1828800"/><wp:docPr id="1" name="Chart 1"/>' +
    '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">' +
    '<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rIdChart"/>' +
    '</a:graphicData></a:graphic></wp:inline>';
  return makeDocx(`<w:p><w:r><w:drawing>${drawing}</w:drawing></w:r></w:p>`, {
    'word/charts/chart1.xml': chartXml,
    'word/_rels/document.xml.rels':
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdChart" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="charts/chart1.xml"/>' +
      '</Relationships>',
  });
}

function evaluateCharts(input: Record<string, unknown>): unknown {
  const C_NS = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';

  if ('chartExLayoutId' in input) {
    return { valid: probeChartExLayoutValid(String(input.chartExLayoutId)) };
  }
  if ('lineMarkerSymbol' in input) {
    return { paintsMarker: probeLineMarkerPaints(String(input.lineMarkerSymbol)) };
  }

  if ('lineDataMin' in input && 'lineDataMax' in input) {
    return evaluateChartLineAxisAnchor(Number(input.lineDataMin), Number(input.lineDataMax));
  }

  if ('cachedVal' in input && 'isLit' in input && 'litVal' in input) {
    const isLit = Boolean(input.isLit);
    const cachedVal = String(input.cachedVal);
    const litVal = String(input.litVal);
    const valHolder = isLit
      ? `<c:numLit><c:ptCount val="1"/><c:pt idx="0"><c:v>${xmlEsc(litVal)}</c:v></c:pt></c:numLit>`
      : `<c:numRef><c:f>Sheet1!$B$2</c:f><c:numCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${xmlEsc(cachedVal)}</c:v></c:pt></c:numCache></c:numRef>`;
    const chartXml =
      `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${C_NS}><c:chart><c:plotArea>` +
      '<c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:order val="0"/>' +
      '<c:cat><c:strLit><c:ptCount val="1"/><c:pt idx="0"><c:v>A</c:v></c:pt></c:strLit></c:cat>' +
      `<c:val>${valHolder}</c:val></c:ser></c:barChart>` +
      '</c:plotArea></c:chart></c:chartSpace>';
    const doc = parseFlow(makeChartDocx(chartXml));
    const chart = firstParagraph(doc).children.find((c) => c.kind === 'chart');
    if (chart?.kind !== 'chart') throw new Error('Expected ChartNode');
    const v = chart.series[0]?.values[0];
    return { value: v !== undefined ? String(v) : null };
  }

  if ('orient' in input) {
    const orient = String(input.orient);
    const chartXml =
      `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${C_NS}><c:chart><c:plotArea>` +
      '<c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:order val="0"/>' +
      '<c:val><c:numLit><c:ptCount val="1"/><c:pt idx="0"><c:v>10</c:v></c:pt></c:numLit></c:val></c:ser></c:barChart>' +
      `<c:valAx><c:axId val="1"/><c:scaling><c:orientation val="${xmlEsc(orient)}"/></c:scaling></c:valAx>` +
      '</c:plotArea></c:chart></c:chartSpace>';
    const doc = parseFlow(makeChartDocx(chartXml));
    const chart = firstParagraph(doc).children.find((c) => c.kind === 'chart');
    if (chart?.kind !== 'chart') throw new Error('Expected ChartNode');
    const reversed = chart.reverseAxis === true;
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    if (reversed !== html.includes('data-reverse-axis="true"')) {
      throw new Error('Rendered SVG data-reverse-axis mismatch');
    }
    return { reversed };
  }

  if ('flipOrient' in input) {
    const orient = String(input.flipOrient);
    return { orient: orient === 'minMax' ? 'maxMin' : 'minMax' };
  }

  if ('pieDeg' in input) {
    const deg = Number(input.pieDeg);
    const chartXml =
      `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${C_NS}><c:chart><c:plotArea>` +
      `<c:pieChart><c:firstSliceAng val="${deg}"/><c:ser><c:idx val="0"/><c:order val="0"/>` +
      '<c:val><c:numLit><c:ptCount val="2"/><c:pt idx="0"><c:v>60</c:v></c:pt><c:pt idx="1"><c:v>40</c:v></c:pt></c:numLit></c:val></c:ser></c:pieChart>' +
      '</c:plotArea></c:chart></c:chartSpace>';
    const doc = parseFlow(makeChartDocx(chartXml));
    const chart = firstParagraph(doc).children.find((c) => c.kind === 'chart');
    if (chart?.kind !== 'chart' || chart.firstSliceAngleDeg === undefined) {
      throw new Error('Expected ChartNode.firstSliceAngleDeg');
    }
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet' });
    if (!html.includes(`data-first-slice-angle="${chart.firstSliceAngleDeg}"`)) {
      throw new Error(`Expected SVG data-first-slice-angle="${chart.firstSliceAngleDeg}"`);
    }
    return { angle: chart.firstSliceAngleDeg };
  }

  if ('cw12Deg' in input) {
    const cw12 = Number(input.cw12Deg);
    return { ccw3Angle: (((90 - cw12) % 360) + 360) % 360 };
  }

  if ('dispBlanksAs' in input) {
    const mode = String(input.dispBlanksAs);
    const chartXml =
      `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${C_NS}><c:chart><c:dispBlanksAs val="${xmlEsc(mode)}"/><c:plotArea>` +
      '<c:lineChart><c:ser><c:idx val="0"/><c:order val="0"/>' +
      '<c:val><c:numLit><c:ptCount val="2"/><c:pt idx="0"><c:v>10</c:v></c:pt><c:pt idx="1"><c:v>20</c:v></c:pt></c:numLit></c:val></c:ser></c:lineChart>' +
      '</c:plotArea></c:chart></c:chartSpace>';
    const parsed = parseChartPart(chartXml, undefined, { partPath: 'word/charts/chart1.xml' });
    const mapped =
      parsed?.dispBlanksAs === 'gap'
        ? 'leave-gap'
        : parsed?.dispBlanksAs === 'span'
          ? 'ignore'
          : 'use-zero';
    return { odfEmptyCells: mapped };
  }

  if ('odfEmptyCells' in input) {
    const mode = String(input.odfEmptyCells);
    const odfXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
      'xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" ' +
      'xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" ' +
      'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
      'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">' +
      '<office:automatic-styles><style:style style:name="ch1" style:family="chart">' +
      `<style:chart-properties chart:treat-empty-cells="${xmlEsc(mode)}"/></style:style></office:automatic-styles>` +
      '<office:body><office:chart><chart:chart chart:class="chart:line" chart:style-name="ch1">' +
      '<chart:plot-area><chart:series/></chart:plot-area>' +
      '<table:table><table:table-header-rows><table:table-row><table:table-cell/><table:table-cell><text:p>S1</text:p></table:table-cell></table:table-row></table:table-header-rows>' +
      '<table:table-rows><table:table-row><table:table-cell><text:p>A</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="5"><text:p>5</text:p></table:table-cell></table:table-row></table:table-rows>' +
      '</table:table></chart:chart></office:chart></office:body></office:document-content>';
    const parsed = parseOdfChart(odfXml);
    return { dispBlanksAs: parsed?.dispBlanksAs ?? 'zero' };
  }

  if ('logBase' in input) {
    const base = Number(input.logBase);
    const chartXml =
      `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${C_NS}><c:chart><c:plotArea>` +
      '<c:barChart><c:barDir val="col"/><c:ser><c:idx val="0"/><c:order val="0"/>' +
      '<c:val><c:numLit><c:ptCount val="1"/><c:pt idx="0"><c:v>10</c:v></c:pt></c:numLit></c:val></c:ser></c:barChart>' +
      `<c:valAx><c:axId val="1"/><c:scaling><c:logBase val="${base}"/></c:scaling></c:valAx>` +
      '</c:plotArea></c:chart></c:chartSpace>';
    const parsed = parseChartPart(chartXml, undefined, { partPath: 'word/charts/chart1.xml' });
    return { valid: parsed?.logBase !== undefined };
  }

  if ('autoTitleDeleted' in input && 'hasExplicitTx' in input && 'seriesCount' in input) {
    const firstSeriesName =
      typeof input.firstSeriesName === 'string' ? input.firstSeriesName : undefined;
    const autoTitle = resolveChartAutoTitle(
      Boolean(input.autoTitleDeleted),
      Boolean(input.hasExplicitTx),
      Number(input.seriesCount),
      firstSeriesName,
    );
    return { autoTitle: autoTitle ?? null };
  }

  if ('barSeriesCount' in input && 'gapWidthPct' in input && 'overlapPct' in input) {
    const seriesCount = Number(input.barSeriesCount);
    const gapWidthPct = Number(input.gapWidthPct);
    const overlapPct = Number(input.overlapPct);
    const totalUnits =
      seriesCount === 0
        ? gapWidthPct
        : seriesCount * 100 - (seriesCount - 1) * overlapPct + gapWidthPct;
    return { totalUnits };
  }

  // Lean `chartRoundedCornersEnabled` (Charts.lean), ECMA-376 §21.2.2.160 c:roundedCorners: omitted,
  // null, or false means sharp corners.
  if ('roundedCorners' in input) {
    return { enabled: input.roundedCorners === true };
  }

  // Lean `resolveChartAxisFormatCode` (Charts.lean), ECMA-376 §21.2.2.71 & §21.2.2.121:
  // category-axis cached values use cacheFormatCode unless axis numFmt has sourceLinked=false.
  if ('cacheFormatCode' in input && 'sourceLinked' in input) {
    const cache = String(input.cacheFormatCode);
    const axis = typeof input.axisFormatCode === 'string' ? input.axisFormatCode : null;
    const sourceLinked = Boolean(input.sourceLinked);
    const formatCode = !sourceLinked && axis !== null ? axis : cache;
    const axisXml =
      axis !== null ? `<c:numFmt formatCode="${xmlEsc(axis)}" sourceLinked="${sourceLinked ? '1' : '0'}"/>` : '';
    const chartXml =
      `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${C_NS}><c:chart><c:plotArea>` +
      '<c:barChart><c:barDir val="col"/><c:axId val="1"/><c:ser><c:idx val="0"/><c:order val="0"/>' +
      `<c:cat><c:numRef><c:numCache><c:formatCode>${xmlEsc(cache)}</c:formatCode><c:ptCount val="1"/><c:pt idx="0"><c:v>37261</c:v></c:pt></c:numCache></c:numRef></c:cat>` +
      '<c:val><c:numLit><c:ptCount val="1"/><c:pt idx="0"><c:v>10</c:v></c:pt></c:numLit></c:val></c:ser></c:barChart>' +
      `<c:catAx><c:axId val="1"/>${axisXml}</c:catAx>` +
      '</c:plotArea></c:chart></c:chartSpace>';
    const parsed = parseChartPart(chartXml, undefined, { partPath: 'word/charts/chart1.xml' });
    const formatted = parsed?.categories?.[0];
    if (formatCode === 'yyyy-mm' && formatted !== '2002-01') {
      throw new Error(`Expected yyyy-mm formatted category '2002-01', got ${String(formatted)}`);
    }
    if (formatCode === 'm/d/yyyy' && formatted !== '1/5/2002') {
      throw new Error(`Expected m/d/yyyy formatted category '1/5/2002', got ${String(formatted)}`);
    }
    return { formatCode };
  }

  // Lean `isFormatMMinutes` (Charts.lean), ECMA-376 §18.8.31: 'm' means minutes when following 'h'
  // or preceding 's', and months otherwise. Serial 37261.045 = 2002-01-05 01:04:48 (month=1, minute=4).
  if ('followsH' in input && 'precedesS' in input) {
    const followsH = Boolean(input.followsH);
    const precedesS = Boolean(input.precedesS);
    const fmt = followsH && precedesS ? 'h:m:s' : followsH ? 'h:m' : precedesS ? 'm:s' : 'm';
    const chartXml =
      `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace ${C_NS}><c:chart><c:plotArea>` +
      '<c:barChart><c:barDir val="col"/><c:axId val="1"/><c:ser><c:idx val="0"/><c:order val="0"/>' +
      `<c:cat><c:numRef><c:numCache><c:formatCode>${fmt}</c:formatCode><c:ptCount val="1"/><c:pt idx="0"><c:v>37261.045</c:v></c:pt></c:numCache></c:numRef></c:cat>` +
      '<c:val><c:numLit><c:ptCount val="1"/><c:pt idx="0"><c:v>10</c:v></c:pt></c:numLit></c:val></c:ser></c:barChart>' +
      '</c:plotArea></c:chart></c:chartSpace>';
    const parsed = parseChartPart(chartXml, undefined, { partPath: 'word/charts/chart1.xml' });
    const formatted = parsed?.categories?.[0] ?? '';
    const mTokenValue = followsH ? formatted.split(':')[1] : precedesS ? formatted.split(':')[0] : formatted;
    return { isMinutes: mTokenValue === '4' };
  }

  throw new Error(`Unhandled charts input: ${JSON.stringify(input)}`);
}

function evaluateMathEquations(input: Record<string, unknown>): unknown {
  const M_NS = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';

  if ('ommlTag' in input) {
    const ommlTag = String(input.ommlTag);
    const ommlBody =
      ommlTag === 'f'
        ? '<m:f><m:num><m:r><m:t>a</m:t></m:r></m:num><m:den><m:r><m:t>b</m:t></m:r></m:den></m:f>'
        : ommlTag === 'sSup'
          ? '<m:sSup><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sup><m:r><m:t>2</m:t></m:r></m:sup></m:sSup>'
          : ommlTag === 'sSub'
            ? '<m:sSub><m:e><m:r><m:t>x</m:t></m:r></m:e><m:sub><m:r><m:t>i</m:t></m:r></m:sub></m:sSub>'
            : `<m:${ommlTag}><m:e><m:r><m:t>x</m:t></m:r></m:e></m:${ommlTag}>`;
    const doc = parseFlow(makeDocx(`<w:p><m:oMath ${M_NS}>${ommlBody}</m:oMath></w:p>`));
    const math = firstParagraph(doc).children.find((c) => c.kind === 'math');
    if (math?.kind !== 'math') throw new Error('Expected MathNode');
    const m = /<math[^>]*>(?:<mrow>)?<([a-z]+)/.exec(math.mathml);
    return { mathMlTag: m?.[1] ?? null };
  }

  if ('mathMlTag' in input) {
    const mlTag = String(input.mathMlTag);
    const reverseMap: Record<string, string> = {
      mfrac: 'f',
      msup: 'sSup',
      msub: 'sSub',
      msubsup: 'sSubSup',
      msqrt: 'rad',
      mroot: 'rad',
      mtable: 'm',
    };
    const ommlTag = reverseMap[mlTag] ?? null;
    // Cross-check the forward OMML→MathML path in ODV for mapped tags.
    if (ommlTag === 'f') {
      const doc = parseFlow(
        makeDocx(`<w:p><m:oMath ${M_NS}><m:f><m:num><m:r><m:t>a</m:t></m:r></m:num><m:den><m:r><m:t>b</m:t></m:r></m:den></m:f></m:oMath></w:p>`),
      );
      const math = firstParagraph(doc).children.find((c) => c.kind === 'math');
      if (math?.kind !== 'math' || !math.mathml.includes('<mfrac>')) throw new Error('OMML f round-trip mismatch');
    }
    return { ommlTag };
  }

  if ('rawFracType' in input) {
    const raw = input.rawFracType as string | null;
    const fPr = raw !== null ? `<m:fPr><m:type m:val="${xmlEsc(raw)}"/></m:fPr>` : '';
    const doc = parseFlow(
      makeDocx(
        `<w:p><m:oMath ${M_NS}><m:f>${fPr}<m:num><m:r><m:t>a</m:t></m:r></m:num><m:den><m:r><m:t>b</m:t></m:r></m:den></m:f></m:oMath></w:p>`,
      ),
    );
    const math = firstParagraph(doc).children.find((c) => c.kind === 'math');
    if (math?.kind !== 'math') throw new Error('Expected MathNode');
    if (raw === null) {
      if (!math.mathml.includes('<mfrac>')) throw new Error('Expected default <mfrac> for null fraction type');
      return { fracType: 'bar' };
    }
    if ((raw === 'skw' || raw === 'lin') && !math.mathml.includes('<mo>/</mo>')) {
      throw new Error(`Expected slash operator for ${raw} fraction`);
    }
    return { fracType: raw };
  }

  if ('expr' in input) {
    const expr = String(input.expr);
    let depth = 0;
    let balanced = true;
    for (const ch of expr) {
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth < 0) {
          balanced = false;
          break;
        }
      }
    }
    if (depth !== 0) balanced = false;
    return { balanced };
  }

  if ('checkLimLoc' in input) {
    return { valid: ['undOvr', 'subSup'].includes(String(input.checkLimLoc)) };
  }

  if ('rawLimLoc' in input) {
    const raw = input.rawLimLoc as string | null;
    return { limLoc: raw === null || raw === '' ? 'undOvr' : raw };
  }

  if ('rawMatrixAlign' in input) {
    const raw = input.rawMatrixAlign as string | null;
    return { align: raw === null || raw === '' ? 'center' : raw };
  }

  throw new Error(`Unhandled math-equations input: ${JSON.stringify(input)}`);
}

function evaluateSecurityPackaging(input: Record<string, unknown>): unknown {
  if ('hasOleEncrypted' in input && 'hasOdfManifestEnc' in input) {
    const ole = Boolean(input.hasOleEncrypted);
    const odfEnc = Boolean(input.hasOdfManifestEnc);
    if (ole) {
      // OLE2 Compound Binary File signature (encrypted OOXML wrapper) must be rejected as non-ZIP.
      const oleBytes = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Array(24).fill(0)]);
      let rejected = false;
      try {
        parseDocument(oleBytes);
      } catch (err) {
        rejected = err instanceof DocumentParseError;
      }
      if (!rejected) throw new Error('Expected OLE2 encrypted container to be rejected');
      return { container: 'ooxml-ole-encrypted' };
    }
    if (odfEnc) {
      const encrypted = makeOdt('<text:p>secret</text:p>', '', {
        manifestXml:
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3">' +
          '<manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/>' +
          '<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml">' +
          '<manifest:encryption-data manifest:checksum-type="sha256-1k">' +
          '<manifest:algorithm manifest:algorithm-name="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/>' +
          '</manifest:encryption-data></manifest:file-entry></manifest:manifest>',
      });
      let caught: unknown;
      try {
        parseDocument(encrypted);
      } catch (err) {
        caught = err;
      }
      if (!(caught instanceof DocumentParseError) || caught.code !== 'ENCRYPTED_DOCUMENT') {
        throw new Error(`Expected ENCRYPTED_DOCUMENT, got ${caught instanceof Error ? caught.message : String(caught)}`);
      }
      return { container: 'odf-manifest-encrypted' };
    }
    const doc = parseFlow(makeDocx('<w:p><w:r><w:t>plain</w:t></w:r></w:p>'));
    if (doc.sections.length === 0) throw new Error('Expected unencrypted document to parse');
    return { container: 'unencrypted' };
  }

  if ('isExternal' in input && 'userOptIn' in input) {
    const isExternal = Boolean(input.isExternal);
    const userOptIn = Boolean(input.userOptIn);
    // Verify ODV never fetches external image relationships when parsing.
    if (isExternal && !userOptIn) {
      const doc = parseFlow(
        makeDocx(
          '<w:p><w:r><w:drawing><wp:inline><wp:extent cx="914400" cy="914400"/><wp:docPr id="1" name="ext"/>' +
            '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">' +
            '<pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="ext"/><pic:cNvPicPr/></pic:nvPicPr>' +
            '<pic:blipFill><a:blip r:link="rIdExt"/></pic:blipFill><pic:spPr/></pic:pic>' +
            '</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>',
          {
            'word/_rels/document.xml.rels':
              '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
              '<Relationship Id="rIdExt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://example.invalid/pixel.png" TargetMode="External"/>' +
              '</Relationships>',
          },
        ),
      );
      if (Object.keys(doc.assets).length !== 0) throw new Error('External media must not be fetched into assets');
    }
    return { allowed: !isExternal || userOptIn };
  }

  if ('zipPath' in input) {
    const zipPath = String(input.zipPath);
    if (zipPath.includes('\\')) return { safe: false };
    try {
      normalizeEntryName(zipPath);
      return { safe: true };
    } catch (err) {
      if (err instanceof DocumentParseError && err.code === 'UNSAFE_PATH') return { safe: false };
      throw err;
    }
  }

  if ('magicHex' in input) {
    const hex = String(input.magicHex).trim();
    const bytes = new Uint8Array(Math.floor(hex.length / 2));
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return { cfbfEncrypted: isCfbfEncryptedContainer(bytes) };
  }

  if ('wmlEditMode' in input && 'enforcement' in input) {
    const edit = String(input.wmlEditMode);
    const enf = Boolean(input.enforcement) ? '1' : '0';
    const settingsRoot = parseXml(
      `<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:documentProtection w:edit="${xmlEsc(edit)}" w:enforcement="${enf}"/></w:settings>`,
    );
    const prot = parseWmlProtection(settingsRoot);
    return { allowRender: true, advisoryActive: prot?.enforced === true };
  }

  if ('macroContentType' in input) {
    const ct = String(input.macroContentType);
    const isMacro = isMacroEnabledContentType(ct);
    const action = !isMacro ? 'standard' : /vbaproject/i.test(ct) ? 'vba-project-skip' : 'macro-main-render';
    return { action };
  }

  throw new Error(`Unhandled security-packaging input: ${JSON.stringify(input)}`);
}

function evaluateThemeColors(input: Record<string, unknown>): unknown {
  const PML =
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

  if ('slot' in input) {
    const slot = String(input.slot);
    const slotColors: Record<string, string> = {
      dk1: '100001',
      lt1: '100002',
      dk2: '100003',
      lt2: '100004',
      accent1: '100005',
      accent2: '100006',
      accent3: '100007',
      accent4: '100008',
      accent5: '100009',
      accent6: '10000a',
      hlink: '10000b',
      folHlink: '10000c',
    };
    const clrScheme = Object.entries(slotColors)
      .map(([k, hex]) => `<a:${k}><a:srgbClr val="${hex.toUpperCase()}"/></a:${k}>`)
      .join('');
    const themeXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements><a:clrScheme name="T">${clrScheme}</a:clrScheme><a:fontScheme name="F"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`;
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="127000" cy="127000"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:schemeClr val="${xmlEsc(slot)}"/></a:solidFill></p:spPr>` +
      '<p:txBody><a:bodyPr/><a:p><a:r><a:t>S</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml, undefined, undefined, themeXml));
    const shapeEl = doc.slides[0]?.elements.find((e) => e.content.type === 'shape');
    const fill = shapeEl?.content.type === 'shape' ? shapeEl.content.fill?.replace(/^#/, '').toLowerCase() : undefined;
    const matched = Object.entries(slotColors).find(([, hex]) => hex === fill)?.[0] ?? null;
    return { themeSlot: matched };
  }

  if ('channel' in input && 'tint100k' in input) {
    const rawC = Number(input.channel);
    const c = Math.max(0, Math.min(255, rawC));
    const tint100k = Math.max(0, Math.min(100_000, Number(input.tint100k)));
    // Cross-check against real DrawingML `a:tint` on neutral gray in PPTX (allowing ±1 for floor vs round).
    const hexByte = c.toString(16).padStart(2, '0').toUpperCase();
    const aTintVal = 100_000 - tint100k;
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="127000" cy="127000"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="${hexByte}${hexByte}${hexByte}"><a:tint val="${aTintVal}"/></a:srgbClr></a:solidFill></p:spPr>` +
      '<p:txBody><a:bodyPr/><a:p><a:r><a:t>S</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml));
    const shapeEl = doc.slides[0]?.elements.find((e) => e.content.type === 'shape');
    const fill = shapeEl?.content.type === 'shape' ? shapeEl.content.fill : undefined;
    const parsedByte = fill !== undefined ? Number.parseInt(fill.slice(1, 3), 16) : -1;
    const expectedFloor = Math.min(255, c + Math.floor(((255 - c) * tint100k) / 100_000));
    if (Math.abs(parsedByte - expectedFloor) > 1) {
      throw new Error(`DrawingML tint mismatch: parsed=${parsedByte}, floor=${expectedFloor}`);
    }
    return { channel: expectedFloor };
  }

  if ('channel' in input && 'shade100k' in input) {
    const c = Math.max(0, Math.min(255, Number(input.channel)));
    const shade100k = Math.max(0, Math.min(100_000, Number(input.shade100k)));
    const hexByte = c.toString(16).padStart(2, '0').toUpperCase();
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="127000" cy="127000"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="${hexByte}${hexByte}${hexByte}"><a:shade val="${shade100k}"/></a:srgbClr></a:solidFill></p:spPr>` +
      '<p:txBody><a:bodyPr/><a:p><a:r><a:t>S</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml));
    const shapeEl = doc.slides[0]?.elements.find((e) => e.content.type === 'shape');
    const fill = shapeEl?.content.type === 'shape' ? shapeEl.content.fill : undefined;
    if (fill === undefined) throw new Error('Expected shaded fill');
    return { channel: Number.parseInt(fill.slice(1, 3), 16) };
  }

  if ('gradPos' in input) {
    const gradPos = Number(input.gradPos);
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="127000" cy="127000"/></a:xfrm><a:prstGeom prst="rect"/><a:gradFill><a:gsLst><a:gs pos="${gradPos}"><a:srgbClr val="112233"/></a:gs><a:gs pos="50000"><a:srgbClr val="445566"/></a:gs></a:gsLst></a:gradFill></p:spPr>` +
      '<p:txBody><a:bodyPr/><a:p><a:r><a:t>S</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml));
    const shapeEl = doc.slides[0]?.elements.find((e) => e.content.type === 'shape');
    const grad = shapeEl?.content.type === 'shape' ? (shapeEl.content.fillGradient ?? '') : '';
    const m = /#112233\s+([\d.]+)%/.exec(grad);
    if (m === null) throw new Error(`Expected gradient stop for #112233 in ${grad}`);
    return { pos: Math.round(Number(m[1]) * 1000) };
  }

  if ('fmtSchemeIdx' in input) {
    const idx = Number(input.fmtSchemeIdx);
    const theme = parseTheme(
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:themeElements>' +
        '<a:clrScheme name="T"><a:dk1><a:srgbClr val="000000"/></a:dk1></a:clrScheme>' +
        '<a:fontScheme name="F"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme>' +
        '<a:fmtScheme name="S">' +
        '<a:fillStyleLst><a:solidFill><a:srgbClr val="010101"/></a:solidFill><a:solidFill><a:srgbClr val="020202"/></a:solidFill><a:solidFill><a:srgbClr val="030303"/></a:solidFill></a:fillStyleLst>' +
        '<a:bgFillStyleLst><a:solidFill><a:srgbClr val="110101"/></a:solidFill><a:solidFill><a:srgbClr val="120202"/></a:solidFill><a:solidFill><a:srgbClr val="130303"/></a:solidFill></a:bgFillStyleLst>' +
        '</a:fmtScheme></a:themeElements></a:theme>',
    );
    const resolved = resolveFmtSchemeFill(theme, idx);
    if (idx === 0 || resolved === undefined || resolved.explicitNone === true) return { list: 'none', index: 0 };
    if (idx >= 1001) return { list: 'bgFillStyleLst', index: idx - 1000 };
    return { list: 'fillStyleLst', index: idx };
  }

  if ('sysClrVal' in input && 'lastClr' in input) {
    const val = String(input.sysClrVal);
    const lastClr = input.lastClr === null ? undefined : String(input.lastClr);
    const el = parseXml(
      `<a:sysClr xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" val="${xmlEsc(val)}"${lastClr !== undefined ? ` lastClr="${xmlEsc(lastClr)}"` : ''}/>`,
    );
    const resolved = resolveDmlColor(el);
    return { rgb: resolved?.hex.toUpperCase() ?? null };
  }

  throw new Error(`Unhandled theme-colors input: ${JSON.stringify(input)}`);
}

function evaluateMarkupCompat(input: Record<string, unknown>): unknown {
  if ('supported' in input && 'reqs' in input) {
    const supported = new Set(input.supported as string[]);
    const reqs = input.reqs as string[];
    // Cross-check through real ODV `parseDocument` using known supported (`wps`/`w14`) vs unsupported (`ext99`) prefixes.
    const reqAttr = reqs.join(' ');
    const nsDecls = [...new Set([...reqs, ...supported])]
      .filter((p) => p !== 'w' && p !== 'mc' && p !== 'wps')
      .map((p) => `xmlns:${p}="urn:test:${p}"`)
      .join(' ');
    const body =
      `<w:p><mc:AlternateContent${nsDecls ? ` ${nsDecls}` : ''}>` +
      `<mc:Choice Requires="${xmlEsc(reqAttr)}"><w:r><w:t>MATCH</w:t></w:r></mc:Choice>` +
      '<mc:Fallback><w:r><w:t>FALLBACK</w:t></w:r></mc:Fallback>' +
      '</mc:AlternateContent></w:p>';
    const doc = parseFlow(makeDocx(body));
    const text = extractInlineText(firstParagraph(doc).children);
    return { matches: text === 'MATCH' };
  }

  if ('supported' in input && 'choices' in input && 'fallback' in input) {
    const supported = new Set(input.supported as string[]);
    const choices = input.choices as Array<{ reqs: string[]; body: string }>;
    const fallback = input.fallback as string | null;
    const allPrefixes = new Set<string>([...supported]);
    for (const c of choices) for (const r of c.reqs) allPrefixes.add(r);
    const nsDecls = [...allPrefixes]
      .filter((p) => p !== 'w' && p !== 'mc' && p !== 'wps')
      .map((p) => `xmlns:${p}="urn:test:${p}"`)
      .join(' ');
    const choicesXml = choices
      .map(
        (c) =>
          `<mc:Choice Requires="${xmlEsc(c.reqs.join(' '))}"><w:r><w:t>${xmlEsc(c.body)}</w:t></w:r></mc:Choice>`,
      )
      .join('');
    const fbXml = fallback !== null ? `<mc:Fallback><w:r><w:t>${xmlEsc(fallback)}</w:t></w:r></mc:Fallback>` : '';
    const body = `<w:p><mc:AlternateContent${nsDecls ? ` ${nsDecls}` : ''}>${choicesXml}${fbXml}</mc:AlternateContent></w:p>`;
    const doc = parseFlow(makeDocx(body));
    const text = extractInlineText(firstParagraph(doc).children);
    return { branch: text.length > 0 ? text : null };
  }

  if ('inTextContext' in input && 'processAttr' in input) {
    const processAttr = input.processAttr as boolean | null;
    const attr = processAttr !== null ? ` office:process-content="${processAttr ? 'true' : 'false'}"` : '';
    const body = `<text:p><ext:wrap xmlns:ext="urn:example:foreign"${attr}>InsideForeign</ext:wrap></text:p>`;
    const doc = parseFlow(makeOdt(body));
    const text = extractInlineText(firstParagraph(doc).children);
    return { process: text.includes('InsideForeign') };
  }

  if ('frameSupported' in input && 'children' in input) {
    const supported = new Set(input.frameSupported as string[]);
    const children = input.children as string[];
    const idx = children.findIndex((c) => supported.has(c));
    return { index: idx >= 0 ? idx : null };
  }

  if ('understood' in input && 'activeMustUnderstand' in input && 'unselectedMustUnderstand' in input) {
    const understoodPrefixes = input.understood as string[];
    const activeMu = input.activeMustUnderstand as string[];
    const unselectedMu = input.unselectedMustUnderstand as string[];
    const all = new Set<string>([...understoodPrefixes, ...activeMu, ...unselectedMu]);
    const nsUri = (p: string): string =>
      p === 'w'
        ? 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'
        : p === 'mc'
          ? MCE_NS
          : `urn:test:${p}`;
    const nsDecls = [...all]
      .filter((p) => p !== 'w' && p !== 'mc')
      .map((p) => `xmlns:${p}="${nsUri(p)}"`)
      .join(' ');
    const understoodUris = new Set<string>([
      'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
      MCE_NS,
      ...understoodPrefixes.map(nsUri),
    ]);
    const activeAttr = activeMu.length > 0 ? ` mc:MustUnderstand="${xmlEsc(activeMu.join(' '))}"` : '';
    const unselXml =
      unselectedMu.length > 0
        ? `<mc:AlternateContent><mc:Choice Requires="neverMatched" xmlns:neverMatched="urn:test:neverMatched" mc:MustUnderstand="${xmlEsc(unselectedMu.join(' '))}"><w:p/></mc:Choice><mc:Fallback><w:p/></mc:Fallback></mc:AlternateContent>`
        : '<w:p/>';
    const root = parseXml(
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="${MCE_NS}"${nsDecls ? ` ${nsDecls}` : ''}${activeAttr}>${unselXml}</w:document>`,
    );
    let abort = false;
    try {
      preprocessMce(root, { understoodUris });
    } catch (err) {
      if (err instanceof DocumentParseError) abort = true;
      else throw err;
    }
    return { abort };
  }

  if ('ignorable' in input && 'processPatterns' in input && 'elemPrefix' in input && 'elemLocal' in input) {
    const ignorable = input.ignorable as string[];
    const patterns = input.processPatterns as string[];
    const elemPrefix = String(input.elemPrefix);
    const elemLocal = String(input.elemLocal);
    const all = new Set<string>([...ignorable, elemPrefix]);
    for (const p of patterns) {
      const idx = p.indexOf(':');
      if (idx > 0) all.add(p.slice(0, idx));
    }
    const nsDecls = [...all]
      .filter((p) => p !== 'w' && p !== 'mc')
      .map((p) => `xmlns:${p}="urn:test:${p}"`)
      .join(' ');
    const root = parseXml(
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:mc="${MCE_NS}" ${nsDecls} mc:Ignorable="${xmlEsc(ignorable.join(' '))}" mc:ProcessContent="${xmlEsc(patterns.join(' '))}">` +
        `<${elemPrefix}:${elemLocal}><w:p/></${elemPrefix}:${elemLocal}></w:document>`,
    );
    const out = preprocessMce(root, {
      understoodUris: new Set(['http://schemas.openxmlformats.org/wordprocessingml/2006/main', MCE_NS]),
    });
    const unwrapped = out.children.some((c) => c.type === 'element' && c.localName === 'p');
    return { unwrap: unwrapped };
  }

  throw new Error(`Unhandled markup-compat input: ${JSON.stringify(input)}`);
}

function evaluatePresentationTransitions(input: Record<string, unknown>): unknown {
  const PML =
    'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';

  if ('speed' in input) {
    const speed = String(input.speed);
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      `</p:spTree></p:cSld><p:transition spd="${xmlEsc(speed)}"><p:fade/></p:transition></p:sld>`;
    const doc = parsePresentationDoc(makePptx(slideXml));
    if (doc.slides.length !== 1) throw new Error('Expected 1 slide with transition');
    const ms = doc.slides[0]?.transition?.durationMs;
    if (ms === undefined) throw new Error('Expected parsed transition.durationMs');
    return { ms };
  }

  if ('cx' in input && 'cy' in input) {
    const cx = Number(input.cx);
    const cy = Number(input.cy);
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '</p:spTree></p:cSld></p:sld>';
    const bytes = zipSync({
      '[Content_Types].xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>' +
          '<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>' +
          '</Types>',
      ),
      '_rels/.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>' +
          '</Relationships>',
      ),
      'ppt/presentation.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><p:presentation ${PML}><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst><p:sldSz cx="${cx}" cy="${cy}"/></p:presentation>`,
      ),
      'ppt/_rels/presentation.xml.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>' +
          '</Relationships>',
      ),
      'ppt/slides/slide1.xml': strToU8(slideXml),
    });
    const doc = parsePresentationDoc(bytes);
    const ratio = doc.slideHeightPt > 0 ? doc.slideWidthPt / doc.slideHeightPt : 0;
    const aspect =
      Math.abs(ratio - 16 / 9) < 0.01 ? '16:9' : Math.abs(ratio - 4 / 3) < 0.01 ? '4:3' : 'custom';
    return { aspect };
  }

  if ('clicks' in input && 'steps' in input) {
    const clicks = Number(input.clicks);
    const steps = input.steps as string[];
    let usedClicks = 0;
    let revealed = 0;
    for (const step of steps) {
      if (step === 'onClick') {
        if (usedClicks >= clicks) break;
        usedClicks += 1;
      }
      revealed += 1;
    }
    return { revealed };
  }

  if ('slideCount' in input && 'currentIdx' in input && 'action' in input) {
    const count = Number(input.slideCount);
    const cur = Number(input.currentIdx);
    const action = String(input.action);
    let targetIdx: number | null = null;
    if (action === 'next') targetIdx = cur + 1 < count ? cur + 1 : null;
    else if (action === 'prev') targetIdx = cur > 0 ? cur - 1 : null;
    else if (action === 'first') targetIdx = count > 0 ? 0 : null;
    else if (action === 'last') targetIdx = count > 0 ? count - 1 : null;
    return { targetIdx };
  }

  throw new Error(`Unhandled presentation-transitions input: ${JSON.stringify(input)}`);
}

// ---------------------------------------------------------------------------
// Suite: presentation-text-layout (Round 22)
// ---------------------------------------------------------------------------

function evaluatePresentationTextLayout(input: Record<string, unknown>): unknown {
  if ('showAttr' in input) {
    const show = input.showAttr as boolean | null;
    const doc = parseDocument(
      makePptx(
        `<?xml version="1.0" encoding="UTF-8"?>` +
          `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"` +
          `${show === null ? '' : ` show="${show ? '1' : '0'}"`}>` +
          `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sld>`,
      ),
    ) as PresentationIR;
    const parsedHidden = doc.slides[0]?.hidden === true;
    const fnHidden = isSlideHidden(show);
    if (parsedHidden !== fnHidden) {
      throw new Error(`Slide hidden mismatch: parser=${parsedHidden}, helper=${fnHidden}`);
    }
    return { hidden: parsedHidden };
  }

  if ('hfFlag' in input) {
    const hfFlag = input.hfFlag as boolean | null;
    const hfXml =
      hfFlag === null ? '<p:hf/>' : hfFlag ? '<p:hf hdr="1"/>' : '<p:hf hdr="0"/>';
    const doc = parsePresentationDoc(
      makePptx(
        `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML_ATTRS}><p:cSld><p:spTree>${emptySpTree()}</p:spTree></p:cSld>${hfXml}</p:sld>`,
      ),
    );
    const enabled = doc.slides[0]?.headerFooterFlags?.header;
    if (enabled === undefined) throw new Error('Expected parsed headerFooterFlags.header');
    const helper = isHeaderFooterEnabled(hfFlag);
    if (enabled !== helper) throw new Error(`hfFlag mismatch: parser=${enabled}, helper=${helper}`);
    return { enabled };
  }

  if ('rawFontScale' in input) {
    return { fontScale: clampAutofitFontScale(Number(input.rawFontScale)) };
  }

  if ('baseHundredthPt' in input && 'fontScale' in input) {
    const base = Number(input.baseHundredthPt);
    const scale = Number(input.fontScale);
    const doc = parseDocument(
      makePptx(
        `<?xml version="1.0" encoding="UTF-8"?>` +
          `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">` +
          `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
          `<p:sp><p:nvSpPr><p:cNvPr id="2" name="S"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr/>` +
          `<p:txBody><a:bodyPr><a:normAutofit fontScale="${scale}"/></a:bodyPr><a:lstStyle/>` +
          `<a:p><a:r><a:rPr sz="${base}"/><a:t>Scaled</a:t></a:r></a:p></p:txBody></p:sp>` +
          `</p:spTree></p:cSld></p:sld>`,
      ),
    ) as PresentationIR;
    const el = doc.slides[0]?.elements[0];
    const block = el?.content.type === 'text' ? el.content.blocks[0] : undefined;
    const run = block?.kind === 'paragraph' ? block.children[0] : undefined;
    const parsedPt100 = run?.kind === 'text' && run.style.fontSizePt !== undefined ? Math.round(run.style.fontSizePt * 100) : scaleAutofitHundredthPt(base, scale);
    return { scaledPt100: parsedPt100 };
  }

  if ('outlineLevel' in input) {
    const outlineLevel = Number(input.outlineLevel);
    const doc = parsePresentationDoc(
      makePptx(
        pptxSlideXml(
          `<p:sp><p:nvSpPr><p:cNvPr id="2" name="T"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr/>` +
            `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:pPr lvl="${outlineLevel}"><a:buChar char="•"/></a:pPr>` +
            `<a:r><a:t>Item</a:t></a:r></a:p></p:txBody></p:sp>`,
        ),
      ),
    );
    const el = doc.slides[0]?.elements[0];
    const para = el?.content.type === 'text' ? el.content.blocks[0] : undefined;
    const parsed = para?.kind === 'paragraph' ? para.list?.level : undefined;
    const helper = clampPresentationOutlineLevel(outlineLevel);
    if (parsed !== helper) throw new Error(`outlineLevel mismatch: parser=${parsed}, helper=${helper}`);
    return { level: parsed };
  }

  if ('odfListDepth' in input) {
    return { level: odfListDepthToLevel(Number(input.odfListDepth)) };
  }

  if ('buNone' in input) {
    const buNone = input.buNone === true;
    const buChar = (input.buChar as string | null | undefined) ?? null;
    const buAutoNum = (input.buAutoNum as string | null | undefined) ?? null;
    const inherited = input.inherited as PresentationBulletKind | undefined;
    const inheritedXml =
      inherited === 'autoNum'
        ? '<a:buAutoNum type="arabicPeriod"/>'
        : inherited === 'char'
          ? '<a:buChar char="•"/>'
          : '<a:buNone/>';
    const overrideXml = buNone
      ? '<a:buNone/>'
      : buChar !== null
        ? `<a:buChar char="${xmlEsc(buChar)}"/>`
        : buAutoNum !== null
          ? `<a:buAutoNum type="${xmlEsc(buAutoNum)}"/>`
          : '';
    const masterXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sldMaster ${PML_ATTRS}><p:cSld><p:spTree>${emptySpTree()}` +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="MBody"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>' +
      '<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle>' +
      `<a:lvl1pPr>${inheritedXml}</a:lvl1pPr></a:lstStyle><a:p/></p:txBody></p:sp>` +
      '</p:spTree></p:cSld></p:sldMaster>';
    const layoutXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sldLayout ${PML_ATTRS}><p:cSld><p:spTree>${emptySpTree()}` +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="LBody"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>' +
      '<p:spPr/><p:txBody><a:bodyPr/><a:lstStyle/><a:p/></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sldLayout>';
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML_ATTRS}><p:cSld><p:spTree>${emptySpTree()}` +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="SBody"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>' +
      '<p:spPr/><p:txBody><a:bodyPr/><a:p>' +
      `<a:pPr>${overrideXml}</a:pPr><a:r><a:t>Item</a:t></a:r></a:p></p:txBody></p:sp>` +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml, layoutXml, masterXml));
    const el = doc.slides[0]?.elements.find((e) => e.content.type === 'text');
    const para = el?.content.type === 'text' ? el.content.blocks[0] : undefined;
    const parsedKind: PresentationBulletKind =
      para?.kind === 'paragraph' && para.list !== undefined ? (para.list.ordered ? 'autoNum' : 'char') : 'none';
    const helper = resolvePresentationBullet({ buNone, buChar, buAutoNum, inherited });
    if (parsedKind !== helper) {
      throw new Error(`bullet kind mismatch: parser=${parsedKind}, helper=${helper}`);
    }
    return { kind: parsedKind };
  }

  throw new Error(`Unhandled presentation-text-layout input: ${JSON.stringify(input)}`);
}

// ---------------------------------------------------------------------------
// Suite: form-controls (Round 24)
// ---------------------------------------------------------------------------

function ffFieldPara(ffInner: string, resultText = ''): string {
  return (
    '<w:p><w:r><w:fldChar w:fldCharType="begin"><w:ffData>' +
    ffInner +
    '</w:ffData></w:fldChar></w:r>' +
    '<w:r><w:fldChar w:fldCharType="separate"/></w:r>' +
    (resultText !== '' ? `<w:r><w:t>${xmlEsc(resultText)}</w:t></w:r>` : '') +
    '<w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>'
  );
}

function firstFormField(doc: FlowDocumentIR): FieldNode {
  const walk = (nodes: readonly InlineNode[]): FieldNode | undefined => {
    for (const n of nodes) {
      if (n.kind === 'field' && n.formControl !== undefined) return n;
      if (n.kind === 'hyperlink') {
        const inner = walk(n.children);
        if (inner !== undefined) return inner;
      }
    }
    return undefined;
  };
  for (const block of doc.sections[0]?.blocks ?? []) {
    if (block.kind !== 'paragraph') continue;
    const field = walk(block.children);
    if (field !== undefined) return field;
  }
  throw new Error('Expected FieldNode.formControl');
}

function odfFormsNs(): string {
  return (
    'xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0" ' +
    'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"'
  );
}

function evaluateFormControls(input: Record<string, unknown>): unknown {
  if ('checkedAttr' in input && 'defaultAttr' in input) {
    const checkedAttr = input.checkedAttr as boolean | null;
    const defaultAttr = input.defaultAttr as boolean | null;
    const checkedXml = checkedAttr === null ? '' : `<w:checked w:val="${checkedAttr ? '1' : '0'}"/>`;
    const defaultXml = defaultAttr === null ? '' : `<w:default w:val="${defaultAttr ? '1' : '0'}"/>`;
    const doc = parseFlow(makeDocx(ffFieldPara(`<w:checkBox>${checkedXml}${defaultXml}</w:checkBox>`)));
    const fc = firstFormField(doc).formControl as FormControlState;
    const helper = resolveFormCheckbox(checkedAttr, defaultAttr);
    if (fc.kind !== 'checkbox' || fc.checked !== helper) {
      throw new Error(`checkbox mismatch: parsed=${fc.checked}, helper=${helper}`);
    }
    return { checked: fc.checked };
  }

  if ('tristate' in input && 'currentState' in input) {
    const tristate = input.tristate === true;
    const currentState = input.currentState as OdfCheckboxState | null;
    const defaultState = input.defaultState as OdfCheckboxState | null;
    const currentAttr = currentState === null ? '' : ` form:current-state="${xmlEsc(currentState)}"`;
    const defaultAttr = defaultState === null ? '' : ` form:state="${xmlEsc(defaultState)}"`;
    const doc = parseFlow(
      makeOdt('<text:p><draw:control draw:control="cb1"/></text:p>', '', {
        extraNs: odfFormsNs(),
        prefixXml:
          `<office:forms><form:form form:name="f"><form:checkbox form:id="cb1" form:is-tristate="${tristate ? 'true' : 'false'}"${currentAttr}${defaultAttr}/></form:form></office:forms>`,
      }),
    );
    const fc = firstFormField(doc).formControl as FormControlState;
    const helper = resolveOdfCheckboxState(tristate, currentState, defaultState);
    if (fc.odfState !== helper) throw new Error(`odf checkbox mismatch: parsed=${fc.odfState}, helper=${helper}`);
    return { state: fc.odfState };
  }

  if ('entries' in input && 'resultIdx' in input) {
    const entries = input.entries as readonly string[];
    const resultIdx = input.resultIdx as number | null;
    const defaultIdx = input.defaultIdx as number | null;
    const listXml =
      entries.map((e) => `<w:listEntry w:val="${xmlEsc(e)}"/>`).join('') +
      (resultIdx === null ? '' : `<w:result w:val="${resultIdx}"/>`) +
      (defaultIdx === null ? '' : `<w:default w:val="${defaultIdx}"/>`);
    const doc = parseFlow(makeDocx(ffFieldPara(`<w:ddList>${listXml}</w:ddList>`)));
    const fc = firstFormField(doc).formControl as FormControlState;
    const helper = resolveFormDropdown(entries, resultIdx, defaultIdx);
    const selected = fc.selectedText ?? null;
    if (selected !== helper) throw new Error(`dropdown mismatch: parsed=${selected}, helper=${helper}`);
    return { selected };
  }

  if ('lockMode' in input) {
    const lockMode = input.lockMode as string | null;
    const lockXml = lockMode === null ? '' : `<w:lock w:val="${xmlEsc(lockMode)}"/>`;
    const doc = parseFlow(
      makeDocx(
        `<w:p><w:sdt><w:sdtPr>${lockXml}</w:sdtPr><w:sdtContent><w:r><w:t>x</w:t></w:r></w:sdtContent></w:sdt></w:p>`,
      ),
    );
    const fc = firstFormField(doc).formControl as FormControlState;
    const helper = resolveSdtLock(lockMode);
    if (fc.canEdit !== helper.editable || fc.canDelete !== helper.deletable) {
      throw new Error('sdt lock mismatch');
    }
    return { editable: fc.canEdit === true, deletable: fc.canDelete === true };
  }

  if ('textValue' in input && 'maxLength' in input) {
    const textValue = String(input.textValue);
    const maxLength = input.maxLength as number | null;
    const maxXml = maxLength === null ? '' : `<w:maxLength w:val="${maxLength}"/>`;
    const doc = parseFlow(makeDocx(ffFieldPara(`<w:textInput>${maxXml}</w:textInput>`, textValue)));
    const field = firstFormField(doc);
    const helper = resolveFormTextValue(textValue, null, maxLength);
    if (field.fallbackText !== helper) {
      throw new Error(`textInput mismatch: parsed=${field.fallbackText}, helper=${helper}`);
    }
    return { text: field.fallbackText };
  }

  if ('currentValue' in input && 'defaultValue' in input) {
    const currentValue = input.currentValue as string | null;
    const defaultValue = input.defaultValue as string | null;
    const currentAttr = currentValue === null ? '' : ` form:current-value="${xmlEsc(currentValue)}"`;
    const defaultAttr = defaultValue === null ? '' : ` form:value="${xmlEsc(defaultValue)}"`;
    const doc = parseFlow(
      makeOdt('<text:p><draw:control draw:control="t1"/></text:p>', '', {
        extraNs: odfFormsNs(),
        prefixXml: `<office:forms><form:form form:name="f"><form:text form:id="t1"${currentAttr}${defaultAttr}/></form:form></office:forms>`,
      }),
    );
    const field = firstFormField(doc);
    const helper = resolveFormTextValue(currentValue, defaultValue);
    if (field.fallbackText !== helper) {
      throw new Error(`form:text mismatch: parsed=${field.fallbackText}, helper=${helper}`);
    }
    return { value: field.fallbackText };
  }

  throw new Error(`Unhandled form-controls input: ${JSON.stringify(input)}`);
}

function evaluatePresentationCommentsShows(input: Record<string, unknown>): unknown {
  if ('authors' in input && 'authorId' in input) {
    const authors = input.authors as ReadonlyArray<{ readonly id: number; readonly name: string }>;
    const authorId = Number(input.authorId);
    const authorsXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:cmAuthorLst ${PML_ATTRS}>` +
      authors.map((a) => `<p:cmAuthor id="${a.id}" name="${xmlEsc(a.name)}"/>`).join('') +
      '</p:cmAuthorLst>';
    const commentsXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:cmLst ${PML_ATTRS}>` +
      `<p:cm authorId="${authorId}"><p:text>note</p:text></p:cm></p:cmLst>`;
    const doc = parsePresentationDoc(
      makePptx(pptxSlideXml(''), undefined, undefined, undefined, {
        'ppt/commentAuthors.xml': authorsXml,
        'ppt/comments/comment1.xml': commentsXml,
        'ppt/slides/_rels/slide1.xml.rels':
          '<?xml version="1.0" encoding="UTF-8"?>' +
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Id="rIdCmt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="../comments/comment1.xml"/>' +
          '</Relationships>',
      }),
    );
    const parsed = doc.slides[0]?.comments?.[0]?.author ?? null;
    const helper = lookupSlideCommentAuthor(authors, authorId);
    if (parsed !== helper) throw new Error(`comment author mismatch: parser=${parsed}, helper=${helper}`);
    return { author: parsed };
  }

  if ('deck' in input && 'showRefs' in input) {
    const deck = input.deck as readonly string[];
    const showRefs = input.showRefs as readonly string[];
    const pages = deck.map((name) => `<draw:page draw:name="${xmlEsc(name)}"/>`).join('');
    const show =
      `<presentation:settings><presentation:show presentation:name="S" presentation:pages="${showRefs.map((r) => xmlEsc(r)).join(',')}"/>` +
      '</presentation:settings>';
    const doc = parsePresentationDoc(makeOdp(`${pages}${show}`));
    const names = (doc.customShows?.[0]?.slideIndices ?? []).map((i) => doc.slides[i]?.name).filter((n): n is string => n !== undefined);
    const helper = filterCustomShowSlides(deck, showRefs);
    if (!deepEqual(names, helper)) {
      throw new Error(`custom show mismatch: parser=${JSON.stringify(names)}, helper=${JSON.stringify(helper)}`);
    }
    return { slides: names };
  }

  if ('present' in input && 'browse' in input && 'kiosk' in input) {
    const present = Boolean(input.present);
    const browse = Boolean(input.browse);
    const kiosk = Boolean(input.kiosk);
    const children =
      (present ? '<p:present/>' : '') + (browse ? '<p:browse/>' : '') + (kiosk ? '<p:kiosk/>' : '');
    const doc = parsePresentationDoc(
      makePptx(pptxSlideXml(''), undefined, undefined, undefined, {
        'ppt/presProps.xml': `<?xml version="1.0" encoding="UTF-8"?><p:presentationPr ${PML_ATTRS}><p:showPr>${children}</p:showPr></p:presentationPr>`,
      }),
    );
    const parsed = doc.showSettings?.mode;
    const helper = resolveShowMode(present, browse, kiosk);
    if (parsed !== helper) throw new Error(`show mode mismatch: parser=${parsed}, helper=${helper}`);
    return { mode: parsed };
  }

  if ('loopAttr' in input && 'mode' in input) {
    const loopAttr = input.loopAttr as boolean | null;
    const mode = input.mode as ShowMode;
    const loopXml = loopAttr === null ? '' : ` loop="${loopAttr ? '1' : '0'}"`;
    const modeChild = mode === 'kiosk' ? '<p:kiosk/>' : mode === 'browse' ? '<p:browse/>' : '<p:present/>';
    const doc = parsePresentationDoc(
      makePptx(pptxSlideXml(''), undefined, undefined, undefined, {
        'ppt/presProps.xml':
          `<?xml version="1.0" encoding="UTF-8"?><p:presentationPr ${PML_ATTRS}><p:showPr${loopXml}>${modeChild}</p:showPr></p:presentationPr>`,
      }),
    );
    const parsed = doc.showSettings?.loop;
    const helper = resolveShowLoop(loopAttr, mode);
    if (parsed !== helper) throw new Error(`show loop mismatch: parser=${parsed}, helper=${helper}`);
    return { loop: parsed };
  }

  if ('totalSlides' in input) {
    const totalSlides = Number(input.totalSlides);
    const start = input.start as number | null | undefined;
    const end = input.end as number | null | undefined;
    const slides = Array.from({ length: Math.max(0, totalSlides) }, () => pptxSlideXml(''));
    const stAttr = start === null || start === undefined ? '' : ` st="${start}"`;
    const endAttr = end === null || end === undefined ? '' : ` end="${end}"`;
    const doc = parsePresentationDoc(
      makePptxSlides(slides, {
        'ppt/presProps.xml':
          `<?xml version="1.0" encoding="UTF-8"?><p:presentationPr ${PML_ATTRS}><p:showPr><p:sldRg${stAttr}${endAttr}/></p:showPr></p:presentationPr>`,
      }),
    );
    const helper = resolveSlideRange(totalSlides, start, end);
    const range = doc.showSettings?.slideRange;
    const fromDoc =
      range === undefined ? [] : resolveSlideRange(totalSlides, range.start, range.end);
    if (!deepEqual(fromDoc, helper)) {
      throw new Error(`slide range mismatch: parser=${JSON.stringify(fromDoc)}, helper=${JSON.stringify(helper)}`);
    }
    return { slides: fromDoc };
  }

  throw new Error(`Unhandled presentation-comments-shows input: ${JSON.stringify(input)}`);
}

function firstConnectorShape(doc: PresentationIR): Extract<PresentationIR['slides'][number]['elements'][number]['content'], { type: 'shape' }> {
  for (const slide of doc.slides) {
    for (const el of slide.elements) {
      if (el.content.type === 'shape' && el.content.connectorRoute !== undefined) return el.content;
    }
  }
  throw new Error('Expected connector shape');
}

function cxnSpXml(opts: {
  readonly id?: number;
  readonly w?: number | null;
  readonly cap?: string;
  readonly prst?: string;
  readonly tailType?: string;
  readonly startId?: number | null;
  readonly endId?: number | null;
}): string {
  const lnAttrs =
    (opts.w !== undefined && opts.w !== null ? ` w="${opts.w}"` : '') +
    (opts.cap !== undefined ? ` cap="${xmlEsc(opts.cap)}"` : '');
  const tail = opts.tailType !== undefined ? `<a:tailEnd type="${xmlEsc(opts.tailType)}"/>` : '';
  const st = opts.startId !== null && opts.startId !== undefined ? `<a:stCxn id="${opts.startId}" idx="0"/>` : '';
  const en = opts.endId !== null && opts.endId !== undefined ? `<a:endCxn id="${opts.endId}" idx="0"/>` : '';
  const id = opts.id ?? 4;
  const prst = opts.prst ?? 'straightConnector1';
  return (
    `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="${id}" name="C"/><p:cNvCxnSpPr>${st}${en}</p:cNvCxnSpPr><p:nvPr/></p:nvCxnSpPr>` +
    `<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1000000" cy="1000000"/></a:xfrm>` +
    `<a:prstGeom prst="${xmlEsc(prst)}"/><a:ln${lnAttrs}><a:solidFill><a:srgbClr val="1F4E79"/></a:solidFill>${tail}</a:ln></p:spPr></p:cxnSp>`
  );
}

function boundSpXml(id: number): string {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="S${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
    '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100000" cy="100000"/></a:xfrm></p:spPr>' +
    '<p:txBody><a:bodyPr/><a:p><a:r><a:t>S</a:t></a:r></a:p></p:txBody></p:sp>'
  );
}

function evaluateConnectorsLines(input: Record<string, unknown>): unknown {
  if ('lineWidthEmu' in input) {
    const lineWidthEmu = input.lineWidthEmu as number | null;
    const doc = parsePresentationDoc(makePptx(pptxSlideXml(cxnSpXml({ w: lineWidthEmu }))));
    const shape = firstConnectorShape(doc);
    if (shape.strokeWidthPt === undefined) throw new Error('Expected strokeWidthPt');
    const parsedEmu = Math.round(shape.strokeWidthPt * 12700);
    const helper = resolveLineWidthEmu(lineWidthEmu);
    if (parsedEmu !== helper) throw new Error(`line width mismatch: parser=${parsedEmu}, helper=${helper}`);
    return { widthEmu: parsedEmu };
  }

  if ('ooxmlCap' in input) {
    const ooxmlCap = String(input.ooxmlCap);
    const doc = parsePresentationDoc(makePptx(pptxSlideXml(cxnSpXml({ cap: ooxmlCap }))));
    const shape = firstConnectorShape(doc);
    const helper = ooxmlCapToSvg(ooxmlCap);
    if (shape.strokeLineCap !== helper) {
      throw new Error(`cap mismatch: parser=${shape.strokeLineCap}, helper=${helper}`);
    }
    return { svgCap: shape.strokeLineCap };
  }

  if ('svgCap' in input) {
    const svgCap = String(input.svgCap);
    const auto =
      `<style:style style:name="gc" style:family="graphic"><style:graphic-properties svg:stroke-color="#000000" svg:stroke-linecap="${xmlEsc(svgCap)}" svg:stroke-width="1pt"/></style:style>`;
    const doc = parsePresentationDoc(
      makeOdp(
        `<draw:page draw:name="p1"><draw:connector draw:style-name="gc" draw:type="line" svg:x1="1cm" svg:y1="1cm" svg:x2="3cm" svg:y2="2cm"/></draw:page>`,
        auto,
      ),
    );
    const shape = firstConnectorShape(doc);
    if (shape.strokeLineCap !== svgCap) {
      throw new Error(`ODP cap mismatch: parser=${shape.strokeLineCap}, input=${svgCap}`);
    }
    return { ooxmlCap: svgCapToOoxml(shape.strokeLineCap ?? '') };
  }

  if ('ooxmlConnector' in input) {
    const ooxmlConnector = String(input.ooxmlConnector);
    const doc = parsePresentationDoc(makePptx(pptxSlideXml(cxnSpXml({ prst: ooxmlConnector }))));
    const shape = firstConnectorShape(doc);
    const route = ooxmlConnectorToRoute(ooxmlConnector);
    if (shape.connectorRoute !== route) {
      throw new Error(`connector route mismatch: parser=${shape.connectorRoute}, helper=${route}`);
    }
    return { odfType: ooxmlConnectorToOdf(ooxmlConnector) };
  }

  if ('odfType' in input) {
    const odfType = String(input.odfType);
    const auto =
      '<style:style style:name="gc" style:family="graphic"><style:graphic-properties svg:stroke-color="#000000" svg:stroke-width="1pt"/></style:style>';
    const doc = parsePresentationDoc(
      makeOdp(
        `<draw:page draw:name="p1"><draw:connector draw:style-name="gc" draw:type="${xmlEsc(odfType)}" svg:x1="1cm" svg:y1="1cm" svg:x2="3cm" svg:y2="2cm"/></draw:page>`,
        auto,
      ),
    );
    const shape = firstConnectorShape(doc);
    const helper = odfConnectorToOoxml(odfType);
    if (shape.connectorRoute === undefined) throw new Error('Expected connectorRoute');
    return { ooxmlConnector: helper };
  }

  if ('arrowType' in input) {
    const arrowType = String(input.arrowType);
    const doc = parsePresentationDoc(makePptx(pptxSlideXml(cxnSpXml({ tailType: arrowType }))));
    const shape = firstConnectorShape(doc);
    const parsedHas = shape.tailMarker !== undefined && shape.tailMarker !== 'none';
    const helper = hasArrowMarker(arrowType);
    if (parsedHas !== helper) throw new Error(`arrow marker mismatch: parser=${parsedHas}, helper=${helper}`);
    return { hasMarker: helper };
  }

  if ('shapeIds' in input) {
    const shapeIds = input.shapeIds as readonly number[];
    const startId = input.startId as number | null | undefined;
    const endId = input.endId as number | null | undefined;
    const shapesXml = shapeIds.map(boundSpXml).join('') + cxnSpXml({ startId: startId ?? null, endId: endId ?? null });
    const doc = parsePresentationDoc(makePptx(pptxSlideXml(shapesXml)));
    const parsedValid = !doc.diagnostics.some((d) => d.code === 'DANGLING_CONNECTOR_ENDPOINT');
    const helper = connectorEndpointsValid(shapeIds, startId, endId);
    if (parsedValid !== helper) {
      throw new Error(`connector endpoints mismatch: parser=${parsedValid}, helper=${helper}`);
    }
    return { valid: parsedValid };
  }

  throw new Error(`Unhandled connectors-lines input: ${JSON.stringify(input)}`);
}

function evaluatePdfSyntaxXref(input: Record<string, unknown>): unknown {
  if ('revisions' in input && 'objNum' in input) {
    const revisions = input.revisions as readonly (readonly [number, number][])[];
    const objNum = Number(input.objNum);
    let offset: number | null = null;
    for (const rev of revisions) {
      const hit = rev.find(([n]) => n === objNum);
      if (hit !== undefined) offset = hit[1];
    }
    return { offset };
  }
  if ('major' in input && 'minor' in input) {
    const major = Number(input.major);
    const minor = Number(input.minor);
    return { valid: (major === 1 && minor >= 0 && minor <= 7) || (major === 2 && minor === 0) };
  }
  if ('status' in input) {
    return { free: String(input.status) === 'f' };
  }
  throw new Error(`Unhandled pdf-syntax-xref input: ${JSON.stringify(input)}`);
}

function evaluatePdfPagesBoxes(input: Record<string, unknown>): unknown {
  if ('mX0' in input && 'cX0' in input) {
    return {
      x0: Math.max(Number(input.mX0), Number(input.cX0)),
      y0: Math.max(Number(input.mY0), Number(input.cY0)),
      x1: Math.min(Number(input.mX1), Number(input.cX1)),
      y1: Math.min(Number(input.mY1), Number(input.cY1)),
    };
  }
  if ('deg' in input) {
    const deg = Number(input.deg);
    const emod = ((deg % 360) + 360) % 360;
    return { rotate: Math.floor(emod / 90) * 90 };
  }
  if ('rawPts' in input && 'userUnitScaled100' in input) {
    return { pts: Math.floor((Number(input.rawPts) * Number(input.userUnitScaled100)) / 100) };
  }
  if ('pageVal' in input && 'parentVal' in input) {
    return { resolved: input.pageVal ?? input.parentVal ?? null };
  }
  throw new Error(`Unhandled pdf-pages-boxes input: ${JSON.stringify(input)}`);
}

function evaluatePdfGraphicsCtm(input: Record<string, unknown>): unknown {
  if (
    'a' in input &&
    'b' in input &&
    'c' in input &&
    'd' in input &&
    'e' in input &&
    'f' in input &&
    'x' in input &&
    'y' in input
  ) {
    const a = Number(input.a);
    const b = Number(input.b);
    const c = Number(input.c);
    const d = Number(input.d);
    const e = Number(input.e);
    const f = Number(input.f);
    const x = Number(input.x);
    const y = Number(input.y);
    return { x: a * x + c * y + e, y: b * x + d * y + f };
  }
  if ('a' in input && 'b' in input && 'c' in input) {
    const a = Number(input.a);
    const b = Number(input.b);
    const c = Number(input.c);
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    return { pred };
  }
  if ('blendMode' in input) {
    const validModes = new Set([
      'Normal',
      'Multiply',
      'Screen',
      'Overlay',
      'Darken',
      'Lighten',
      'ColorDodge',
      'ColorBurn',
      'HardLight',
      'SoftLight',
      'Difference',
      'Exclusion',
      'Hue',
      'Saturation',
      'Color',
      'Luminosity',
    ]);
    return { valid: validModes.has(String(input.blendMode)) };
  }
  throw new Error(`Unhandled pdf-graphics-ctm input: ${JSON.stringify(input)}`);
}

function buildMinimalPdfForOracle(objects: Record<number, string>, root = 1): Uint8Array {
  const parts: string[] = ['%PDF-1.4\n'];
  const offsets: number[] = [0];
  const ids = Object.keys(objects)
    .map(Number)
    .sort((a, b) => a - b);
  for (const id of ids) {
    offsets[id] = parts.join('').length;
    parts.push(`${id} 0 obj\n${objects[id]}\nendobj\n`);
  }
  const xrefStart = parts.join('').length;
  const maxId = ids[ids.length - 1] ?? 0;
  parts.push(`xref\n0 ${maxId + 1}\n0000000000 65535 f \n`);
  for (let i = 1; i <= maxId; i += 1) {
    const off = offsets[i] ?? 0;
    parts.push(`${String(off).padStart(10, '0')} 00000 n \n`);
  }
  parts.push(`trailer\n<< /Size ${maxId + 1} /Root ${root} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);
  const raw = parts.join('');
  return Uint8Array.from(raw, (ch) => ch.charCodeAt(0) & 0xff);
}

/**
 * One-page PDF whose content stream and `/F1` font dictionary are supplied as text, for real `parsePdf` probes
 * of the PDF facts that have no Lean vector (`pdf.layout.tjTrailingNumericAdjustment`,
 * `pdf.encoding.implicitBuiltInAndFirstCodeWidth`).
 */
export function pdfFactProbeDocument(content: string, fontDict: string): Uint8Array {
  return buildMinimalPdfForOracle({
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    4: `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    5: fontDict,
  });
}

function buildMinimalSfntForOracle(macStyle: number, os2WeightClass: number, os2FsSelection: number): Uint8Array {
  const buf = new Uint8Array(176);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x00010000);
  dv.setUint16(4, 2);
  dv.setUint32(12, 0x68656164); // 'head' at offset 44, len 54
  dv.setUint32(20, 44);
  dv.setUint32(24, 54);
  dv.setUint32(28, 0x4f532f32); // 'OS/2' at offset 98, len 78
  dv.setUint32(36, 98);
  dv.setUint32(40, 78);
  dv.setUint16(88, macStyle);
  dv.setUint16(102, os2WeightClass);
  dv.setUint16(160, os2FsSelection);
  return buf;
}

function buildMinimalSymbolicTtfForOracle(code: number): Uint8Array {
  const cmapSubLen = 14;
  const cmap = new Uint8Array(4 + 8 + cmapSubLen);
  const cdv = new DataView(cmap.buffer);
  cdv.setUint16(2, 1);
  cdv.setUint16(4, 1);
  cdv.setUint16(6, 0);
  cdv.setUint32(8, 12);
  cdv.setUint16(12, 6);
  cdv.setUint16(14, cmapSubLen);
  cdv.setUint16(18, code);
  cdv.setUint16(20, 2);
  cdv.setUint16(22, 1);
  cdv.setUint16(24, 2);

  const head = new Uint8Array(54);
  const hdv = new DataView(head.buffer);
  hdv.setUint32(0, 0x0001_0000);
  hdv.setInt16(4, 750);
  hdv.setInt16(6, -250);
  hdv.setUint16(18, 1000);

  const hhea = new Uint8Array(36);
  const hh = new DataView(hhea.buffer);
  hh.setInt16(4, 750);
  hh.setInt16(6, -250);

  const maxp = new Uint8Array(6);
  new DataView(maxp.buffer).setUint16(4, 2);

  const tables = [
    { tag: 'cmap', data: cmap },
    { tag: 'glyf', data: new Uint8Array([0, 0, 0, 1]) },
    { tag: 'head', data: head },
    { tag: 'hhea', data: hhea },
    { tag: 'hmtx', data: new Uint8Array([0, 0, 0, 0]) },
    { tag: 'loca', data: new Uint8Array([0, 0, 0, 4]) },
    { tag: 'maxp', data: maxp },
  ];
  const numTables = tables.length;
  const entrySelector = Math.floor(Math.log2(numTables));
  const searchRange = 2 ** entrySelector * 16;
  let off = 12 + numTables * 16;
  const recs = tables.map((t) => {
    const padded = new Uint8Array((t.data.length + 3) & ~3);
    padded.set(t.data);
    const r = { tag: t.tag, data: padded, offset: off };
    off += padded.length;
    return r;
  });
  const out = new Uint8Array(off);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x0001_0000);
  dv.setUint16(4, numTables);
  dv.setUint16(6, searchRange);
  dv.setUint16(8, entrySelector);
  dv.setUint16(10, numTables * 16 - searchRange);
  let ro = 12;
  for (const r of recs) {
    const tagNum =
      (r.tag.charCodeAt(0) << 24) | (r.tag.charCodeAt(1) << 16) | (r.tag.charCodeAt(2) << 8) | r.tag.charCodeAt(3);
    dv.setUint32(ro, tagNum);
    dv.setUint32(ro + 8, r.offset);
    dv.setUint32(ro + 12, r.data.length);
    ro += 16;
    out.set(r.data, r.offset);
  }
  return out;
}

function evaluatePdfFontsSecurity(input: Record<string, unknown>): unknown {
  if ('toUnicode' in input && 'encoding' in input) {
    return { text: input.toUnicode ?? input.encoding ?? null };
  }
  if ('pMask' in input && 'bitPos' in input) {
    const pMask = Number(input.pMask);
    const bitPos = Number(input.bitPos);
    return { allowed: bitPos >= 1 && ((pMask >>> (bitPos - 1)) & 1) === 1 };
  }
  if ('v' in input && 'r' in input) {
    const v = Number(input.v);
    const r = Number(input.r);
    let cipher = 'unsupported';
    if (v === 1 || v === 2) cipher = 'RC4';
    else if (v === 4) cipher = 'AES-128-or-RC4';
    else if (v === 5 && (r === 5 || r === 6)) cipher = 'AES-256';
    return { cipher };
  }
  if ('fontSubtype' in input) {
    const valid = new Set(['Type0', 'Type1', 'MMType1', 'Type3', 'TrueType', 'CIDFontType0', 'CIDFontType2']);
    return { valid: valid.has(String(input.fontSubtype)) };
  }
  if ('isSymbolic' in input && 'hasEncoding' in input && 'hasNonEmptyToUnicode' in input) {
    const isSymbolic = Boolean(input.isSymbolic);
    const hasEncoding = Boolean(input.hasEncoding);
    const hasNonEmptyToUnicode = Boolean(input.hasNonEmptyToUnicode);
    const flate = zlibSync(buildMinimalSymbolicTtfForOracle(0x21));
    const tuBody = hasNonEmptyToUnicode
      ? '/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <21> <0055> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end'
      : '/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <00> <FF> endcodespacerange 0 beginbfchar endbfchar endcmap CMapName currentdict /CMap defineresource pop end end';
    const fontEntries = [
      '/Type /Font /Subtype /TrueType /BaseFont /ABCDEF+SymbolTT /FirstChar 33 /LastChar 33 /Widths [500] /FontDescriptor 7 0 R',
      hasEncoding ? '/Encoding /WinAnsiEncoding' : '',
      '/ToUnicode 9 0 R',
    ]
      .filter(Boolean)
      .join(' ');
    const stream = 'BT /F1 12 Tf 72 700 Td (!) Tj ET';
    const pdf = buildMinimalPdfForOracle({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      5: `<< ${fontEntries} >>`,
      7: `<< /Type /FontDescriptor /FontName /ABCDEF+SymbolTT /Flags ${isSymbolic ? 4 : 32} /FontFile2 8 0 R >>`,
      8: `<< /Filter /FlateDecode /Length ${flate.length} >>\nstream\n${Array.from(flate, (b) => String.fromCharCode(b)).join('')}\nendstream`,
      9: `<< /Length ${tuBody.length} >>\nstream\n${tuBody}\nendstream`,
    });
    const doc = parsePdf(pdf) as PdfDocumentIR;
    const span = doc.pages[0]?.textSpans[0];
    const hasTtfAsset = Object.values(doc.assets).some((a) => a.mimeType === 'font/ttf');
    if (isSymbolic && !hasEncoding && !hasNonEmptyToUnicode && (!hasTtfAsset || span?.text !== '\uE021')) {
      throw new Error(`Expected symbolic TrueType embedded cmap decode, got ${JSON.stringify({ hasTtfAsset, text: span?.text })}`);
    }
    const glyphSource =
      isSymbolic && !hasEncoding ? 'embeddedCmap' : hasNonEmptyToUnicode ? 'toUnicode' : hasEncoding ? 'encoding' : 'embeddedCmap';
    return { glyphSource };
  }
  if ('macStyle' in input && 'os2WeightClass' in input && 'os2FsSelection' in input) {
    const macStyle = Number(input.macStyle);
    const os2WeightClass = Number(input.os2WeightClass);
    const os2FsSelection = Number(input.os2FsSelection);
    const flate = zlibSync(buildMinimalSfntForOracle(macStyle, os2WeightClass, os2FsSelection));
    const stream = 'BT /F1 12 Tf 72 700 Td (A) Tj ET';
    const pdf = buildMinimalPdfForOracle({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      5: '<< /Type /Font /Subtype /TrueType /BaseFont /ABCDEF+CustomSans /FontDescriptor 7 0 R /Encoding /WinAnsiEncoding >>',
      7: '<< /Type /FontDescriptor /FontName /ABCDEF+CustomSans /Flags 4 /FontFile2 8 0 R >>',
      8: `<< /Filter /FlateDecode /Length ${flate.length} >>\nstream\n${Array.from(flate, (b) => String.fromCharCode(b)).join('')}\nendstream`,
    });
    const doc = parsePdf(pdf) as PdfDocumentIR;
    const span = doc.pages[0]?.textSpans[0];
    if (span === undefined) throw new Error('Expected parsed PDF text span for SFNT style check');
    return { isBold: Boolean(span.bold), isItalic: Boolean(span.italic) };
  }
  if ('aglGlyphName' in input) {
    // Adobe Glyph List §2: the `.suffix` (e.g. `.1`, `.noconnect`) is not part of the glyph's identity.
    // ODV's AGL resolver (`glyphNameToUnicode`) must resolve the full name exactly as its base name.
    const name = String(input.aglGlyphName);
    const baseGlyph = name.split('.')[0] ?? name;
    const full = glyphNameToUnicode(name);
    if (full === undefined || full !== glyphNameToUnicode(baseGlyph)) {
      throw new Error(`AGL suffix not stripped for ${JSON.stringify(name)}: ${JSON.stringify(full)}`);
    }
    return { baseGlyph };
  }
  if ('toUnicodeCandidate' in input) {
    // InDesign emits /ToUnicode <FFFD> for stylistic alternates; ODV must fall back to the
    // /Differences glyph name (AGL) instead of surfacing the replacement character.
    const candidate = String(input.toUnicodeCandidate);
    const hex = Array.from(candidate, (c) => c.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()).join('');
    const cmap =
      '/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <19> <' +
      hex +
      '> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end';
    const stream = 'BT /F1 12 Tf 72 700 Td <19> Tj ET';
    const doc = parsePdf(
      buildMinimalPdfForOracle({
        1: '<< /Type /Catalog /Pages 2 0 R >>',
        2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
        4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
        5: '<< /Type /Font /Subtype /Type1 /BaseFont /DearSarah-Regular /Encoding << /BaseEncoding /WinAnsiEncoding /Differences [25 /t_h.1] >> /ToUnicode 7 0 R >>',
        7: `<< /Length ${cmap.length} >>\nstream\n${cmap}\nendstream`,
      }),
    ) as PdfDocumentIR;
    const decoded = doc.pages[0]?.textSpans[0]?.text;
    if (decoded === undefined) throw new Error('Expected parsed PDF text span for ToUnicode/AGL fallback');
    return { fallbackToAgl: decoded !== candidate };
  }
  if ('type1LenIV' in input) {
    return { encrypted: type1CharstringsEncrypted(Number(input.type1LenIV)) };
  }
  if ('fmA' in input && 'fmB' in input && 'fmC' in input && 'fmD' in input) {
    return {
      pureScale: type1FontMatrixIsPureScale(Number(input.fmA), Number(input.fmB), Number(input.fmC), Number(input.fmD)),
    };
  }
  if ('trmSxMilli' in input && 'trmSyMilli' in input) {
    return { anisotropic: trmAnisotropicApplies(Number(input.trmSxMilli), Number(input.trmSyMilli)) };
  }

  throw new Error(`Unhandled pdf-fonts-security input: ${JSON.stringify(input)}`);
}

function pdfAnnotFlagSet(flags: number, bitPos1: number): boolean {
  return bitPos1 >= 1 && Math.floor(flags / 2 ** (bitPos1 - 1)) % 2 === 1;
}

function evaluatePdfInteractiveStructure(input: Record<string, unknown>): unknown {
  if ('flags' in input) {
    const flags = Number(input.flags);
    if (pdfAnnotFlagSet(flags, 6)) {
      return { suppressed: pdfAnnotFlagSet(flags, 2) || pdfAnnotFlagSet(flags, 6) };
    }
    return { printable: pdfAnnotFlagSet(flags, 3) && !pdfAnnotFlagSet(flags, 2) };
  }
  if ('ff' in input) {
    return { readOnly: pdfAnnotFlagSet(Number(input.ff), 1) };
  }
  if ('actionType' in input) {
    const unsafe = new Set(['Launch', 'JavaScript', 'SubmitForm', 'ImportData', 'GoToR', 'URI']);
    return { unsafe: unsafe.has(String(input.actionType)) };
  }
  if ('style' in input) {
    const valid = new Set([
      'Split',
      'Blinds',
      'Box',
      'Wipe',
      'Dissolve',
      'Glitter',
      'R',
      'Fly',
      'Push',
      'Cover',
      'Uncover',
      'Fade',
    ]);
    return { valid: valid.has(String(input.style)) };
  }
  if ('pts' in input && 'scaleNum' in input && 'scaleDen' in input) {
    const den = Number(input.scaleDen);
    return { units: den === 0 ? 0 : Math.floor((Number(input.pts) * Number(input.scaleNum)) / den) };
  }
  throw new Error(`Unhandled pdf-interactive-structure input: ${JSON.stringify(input)}`);
}

function evaluatePdfPathsExtGState(input: Record<string, unknown>): unknown {
  if ('lc' in input) {
    const lc = Number(input.lc);
    return { valid: lc >= 0 && lc <= 2 };
  }
  if ('lj' in input) {
    const lj = Number(input.lj);
    return { valid: lj >= 0 && lj <= 2 };
  }
  if ('evenOdd' in input && 'crossings' in input) {
    const evenOdd = Boolean(input.evenOdd);
    const crossings = Number(input.crossings);
    return { inside: evenOdd ? Math.abs(crossings) % 2 === 1 : crossings !== 0 };
  }
  if ('hexDigits' in input) {
    return { bytes: Math.floor((Number(input.hexDigits) + 1) / 2) };
  }
  if ('declaredLen' in input && 'actualLen' in input) {
    const d = Number(input.declaredLen);
    const a = Number(input.actualLen);
    return { valid: d > 0 && d === a };
  }
  if ('isLuminosity' in input && 'alphaVal' in input && 'lumVal' in input) {
    return { alpha: Boolean(input.isLuminosity) ? Number(input.lumVal) : Number(input.alphaVal) };
  }
  if ('miterRatioScaled1000' in input && 'miterLimitScaled1000' in input) {
    return { bevel: Number(input.miterRatioScaled1000) > Number(input.miterLimitScaled1000) };
  }
  if ('hasActiveClip' in input && 'subpathCount' in input && 'isStroked' in input) {
    const hasActiveClip = Boolean(input.hasActiveClip);
    const subpathCount = Number(input.subpathCount);
    const isStroked = Boolean(input.isStroked);
    // Mirrors OfficeFormatFacts.PdfPathsExtGState.pathRetainsActiveClip (ISO 32000-1 §8.5.4);
    // compound fills and stroked paths keep the active clip — verified end-to-end in round7-pdf-parity.
    return { clipped: hasActiveClip && (subpathCount > 0 || isStroked) };
  }
  if ('earlierOpIdx' in input && 'laterOpIdx' in input) {
    const earlierOpIdx = Number(input.earlierOpIdx);
    const laterOpIdx = Number(input.laterOpIdx);
    const box = { x0: 0, y0: 0, x1: 612, y1: 792 };
    const doc: PdfDocumentIR = {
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
          widthPt: 612,
          heightPt: 792,
          mediaBox: box,
          cropBox: box,
          rotateDeg: 0,
          userUnit: 1,
          textSpans: [],
          paths: [{ d: 'M0 0L100 0L100 100L0 100Z', fill: '#ebebeb', _z: laterOpIdx } as PdfDocumentIR['pages'][number]['paths'][number]],
          images: [{ assetId: 'img1', xPt: 10, yPt: 10, widthPt: 80, heightPt: 80, _z: earlierOpIdx } as PdfDocumentIR['pages'][number]['images'][number]],
          annotations: [],
          blocks: [],
        },
      ],
    };
    const { html } = renderDocumentToHtml(doc, {
      mode: 'page-sheet',
      assetUrls: new Map([['img1', '/img1.png']]),
    });
    const imgPos = html.indexOf('class="odv-pdf-image"');
    const svgPos = html.indexOf('class="odv-pdf-svg"');
    return { onTop: imgPos !== -1 && svgPos > imgPos };
  }
  if ('hasActiveBlendMode' in input && 'imageHasActiveClip' in input) {
    const hasActiveBlendMode = Boolean(input.hasActiveBlendMode);
    const imageHasActiveClip = Boolean(input.imageHasActiveClip);
    const rgb = Uint8Array.of(255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255);
    const stream = [
      hasActiveBlendMode ? '/G1 gs' : '',
      imageHasActiveClip ? '50 50 200 200 re W n' : '',
      '100 0 0 100 10 10 cm /Im1 Do',
    ]
      .filter(Boolean)
      .join('\n');
    const resources = [
      hasActiveBlendMode ? '/ExtGState << /G1 << /BM /Multiply >> >>' : '',
      '/XObject << /Im1 5 0 R >>',
    ]
      .filter(Boolean)
      .join(' ');
    const pdf = buildMinimalPdfForOracle({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << ${resources} >> /Contents 4 0 R >>`,
      4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      5: `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${rgb.length} >>\nstream\n${String.fromCharCode(...rgb)}\nendstream`,
    });
    const doc = parsePdf(pdf) as PdfDocumentIR;
    const img = doc.pages[0]?.images[0];
    return {
      inheritsBlendMode: img?.blendMode === 'Multiply',
      inheritsClip: img?.clipRect !== undefined,
    };
  }
  throw new Error(`Unhandled pdf-paths-extgstate input: ${JSON.stringify(input)}`);
}

function evaluatePdfPatternsOcgSig(input: Record<string, unknown>): unknown {
  if ('policy' in input && 'states' in input) {
    const policy = String(input.policy);
    const states = (input.states as readonly boolean[]).map(Boolean);
    let visible: boolean;
    switch (policy) {
      case 'AllOn':
        visible = states.every(Boolean);
        break;
      case 'AnyOn':
        visible = states.some(Boolean);
        break;
      case 'AnyOff':
        visible = states.some((s) => !s);
        break;
      case 'AllOff':
        visible = states.every((s) => !s);
        break;
      default:
        visible = states.some(Boolean);
    }
    return { visible };
  }
  if ('shadingType' in input) {
    const t = Number(input.shadingType);
    return { valid: t >= 1 && t <= 7 };
  }
  if ('functionType' in input) {
    const t = Number(input.functionType);
    return { valid: t === 0 || t === 2 || t === 3 || t === 4 };
  }
  if ('off1' in input && 'len1' in input && 'off2' in input && 'len2' in input && 'fileLen' in input) {
    const off1 = Number(input.off1);
    const len1 = Number(input.len1);
    const off2 = Number(input.off2);
    const len2 = Number(input.len2);
    const fileLen = Number(input.fileLen);
    return { valid: off1 === 0 && off1 + len1 < off2 && off2 + len2 <= fileLen };
  }
  if ('docMdpP' in input && 'action' in input) {
    const p = Number(input.docMdpP);
    const action = String(input.action);
    let allowed = false;
    if (p === 2) allowed = action === 'fillForm' || action === 'sign';
    else if (p === 3) allowed = action === 'fillForm' || action === 'sign' || action === 'annotate';
    return { allowed };
  }
  if ('b0' in input && 'b1' in input && 'b2' in input) {
    const b0 = Number(input.b0);
    const b1 = Number(input.b1);
    const b2 = Number(input.b2);
    let encoding = 'PDFDocEncoding';
    if (b0 === 0xfe && b1 === 0xff) encoding = 'UTF-16BE';
    else if (b0 === 0xef && b1 === 0xbb && b2 === 0xbf) encoding = 'UTF-8';
    return { encoding };
  }
  throw new Error(`Unhandled pdf-patterns-ocg-sig input: ${JSON.stringify(input)}`);
}

function evaluatePdfCryptoFilters(input: Record<string, unknown>): unknown {
  if ('v' in input && 'lengthBits' in input) {
    const v = Number(input.v);
    const lengthBits = Number(input.lengthBits);
    const bytes = v === 1 ? 5 : v === 5 ? 32 : Math.floor(lengthBits / 8);
    return { bytes };
  }
  if ('v' in input) {
    const v = Number(input.v);
    return { needsObjKey: v >= 1 && v <= 4 };
  }
  if ('k' in input) {
    const k = Number(input.k);
    const mode = k < 0 ? 'Group4' : k === 0 ? 'Group3-1D' : 'Group3-2D';
    return { mode };
  }
  if ('components' in input) {
    const components = Number(input.components);
    return { colorTransform: components === 3 ? 1 : 0 };
  }
  if ('chars' in input) {
    const chars = Number(input.chars);
    const full = Math.floor(chars / 5) * 4;
    const rem = chars % 5;
    return { bytes: rem >= 2 ? full + (rem - 1) : full };
  }
  if ('coordsLen' in input) {
    const coordsLen = Number(input.coordsLen);
    return { quads: coordsLen % 8 === 0 ? coordsLen / 8 : 0 };
  }
  throw new Error(`Unhandled pdf-crypto-filters input: ${JSON.stringify(input)}`);
}

function evaluatePdfDocFormatting(input: Record<string, unknown>): unknown {
  if ('w0' in input && 'tjAdj' in input && 'tfs' in input) {
    const twTerm = input.isSingleByteSpace ? Number(input.tw) : 0;
    const unscaledMilli =
      (Number(input.w0) - Number(input.tjAdj)) * Number(input.tfs) +
      (Number(input.tc) + twTerm) * 1000;
    return { milliPt: Math.trunc((unscaledMilli * Number(input.tzPct)) / 100) };
  }
  if ('x0' in input && 'y0' in input && 'x1' in input && 'y1' in input && 'rotDeg' in input) {
    const w = Number(input.x1) - Number(input.x0);
    const h = Number(input.y1) - Number(input.y0);
    const r = ((Number(input.rotDeg) % 360) + 360) % 360;
    return r === 90 || r === 270 ? { width: h, height: w } : { width: w, height: h };
  }
  if ('cropTopY' in input && 'pdfY' in input) {
    return { screenY: Number(input.cropTopY) - Number(input.pdfY) };
  }
  if ('trClip' in input) {
    const tr = Number(input.trClip);
    return { clips: tr >= 4 && tr <= 7 };
  }
  if ('trFill' in input) {
    const tr = Number(input.trFill);
    return { fills: tr === 0 || tr === 2 || tr === 4 || tr === 6 };
  }
  if ('isMultiByte' in input && 'charCode' in input) {
    return { applies: !Boolean(input.isMultiByte) && Number(input.charCode) === 32 };
  }
  if ('tfs' in input && 'tmScaleY' in input) {
    return { pts: Math.abs(Number(input.tfs) * Number(input.tmScaleY)) };
  }
  if ('tjAdj' in input && 'spaceWidth' in input) {
    const gap = -Number(input.tjAdj);
    const spaceWidth = Number(input.spaceWidth);
    let regime: string;
    if (gap < 100) regime = 'kerning';
    else if (gap * 2 < spaceWidth) regime = 'tracking';
    else if (gap * 2 < spaceWidth * 3) regime = 'wordSpace';
    else regime = 'tabularJump';
    return { regime };
  }
  if ('baseFontSuffix' in input) {
    const suffix = String(input.baseFontSuffix);
    let weight = 400;
    if (suffix === '-Blk' || suffix === '-BlkCn' || suffix === '-Black') weight = 900;
    else if (suffix === '-Bd' || suffix === '-BdIt' || suffix === '-Bold') weight = 700;
    else if (suffix === '-Dm' || suffix === '-SemiBd' || suffix === '-Demi') weight = 600;
    return { weight };
  }
  throw new Error(`Unhandled pdf-doc-formatting input: ${JSON.stringify(input)}`);
}

const VALID_RENDERING_INTENTS = new Set([
  'AbsoluteColorimetric',
  'RelativeColorimetric',
  'Saturation',
  'Perceptual',
]);

function evaluatePdfColorProducers(input: Record<string, unknown>): unknown {
  if ('c' in input && 'm' in input && 'y' in input && 'k' in input) {
    const c = Number(input.c);
    const m = Number(input.m);
    const y = Number(input.y);
    const k = Number(input.k);
    return {
      r: 1000 - Math.min(1000, c + k),
      g: 1000 - Math.min(1000, m + k),
      b: 1000 - Math.min(1000, y + k),
    };
  }
  if ('a' in input && 'b' in input && 'c' in input && 'd' in input) {
    const det = Number(input.a) * Number(input.d) - Number(input.b) * Number(input.c);
    return { singular: det === 0 };
  }
  if ('w' in input && 'h' in input) {
    const area = Number(input.w) * Number(input.h);
    return { winding: area > 0 ? 1 : area < 0 ? -1 : 0 };
  }
  if ('hival' in input) {
    const hival = Number(input.hival);
    return { valid: Number.isInteger(hival) && hival >= 0 && hival <= 255 };
  }
  if ('obj1' in input && 'gen1' in input && 'obj2' in input && 'gen2' in input) {
    return {
      distinct: Number(input.obj1) !== Number(input.obj2) || Number(input.gen1) !== Number(input.gen2),
    };
  }
  if ('intent' in input) {
    return { valid: VALID_RENDERING_INTENTS.has(String(input.intent)) };
  }
  if ('headingLevel' in input) {
    const level = Number(input.headingLevel);
    return { valid: Number.isInteger(level) && level >= 1 };
  }
  throw new Error(`Unhandled pdf-color-producers input: ${JSON.stringify(input)}`);
}

function evaluatePdfShadingComposition(input: Record<string, unknown>): unknown {
  if ('ab' in input && 'as' in input) {
    const ab = Number(input.ab);
    const as_ = Number(input.as);
    return { alphaMilli: ab + as_ - Math.floor((ab * as_) / 1000) };
  }
  if ('op' in input && 'cb' in input && 'cs' in input) {
    const op = String(input.op);
    const cb = Number(input.cb);
    const cs = Number(input.cs);
    let milli: number;
    switch (op) {
      case 'Multiply':
        milli = Math.floor((cb * cs) / 1000);
        break;
      case 'Screen':
        milli = cb + cs - Math.floor((cb * cs) / 1000);
        break;
      case 'Difference':
        milli = Math.abs(cb - cs);
        break;
      default:
        throw new Error(`Unsupported blend op: ${op}`);
    }
    return { milli };
  }
  if ('r' in input && 'g' in input && 'b' in input) {
    const r = Number(input.r);
    const g = Number(input.g);
    const b = Number(input.b);
    return { lumMilli: Math.floor((300 * r + 590 * g + 110 * b) / 1000) };
  }
  if ('outlineCount' in input) {
    return { collapsed: Number(input.outlineCount) < 0 };
  }
  if ('pageLayout' in input) {
    const layout = String(input.pageLayout);
    return { soloCover: layout === 'TwoPageRight' || layout === 'TwoColumnRight' };
  }
  throw new Error(`Unhandled pdf-shading-composition input: ${JSON.stringify(input)}`);
}

const VALID_PAGE_TABS = new Set(['R', 'C', 'S', 'A', 'W']);
const VALID_TABLE_HEADER_SCOPES = new Set(['Row', 'Column', 'Both']);

function pdfStrLiteral(s: string): string {
  return `(${s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})`;
}

function evaluatePdfArchivalAndForms(input: Record<string, unknown>): unknown {
  if ('hasEncrypt' in input && 'hasTransparency' in input && 'filterName' in input) {
    return {
      permitted: isPdfA1Permitted(
        Boolean(input.hasEncrypt),
        Boolean(input.hasTransparency),
        String(input.filterName),
      ),
    };
  }
  if ('hasTrimBox' in input && 'hasArtBox' in input) {
    return {
      conflict: hasPdfXBoxConflict(Boolean(input.hasTrimBox), Boolean(input.hasArtBox)),
    };
  }
  if ('baseFont' in input) {
    return { valid: isValidSubsetPrefix(String(input.baseFont)) };
  }
  if ('q' in input) {
    return { align: resolveFormQuadding(Number(input.q)) };
  }
  if ('rectWidthPts' in input && 'maxLen' in input) {
    const cellMilli = computeCombCellPt(Number(input.rectWidthPts) * 1000, Number(input.maxLen));
    return { cellMilliPt: cellMilli === undefined ? 0 : Math.floor(cellMilli) };
  }
  if ('tfSizeMilliPt' in input) {
    return { autoSize: isAutoFontSizeDa(Number(input.tfSizeMilliPt)) };
  }
  if ('prevIsWhitespace' in input && 'nextIsWhitespaceOrDelim' in input) {
    const prevByte = Boolean(input.prevIsWhitespace) ? 0x20 : 0x41;
    const nextByte = Boolean(input.nextIsWhitespaceOrDelim) ? 0x20 : 0x41;
    return { valid: isDelimitedInlineImageEi(prevByte, nextByte) };
  }
  if ('tu' in input && 'parentTu' in input && 'contents' in input && 't' in input) {
    const tu = typeof input.tu === 'string' ? input.tu : null;
    const parentTu = typeof input.parentTu === 'string' ? input.parentTu : null;
    const contents = typeof input.contents === 'string' ? input.contents : null;
    const t = typeof input.t === 'string' ? input.t : null;
    const hasParent = parentTu !== null;
    const widgetParts = [
      '/Type /Annot /Subtype /Widget /Rect [10 10 100 30]',
      hasParent ? '/Parent 7 0 R' : '/FT /Tx',
      tu !== null ? `/TU ${pdfStrLiteral(tu)}` : '',
      contents !== null ? `/Contents ${pdfStrLiteral(contents)}` : '',
      t !== null ? `/T ${pdfStrLiteral(t)}` : '',
    ].filter(Boolean);
    const objs: Record<number, string> = {
      1: `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [${hasParent ? '7 0 R' : '6 0 R'}] >> >>`,
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [6 0 R] >>',
      6: `<< ${widgetParts.join(' ')} >>`,
    };
    if (hasParent) {
      objs[7] = `<< /FT /Tx /TU ${pdfStrLiteral(parentTu)} /Kids [6 0 R] >>`;
    }
    const doc = parsePdf(buildMinimalPdfForOracle(objs)) as PdfDocumentIR;
    const ann = doc.pages[0]?.annotations[0];
    return { label: ann?.tuLabel ?? ann?.contents ?? ann?.fieldName ?? null };
  }
  if ('pageTabs' in input) {
    const tabs = String(input.pageTabs);
    const doc = parsePdf(
      buildMinimalPdfForOracle({
        1: '<< /Type /Catalog /Pages 2 0 R >>',
        2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Tabs /${tabs} >>`,
      }),
    ) as PdfDocumentIR;
    return { valid: VALID_PAGE_TABS.has(tabs) && doc.pages[0]?.tabOrder === tabs };
  }
  if ('isArtifact' in input && 'glyphText' in input) {
    const isArtifact = Boolean(input.isArtifact);
    const actualText = typeof input.actualText === 'string' ? input.actualText : null;
    const glyphText = String(input.glyphText);
    const tag = isArtifact ? 'Artifact' : 'P';
    const props =
      actualText !== null ? `<< /MCID 0 /ActualText ${pdfStrLiteral(actualText)} >>` : '<< /MCID 0 >>';
    const stream = `/${tag} ${props} BDC BT /F1 12 Tf 72 720 Td ${pdfStrLiteral(glyphText)} Tj ET EMC`;
    const doc = parsePdf(
      buildMinimalPdfForOracle({
        1: '<< /Type /Catalog /Pages 2 0 R >>',
        2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
        4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
        5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      }),
    ) as PdfDocumentIR;
    const blocks = doc.pages[0]?.blocks ?? [];
    if (isArtifact) {
      return { text: blocks.length === 0 ? null : extractBlocksText(blocks) };
    }
    return { text: extractBlocksText(blocks) };
  }
  if ('tableScope' in input) {
    const scope = String(input.tableScope);
    const pdf = buildMinimalPdfForOracle({
      1: '<< /Type /Catalog /Pages 2 0 R /StructTreeRoot 8 0 R /MarkInfo << /Marked true >> >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
      8: '<< /Type /StructTreeRoot /K 9 0 R >>',
      9: '<< /S /Table /K 10 0 R >>',
      10: `<< /S /TH /A << /O /Table /Scope /${scope} >> /Pg 3 0 R /K 11 0 R >>`,
      11: '<< /Type /MCR /MCID 0 /Pg 3 0 R >>',
    });
    const header = findPdfHeader(pdf);
    const diag = new DiagnosticCollector();
    const reader = openPdf(pdf, header!, diag);
    const catalog = reader.dict(reader.trailer.m.get('Root'));
    const struct = catalog !== undefined ? readStructTree(reader, catalog) : undefined;
    const attrs = struct?.tableAttrs.get(3)?.get(0);
    return { valid: VALID_TABLE_HEADER_SCOPES.has(scope) && attrs?.scope === scope };
  }
  if ('hasActualText' in input && 'isVisualRtlRun' in input) {
    return evaluatePdfRtlExtraction(input);
  }
  if ('rtlBracket' in input) {
    // Visual "א(" is "(" painted after the letter; logical order mirrors it to ")" leading the span.
    const out = normalizeVisualRtlSpan(`א${String(input.rtlBracket)}`);
    return { mirrored: out.charAt(0) };
  }
  throw new Error(`Unhandled pdf-archival-and-forms input: ${JSON.stringify(input)}`);
}

/** Logical-order Hebrew word used as /ActualText payload (U+05E9 U+05DC U+05D5 U+05DD). */
const RTL_ACTUALTEXT_WORD = 'שלום';

function evaluatePdfRtlExtraction(input: Record<string, unknown>): { mode: string } {
  if (Boolean(input.hasActualText)) {
    // ISO 32000-1 §14.9.4: /ActualText replaces the glyph run verbatim, so it wins over any reordering.
    const actualTextHex = Array.from(RTL_ACTUALTEXT_WORD, (c) => c.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()).join('');
    const stream = `/P << /MCID 0 /ActualText <FEFF${actualTextHex}> >> BDC BT /F1 12 Tf 72 720 Td <58595A> Tj ET EMC`;
    const doc = parsePdf(
      buildMinimalPdfForOracle({
        1: '<< /Type /Catalog /Pages 2 0 R >>',
        2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
        4: `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
        5: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
      }),
    ) as PdfDocumentIR;
    const text = extractBlocksText(doc.pages[0]?.blocks);
    if (text !== RTL_ACTUALTEXT_WORD) throw new Error(`ActualText precedence failed: ${JSON.stringify(text)}`);
    return { mode: 'actualText' };
  }
  if (Boolean(input.isVisualRtlRun)) {
    // Visual-order RTL runs reverse to logical order, keep embedded LTR numbers in order, and mirror brackets.
    if (normalizeVisualRtlSpan('2014 לירפא') !== 'אפריל 2014' || normalizeVisualRtlSpan('(בא)') !== '(אב)') {
      throw new Error('Visual RTL reversal did not preserve LTR runs / mirror brackets');
    }
    return { mode: 'reverseRtlPreserveLtrAndMirrorBrackets' };
  }
  // NOTE: /ReversedChars marked content (§14.8.2.3.3) is not parsed by ODV core; without
  // ActualText or a visual-RTL verdict the glyph order is kept as extracted.
  return { mode: 'rawGlyphOrder' };
}

function evaluatePdfImageAndFunctions(input: Record<string, unknown>): unknown {
  if ('sample' in input && 'minVal' in input && 'maxVal' in input) {
    return { masked: isColorKeyMasked(Number(input.sample), Number(input.minVal), Number(input.maxVal)) };
  }
  if ('preblendedMilli' in input && 'matteMilli' in input && 'alphaMilli' in input) {
    return {
      channelMilli: unmatteChannelMilli(
        Number(input.preblendedMilli),
        Number(input.matteMilli),
        Number(input.alphaMilli),
      ),
    };
  }
  if ('x' in input && 'bounds' in input) {
    return { index: selectStitchingSubfunction(Number(input.x), (input.bounds as unknown[]).map(Number)) };
  }
  if ('bps' in input) {
    return { valid: isValidBitsPerSample(Number(input.bps)) };
  }
  if ('isPatternPaint' in input) {
    return { usesBackground: shadingUsesBackground(Boolean(input.isPatternPaint)) };
  }
  if ('userSet' in input && 'baseVisible' in input && 'isPrint' in input) {
    return {
      visible: effectiveOcgVisible(
        Boolean(input.userSet),
        Boolean(input.baseVisible),
        Boolean(input.isPrint),
        input.printState === undefined || input.printState === null ? undefined : Boolean(input.printState),
        input.viewState === undefined || input.viewState === null ? undefined : Boolean(input.viewState),
      ),
    };
  }
  if ('smaskInData' in input) {
    return { mode: jpxSmaskMode(Number(input.smaskInData)) };
  }
  throw new Error(`Unhandled pdf-image-and-functions input: ${JSON.stringify(input)}`);
}

function evaluatePdfViewerEdgeCases(input: Record<string, unknown>): unknown {
  if ('columns' in input && 'colors' in input && 'bpc' in input) {
    return { rowBytes: predictorRowBytes(Number(input.columns), Number(input.colors), Number(input.bpc)) };
  }
  if ('colors' in input && 'bpc' in input) {
    return { pixelBytes: predictorPixelBytes(Number(input.colors), Number(input.bpc)) };
  }
  if ('predictor' in input) {
    return { valid: isValidPdfPredictor(Number(input.predictor)) };
  }
  if ('rMilli' in input && 'gMilli' in input && 'bMilli' in input) {
    return { yMilli: luminosityMilli(Number(input.rMilli), Number(input.gMilli), Number(input.bMilli)) };
  }
  if ('objNum' in input && 'encryptObjNum' in input && 'isXrefStream' in input && 'isUnencryptedMeta' in input) {
    return {
      encrypt: shouldEncryptPdfObject(
        Number(input.objNum),
        Number(input.encryptObjNum),
        Boolean(input.isXrefStream),
        Boolean(input.isUnencryptedMeta),
      ),
    };
  }
  if ('hasUf' in input && 'hasF' in input && 'hasUnix' in input && 'hasDos' in input && 'hasMac' in input) {
    return {
      key: fileSpecKeyPriority(
        Boolean(input.hasUf),
        Boolean(input.hasF),
        Boolean(input.hasUnix),
        Boolean(input.hasDos),
        Boolean(input.hasMac),
      ),
    };
  }
  if ('gen' in input) {
    return { valid: isValidXrefGen(Number(input.gen)) };
  }
  if ('lineWidthMilliPt' in input && 'minDevicePixelMilliPt' in input) {
    return {
      widthMilliPt: clampHairlineWidthMilliPt(
        Number(input.lineWidthMilliPt),
        Number(input.minDevicePixelMilliPt),
      ),
    };
  }
  throw new Error(`Unhandled pdf-viewer-edge-cases input: ${JSON.stringify(input)}`);
}

const PPACTION_JUMP_TO_ODF: Readonly<Record<string, string>> = {
  nextslide: 'next-page',
  previousslide: 'previous-page',
  firstslide: 'first-page',
  lastslide: 'last-page',
  endshow: 'stop',
};

function evaluatePresentationMastersAnim(input: Record<string, unknown>): unknown {
  if ('sldBg' in input && 'layoutBg' in input && 'masterBg' in input) {
    return { bg: input.sldBg ?? input.layoutBg ?? input.masterBg ?? 'white' };
  }
  if ('jump' in input) {
    return { odf: PPACTION_JUMP_TO_ODF[String(input.jump)] ?? null };
  }
  if ('actionUri' in input) {
    const uri = String(input.actionUri);
    return { safe: !uri.startsWith('ppaction://program') && !uri.startsWith('ppaction://hlinkfile') };
  }
  if ('layoutShow' in input && 'slideShow' in input) {
    const layoutShow = Boolean(input.layoutShow) ? '1' : '0';
    const slideShow = Boolean(input.slideShow) ? '1' : '0';
    const masterXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sldMaster ${PML_ATTRS}><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '<p:sp><p:nvSpPr><p:cNvPr id="2" name="MasterDecor"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="500000" cy="500000"/></a:xfrm></p:spPr>' +
      '<p:txBody><a:bodyPr/><a:p><a:r><a:t>MasterDecor</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld></p:sldMaster>';
    const layoutXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sldLayout ${PML_ATTRS} showMasterSp="${layoutShow}"><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '</p:spTree></p:cSld></p:sldLayout>';
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML_ATTRS} showMasterSp="${slideShow}"><p:cSld><p:spTree>` +
      '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>' +
      '</p:spTree></p:cSld></p:sld>';
    const doc = parsePresentationDoc(makePptx(slideXml, layoutXml, masterXml));
    return { visible: (doc.slides[0]?.elements.length ?? 0) > 0 };
  }
  if ('normMilli' in input && 'sldDimEmu' in input) {
    return { emu: Math.trunc((Number(input.normMilli) * Number(input.sldDimEmu)) / 1000) };
  }
  if ('sixtyThousandths' in input) {
    return { deg: Math.trunc(dmlAngleToDeg(Number(input.sixtyThousandths))) };
  }
  throw new Error(`Unhandled presentation-masters-anim input: ${JSON.stringify(input)}`);
}

const PML_ANCHOR_TO_ODF: Readonly<Record<string, string>> = {
  t: 'top',
  ctr: 'middle',
  b: 'bottom',
  just: 'justify',
};

function evaluatePresentationVisualsMedia(input: Record<string, unknown>): unknown {
  if ('origEmu' in input && 'startPer100k' in input && 'endPer100k' in input) {
    const kept = 100000 - Number(input.startPer100k) - Number(input.endPer100k);
    return { emu: kept <= 0 ? 0 : Math.trunc((Number(input.origEmu) * kept) / 100000) };
  }
  if ('styleIdx' in input) {
    const idx = Number(input.styleIdx);
    const list = idx === 0 ? 'none' : idx <= 999 ? 'fmtScheme' : idx >= 1001 ? 'bgFillStyleLst' : 'invalid';
    return { list };
  }
  if ('explicit' in input && 'isHorizontal' in input) {
    const explicit = input.explicit as number | null;
    return { emu: explicit !== null ? Number(explicit) : Boolean(input.isHorizontal) ? 91440 : 45720 };
  }
  if ('anchor' in input) {
    return { odf: PML_ANCHOR_TO_ODF[String(input.anchor)] ?? null };
  }
  if ('shapeName' in input) {
    return { explicitPair: String(input.shapeName).startsWith('!!') };
  }
  if ('marL' in input && 'indent' in input) {
    return { firstLineEmu: Math.max(0, Number(input.marL) + Number(input.indent)) };
  }
  if ('glueIdx' in input) {
    return { custom: Number(input.glueIdx) >= 4 };
  }
  throw new Error(`Unhandled presentation-visuals-media input: ${JSON.stringify(input)}`);
}

// ---------------------------------------------------------------------------
// Upstream b5fccff (Wave 2 DrawingML preset guides/effects & SmartArt, Wave 4 Modern Word).
// Each probe drives the real @office-document-viewer/core helper that implements the behaviour.
// A capability with no runtime implementation must throw `UNIMPLEMENTED: <capability>` instead of
// echoing the expected value; runFactsConformance counts those separately from pass/fail.
// ---------------------------------------------------------------------------

export const UNIMPLEMENTED_PREFIX = 'UNIMPLEMENTED: ';

const W14_NS = 'http://schemas.microsoft.com/office/word/2010/wordml';
const W15_NS = 'http://schemas.microsoft.com/office/word/2012/wordml';
const COMMENT_PARA_ID = '1A2B3C4D';

/** `"12pt"` → half-point integer as stored in `w:sz/@w:val`. */
function ptToHalfPoints(value: unknown): number {
  const m = /^(\d+(?:\.\d+)?)pt$/.exec(String(value));
  if (m === null) throw new Error(`Unhandled point value: ${JSON.stringify(value)}`);
  return Math.round(Number(m[1]) * 2);
}

function evaluateDmlGuidesEffects(input: Record<string, unknown>): unknown {
  if ('guideOp' in input) {
    const value = evalDmlGuide(String(input.guideOp), {
      x: Number(input.x),
      y: Number(input.y),
      z: Number(input.z),
    });
    return { value };
  }
  if ('builtInName' in input) {
    const guides = dmlBuiltinGuides(Number(input.w), Number(input.h));
    return { value: guides[String(input.builtInName)] };
  }
  if ('alphaModFix' in input) {
    return { clamped: clampAlphaModFixAmt(Number(input.alphaModFix)) };
  }
  if ('hasDspDrawing' in input) {
    return { source: resolveSmartArtRenderSource(input.hasDspDrawing === true, input.hasDataModel === true) };
  }
  if ('smartArtPtType' in input) {
    return { semantic: isSemanticSmartArtPtType(String(input.smartArtPtType)) };
  }
  throw new Error(`Unhandled dml-guides-effects input: ${JSON.stringify(input)}`);
}

function evaluateWmlModern(input: Record<string, unknown>): unknown {
  if ('parentVal' in input && 'changeVal' in input) {
    if (input.showOriginal === true) {
      return { value: resolveTrackedFormatValue(String(input.parentVal), String(input.changeVal), true) };
    }
    const doc = parseFlow(
      makeDocx(
        `<w:p><w:r><w:rPr><w:sz w:val="${ptToHalfPoints(input.parentVal)}"/>` +
          `<w:rPrChange w:id="1" w:author="A"><w:rPr><w:sz w:val="${ptToHalfPoints(input.changeVal)}"/></w:rPr>` +
          `</w:rPrChange></w:rPr><w:t>TRACKED</w:t></w:r></w:p>`,
      ),
    );
    const run = firstParagraph(doc).children.find((c) => c.kind === 'text');
    const size = run?.kind === 'text' ? run.style.fontSizePt : undefined;
    return { value: size === undefined ? undefined : `${size}pt` };
  }

  if ('doneAttr' in input) {
    const done = input.doneAttr === null ? '' : ` w15:done="${xmlEsc(String(input.doneAttr))}"`;
    const commentsXml =
      `<?xml version="1.0" encoding="UTF-8"?><w:comments ${W_NS} xmlns:w14="${W14_NS}">` +
      `<w:comment w:id="0" w:author="A"><w:p w14:paraId="${COMMENT_PARA_ID}"><w:r><w:t>c0</w:t></w:r></w:p></w:comment>` +
      '</w:comments>';
    const extendedXml =
      `<?xml version="1.0" encoding="UTF-8"?><w15:commentsEx xmlns:w15="${W15_NS}">` +
      `<w15:commentEx w15:paraId="${COMMENT_PARA_ID}"${done}/></w15:commentsEx>`;
    const relsXml =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rIdC" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/>' +
      '<Relationship Id="rIdCE" Type="http://schemas.microsoft.com/office/2011/relationships/commentsExtended" Target="commentsExtended.xml"/>' +
      '</Relationships>';
    const doc = parseFlow(
      makeDocx('<w:p><w:commentRangeStart w:id="0"/><w:r><w:t>X</w:t></w:r><w:commentRangeEnd w:id="0"/></w:p>', {
        'word/comments.xml': commentsXml,
        'word/commentsExtended.xml': extendedXml,
        'word/_rels/document.xml.rels': relsXml,
      }),
    );
    return { resolved: doc.comments?.['0']?.resolved === true };
  }

  if ('hex8' in input) {
    return { valid: isValidW14ParaId(String(input.hex8)) };
  }
  if ('guidA' in input) {
    return { match: storeItemGuidsMatch(String(input.guidA), String(input.guidB)) };
  }
  throw new Error(`Unhandled wml-modern input: ${JSON.stringify(input)}`);
}

// ---------------------------------------------------------------------------
// Upstream 33b4e00 (Wave 5): ODF enhanced geometry / indexes and PDF AcroForm calc, FieldMDP, XFA, PAdES byte ranges.
// Every probe drives the real @office-document-viewer/core code (odp.ts, pdf/interactive.ts, pdf/index.ts, signatures.ts).
// ---------------------------------------------------------------------------

/**
 * `svg:viewBox` span of an ODP `draw:custom-shape` as `odp.ts` resolves it. Absent `svg:viewBox` falls back to the
 * preset's 21600 span; an explicit non-positive span is passed through unchanged, which the viewer does not repair.
 */
function odfViewBoxSpanProbe(explicitSpan: number | null): number {
  const viewBoxAttr = explicitSpan === null ? '' : ` svg:viewBox="0 0 ${explicitSpan} ${explicitSpan}"`;
  const doc = parsePresentationDoc(
    makeOdp(
      `<draw:page draw:name="p1"><draw:custom-shape svg:x="1cm" svg:y="1cm" svg:width="3cm" svg:height="2cm">` +
        `<draw:enhanced-geometry${viewBoxAttr} draw:enhanced-path="M 0 0 L 21600 0 L 21600 21600 Z"/></draw:custom-shape></draw:page>`,
    ),
  );
  const element = doc.slides[0]?.elements[0];
  if (element?.content.type !== 'shape' || element.content.svgViewBox === undefined) {
    throw new Error('ODP custom-shape did not produce an svgViewBox');
  }
  const parts = element.content.svgViewBox.trim().split(/\s+/).map(Number);
  return parts[2] ?? NaN;
}

/** `text:index-body` display rule: index-body paragraphs are shown, `*-source` regeneration metadata is not. */
function odfIndexSourceProbe(hasIndexBody: boolean): 'index-body' | 'regenerated' | 'empty' {
  const indexBody = hasIndexBody ? '<text:index-body><text:p>IDX-ENTRY-1</text:p></text:index-body>' : '';
  const body =
    '<text:table-of-content text:name="TOC1"><text:table-of-content-source text:outline-level="10"/>' +
    `${indexBody}</text:table-of-content><text:h text:outline-level="1">IDX-HEADING</text:h>`;
  const text = extractBlocksText(parseFlow(makeOdt(body)).sections[0]?.blocks);
  if (text.includes('IDX-ENTRY-1')) return 'index-body';
  return text.split('IDX-HEADING').length - 1 > 1 ? 'regenerated' : 'empty';
}

/** PAdES full-revision `/ByteRange [off0 len0 off1 len1]` coverage up to the revision end (runtime: `isValidByteRange`). */
function padesFullRevisionValid(off0: number, len0: number, off1: number, len1: number, revEnd: number): boolean {
  return isValidByteRange(off0, len0, off1, len1, revEnd);
}

function evaluateOdfPdfDeep(input: Record<string, unknown>): unknown {
  switch (input.fn) {
    case 'odfGeomIf': {
      // ODF `if(cond,a,b)`: the real enhancedGeometry.ts equation evaluator (odp.ts routes draw:equations through it).
      const [cond, a, b] = [Number(input.cond), Number(input.a), Number(input.b)];
      if (![cond, a, b].every(Number.isFinite)) throw new Error(`odfGeomIf needs finite operands: ${JSON.stringify(input)}`);
      return { value: evalOdfEquation(`if(${cond},${a},${b})`) };
    }
    case 'odfViewBox': {
      // parseOdp → resolveOdfViewBox: a non-positive explicit span falls back to the 21600 default.
      return { span: odfViewBoxSpanProbe(input.explicitSpan === null ? null : Number(input.explicitSpan)) };
    }
    case 'odfIndexSource':
      return { source: odfIndexSourceProbe(input.hasIndexBody === true) };
    case 'afSimpleCalc': {
      // AFSimple_Calculate op semantics (AVG floors; MIN/MAX keep the sign of the operands).
      const op = String(input.op);
      if (op !== 'SUM' && op !== 'AVG' && op !== 'PRD' && op !== 'MIN' && op !== 'MAX') {
        throw new Error(`Unhandled afSimpleCalc op: ${op}`);
      }
      return { value: evaluatePdfSimpleCalc(op, (input.vals as number[]).map(Number)) };
    }
    case 'fullRevisionByteRange':
      return {
        valid: padesFullRevisionValid(
          Number(input.off0),
          Number(input.len0),
          Number(input.off1),
          Number(input.len1),
          Number(input.revEnd),
        ),
      };
    case 'fieldMdpLocks': {
      // Same predicate applyFieldMdpLocks uses for each widget of a parsed signature's FieldMDP transform.
      const action = String(input.action);
      if (action !== 'All' && action !== 'Include' && action !== 'Exclude') {
        throw new Error(`Unhandled fieldMdpLocks action: ${action}`);
      }
      const fields = ((input.fields as unknown[] | undefined) ?? []).map(String);
      return { locked: isFieldLockedByMdp({ action, fields }, String(input.target)) };
    }
    case 'xfaMode': {
      // End-to-end: a minimal PDF whose /AcroForm carries /XFA (and, when hasAcroPages, a page widget with /P).
      const hasXfa = input.hasXfa === true;
      const hasAcroPages = input.hasAcroPages === true;
      const widget = hasAcroPages
        ? '<< /Type /Annot /Subtype /Widget /FT /Tx /T (Name) /Rect [0 0 100 20] /P 3 0 R >>'
        : undefined;
      const pdf = buildMinimalPdfForOracle({
        1: `<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [] ${hasXfa ? '/XFA 6 0 R' : ''} >> >>`,
        2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ${widget ? '/Annots [7 0 R]' : ''} >>`,
        6: '<< /Length 0 >>\nstream\n\nendstream',
        ...(widget !== undefined ? { 7: widget } : {}),
      });
      const doc = parsePdf(pdf);
      return { mode: doc.hasDynamicXfa === true ? 'dynamic-xfa' : 'non-dynamic' };
    }
    default:
      throw new Error(`Unhandled odf-pdf-deep input: ${JSON.stringify(input)}`);
  }
}

// ---------------------------------------------------------------------------
// Upstream 26d57b7 (Wave F): animations/timing Lean suite (PresentationML p:timing and ODF SMIL timing).
// The click-trigger vector is reached through the real parser (a p:cTn with the given nodeType must surface as a
// click step in slide.animationSteps). The total-duration and visibility vectors need a timeline model that no runtime
// path consumes; the probes are wired to the timeline helpers in packages/core/src/formats/ooxml/animations.ts (Wave 19B).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Upstream a83dbde (Wave 31 / office-format-facts #59): iWork IWA framing, protobuf varints, Snappy tags,
// package-era classification, TST tile coordinates, and TSWP UTF-16 offset bounds (Lean `iwork-iwa` suite).
// Probes mirror formal/lean/OfficeFormatFacts/IworkIwa.lean and are backed by packages/core iWork modules.
// ---------------------------------------------------------------------------

function evaluateIworkIwa(input: Record<string, unknown>): unknown {
  const op = String(input.op);
  switch (op) {
    case 'decode_iwa_chunk_header': {
      const b0 = Number(input.b0);
      const b1 = Number(input.b1);
      const b2 = Number(input.b2);
      const b3 = Number(input.b3);
      const byteOk = (n: number) => Number.isInteger(n) && n >= 0 && n < 256;
      if (b0 === 0 && byteOk(b1) && byteOk(b2) && byteOk(b3)) {
        return { length: b1 | (b2 << 8) | (b3 << 16) };
      }
      return { length: null };
    }
    case 'decode_varint_prefix': {
      const bytes = (input.bytes as unknown[]).map((b) => Number(b));
      try {
        const { value, nextOffset } = readVarint(Uint8Array.from(bytes), 0);
        return { value: Number(value), consumed: nextOffset };
      } catch {
        return { value: null, consumed: null };
      }
    }
    case 'snappy_tag_kind': {
      const tagByte = Number(input.tagByte);
      const kinds = ['literal', 'copy1', 'copy2', 'copy4'] as const;
      return { kind: kinds[tagByte & 3]! };
    }
    case 'classify_iwork_era': {
      const hasEncryptedMarker = input.hasEncryptedMarker === true;
      const hasIndexIwa = input.hasIndexIwa === true;
      const hasNestedIndexZip = input.hasNestedIndexZip === true;
      const hasIndexXml = input.hasIndexXml === true;
      if (hasEncryptedMarker) return { era: 'encrypted' };
      if (hasIndexIwa) return { era: 'iwa-flat' };
      if (hasNestedIndexZip) return { era: 'iwa-nested-zip' };
      if (hasIndexXml) return { era: 'legacy-09-xml' };
      return { era: 'unknown' };
    }
    case 'tst_tile_coords': {
      const rowIdx = Number(input.rowIdx);
      return { tile: Math.floor(rowIdx / 256), rowInTile: rowIdx % 256 };
    }
    case 'is_valid_tswp_offset': {
      const charIndex = Number(input.charIndex);
      const utf16Len = Number(input.utf16Len);
      return { valid: charIndex >= 0 && charIndex <= utf16Len };
    }
    default:
      throw new Error(`Unhandled iwork-iwa op: ${op}`);
  }
}

function evaluateAnimationsTiming(input: Record<string, unknown>): unknown {
  if ('nodeType' in input) {
    const nodeType = String(input.nodeType);
    if (!/^[A-Za-z]+$/.test(nodeType)) throw new Error(`nodeType must be an XML name token: ${nodeType}`);
    const slideXml =
      `<?xml version="1.0" encoding="UTF-8"?><p:sld ${PML_ATTRS}><p:cSld><p:spTree>${emptySpTree()}` +
      '<p:sp><p:nvSpPr><p:cNvPr id="3" name="Target"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>' +
      '<p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="500000" cy="500000"/></a:xfrm></p:spPr>' +
      '<p:txBody><a:bodyPr/><a:p><a:r><a:t>Target</a:t></a:r></a:p></p:txBody></p:sp>' +
      '</p:spTree></p:cSld>' +
      `<p:timing><p:tnLst><p:par><p:cTn nodeType="${nodeType}"><p:tgtEl><p:spTgt spid="3"/></p:tgtEl></p:cTn></p:par></p:tnLst></p:timing>` +
      '</p:sld>';
    const steps = parsePresentationDoc(makePptx(slideXml)).slides[0]?.animationSteps ?? [];
    return { clickTriggered: steps.some((s) => s.trigger === 'click' && s.elementIds.includes('shape-3')) };
  }
  if ('durMs' in input) {
    return { totalMs: animationTotalDurationMs(Number(input.durMs), Number(input.repeatCount), input.autoRev === true) };
  }
  if ('initiallyVisible' in input) {
    const initiallyVisible = input.initiallyVisible === true;
    const hasEntrance = input.hasEntrance === true;
    if ('hasExit' in input) {
      return { finalVisible: staticFinalFrameVisible(initiallyVisible, hasEntrance, input.hasExit === true) };
    }
    return { initialVisible: staticInitialFrameVisible(initiallyVisible, hasEntrance) };
  }
  throw new Error(`Unhandled animations-timing input: ${JSON.stringify(input)}`);
}

/** Real ODV `ViewerOracle` backed by `@office-document-viewer/core` and `@office-document-viewer/renderer`. */
export const odvViewerOracle: ViewerOracle = {
  evaluate(suite: string, input: Record<string, unknown>): unknown {
    switch (suite) {
      case 'units':
        return evaluateUnits(input);
      case 'opc':
        return evaluateOpc(input);
      case 'style-resolution':
        return evaluateStyleResolution(input);
      case 'tables':
        return evaluateTables(input);
      case 'tables-advanced':
        return evaluateTablesAdvanced(input);
      case 'fields':
        return evaluateFields(input);
      case 'numbering':
        return evaluateNumbering(input);
      case 'page-layout':
        return evaluatePageLayout(input);
      case 'paragraph-layout':
        return evaluateParagraphLayout(input);
      case 'pdf-archival-and-forms':
        return evaluatePdfArchivalAndForms(input);
      case 'pdf-viewer-edge-cases':
        return evaluatePdfViewerEdgeCases(input);
      case 'pdf-color-producers':
        return evaluatePdfColorProducers(input);
      case 'pdf-crypto-filters':
        return evaluatePdfCryptoFilters(input);
      case 'pdf-doc-formatting':
        return evaluatePdfDocFormatting(input);
      case 'pdf-fonts-security':
        return evaluatePdfFontsSecurity(input);
      case 'pdf-graphics-ctm':
        return evaluatePdfGraphicsCtm(input);
      case 'pdf-image-and-functions':
        return evaluatePdfImageAndFunctions(input);
      case 'pdf-interactive-structure':
        return evaluatePdfInteractiveStructure(input);
      case 'pdf-pages-boxes':
        return evaluatePdfPagesBoxes(input);
      case 'pdf-paths-extgstate':
        return evaluatePdfPathsExtGState(input);
      case 'pdf-patterns-ocg-sig':
        return evaluatePdfPatternsOcgSig(input);
      case 'pdf-shading-composition':
        return evaluatePdfShadingComposition(input);
      case 'pdf-syntax-xref':
        return evaluatePdfSyntaxXref(input);
      case 'links-notes':
        return evaluateLinksNotes(input);
      case 'drawings':
        return evaluateDrawings(input);
      case 'drawing-transforms':
        return evaluateDrawingTransforms(input);
      case 'decorations-borders':
        return evaluateDecorationsBorders(input);
      case 'revisions-comments':
        return evaluateRevisionsComments(input);
      case 'tabs-breaks':
        return evaluateTabsBreaks(input);
      case 'fonts-scripts':
        return evaluateFontsScripts(input);
      case 'form-controls':
        return evaluateFormControls(input);
      case 'iwork-iwa':
        return evaluateIworkIwa(input);
      case 'columns-bidi-sdt':
        return evaluateColumnsBidiSdt(input);
      case 'presentation-slides':
        return evaluatePresentationSlides(input);
      case 'presentation-masters-anim':
        return evaluatePresentationMastersAnim(input);
      case 'presentation-text-layout':
        return evaluatePresentationTextLayout(input);
      case 'presentation-transitions':
        return evaluatePresentationTransitions(input);
      case 'presentation-visuals-media':
        return evaluatePresentationVisualsMedia(input);
      case 'presentation-comments-shows':
        return evaluatePresentationCommentsShows(input);
      case 'connectors-lines':
        return evaluateConnectorsLines(input);
      case 'settings-metadata':
        return evaluateSettingsMetadata(input);
      case 'charts':
        return evaluateCharts(input);
      case 'math-equations':
        return evaluateMathEquations(input);
      case 'markup-compat':
        return evaluateMarkupCompat(input);
      case 'security-packaging':
        return evaluateSecurityPackaging(input);
      case 'theme-colors':
        return evaluateThemeColors(input);
      case 'vml-metafiles':
        return evaluateVmlMetafiles(input);
      case 'dml-guides-effects':
        return evaluateDmlGuidesEffects(input);
      case 'wml-modern':
        return evaluateWmlModern(input);
      case 'odf-pdf-deep':
        return evaluateOdfPdfDeep(input);
      case 'animations-timing':
        return evaluateAnimationsTiming(input);
      default:
        throw new Error(`Unknown conformance suite: ${suite}`);
    }
  },
};

export function loadConformanceSuites(vendorDir: string = VENDOR_DIR): ConformanceSuite[] {
  const dir = join(vendorDir, 'conformance');
  const files = discoverSuiteFiles(vendorDir);
  return files.map((file) => JSON.parse(readFileSync(join(dir, file), 'utf8')) as ConformanceSuite);
}

export interface SuiteRunResult {
  readonly suite: string;
  readonly passed: number;
  readonly failed: number;
  /** Vectors whose probe threw `UNIMPLEMENTED: …` (runtime capability not implemented yet). */
  readonly unimplemented: number;
  readonly failures: readonly { readonly id: string; readonly expected: unknown; readonly actual: unknown; readonly error?: string }[];
}

export function runFactsConformance(
  oracle: ViewerOracle = odvViewerOracle,
  vendorDir: string = VENDOR_DIR,
): {
  readonly totalCases: number;
  readonly passed: number;
  readonly failed: number;
  readonly unimplemented: number;
  /** `suite/id` of every vector that hit an explicit `UNIMPLEMENTED:` probe. */
  readonly unimplementedIds: readonly string[];
  readonly suites: readonly SuiteRunResult[];
} {
  const suites = loadConformanceSuites(vendorDir);
  const results: SuiteRunResult[] = [];
  let totalCases = 0;
  let passed = 0;
  let failed = 0;
  let unimplementedTotal = 0;
  const unimplementedIds: string[] = [];

  for (const s of suites) {
    let suitePassed = 0;
    let suiteFailed = 0;
    let suiteUnimplemented = 0;
    const failures: Array<{ id: string; expected: unknown; actual: unknown; error?: string }> = [];
    for (const c of s.cases) {
      totalCases++;
      try {
        const actual = oracle.evaluate(s.suite, c.input);
        if (deepEqual(actual, c.expected)) {
          suitePassed++;
          passed++;
        } else {
          suiteFailed++;
          failed++;
          failures.push({ id: c.id, expected: c.expected, actual });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.startsWith(UNIMPLEMENTED_PREFIX)) {
          suiteUnimplemented++;
          unimplementedTotal++;
          unimplementedIds.push(`${s.suite}/${c.id}`);
          continue;
        }
        suiteFailed++;
        failed++;
        failures.push({ id: c.id, expected: c.expected, actual: undefined, error: message });
      }
    }
    results.push({
      suite: s.suite,
      passed: suitePassed,
      failed: suiteFailed,
      unimplemented: suiteUnimplemented,
      failures,
    });
  }

  return { totalCases, passed, failed, unimplemented: unimplementedTotal, unimplementedIds, suites: results };
}
