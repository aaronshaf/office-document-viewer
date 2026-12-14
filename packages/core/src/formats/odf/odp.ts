import { getPartText, hasPart, readArchive, type Archive } from '../../archive/zip.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import { collectIRViolations, IRValidationError } from '../../ir/validate.js';
import type {
  BlockNode,
  InlineNode,
  MathNode,
  ParagraphBlock,
  PresentationCustomShow,
  PresentationIR,
  PresentationShowSettings,
  SlideComment,
  SlideElement,
  SlideNode,
  SlideTransition,
  StrokeLineCap,
  TableBlock,
} from '../../ir/types.js';
import { sanitizeCssColor } from '../../security/sanitize.js';
import { ScriptDetector } from '../../text/scripts.js';
import { childElements, getAttr, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import type { ParseOptions } from '../docx/index.js';
import { odfConnectorToRoute, odfMarkerToArrowKind } from '../ooxml/connectorsLines.js';
import {
  filterCustomShowSlides,
  resolveShowLoop,
  resolveShowMode,
  resolveSlideRange,
  type ShowMode,
} from '../ooxml/presentationShows.js';
import { ODF_NS } from './ns.js';
import { collectText, createOdfContext, parseBlockElement, parseFrame, parseTable, readMetadata, type OdtCtx } from './odt.js';
import { OdfStyleSheet } from './styles.js';
import { parseOdfLengthPt } from './units.js';

/** Default canvas when the page layout declares no size: 16:9 at 10in x 5.625in. */
const DEFAULT_SLIDE_WIDTH_PT = 720;
const DEFAULT_SLIDE_HEIGHT_PT = 405;
const MAX_SLIDES = 5000;
const MAX_ELEMENTS_PER_SLIDE = 5000;
/** SMIL-compatible namespace carrying `smil:type` on drawing-page properties (slide transitions). */
const SMIL_NS = 'urn:oasis:names:tc:opendocument:xmlns:smil-compatible:1.0';
/** `style:graphic-properties` default stroke width (0.75pt) when none is declared. */
const DEFAULT_STROKE_PT = 0.75;

const dr = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.draw, name);
const sv = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.svg, name);
const pres = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.presentation, name);
const st = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.style, name);

/** Matches `<manifest:encryption-data>` under any prefix. */
const ENCRYPTION_DATA_RE = /<(?:[\w.-]+:)?encryption-data[\s>/]/;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function parseOdp(bytes: Uint8Array, options: ParseOptions = {}): PresentationIR {
  return parseOdpArchive(readArchive(bytes, options.limits), options);
}

export function parseOdpArchive(archive: Archive, options: ParseOptions = {}): PresentationIR {
  const diag = new DiagnosticCollector();

  if (hasPart(archive, 'mimetype')) {
    const mime = getPartText(archive, 'mimetype').trim();
    if (mime !== '' && !mime.startsWith('application/vnd.oasis.opendocument.presentation')) {
      throw new DocumentParseError('UNSUPPORTED_FORMAT', `Not an OpenDocument presentation (${mime})`, { part: 'mimetype' });
    }
  }
  if (hasPart(archive, 'META-INF/manifest.xml') && ENCRYPTION_DATA_RE.test(getPartText(archive, 'META-INF/manifest.xml'))) {
    throw new DocumentParseError('ENCRYPTED_DOCUMENT', 'Encrypted OpenDocument presentation is not supported', {
      part: 'META-INF/manifest.xml',
    });
  }
  if (!hasPart(archive, 'content.xml')) {
    throw new DocumentParseError('MISSING_PART', 'Missing package part: content.xml', { part: 'content.xml' });
  }

  const contentRoot = parseXml(getPartText(archive, 'content.xml'), 'content.xml');

  let stylesRoot: XmlElement | undefined;
  if (hasPart(archive, 'styles.xml')) {
    try {
      stylesRoot = parseXml(getPartText(archive, 'styles.xml'), 'styles.xml');
    } catch (error) {
      if (!(error instanceof DocumentParseError)) throw error;
      diag.warn(error.code, 'styles.xml', `Optional part could not be parsed: ${error.message}`);
    }
  }

  const sheet = new OdfStyleSheet();
  if (stylesRoot !== undefined) sheet.parseFontDecls(stylesRoot);
  sheet.parseFontDecls(contentRoot);
  if (stylesRoot !== undefined) sheet.parseStyles(stylesRoot, 'styles');
  sheet.parseStyles(contentRoot, 'content');

  const body = childElements(contentRoot, ODF_NS.office, 'body')[0];
  const presentation = body === undefined ? undefined : childElements(body, ODF_NS.office, 'presentation')[0];
  if (presentation === undefined) {
    throw new DocumentParseError('UNSUPPORTED_FORMAT', 'content.xml has no office:body/office:presentation', { part: 'content.xml' });
  }

  const pageProps = new Map<string, DrawingPageStyle>();
  for (const root of [stylesRoot, contentRoot]) if (root !== undefined) collectDrawingPageStyles(root, pageProps);
  const graphic: GraphicStyleTable = { styles: new Map(), dashArrays: new Map() };
  for (const root of [stylesRoot, contentRoot]) if (root !== undefined) collectGraphicStyles(root, graphic);
  const footerDecls = new Map<string, string>();
  for (const ftr of childElements(presentation, ODF_NS.presentation, 'footer-decl')) {
    const name = pres(ftr, 'name');
    const text = textContent(ftr).trim();
    if (name !== undefined && text !== '') footerDecls.set(name, text);
  }
  const masters = stylesRoot === undefined ? new Map<string, MasterInfo>() : collectMasters(stylesRoot);

  const ctx = createOdfContext(archive, sheet, diag);

  // ---- slides -------------------------------------------------------------
  const slides: SlideNode[] = [];
  const pages = childElements(presentation, ODF_NS.draw, 'page');
  if (pages.length > MAX_SLIDES) {
    diag.warn('SLIDE_LIMIT', 'content.xml', `Presentation has ${pages.length} slides; only the first ${MAX_SLIDES} are read`);
  }
  for (const page of pages.slice(0, MAX_SLIDES)) {
    slides.push(parseSlide(page, slides.length, ctx, pageProps, masters, footerDecls, graphic));
  }
  const { customShows, showSettings } = parseShows(presentation, pages.slice(0, MAX_SLIDES), slides.length);

  // ---- slide size -----------------------------------------------------------
  let slideWidthPt = DEFAULT_SLIDE_WIDTH_PT;
  let slideHeightPt = DEFAULT_SLIDE_HEIGHT_PT;
  const firstMasterName = pages[0] === undefined ? undefined : dr(pages[0], 'master-page-name');
  const master = (firstMasterName === undefined ? undefined : masters.get(firstMasterName)) ?? masters.values().next().value;
  const layout = master?.layoutName === undefined ? undefined : sheet.pageLayouts.get(master.layoutName);
  if (layout?.widthPt !== undefined && layout.widthPt > 0) slideWidthPt = layout.widthPt;
  if (layout?.heightPt !== undefined && layout.heightPt > 0) slideHeightPt = layout.heightPt;

  // ---- metadata / scripts ---------------------------------------------------
  const metadata = readMetadata(archive, sheet, diag);
  const detector = new ScriptDetector();
  for (const slide of slides) {
    for (const el of slide.elements) {
      if (el.content.type === 'text') collectText(el.content.blocks, detector);
      else if (el.content.type === 'table') collectText([el.content.table], detector);
    }
    collectText(slide.speakerNotes, detector);
  }

  if (sheet.cycleIds.size > 0) {
    diag.warn('STYLE_CYCLE', 'content.xml', `Style inheritance cycle detected: ${[...sheet.cycleIds].join(', ')}`);
  }

  const draft: PresentationIR = {
    kind: 'presentation',
    format: 'odp',
    metadata,
    fonts: sheet.fonts,
    detectedScripts: detector.result(),
    assets: ctx.assets,
    diagnostics: [],
    slideWidthPt,
    slideHeightPt,
    slides,
    ...(customShows.length > 0 ? { customShows } : {}),
    ...(showSettings !== undefined ? { showSettings } : {}),
  };

  const violations = collectIRViolations(draft);
  if (violations.length > 0) {
    if (options.strict) throw new IRValidationError(violations);
    for (const v of violations) diag.error('IR_INVARIANT', 'content.xml', v);
  }
  return { ...draft, diagnostics: diag.toArray() };
}

// ---------------------------------------------------------------------------
// Page (slide) styles and master pages
// ---------------------------------------------------------------------------

interface MasterInfo {
  readonly name: string;
  readonly layoutName?: string;
  readonly styleName?: string;
}

interface DrawingPageStyle {
  readonly backgroundColor?: string;
  readonly hidden?: boolean;
  readonly displayFooter?: boolean;
  readonly transition?: SlideTransition;
}

/** Raw `style:graphic-properties` of a `graphic` style; resolved per connector. */
interface GraphicStyleRaw {
  readonly stroke?: string;
  readonly width?: string;
  readonly color?: string;
  readonly linecap?: string;
  readonly dash?: string;
  readonly markerStart?: string;
  readonly markerEnd?: string;
}

interface GraphicStyleTable {
  readonly styles: Map<string, GraphicStyleRaw>;
  /** `draw:stroke-dash` name → SVG dash array in pt. */
  readonly dashArrays: Map<string, string>;
}

/** `smil:type` and `presentation:transition-speed` → IR transition (speed `medium` is `med`; default 750ms). */
function odfTransition(kind: string | undefined, speedRaw: string | undefined): SlideTransition {
  const speed: 'fast' | 'med' | 'slow' | undefined =
    speedRaw === 'fast' ? 'fast' : speedRaw === 'medium' ? 'med' : speedRaw === 'slow' ? 'slow' : undefined;
  const durationMs = speed === 'fast' ? 500 : speed === 'slow' ? 1000 : 750;
  return {
    ...(kind !== undefined && kind !== '' ? { kind } : {}),
    ...(speed !== undefined ? { speed } : {}),
    durationMs,
  };
}

/** Collects `graphic` styles and `draw:stroke-dash` patterns from `office:styles` and `office:automatic-styles`. */
function collectGraphicStyles(root: XmlElement, out: GraphicStyleTable): void {
  for (const container of childElements(root, ODF_NS.office)) {
    if (container.localName !== 'styles' && container.localName !== 'automatic-styles') continue;
    for (const style of childElements(container, ODF_NS.style, 'style')) {
      if (st(style, 'family') !== 'graphic') continue;
      const name = st(style, 'name');
      const props = childElements(style, ODF_NS.style, 'graphic-properties')[0];
      if (name === undefined || props === undefined) continue;
      const raw: { -readonly [K in keyof GraphicStyleRaw]: GraphicStyleRaw[K] } = {};
      const stroke = dr(props, 'stroke');
      const width = sv(props, 'stroke-width');
      const color = sv(props, 'stroke-color');
      const linecap = sv(props, 'stroke-linecap');
      const dash = dr(props, 'stroke-dash');
      const markerStart = dr(props, 'marker-start');
      const markerEnd = dr(props, 'marker-end');
      if (stroke !== undefined) raw.stroke = stroke;
      if (width !== undefined) raw.width = width;
      if (color !== undefined) raw.color = color;
      if (linecap !== undefined) raw.linecap = linecap;
      if (dash !== undefined) raw.dash = dash;
      if (markerStart !== undefined) raw.markerStart = markerStart;
      if (markerEnd !== undefined) raw.markerEnd = markerEnd;
      out.styles.set(name, raw);
    }
    for (const pattern of childElements(container, ODF_NS.draw, 'stroke-dash')) {
      const name = dr(pattern, 'name');
      if (name === undefined) continue;
      const dots1 = Math.max(0, Math.trunc(Number(dr(pattern, 'dots1') ?? 0)));
      const dots2 = Math.max(0, Math.trunc(Number(dr(pattern, 'dots2') ?? 0)));
      const len1 = parseOdfLengthPt(dr(pattern, 'dots1-length'));
      const len2 = parseOdfLengthPt(dr(pattern, 'dots2-length'));
      const gap = parseOdfLengthPt(dr(pattern, 'distance'));
      if (gap === undefined || gap <= 0) continue;
      const parts: number[] = [];
      for (let i = 0; i < dots1 && len1 !== undefined && len1 > 0; i += 1) parts.push(len1, gap);
      for (let i = 0; i < dots2 && len2 !== undefined && len2 > 0; i += 1) parts.push(len2, gap);
      if (parts.length > 0) out.dashArrays.set(name, parts.map((v) => Number(v.toFixed(3))).join(' '));
    }
  }
}

/** Reads `drawing-page` styles (backgrounds, visibility, header/footer display) from `office:styles` / `office:automatic-styles`. */
function collectDrawingPageStyles(root: XmlElement, out: Map<string, DrawingPageStyle>): void {
  for (const container of childElements(root, ODF_NS.office)) {
    if (container.localName !== 'styles' && container.localName !== 'automatic-styles') continue;
    for (const style of childElements(container, ODF_NS.style, 'style')) {
      if (st(style, 'family') !== 'drawing-page') continue;
      const name = st(style, 'name');
      const props = childElements(style, ODF_NS.style, 'drawing-page-properties')[0];
      if (name === undefined || props === undefined) continue;
      const backgroundColor = pageBackgroundColor(props);
      const vis = pres(props, 'visibility');
      const hidden = vis === 'hidden' ? true : vis === 'visible' ? false : undefined;
      const dispFtr = pres(props, 'display-footer');
      const displayFooter = dispFtr === 'false' ? false : dispFtr === 'true' ? true : undefined;
      const smilType = getAttr(props, SMIL_NS, 'type');
      const speed = pres(props, 'transition-speed');
      const transition = smilType !== undefined || speed !== undefined ? odfTransition(smilType, speed) : undefined;
      out.set(name, {
        ...(backgroundColor !== undefined ? { backgroundColor } : {}),
        ...(hidden !== undefined ? { hidden } : {}),
        ...(displayFooter !== undefined ? { displayFooter } : {}),
        ...(transition !== undefined ? { transition } : {}),
      });
    }
  }
}

function pageBackgroundColor(props: XmlElement): string | undefined {
  const fill = getAttr(props, ODF_NS.draw, 'fill');
  if (fill === 'none') return undefined;
  const solid = sanitizeCssColor(getAttr(props, ODF_NS.draw, 'fill-color'));
  if (solid !== undefined && (fill === undefined || fill === 'solid')) return solid;
  const bg = getAttr(props, ODF_NS.fo, 'background-color');
  return bg === undefined || bg === 'transparent' ? undefined : sanitizeCssColor(bg);
}

function collectMasters(stylesRoot: XmlElement): Map<string, MasterInfo> {
  const out = new Map<string, MasterInfo>();
  for (const container of childElements(stylesRoot, ODF_NS.office, 'master-styles')) {
    for (const mp of childElements(container, ODF_NS.style, 'master-page')) {
      const name = st(mp, 'name');
      if (name === undefined) continue;
      const layoutName = st(mp, 'page-layout-name');
      const styleName = dr(mp, 'style-name');
      out.set(name, {
        name,
        ...(layoutName !== undefined ? { layoutName } : {}),
        ...(styleName !== undefined ? { styleName } : {}),
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Slides
// ---------------------------------------------------------------------------

function plainText(blocks: readonly BlockNode[]): string {
  const parts: string[] = [];
  const inline = (nodes: readonly InlineNode[]): string => {
    let s = '';
    for (const n of nodes) {
      if (n.kind === 'text') s += n.text;
      else if (n.kind === 'hyperlink') s += inline(n.children);
      else if (n.kind === 'field') s += n.fallbackText;
      else if (n.kind === 'tab') s += ' ';
      else if (n.kind === 'break') s += ' ';
    }
    return s;
  };
  for (const b of blocks) {
    if (b.kind === 'paragraph') {
      const t = inline(b.children).replace(/\s+/g, ' ').trim();
      if (t !== '') parts.push(t);
    }
  }
  return parts.join(' ');
}

function parseSlide(
  page: XmlElement,
  index: number,
  ctx: OdtCtx,
  pageProps: ReadonlyMap<string, DrawingPageStyle>,
  masters: ReadonlyMap<string, MasterInfo>,
  footerDecls: ReadonlyMap<string, string>,
  graphic: GraphicStyleTable,
): SlideNode {
  const elements: SlideElement[] = [];
  let titleText: string | undefined;
  let speakerNotes: BlockNode[] | undefined;
  let z = 0;
  let warnedLimit = false;
  const drawIds = collectDrawIds(page);

  const visitChildren = (container: XmlElement, depth: number): void => {
    if (depth > 32) return;
    for (const el of container.children) {
      if (el.type !== 'element') continue;
      if (depth === 0 && el.ns === ODF_NS.presentation && el.localName === 'notes') {
        const blocks = parseNotes(el, ctx);
        if (blocks.length > 0) speakerNotes = [...(speakerNotes ?? []), ...blocks];
        continue;
      }
      if (el.ns !== ODF_NS.draw) continue;
      if (pres(el, 'placeholder') === 'true') continue;
      if (el.localName === 'g') {
        visitChildren(el, depth + 1);
        continue;
      }
      if (el.localName === 'connector') {
        const rawZ = dr(el, 'z-index');
        const parsedZ = rawZ !== undefined && /^-?\d+$/.test(rawZ.trim()) ? Number.parseInt(rawZ.trim(), 10) : undefined;
        const connector = parseConnectorElement(el, index, elements.length + 1, graphic, drawIds, ctx);
        if (connector !== undefined) {
          elements.push({ ...connector, zIndex: parsedZ !== undefined && Number.isSafeInteger(parsedZ) ? parsedZ : z });
          z++;
        }
        continue;
      }
      if (el.localName !== 'frame' && el.localName !== 'custom-shape') continue;
      if (elements.length >= MAX_ELEMENTS_PER_SLIDE) {
        if (!warnedLimit) {
          warnedLimit = true;
          ctx.diag.warn('ELEMENT_LIMIT', ctx.part, `Slide ${index + 1} exceeds ${MAX_ELEMENTS_PER_SLIDE} elements; the rest are skipped`);
        }
        return;
      }
      const content = parseFrameContent(el, ctx);
      if (content === undefined) continue;
      const rawZ = dr(el, 'z-index');
      const parsedZ = rawZ !== undefined && /^-?\d+$/.test(rawZ.trim()) ? Number.parseInt(rawZ.trim(), 10) : undefined;
      const zIndex = parsedZ !== undefined && Number.isSafeInteger(parsedZ) ? parsedZ : z;
      z++;
      elements.push({
        id: `slide${index + 1}-el${elements.length + 1}`,
        xPt: parseOdfLengthPt(sv(el, 'x')) ?? 0,
        yPt: parseOdfLengthPt(sv(el, 'y')) ?? 0,
        widthPt: Math.max(0, parseOdfLengthPt(sv(el, 'width')) ?? 0),
        heightPt: Math.max(0, parseOdfLengthPt(sv(el, 'height')) ?? 0),
        zIndex,
        content,
      });
      if (titleText === undefined && pres(el, 'class') === 'title' && content.type === 'text') {
        const t = plainText(content.blocks);
        if (t !== '') titleText = t;
      }
    }
  };

  visitChildren(page, 0);

  const drawName = dr(page, 'name');
  const title = titleText ?? (drawName !== undefined && drawName.trim() !== '' ? drawName.trim() : undefined);

  const styleName = dr(page, 'style-name');
  const masterName = dr(page, 'master-page-name');
  const masterStyle = masterName === undefined ? undefined : masters.get(masterName)?.styleName;
  const pageStyle = styleName === undefined ? undefined : pageProps.get(styleName);
  const masterPageStyle = masterStyle === undefined ? undefined : pageProps.get(masterStyle);
  const backgroundColor = pageStyle?.backgroundColor ?? masterPageStyle?.backgroundColor;
  const hidden = pageStyle?.hidden ?? masterPageStyle?.hidden;
  const displayFooter = pageStyle?.displayFooter ?? masterPageStyle?.displayFooter ?? true;
  const useFooterName = pres(page, 'use-footer-name');
  if (displayFooter && useFooterName !== undefined) {
    const footerText = footerDecls.get(useFooterName);
    if (footerText !== undefined) {
      elements.push({
        id: `slide${index + 1}-footer`,
        xPt: 36,
        yPt: DEFAULT_SLIDE_HEIGHT_PT - 36,
        widthPt: DEFAULT_SLIDE_WIDTH_PT - 72,
        heightPt: 24,
        zIndex: z++,
        content: {
          type: 'text',
          blocks: [paragraphOf({ kind: 'text', text: footerText, style: { fontSizePt: 10 } })],
        },
      });
    }
  }

  const comments = parseAnnotations(page, index);
  const transition = pageStyle?.transition;

  return {
    index,
    ...(drawName !== undefined && drawName !== '' ? { name: drawName } : {}),
    ...(hidden === true ? { hidden: true } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    elements,
    ...(speakerNotes !== undefined ? { speakerNotes } : {}),
    ...(comments.length > 0 ? { comments } : {}),
    ...(transition !== undefined ? { transition } : {}),
  };
}

/** Every `draw:id` under a page; connector endpoints (`draw:start-shape`/`draw:end-shape`) must name one of these. */
function collectDrawIds(container: XmlElement, out: Set<string> = new Set(), depth = 0): Set<string> {
  if (depth > 32) return out;
  for (const child of container.children) {
    if (child.type !== 'element') continue;
    const id = dr(child, 'id');
    if (id !== undefined) out.add(id);
    collectDrawIds(child, out, depth + 1);
  }
  return out;
}

/** Direct `office:annotation` children of a page: author (`dc:creator`), date, position and text paragraphs. */
function parseAnnotations(page: XmlElement, index: number): SlideComment[] {
  const out: SlideComment[] = [];
  for (const ann of childElements(page, ODF_NS.office, 'annotation')) {
    const creator = childElements(ann, ODF_NS.dc, 'creator')[0];
    const date = childElements(ann, ODF_NS.dc, 'date')[0];
    const author = creator === undefined ? '' : textContent(creator).trim();
    const dateText = date === undefined ? '' : textContent(date).trim();
    const xPt = parseOdfLengthPt(sv(ann, 'x'));
    const yPt = parseOdfLengthPt(sv(ann, 'y'));
    const text = childElements(ann, ODF_NS.text, 'p')
      .map((p) => textContent(p))
      .join('\n');
    out.push({
      id: `slide${index + 1}-comment${out.length + 1}`,
      ...(author !== '' ? { author } : {}),
      ...(dateText !== '' ? { date: dateText } : {}),
      ...(xPt !== undefined ? { xPt } : {}),
      ...(yPt !== undefined ? { yPt } : {}),
      text,
    });
  }
  return out;
}

/**
 * `draw:connector` → a stroked path between `svg:x1/y1` and `svg:x2/y2`. Style properties come from the
 * named `graphic` style; `draw:stroke="none"` suppresses the stroke. Dangling shape references are dropped with a diagnostic.
 */
function parseConnectorElement(
  conn: XmlElement,
  pageIndex: number,
  elementNumber: number,
  graphic: GraphicStyleTable,
  drawIds: ReadonlySet<string>,
  ctx: OdtCtx,
): SlideElement | undefined {
  const x1 = parseOdfLengthPt(sv(conn, 'x1'));
  const y1 = parseOdfLengthPt(sv(conn, 'y1'));
  const x2 = parseOdfLengthPt(sv(conn, 'x2'));
  const y2 = parseOdfLengthPt(sv(conn, 'y2'));
  if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) return undefined;

  const minX = Math.min(x1, x2);
  const minY = Math.min(y1, y2);
  const w0 = Math.abs(x2 - x1);
  const h0 = Math.abs(y2 - y1);
  // Degenerate horizontal/vertical connectors get a 1pt box so the SVG viewBox stays valid.
  const boxW = Math.max(w0, 1);
  const boxH = Math.max(h0, 1);
  const dx = (boxW - w0) / 2;
  const dy = (boxH - h0) / 2;
  const P = (x: number, y: number): string => `${x - minX + dx} ${y - minY + dy}`;

  const type = dr(conn, 'type') ?? 'line';
  const route = odfConnectorToRoute(type) ?? 'straight';
  let svgPath: string;
  if (route === 'bent') {
    const mid = (x1 + x2) / 2;
    svgPath = `M ${P(x1, y1)} L ${P(mid, y1)} L ${P(mid, y2)} L ${P(x2, y2)}`;
  } else if (route === 'curved') {
    const mid = (x1 + x2) / 2;
    svgPath = `M ${P(x1, y1)} C ${P(mid, y1)} ${P(mid, y2)} ${P(x2, y2)}`;
  } else {
    svgPath = `M ${P(x1, y1)} L ${P(x2, y2)}`;
  }

  const styleName = dr(conn, 'style-name');
  const gs = styleName === undefined ? undefined : graphic.styles.get(styleName);
  const suppressed = gs?.stroke === 'none';
  const color = suppressed ? undefined : (sanitizeCssColor(gs?.color) ?? '#000000');
  const widthPt = parseOdfLengthPt(gs?.width) ?? DEFAULT_STROKE_PT;
  const cap = gs?.linecap;
  const strokeLineCap: StrokeLineCap | undefined = cap === 'butt' || cap === 'round' || cap === 'square' ? cap : undefined;
  const dashName = gs?.stroke === 'dash' ? gs.dash : undefined;
  const dashArray = dashName === undefined ? undefined : graphic.dashArrays.get(dashName);
  const startMarker = odfMarkerToArrowKind(gs?.markerStart);
  const endMarker = odfMarkerToArrowKind(gs?.markerEnd);

  const bind = (attr: 'start-shape' | 'end-shape'): string | undefined => {
    const ref = dr(conn, attr);
    if (ref === undefined) return undefined;
    if (drawIds.has(ref)) return ref;
    ctx.diag.warn(
      'DANGLING_CONNECTOR_ENDPOINT',
      ctx.part,
      `Connector on slide ${pageIndex + 1} references missing shape ${ref} via draw:${attr}`,
      'draw:connector',
    );
    return undefined;
  };
  const startShapeId = bind('start-shape');
  const endShapeId = bind('end-shape');

  const dashed = gs?.stroke === 'dash';
  return {
    id: `slide${pageIndex + 1}-el${elementNumber}`,
    xPt: minX - dx,
    yPt: minY - dy,
    widthPt: boxW,
    heightPt: boxH,
    zIndex: 0,
    content: {
      type: 'shape',
      svgPath,
      ...(color !== undefined ? { stroke: color, strokeWidthPt: widthPt } : {}),
      ...(color !== undefined && dashed ? { strokeDash: 'dashed' as const } : {}),
      ...(color !== undefined && dashArray !== undefined ? { strokeDashArray: dashArray } : {}),
      ...(color !== undefined && strokeLineCap !== undefined ? { strokeLineCap } : {}),
      ...(startMarker !== 'none' ? { headMarker: startMarker } : {}),
      ...(endMarker !== 'none' ? { tailMarker: endMarker } : {}),
      connectorRoute: route,
      ...(startShapeId !== undefined ? { startShapeId } : {}),
      ...(endShapeId !== undefined ? { endShapeId } : {}),
    },
  };
}

/** `presentation:settings` (playback) and `presentation:show` (named slide subsets) of an ODP presentation. */
function parseShows(
  presentation: XmlElement,
  pages: readonly XmlElement[],
  slideCount: number,
): { customShows: PresentationCustomShow[]; showSettings: PresentationShowSettings | undefined } {
  const settings = childElements(presentation, ODF_NS.presentation, 'settings')[0];
  if (settings === undefined) return { customShows: [], showSettings: undefined };
  const pageNames = pages.map((page) => dr(page, 'name'));
  const deck = pageNames.filter((n): n is string => n !== undefined);

  const customShows: PresentationCustomShow[] = [];
  for (const show of childElements(settings, ODF_NS.presentation, 'show')) {
    const name = pres(show, 'name') ?? '';
    const refs = (pres(show, 'pages') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s !== '');
    const kept = filterCustomShowSlides(deck, refs);
    customShows.push({ name, slideIndices: kept.map((page) => pageNames.indexOf(page)) });
  }

  // `full-screen="false"` runs the show in a window (browse); otherwise it is a full-screen presentation.
  const fullScreen = pres(settings, 'full-screen');
  const mode: ShowMode = resolveShowMode(fullScreen !== 'false', fullScreen === 'false', false);
  const endless = pres(settings, 'endless');
  const loopAttr = endless === undefined ? null : endless === 'true';
  const animations = pres(settings, 'animations');
  const showAnimation = animations === 'enabled' || animations === 'true' ? true : animations === 'disabled' || animations === 'false' ? false : undefined;
  const pauseMs = parseIsoDurationMs(pres(settings, 'pause'));

  let activeCustomShowName: string | undefined;
  const activeShow = pres(settings, 'show');
  if (activeShow !== undefined && customShows.some((s) => s.name === activeShow)) activeCustomShowName = activeShow;

  let slideRange: { start: number; end: number } | undefined;
  const startPage = pres(settings, 'start-page');
  const startIdx = startPage === undefined ? -1 : pageNames.indexOf(startPage);
  if (startIdx >= 0) {
    const nums = resolveSlideRange(slideCount, startIdx + 1, null);
    const first = nums[0];
    const last = nums[nums.length - 1];
    if (first !== undefined && last !== undefined) slideRange = { start: first, end: last };
  }

  const showSettings: PresentationShowSettings = {
    mode,
    loop: resolveShowLoop(loopAttr, mode),
    ...(showAnimation !== undefined ? { showAnimation } : {}),
    ...(pauseMs !== undefined ? { kioskRestartMs: pauseMs } : {}),
    ...(activeCustomShowName !== undefined ? { activeCustomShowName } : {}),
    ...(slideRange !== undefined ? { slideRange } : {}),
  };
  return { customShows, showSettings };
}

/** Minimal ISO-8601 duration (`PT1H2M3.5S`) to milliseconds; `undefined` when absent or unparseable. */
function parseIsoDurationMs(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const m = /^PT(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(raw.trim());
  if (m === null || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return undefined;
  const ms = (Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)) * 1000;
  return Number.isFinite(ms) ? Math.round(ms) : undefined;
}

function paragraphOf(inline: InlineNode): ParagraphBlock {
  return { kind: 'paragraph', style: {}, pagination: {}, children: [inline] };
}

/** Converts one `draw:frame` / `draw:custom-shape` into a slide element's content. */
function parseFrameContent(frame: XmlElement, ctx: OdtCtx): SlideElement['content'] | undefined {
  const tableEl = childElements(frame, ODF_NS.table, 'table')[0];
  if (tableEl !== undefined) {
    const out: BlockNode[] = [];
    parseTable(tableEl, ctx, out);
    const table = out.find((b): b is TableBlock => b.kind === 'table');
    return table === undefined ? undefined : { type: 'table', table };
  }

  const textBox = childElements(frame, ODF_NS.draw, 'text-box')[0];
  if (textBox !== undefined) {
    const blocks = parseTextBlocks(textBox, ctx);
    return blocks.length === 0 ? undefined : { type: 'text', blocks };
  }

  if (frame.localName === 'custom-shape') {
    const blocks = parseTextBlocks(frame, ctx);
    return blocks.length === 0 ? undefined : { type: 'text', blocks };
  }

  // Embedded formula object (MathML) or picture; a formula takes precedence over its bitmap replacement.
  const node = parseFrame(frame, ctx);
  if (node === undefined) return undefined;
  if (node.kind === 'image') return { type: 'image', image: node };
  const math: MathNode = node;
  return { type: 'text', blocks: [paragraphOf(math)] };
}

function parseTextBlocks(container: XmlElement, ctx: OdtCtx): BlockNode[] {
  const out: BlockNode[] = [];
  const savedHoist = ctx.hoist;
  ctx.hoist = undefined;
  for (const child of container.children) {
    if (child.type === 'element') parseBlockElement(child, ctx, out, undefined);
  }
  ctx.hoist = savedHoist;
  return out;
}

/** `presentation:notes`: the text boxes of the notes page, skipping the slide thumbnail frame. */
function parseNotes(notes: XmlElement, ctx: OdtCtx): BlockNode[] {
  const out: BlockNode[] = [];
  for (const frame of childElements(notes, ODF_NS.draw, 'frame')) {
    if (pres(frame, 'placeholder') === 'true') continue;
    const cls = pres(frame, 'class');
    if (cls !== undefined && cls !== 'notes') continue;
    const textBox = childElements(frame, ODF_NS.draw, 'text-box')[0];
    if (textBox === undefined) continue;
    for (const b of parseTextBlocks(textBox, ctx)) {
      // Drop blank paragraphs so empty notes pages yield no speaker notes.
      if (b.kind === 'paragraph' && b.children.length === 0) continue;
      out.push(b);
    }
  }
  return plainText(out) === '' && !out.some((b) => b.kind === 'table') ? [] : out;
}
