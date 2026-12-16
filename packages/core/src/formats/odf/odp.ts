import { getPartText, hasPart, readArchive, type Archive } from '../../archive/zip.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import { collectIRViolations, IRValidationError } from '../../ir/validate.js';
import type {
  BlockNode,
  BoxSpacingPt,
  InlineNode,
  ParagraphBlock,
  PresentationCustomShow,
  PresentationIR,
  PresentationShowSettings,
  RunStyle,
  SlideAnimationStep,
  SlideComment,
  SlideElement,
  SlideNode,
  SlideTransition,
  StrokeLineCap,
  TableBlock,
} from '../../ir/types.js';
import { sanitizeCssColor } from '../../security/sanitize.js';
import { ScriptDetector } from '../../text/scripts.js';
import { childElements, getAttr, getAttrLocal, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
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
import { extractOdfEmbeddedFonts, mergeFontDescriptors } from './fonts.js';
import {
  collectText,
  createOdfContext,
  parseBlockElement,
  parseFrame,
  parseTable,
  rasterSizePt,
  readMetadata,
  registerOdfImageAsset,
  type OdtCtx,
} from './odt.js';
import {
  fillImageRefPointToCss,
  mergeGraphic,
  OdfStyleSheet,
  parseFillImageRefPoint,
  parseOdfFillRepeat,
  type GraphicLayer,
  type OdfFillImageDef,
} from './styles.js';
import { parseOdfLengthPt, parseOdfPercent } from './units.js';
import {
  evalOdfEquations,
  expandOdfEnhancedPath,
  isExplicitOdfViewBox,
  odfTextAreaInsetsPt,
  parseOdfModifiers,
  resolveOdfViewBox,
  type OdfTextInsets,
  type OdfViewBox,
} from './enhancedGeometry.js';

/** Default canvas when the page layout declares no size: 16:9 at 10in x 5.625in. */
const DEFAULT_SLIDE_WIDTH_PT = 720;
const DEFAULT_SLIDE_HEIGHT_PT = 405;
/** Master-page `presentation:class` values that are field placeholders rather than drawable content. */
const MASTER_FIELD_PLACEHOLDER_CLASSES: ReadonlySet<string> = new Set(['header', 'footer', 'date-time', 'page-number']);
/**
 * Master-page `presentation:class` values that only define the layout/style of the corresponding slide
 * objects (ODF 1.3 `presentation:class`); they are never drawn on a slide, even without
 * `presentation:placeholder="true"`.
 */
const MASTER_LAYOUT_ONLY_CLASSES: ReadonlySet<string> = new Set(['title', 'outline', 'subtitle', 'notes', 'page', 'handout']);
const MAX_SLIDES = 5000;
const MAX_ELEMENTS_PER_SLIDE = 5000;
/** SMIL-compatible namespace carrying `smil:type` on drawing-page properties (slide transitions). */
const SMIL_NS = 'urn:oasis:names:tc:opendocument:xmlns:smil-compatible:1.0';
/** `number:date-style` (ODF 1.3 §16.27). */
const NUMBER_NS = 'urn:oasis:names:tc:opendocument:xmlns:datastyle:1.0';
const ANIM_NS = 'urn:oasis:names:tc:opendocument:xmlns:animation:1.0';
/** `style:graphic-properties` default stroke width (0.75pt) when none is declared. */
const DEFAULT_STROKE_PT = 0.75;
/** ODF `svg:stroke-width="0"` means a hairline (one device pixel); a literal 0pt stroke would be invisible. */
const HAIRLINE_STROKE_PT = 0.25;
const visibleStrokePt = (w: number): number => (w > 0 ? w : HAIRLINE_STROKE_PT);

const dr = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.draw, name);
const sv = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.svg, name);
const pres = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.presentation, name);
const st = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.style, name);

/** Matches `<manifest:encryption-data>`, `<manifest:encrypted-key>`, or `<manifest:PGPData>` under any prefix. */
const ENCRYPTION_DATA_RE = /<(?:[\w.-]+:)?(?:encryption-data|encrypted-key|PGPData)[\s>/]/;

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
  for (const root of [stylesRoot, contentRoot]) if (root !== undefined) collectDrawingPageStyles(root, pageProps, sheet);
  const graphic: GraphicStyleTable = { styles: new Map(), dashArrays: new Map() };
  for (const root of [stylesRoot, contentRoot]) if (root !== undefined) collectGraphicStyles(root, graphic);
  const headerDecls = new Map<string, string>();
  for (const hdr of childElements(presentation, ODF_NS.presentation, 'header-decl')) {
    const name = pres(hdr, 'name');
    const text = textContent(hdr).trim();
    if (name !== undefined && text !== '') headerDecls.set(name, text);
  }
  const footerDecls = new Map<string, string>();
  for (const ftr of childElements(presentation, ODF_NS.presentation, 'footer-decl')) {
    const name = pres(ftr, 'name');
    const text = textContent(ftr).trim();
    if (name !== undefined && text !== '') footerDecls.set(name, text);
  }
  const dateStyles = new Map<string, OdfDateStyle>();
  for (const root of [stylesRoot, contentRoot]) {
    if (root !== undefined) collectOdfDateStyles(root, dateStyles);
  }
  const dateTimeDecls = new Map<string, string>();
  for (const dt of childElements(presentation, ODF_NS.presentation, 'date-time-decl')) {
    const name = pres(dt, 'name');
    if (name === undefined || name === '') continue;
    const source = pres(dt, 'source');
    const dataStyle = st(dt, 'data-style-name');
    let text = textContent(dt).trim();
    // ODF 1.3 §10.9.3 `presentation:source="current-date"`: the decl has no literal text;
    // the date is produced from the named `number:date-style`.
    if (text === '' && source === 'current-date') {
      text = formatOdfDateStyle(dateStyles.get(dataStyle ?? ''), new Date());
    }
    if (text !== '') dateTimeDecls.set(name, text);
  }
  const presLayouts = new Map<string, Map<string, PlaceholderRect>>();
  for (const root of [stylesRoot, contentRoot]) if (root !== undefined) collectPresentationLayouts(root, presLayouts);
  const layerDisplay = new Map<string, string>();
  for (const root of [stylesRoot, contentRoot]) if (root !== undefined) collectLayerSet(root, layerDisplay);
  const masters = stylesRoot === undefined ? new Map<string, MasterInfo>() : collectMasters(stylesRoot);

  const ctx = createOdfContext(archive, sheet, diag);
  const legacyListLevels = new Map<string, Map<number, LegacyListLevel>>();
  for (const root of [stylesRoot, contentRoot]) if (root !== undefined) collectLegacyListLevels(root, legacyListLevels);
  LEGACY_LIST_LEVELS.set(ctx, legacyListLevels);
  const embeddedFonts =
    options.extractEmbeddedFonts === false
      ? []
      : extractOdfEmbeddedFonts(archive, [stylesRoot, contentRoot], ctx.assets, diag);

  // ---- slide size -----------------------------------------------------------
  const pages = childElements(presentation, ODF_NS.draw, 'page');
  let slideWidthPt = DEFAULT_SLIDE_WIDTH_PT;
  let slideHeightPt = DEFAULT_SLIDE_HEIGHT_PT;
  const firstMasterName = pages[0] === undefined ? undefined : dr(pages[0], 'master-page-name');
  const master = (firstMasterName === undefined ? undefined : masters.get(firstMasterName)) ?? masters.values().next().value;
  const layout = master?.layoutName === undefined ? undefined : sheet.pageLayouts.get(master.layoutName);
  if (layout?.widthPt !== undefined && layout.widthPt > 0) slideWidthPt = layout.widthPt;
  if (layout?.heightPt !== undefined && layout.heightPt > 0) slideHeightPt = layout.heightPt;

  // ---- slides -------------------------------------------------------------
  const slides: SlideNode[] = [];
  const cappedPages = pages.slice(0, MAX_SLIDES);
  const slideNameToIndex = new Map<string, number>();
  for (let i = 0; i < cappedPages.length; i++) {
    const name = dr(cappedPages[i]!, 'name');
    if (name !== undefined && name !== '') slideNameToIndex.set(name, i);
  }
  const slideEnvBase = {
    headerDecls,
    footerDecls,
    dateTimeDecls,
    presLayouts,
    layerDisplay,
    graphic,
    slideWidthPt,
    slideHeightPt,
    slideNameToIndex,
    slideCount: cappedPages.length,
  };
  if (pages.length > MAX_SLIDES) {
    diag.warn('SLIDE_LIMIT', 'content.xml', `Presentation has ${pages.length} slides; only the first ${MAX_SLIDES} are read`);
  }
  for (const page of cappedPages) {
    slides.push(parseSlide(page, slides.length, ctx, pageProps, masters, slideEnvBase));
  }
  const { customShows, showSettings } = parseShows(presentation, pages.slice(0, MAX_SLIDES), slides.length);

  // ---- metadata / scripts ---------------------------------------------------
  const metadata = readMetadata(archive, sheet, diag, contentRoot);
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
    fonts: mergeFontDescriptors(sheet.fonts, embeddedFonts),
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
  readonly element: XmlElement;
}

interface DrawingPageStyle {
  readonly backgroundColor?: string;
  readonly backgroundGradient?: string;
  readonly backgroundFillImageName?: string;
  readonly backgroundImageRepeat?: 'stretch' | 'repeat' | 'no-repeat';
  readonly backgroundImageWidthPt?: number;
  readonly backgroundImageHeightPt?: number;
  readonly backgroundImageWidthRatio?: number;
  readonly backgroundImageHeightRatio?: number;
  readonly backgroundImageRefPoint?: string;
  readonly backgroundImageRefPointXRatio?: number;
  readonly backgroundImageRefPointYRatio?: number;
  readonly backgroundVisible?: boolean;
  readonly backgroundObjectsVisible?: boolean;
  readonly hidden?: boolean;
  readonly displayHeader?: boolean;
  readonly displayFooter?: boolean;
  readonly displayDateTime?: boolean;
  readonly displayPageNumber?: boolean;
  readonly transition?: SlideTransition;
}

interface PlaceholderRect {
  readonly x?: string;
  readonly y?: string;
  readonly width?: string;
  readonly height?: string;
}

interface SlideParseEnv {
  readonly headerDecls: ReadonlyMap<string, string>;
  readonly footerDecls: ReadonlyMap<string, string>;
  readonly dateTimeDecls: ReadonlyMap<string, string>;
  readonly presLayouts: ReadonlyMap<string, ReadonlyMap<string, PlaceholderRect>>;
  readonly layerDisplay: ReadonlyMap<string, string>;
  readonly graphic: GraphicStyleTable;
  readonly slideWidthPt: number;
  readonly slideHeightPt: number;
  readonly slideNameToIndex: ReadonlyMap<string, number>;
  readonly slideCount: number;
}

function resolveOdpSlideJump(
  actionRaw: string | undefined,
  href: string | undefined,
  slideIndex: number,
  env: SlideParseEnv,
): number | undefined {
  const action = actionRaw?.toLowerCase();
  if (action === 'next-page' && slideIndex + 1 < env.slideCount) return slideIndex + 1;
  if (action === 'previous-page' && slideIndex > 0) return slideIndex - 1;
  if (action === 'first-page' && env.slideCount > 0) return 0;
  if (action === 'last-page' && env.slideCount > 0) return env.slideCount - 1;
  if (action === 'show' && href !== undefined && href.startsWith('#')) {
    const idx = env.slideNameToIndex.get(href.slice(1));
    if (idx !== undefined) return idx;
  }
  return undefined;
}

function parseOdpAnimationSteps(page: XmlElement): readonly SlideAnimationStep[] | undefined {
  const steps: SlideAnimationStep[] = [];
  const stack: XmlElement[] = [page];
  while (stack.length > 0) {
    const el = stack.pop() as XmlElement;
    if (el.ns === ANIM_NS && el.localName === 'par' && pres(el, 'node-type') === 'on-click') {
      const target = getAttr(el, SMIL_NS, 'targetElement');
      if (target !== undefined && target !== '') steps.push({ elementIds: [target], trigger: 'click' });
    }
    for (const child of el.children) {
      if (child.type === 'element') stack.push(child);
    }
  }
  return steps.length > 0 ? steps : undefined;
}

function slideJumpFromEventListeners(container: XmlElement, slideIndex: number, env: SlideParseEnv): number | undefined {
  for (const listener of childElements(container, ODF_NS.presentation, 'event-listener')) {
    const href = getAttr(listener, ODF_NS.xlink, 'href');
    const jump = resolveOdpSlideJump(pres(listener, 'action'), href, slideIndex, env);
    if (jump !== undefined) return jump;
  }
  return undefined;
}

/** Raw `style:graphic-properties` of a `graphic` style; resolved per connector. */
interface GraphicStyleRaw {
  readonly stroke?: string;
  readonly width?: string;
  readonly color?: string;
  readonly strokeOpacity?: number;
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
      const opRaw = sv(props, 'stroke-opacity');
      let strokeOpacity: number | undefined;
      if (opRaw !== undefined) {
        const pct = parseOdfPercent(opRaw);
        const ratio = pct !== undefined ? pct : Number.parseFloat(opRaw.trim());
        if (Number.isFinite(ratio)) strokeOpacity = Math.max(0, Math.min(1, ratio));
      }
      const linecap = sv(props, 'stroke-linecap');
      const dash = dr(props, 'stroke-dash');
      const markerStart = dr(props, 'marker-start');
      const markerEnd = dr(props, 'marker-end');
      if (stroke !== undefined) raw.stroke = stroke;
      if (width !== undefined) raw.width = width;
      if (color !== undefined) raw.color = color;
      if (strokeOpacity !== undefined) raw.strokeOpacity = strokeOpacity;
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
function collectDrawingPageStyles(root: XmlElement, out: Map<string, DrawingPageStyle>, sheet: OdfStyleSheet): void {
  for (const container of childElements(root, ODF_NS.office)) {
    if (container.localName !== 'styles' && container.localName !== 'automatic-styles') continue;
    for (const style of childElements(container, ODF_NS.style, 'style')) {
      if (st(style, 'family') !== 'drawing-page') continue;
      const name = st(style, 'name');
      const props = childElements(style, ODF_NS.style, 'drawing-page-properties')[0];
      if (name === undefined || props === undefined) continue;
      const backgroundColor = pageBackgroundColor(props);
      const fillMode = dr(props, 'fill');
      const gradName = fillMode === 'gradient' ? dr(props, 'fill-gradient-name') : undefined;
      const backgroundGradient = gradName !== undefined ? sheet.gradients.get(gradName)?.css : undefined;
      const bitmapName = fillMode === 'bitmap' ? dr(props, 'fill-image-name') : undefined;
      const backgroundImageRepeat = fillMode === 'bitmap' ? parseOdfFillRepeat(st(props, 'repeat')) : undefined;
      const imgW = fillMode === 'bitmap' ? parseFillExtent(dr(props, 'fill-image-width')) : {};
      const imgH = fillMode === 'bitmap' ? parseFillExtent(dr(props, 'fill-image-height')) : {};
      const backgroundImageRefPoint =
        fillMode === 'bitmap' ? parseFillImageRefPoint(dr(props, 'fill-image-ref-point')) : undefined;
      const backgroundImageRefPointXRatio =
        fillMode === 'bitmap' ? parseOdfPercent(dr(props, 'fill-image-ref-point-x')) : undefined;
      const backgroundImageRefPointYRatio =
        fillMode === 'bitmap' ? parseOdfPercent(dr(props, 'fill-image-ref-point-y')) : undefined;
      const vis = pres(props, 'visibility');
      const hidden = vis === 'hidden' ? true : vis === 'visible' ? false : undefined;
      const boolFlag = (attr: string): boolean | undefined => {
        const v = pres(props, attr);
        return v === 'false' ? false : v === 'true' ? true : undefined;
      };
      const displayHeader = boolFlag('display-header');
      const displayFooter = boolFlag('display-footer');
      const displayDateTime = boolFlag('display-date-time');
      const displayPageNumber = boolFlag('display-page-number');
      const backgroundVisible = boolFlag('background-visible');
      const backgroundObjectsVisible = boolFlag('background-objects-visible');
      const smilType = getAttr(props, SMIL_NS, 'type');
      const speed = pres(props, 'transition-speed');
      const transition = smilType !== undefined || speed !== undefined ? odfTransition(smilType, speed) : undefined;
      out.set(name, {
        ...(backgroundColor !== undefined ? { backgroundColor } : {}),
        ...(backgroundGradient !== undefined ? { backgroundGradient } : {}),
        ...(bitmapName !== undefined && bitmapName !== '' ? { backgroundFillImageName: bitmapName } : {}),
        ...(backgroundImageRepeat !== undefined ? { backgroundImageRepeat } : {}),
        ...(imgW.pt !== undefined ? { backgroundImageWidthPt: imgW.pt } : {}),
        ...(imgH.pt !== undefined ? { backgroundImageHeightPt: imgH.pt } : {}),
        ...(imgW.ratio !== undefined ? { backgroundImageWidthRatio: imgW.ratio } : {}),
        ...(imgH.ratio !== undefined ? { backgroundImageHeightRatio: imgH.ratio } : {}),
        ...(backgroundImageRefPoint !== undefined ? { backgroundImageRefPoint } : {}),
        ...(backgroundImageRefPointXRatio !== undefined ? { backgroundImageRefPointXRatio } : {}),
        ...(backgroundImageRefPointYRatio !== undefined ? { backgroundImageRefPointYRatio } : {}),
        ...(backgroundVisible !== undefined ? { backgroundVisible } : {}),
        ...(backgroundObjectsVisible !== undefined ? { backgroundObjectsVisible } : {}),
        ...(hidden !== undefined ? { hidden } : {}),
        ...(displayHeader !== undefined ? { displayHeader } : {}),
        ...(displayFooter !== undefined ? { displayFooter } : {}),
        ...(displayDateTime !== undefined ? { displayDateTime } : {}),
        ...(displayPageNumber !== undefined ? { displayPageNumber } : {}),
        ...(transition !== undefined ? { transition } : {}),
      });
    }
  }
}

function collectPresentationLayouts(root: XmlElement, out: Map<string, Map<string, PlaceholderRect>>): void {
  for (const container of childElements(root, ODF_NS.office)) {
    if (container.localName !== 'styles' && container.localName !== 'automatic-styles') continue;
    for (const layout of childElements(container, ODF_NS.style, 'presentation-page-layout')) {
      const name = st(layout, 'name');
      if (name === undefined || name === '') continue;
      const map = new Map<string, PlaceholderRect>();
      for (const ph of childElements(layout, ODF_NS.presentation, 'placeholder')) {
        const obj = pres(ph, 'object');
        if (obj === undefined || obj === '') continue;
        const x = sv(ph, 'x');
        const y = sv(ph, 'y');
        const width = sv(ph, 'width');
        const height = sv(ph, 'height');
        map.set(obj, {
          ...(x !== undefined ? { x } : {}),
          ...(y !== undefined ? { y } : {}),
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
        });
      }
      out.set(name, map);
    }
  }
}

function collectLayerSet(root: XmlElement, out: Map<string, string>): void {
  const visit = (container: XmlElement): void => {
    for (const ls of childElements(container, ODF_NS.draw, 'layer-set')) {
      for (const layer of childElements(ls, ODF_NS.draw, 'layer')) {
        const name = dr(layer, 'name');
        const display = dr(layer, 'display');
        if (name !== undefined && name !== '' && display !== undefined) out.set(name, display);
      }
    }
  };
  visit(root);
  for (const ms of childElements(root, ODF_NS.office, 'master-styles')) visit(ms);
}

function pageBackgroundColor(props: XmlElement): string | undefined {
  const fill = getAttr(props, ODF_NS.draw, 'fill');
  if (fill === 'none') return undefined;
  const solid = sanitizeCssColor(getAttr(props, ODF_NS.draw, 'fill-color'));
  if (solid !== undefined && (fill === undefined || fill === 'solid' || fill === 'bitmap')) return solid;
  const bg = getAttr(props, ODF_NS.fo, 'background-color');
  return bg === undefined || bg === 'transparent' ? undefined : sanitizeCssColor(bg);
}

function parseFillExtent(raw: string | undefined): { pt?: number; ratio?: number } {
  if (raw === undefined) return {};
  const ratio = parseOdfPercent(raw);
  if (ratio !== undefined) return { ratio };
  const pt = parseOdfLengthPt(raw);
  if (pt !== undefined && pt > 0) return { pt };
  return {};
}

function resolveFillImageAsset(ctx: OdtCtx, name: string | undefined): { assetId: string; def: OdfFillImageDef } | undefined {
  if (name === undefined || name === '') return undefined;
  const def = ctx.styles.fillImages.get(name);
  if (def === undefined) return undefined;
  const assetId = registerOdfImageAsset(ctx, def.href, def.binaryBase64);
  if (assetId === undefined) return undefined;
  return { assetId, def };
}

function resolveBitmapTileSizePt(
  ctx: OdtCtx,
  assetId: string,
  boxW: number,
  boxH: number,
  widthPt: number | undefined,
  heightPt: number | undefined,
  widthRatio: number | undefined,
  heightRatio: number | undefined,
): { widthPt: number; heightPt: number } | undefined {
  let w = widthRatio !== undefined ? widthRatio * boxW : widthPt;
  let h = heightRatio !== undefined ? heightRatio * boxH : heightPt;
  if (w === undefined || h === undefined) {
    const orig = rasterSizePt(ctx.assets[assetId]?.bytes ?? new Uint8Array());
    if (orig !== undefined) {
      w ??= orig.widthPt;
      h ??= orig.heightPt;
    }
  }
  if (w === undefined || h === undefined || !(w > 0) || !(h > 0)) return undefined;
  return { widthPt: Number(w.toFixed(2)), heightPt: Number(h.toFixed(2)) };
}

/**
 * List-level geometry of the `label-width-and-position` mode (ODF 1.3 `text:list-level-position-and-space-mode`,
 * the default when no `style:list-label-alignment` is present): the label starts `text:space-before` after the
 * paragraph's left margin and the text starts at least `text:min-label-width` after the label start.
 * `markerScale` is a relative label size (`fo:font-size="45%"` on the level's `style:text-properties`).
 */
interface LegacyListLevel {
  readonly spaceBeforePt: number;
  readonly minLabelWidthPt: number;
  readonly markerScale?: number;
}

const LEGACY_LIST_LEVELS = new WeakMap<OdtCtx, ReadonlyMap<string, ReadonlyMap<number, LegacyListLevel>>>();

function collectLegacyListLevels(root: XmlElement, out: Map<string, Map<number, LegacyListLevel>>): void {
  const visit = (el: XmlElement, depth: number): void => {
    if (depth > 64) return;
    if (el.ns === ODF_NS.text && el.localName === 'list-style') {
      const name = st(el, 'name');
      if (name !== undefined && !out.has(name)) {
        const levels = new Map<number, LegacyListLevel>();
        for (const lvl of el.children) {
          if (lvl.type !== 'element' || lvl.ns !== ODF_NS.text || !lvl.localName.startsWith('list-level-style-')) continue;
          const props = childElements(lvl, ODF_NS.style, 'list-level-properties')[0];
          if (props === undefined || childElements(props, ODF_NS.style, 'list-label-alignment').length > 0) continue;
          const mode = getAttr(props, ODF_NS.text, 'list-level-position-and-space-mode');
          if (mode === 'label-alignment') continue;
          const n = Number.parseInt(getAttr(lvl, ODF_NS.text, 'level') ?? '1', 10);
          if (!Number.isFinite(n) || n < 1) continue;
          const spaceBeforePt = parseOdfLengthPt(getAttr(props, ODF_NS.text, 'space-before')) ?? 0;
          const minLabelWidthPt = parseOdfLengthPt(getAttr(props, ODF_NS.text, 'min-label-width')) ?? 0;
          const tp = childElements(lvl, ODF_NS.style, 'text-properties')[0];
          const markerScale = parseOdfPercent(getAttr(tp, ODF_NS.fo, 'font-size'));
          if (spaceBeforePt === 0 && minLabelWidthPt === 0 && markerScale === undefined) continue;
          levels.set(n - 1, {
            spaceBeforePt,
            minLabelWidthPt,
            ...(markerScale !== undefined && markerScale > 0 ? { markerScale } : {}),
          });
        }
        if (levels.size > 0) out.set(name, levels);
      }
    }
    for (const c of el.children) if (c.type === 'element') visit(c, depth + 1);
  };
  visit(root, 0);
}

/**
 * `text:style-name` of the enclosing `text:list` for every paragraph under `container`, in document order
 * (nested lists inherit the outer list's style, ODF 1.3 §5.3.1), so list paragraphs can be matched to levels.
 */
function listStyleNamesInOrder(container: XmlElement): (string | undefined)[] {
  const names: (string | undefined)[] = [];
  const walk = (el: XmlElement, listStyle: string | undefined, inList: boolean, depth: number): void => {
    if (depth > 64) return;
    for (const c of el.children) {
      if (c.type !== 'element' || c.ns !== ODF_NS.text) continue;
      if (c.localName === 'list') walk(c, getAttr(c, ODF_NS.text, 'style-name') ?? listStyle, true, depth + 1);
      else if (c.localName === 'list-item' || c.localName === 'list-header') walk(c, listStyle, inList, depth + 1);
      else if ((c.localName === 'p' || c.localName === 'h') && inList) names.push(listStyle);
    }
  };
  walk(container, undefined, false, 0);
  return names;
}

/** Anchor fractions (0 = start edge, 0.5 = middle, 1 = end edge) for each `draw:fill-image-ref-point` keyword. */
const REF_POINT_FRACTIONS: Readonly<Record<string, readonly [number, number]>> = {
  'top-left': [0, 0],
  top: [0.5, 0],
  'top-right': [1, 0],
  left: [0, 0.5],
  center: [0.5, 0.5],
  right: [1, 0.5],
  'bottom-left': [0, 1],
  bottom: [0.5, 1],
  'bottom-right': [1, 1],
};

/**
 * Slide-background tile origin from `draw:fill-image-ref-point` + `draw:fill-image-ref-point-x` / `-y`
 * (ODF 1.3 §20.127–20.129): the named point of one tile is aligned with the same named point of the
 * filled area, then the tile grid is shifted by the x / y offsets, which are percentages of the tile
 * width / height. With zero offsets the CSS keyword mapping is kept; non-zero offsets (which a CSS
 * keyword cannot express) become an explicit `<x>pt <y>pt` tile origin measured from the area's top-left.
 */
function tiledBackgroundPosition(
  point: string | undefined,
  offsetXRatio: number | undefined,
  offsetYRatio: number | undefined,
  tile: { widthPt: number; heightPt: number } | undefined,
  areaWidthPt: number,
  areaHeightPt: number,
): string | undefined {
  const keyword = fillImageRefPointToCss(point, offsetXRatio, offsetYRatio);
  const ox = offsetXRatio ?? 0;
  const oy = offsetYRatio ?? 0;
  if (tile === undefined || (ox === 0 && oy === 0)) return keyword;
  const [fx, fy] = REF_POINT_FRACTIONS[point ?? 'center'] ?? REF_POINT_FRACTIONS['center']!;
  const x = fx * (areaWidthPt - tile.widthPt) + ox * tile.widthPt;
  const y = fy * (areaHeightPt - tile.heightPt) + oy * tile.heightPt;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return keyword;
  return `${Number(x.toFixed(3))}pt ${Number(y.toFixed(3))}pt`;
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
        element: mp,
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

function resolveCoordPt(raw: string | undefined, refPt: number): number | undefined {
  if (raw === undefined) return undefined;
  const pct = parseOdfPercent(raw);
  if (pct !== undefined) return pct * refPt;
  return parseOdfLengthPt(raw);
}

interface ParsedTransform {
  readonly tx: number;
  readonly ty: number;
  readonly sx: number;
  readonly sy: number;
  readonly rotationDeg?: number;
}

/**
 * Parses `draw:transform` applying transforms left-to-right to shape-local points:
 * e.g. `rotate(r) translate(tx ty)` rotates local `[0..w, 0..h]` first, then translates by `(tx, ty)`.
 */
function parseDrawTransform(raw: string | undefined): ParsedTransform {
  if (raw === undefined || raw.trim() === '') return { tx: 0, ty: 0, sx: 1, sy: 1 };
  // Affine matrix [a, b, c, d, e, f] representing [[a, c, e], [b, d, f], [0, 0, 1]].
  let m: [number, number, number, number, number, number] = [1, 0, 0, 1, 0, 0];
  const mulLeft = (n: [number, number, number, number, number, number]): void => {
    // M_new = N * M_old
    const [a1, b1, c1, d1, e1, f1] = n;
    const [a0, b0, c0, d0, e0, f0] = m;
    m = [
      a1 * a0 + c1 * b0,
      b1 * a0 + d1 * b0,
      a1 * c0 + c1 * d0,
      b1 * c0 + d1 * d0,
      a1 * e0 + c1 * f0 + e1,
      b1 * e0 + d1 * f0 + f1,
    ];
  };

  const FN_RE = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
  let match: RegExpExecArray | null;
  while ((match = FN_RE.exec(raw)) !== null) {
    const fn = (match[1] as string).trim();
    const args = (match[2] as string).trim().split(/[\s,]+/).filter((s) => s !== '');
    if (fn === 'translate') {
      const tx = parseOdfLengthPt(args[0]) ?? 0;
      const ty = parseOdfLengthPt(args[1]) ?? 0;
      mulLeft([1, 0, 0, 1, tx, ty]);
    } else if (fn === 'scale') {
      const sx = Number.parseFloat(args[0] ?? '1');
      const sy = Number.parseFloat(args[1] ?? args[0] ?? '1');
      if (Number.isFinite(sx) && Number.isFinite(sy)) mulLeft([sx, 0, 0, sy, 0, 0]);
    } else if (fn === 'rotate') {
      const rad = Number.parseFloat(args[0] ?? '0');
      if (Number.isFinite(rad)) {
        const c = Math.cos(rad);
        const s = Math.sin(rad);
        mulLeft([c, s, -s, c, 0, 0]);
      }
    } else if (fn === 'skewX') {
      const rad = Number.parseFloat(args[0] ?? '0');
      if (Number.isFinite(rad)) mulLeft([1, 0, Math.tan(rad), 1, 0, 0]);
    } else if (fn === 'skewY') {
      const rad = Number.parseFloat(args[0] ?? '0');
      if (Number.isFinite(rad)) mulLeft([1, Math.tan(rad), 0, 1, 0, 0]);
    } else if (fn === 'matrix' && args.length >= 6) {
      const a = Number.parseFloat(args[0] as string);
      const b = Number.parseFloat(args[1] as string);
      const c = Number.parseFloat(args[2] as string);
      const d = Number.parseFloat(args[3] as string);
      const e = parseOdfLengthPt(args[4]) ?? 0;
      const f = parseOdfLengthPt(args[5]) ?? 0;
      if ([a, b, c, d].every(Number.isFinite)) mulLeft([a, b, c, d, e, f]);
    }
  }

  const sx = Math.hypot(m[0], m[1]);
  const sy = Math.hypot(m[2], m[3]);
  const deg = -(Math.atan2(m[1], m[0]) * 180) / Math.PI;
  const rotationDeg = Math.abs(deg) > 1e-4 ? Number(deg.toFixed(3)) : undefined;
  return {
    tx: m[4],
    ty: m[5],
    sx: Number.isFinite(sx) && sx > 0 ? sx : 1,
    sy: Number.isFinite(sy) && sy > 0 ? sy : 1,
    ...(rotationDeg !== undefined ? { rotationDeg } : {}),
  };
}

/** Maps `style:graphic-properties` textarea padding/align onto IR text-frame layout (ODF §20.396 / §17.21). */
function textLayoutFromGraphic(
  g: GraphicLayer | undefined,
): Pick<Extract<SlideElement['content'], { type: 'text' }>, 'verticalAlign' | 'insetsPt'> {
  const va = g?.textareaVerticalAlign;
  const verticalAlign: 'top' | 'middle' | 'bottom' | undefined =
    va === 'top' || va === 'middle' || va === 'bottom' ? va : undefined;
  const pad = g?.padding;
  let insetsPt: BoxSpacingPt | undefined;
  if (pad !== undefined) {
    const top = pad.top ?? 0;
    const right = pad.right ?? 0;
    const bottom = pad.bottom ?? 0;
    const left = pad.left ?? 0;
    if (top !== 0 || right !== 0 || bottom !== 0 || left !== 0) {
      insetsPt = { top, right, bottom, left };
    }
  }
  return {
    ...(verticalAlign !== undefined ? { verticalAlign } : {}),
    ...(insetsPt !== undefined ? { insetsPt } : {}),
  };
}

function applyStrokeOpacity(color: string | undefined, opacity: number | undefined): string | undefined {
  if (color === undefined || opacity === undefined || opacity >= 1) return color;
  const m = /^#([0-9a-f]{6})$/i.exec(color);
  if (m === null) return color;
  const n = Number.parseInt(m[1] as string, 16);
  return `rgba(${(n >> 16) & 0xff}, ${(n >> 8) & 0xff}, ${n & 0xff}, ${Number(opacity.toFixed(3))})`;
}

function buildShapeContent(
  svgPath: string,
  svgViewBox: string | undefined,
  styleName: string | undefined,
  presStyleName: string | undefined,
  ctx: OdtCtx,
  graphicTable: GraphicStyleTable,
  boxW = 0,
  boxH = 0,
): { content: Extract<SlideElement['content'], { type: 'shape' }>; shadowCss?: string } {
  const gProps = graphicLayerForShape(styleName, presStyleName, ctx);
  const rawGs = styleName === undefined ? undefined : graphicTable.styles.get(styleName);

  const fillMode = gProps?.fill;
  let fill: string | undefined;
  let fillGradient: string | undefined;
  let fillImageAssetId: string | undefined;
  let fillImageRepeat: 'stretch' | 'repeat' | 'no-repeat' | undefined;
  let fillImageSizePt: { widthPt: number; heightPt: number } | undefined;
  if (fillMode === 'gradient' && gProps?.fillGradientName !== undefined) {
    fillGradient = ctx.styles.gradients.get(gProps.fillGradientName)?.css;
  } else if (fillMode === 'bitmap' && gProps?.fillImageName !== undefined) {
    const loaded = resolveFillImageAsset(ctx, gProps.fillImageName);
    if (loaded !== undefined) {
      fillImageAssetId = loaded.assetId;
      fillImageRepeat = gProps.fillRepeat ?? 'repeat';
      if (fillImageRepeat === 'repeat' || fillImageRepeat === 'no-repeat') {
        fillImageSizePt = resolveBitmapTileSizePt(
          ctx,
          loaded.assetId,
          boxW,
          boxH,
          gProps.fillImageWidthPt,
          gProps.fillImageHeightPt,
          gProps.fillImageWidthRatio,
          gProps.fillImageHeightRatio,
        );
      }
    }
    if (gProps.fillColor !== undefined) fill = gProps.fillColor;
  } else if (fillMode !== 'none' && gProps?.fillColor !== undefined) {
    fill = gProps.fillColor;
  }

  let fillOpacity = gProps?.fillOpacity;
  if (fillOpacity === undefined && gProps?.opacityName !== undefined) {
    const op = ctx.styles.opacities.get(gProps.opacityName);
    if (op !== undefined) fillOpacity = Number(((op.start + op.end) / 2).toFixed(3));
  }

  const strokeMode = gProps?.stroke ?? rawGs?.stroke;
  const suppressed = strokeMode === 'none';
  const strokeOpacity = gProps?.strokeOpacity ?? rawGs?.strokeOpacity;
  const stroke = suppressed
    ? undefined
    : applyStrokeOpacity(gProps?.strokeColor ?? sanitizeCssColor(rawGs?.color), strokeOpacity);
  const strokeWidthPt = suppressed ? undefined : (gProps?.strokeWidthPt ?? parseOdfLengthPt(rawGs?.width));
  const strokeDash = !suppressed && strokeMode === 'dash' ? ('dashed' as const) : undefined;
  const dashName = !suppressed && strokeMode === 'dash' ? (gProps?.strokeDash ?? rawGs?.dash) : undefined;
  const strokeDashArray = dashName !== undefined ? graphicTable.dashArrays.get(dashName) : undefined;
  const strokeLineCap = gProps?.strokeLineCap;
  const headMarker = odfMarkerToArrowKind(gProps?.markerStart ?? rawGs?.markerStart);
  const tailMarker = odfMarkerToArrowKind(gProps?.markerEnd ?? rawGs?.markerEnd);

  return {
    content: {
      type: 'shape',
      svgPath,
      ...(svgViewBox !== undefined ? { svgViewBox } : {}),
      ...(fill !== undefined ? { fill } : {}),
      ...(fillGradient !== undefined ? { fillGradient } : {}),
      ...(fillImageAssetId !== undefined ? { fillImageAssetId } : {}),
      ...(fillImageRepeat !== undefined ? { fillImageRepeat } : {}),
      ...(fillImageSizePt !== undefined ? { fillImageSizePt } : {}),
      ...(fillOpacity !== undefined ? { fillOpacity } : {}),
      ...(stroke !== undefined ? { stroke, strokeWidthPt: visibleStrokePt(strokeWidthPt ?? DEFAULT_STROKE_PT) } : {}),
      ...(strokeDash !== undefined ? { strokeDash } : {}),
      ...(strokeDashArray !== undefined ? { strokeDashArray } : {}),
      ...(strokeLineCap !== undefined ? { strokeLineCap } : {}),
      ...(headMarker !== 'none' ? { headMarker } : {}),
      ...(tailMarker !== 'none' ? { tailMarker } : {}),
    },
    ...(gProps?.shadowCss !== undefined ? { shadowCss: gProps.shadowCss } : {}),
  };
}

/**
 * Maps an ODF ellipse (`draw:type="ellipse"` or a full `U` sweep) onto the frame box so the
 * viewBox aspect matches `svg:width`/`svg:height` (ODF 1.3 §19.145 geometry is stretched to the frame).
 */
function ellipsePathForFrame(
  type: string | undefined,
  convertedPath: string,
  widthPt: number,
  heightPt: number,
): { svgPath: string; svgViewBox: string } | undefined {
  const w = Math.max(widthPt, 1e-3);
  const h = Math.max(heightPt, 1e-3);
  const isEllipseType = type === 'ellipse' || type === 'circle';
  const isFullU = /\bA\b/.test(convertedPath) && /Z$/i.test(convertedPath.trim());
  if (!isEllipseType && !isFullU) return undefined;
  const rx = w / 2;
  const ry = h / 2;
  return {
    svgViewBox: `0 0 ${Number(w.toFixed(3))} ${Number(h.toFixed(3))}`,
    svgPath: `M ${rx} 0 A ${rx} ${ry} 0 1 0 ${rx} ${h} A ${rx} ${ry} 0 1 0 ${rx} 0 Z`,
  };
}

function presetShapePath(type: string | undefined): { svgPath: string; svgViewBox: string } {
  switch (type) {
    case 'ellipse':
      return {
        svgPath: 'M 10800 0 A 10800 10800 0 1 0 10800 21600 A 10800 10800 0 1 0 10800 0 Z',
        svgViewBox: '0 0 21600 21600',
      };
    case 'round-rectangle':
      return {
        svgPath: 'M 2160 0 L 19440 0 Q 21600 0 21600 2160 L 21600 19440 Q 21600 21600 19440 21600 L 2160 21600 Q 0 21600 0 19440 L 0 2160 Q 0 0 2160 0 Z',
        svgViewBox: '0 0 21600 21600',
      };
    case 'right-arrow':
      return {
        svgPath: 'M 0 5400 L 14400 5400 L 14400 0 L 21600 10800 L 14400 21600 L 14400 16200 L 0 16200 Z',
        svgViewBox: '0 0 21600 21600',
      };
    default:
      return {
        svgPath: 'M 0 0 L 21600 0 L 21600 21600 L 0 21600 Z',
        svgViewBox: '0 0 21600 21600',
      };
  }
}

function mergeTextInsets(base: BoxSpacingPt | undefined, extra: OdfTextInsets | undefined): BoxSpacingPt | undefined {
  if (extra === undefined) return base;
  if (base === undefined) return extra;
  const merged = {
    top: base.top + extra.top,
    right: base.right + extra.right,
    bottom: base.bottom + extra.bottom,
    left: base.left + extra.left,
  };
  if (merged.top === 0 && merged.right === 0 && merged.bottom === 0 && merged.left === 0) return undefined;
  return merged;
}

function enhancedPathIsSvgSafe(d: string): boolean {
  if (d === '') return false;
  return !/[^\sMmLlHhVvCcSsQqTtAaZz0-9eE,.-]/.test(d);
}

/** Graphic defaults (family `graphic`) overlaid with an optional presentation style. */
function graphicLayerForShape(
  styleName: string | undefined,
  presStyleName: string | undefined,
  ctx: OdtCtx,
): GraphicLayer | undefined {
  const graphic = ctx.styles.resolve('graphic', styleName, ctx.scope).graphic;
  const presentation =
    presStyleName !== undefined ? ctx.styles.resolve('presentation', presStyleName, ctx.scope).graphic : undefined;
  return mergeGraphic(graphic, presentation);
}

function parsePrimitiveShapeElement(
  el: XmlElement,
  pageIndex: number,
  elementNumber: number,
  ctx: OdtCtx,
  graphicTable: GraphicStyleTable,
): SlideElement | undefined {
  const lname = el.localName;
  const xf = parseDrawTransform(dr(el, 'transform'));
  const styleName = dr(el, 'style-name');
  const presStyleName = pres(el, 'style-name');

  let xPt = (parseOdfLengthPt(sv(el, 'x')) ?? 0) + xf.tx;
  let yPt = (parseOdfLengthPt(sv(el, 'y')) ?? 0) + xf.ty;
  let widthPt = Math.max(0, (parseOdfLengthPt(sv(el, 'width')) ?? 0) * xf.sx);
  let heightPt = Math.max(0, (parseOdfLengthPt(sv(el, 'height')) ?? 0) * xf.sy);
  let svgPath: string | undefined;
  let svgViewBox: string | undefined;

  if (lname === 'rect') {
    const w = Math.max(widthPt, 1);
    const h = Math.max(heightPt, 1);
    const r = Math.min(parseOdfLengthPt(dr(el, 'corner-radius')) ?? 0, w / 2, h / 2);
    svgViewBox = `0 0 ${Number(w.toFixed(2))} ${Number(h.toFixed(2))}`;
    svgPath =
      r > 0
        ? `M ${r} 0 L ${w - r} 0 Q ${w} 0 ${w} ${r} L ${w} ${h - r} Q ${w} ${h} ${w - r} ${h} L ${r} ${h} Q 0 ${h} 0 ${h - r} L 0 ${r} Q 0 0 ${r} 0 Z`
        : `M 0 0 L ${w} 0 L ${w} ${h} L 0 ${h} Z`;
  } else if (lname === 'ellipse' || lname === 'circle') {
    svgViewBox = '0 0 1000 1000';
    svgPath = 'M 500 0 A 500 500 0 1 0 500 1000 A 500 500 0 1 0 500 0 Z';
  } else if (lname === 'polygon' || lname === 'polyline') {
    const ptsRaw = dr(el, 'points') ?? '';
    const coords = ptsRaw
      .trim()
      .split(/\s+/)
      .map((pair) => pair.split(',').map((n) => Number.parseFloat(n)))
      .filter((p): p is [number, number] => p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
    if (coords.length === 0) return undefined;
    svgViewBox = sv(el, 'viewBox') ?? (() => {
      const xs = coords.map((c) => c[0]);
      const ys = coords.map((c) => c[1]);
      const minX = Math.min(...xs);
      const minY = Math.min(...ys);
      const spanW = Math.max(1, Math.max(...xs) - minX);
      const spanH = Math.max(1, Math.max(...ys) - minY);
      return `${minX} ${minY} ${spanW} ${spanH}`;
    })();
    svgPath =
      coords.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p[0]} ${p[1]}`).join(' ') + (lname === 'polygon' ? ' Z' : '');
  } else if (lname === 'path') {
    const d = sv(el, 'd');
    if (d === undefined || d.trim() === '') return undefined;
    svgPath = d.trim();
    svgViewBox = sv(el, 'viewBox');
  } else if (lname === 'line') {
    const x1 = parseOdfLengthPt(sv(el, 'x1'));
    const y1 = parseOdfLengthPt(sv(el, 'y1'));
    const x2 = parseOdfLengthPt(sv(el, 'x2'));
    const y2 = parseOdfLengthPt(sv(el, 'y2'));
    if (x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) return undefined;
    const minX = Math.min(x1, x2);
    const minY = Math.min(y1, y2);
    widthPt = Math.max(Math.abs(x2 - x1), 1);
    heightPt = Math.max(Math.abs(y2 - y1), 1);
    xPt = minX + xf.tx;
    yPt = minY + xf.ty;
    svgViewBox = `0 0 ${widthPt} ${heightPt}`;
    svgPath = `M ${x1 - minX} ${y1 - minY} L ${x2 - minX} ${y2 - minY}`;
  } else {
    return undefined;
  }

  const { content, shadowCss } = buildShapeContent(svgPath, svgViewBox, styleName, presStyleName, ctx, graphicTable, widthPt, heightPt);
  return {
    id: `slide${pageIndex + 1}-el${elementNumber}`,
    xPt,
    yPt,
    widthPt,
    heightPt,
    ...(xf.rotationDeg !== undefined ? { rotationDeg: xf.rotationDeg } : {}),
    zIndex: 0,
    ...(shadowCss !== undefined ? { shadowCss } : {}),
    content,
  };
}

function parseSlide(
  page: XmlElement,
  index: number,
  ctx: OdtCtx,
  pageProps: ReadonlyMap<string, DrawingPageStyle>,
  masters: ReadonlyMap<string, MasterInfo>,
  env: SlideParseEnv,
): SlideNode {
  const elements: SlideElement[] = [];
  let titleText: string | undefined;
  let speakerNotes: BlockNode[] | undefined;
  let z = 0;
  let warnedLimit = false;
  /** True while walking the master page: its field placeholders are not drawn literally (see below). */
  let visitingMaster = false;
  const drawIds = collectDrawIds(page);
  const masterName = dr(page, 'master-page-name');
  const presLayoutName = pres(page, 'presentation-page-layout-name');
  const presLayout = presLayoutName === undefined ? undefined : env.presLayouts.get(presLayoutName);
  const pageDrawStyleName = dr(page, 'style-name');
  const masterInfoEarly = masterName === undefined ? undefined : masters.get(masterName);
  const pageStyleEarly = pageDrawStyleName === undefined ? undefined : pageProps.get(pageDrawStyleName);
  const masterPageStyleEarly =
    masterInfoEarly?.styleName === undefined ? undefined : pageProps.get(masterInfoEarly.styleName);
  const displayHeader = pageStyleEarly?.displayHeader ?? masterPageStyleEarly?.displayHeader ?? false;
  const displayFooter = pageStyleEarly?.displayFooter ?? masterPageStyleEarly?.displayFooter ?? true;
  const displayDateTime = pageStyleEarly?.displayDateTime ?? masterPageStyleEarly?.displayDateTime ?? false;
  const displayPageNumber = pageStyleEarly?.displayPageNumber ?? masterPageStyleEarly?.displayPageNumber ?? false;
  const headerValue = displayHeader ? env.headerDecls.get(pres(page, 'use-header-name') ?? '') : undefined;
  const footerValue = displayFooter ? env.footerDecls.get(pres(page, 'use-footer-name') ?? '') : undefined;
  const dateTimeValue = displayDateTime ? env.dateTimeDecls.get(pres(page, 'use-date-time-name') ?? '') : undefined;
  const pageNumberValue = displayPageNumber ? String(index + 1) : undefined;
  const placedMasterFields = new Set<string>();

  const placeholderTextFor = (cls: string): string | undefined => {
    if (cls === 'header') return headerValue;
    if (cls === 'footer') return footerValue;
    if (cls === 'date-time') return dateTimeValue;
    if (cls === 'page-number') return pageNumberValue;
    return undefined;
  };

  const isLayerHidden = (el: XmlElement): boolean => {
    const layer = dr(el, 'layer');
    if (layer === undefined) return false;
    const disp = env.layerDisplay.get(layer);
    return disp === 'none' || disp === 'printer';
  };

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
      if (isLayerHidden(el)) continue;
      if (el.localName === 'g') {
        visitChildren(el, depth + 1);
        continue;
      }
      if (el.localName === 'connector') {
        const rawZ = dr(el, 'z-index');
        const parsedZ = rawZ !== undefined && /^-?\d+$/.test(rawZ.trim()) ? Number.parseInt(rawZ.trim(), 10) : undefined;
        const connector = parseConnectorElement(el, index, elements.length + 1, env.graphic, drawIds, ctx);
        if (connector !== undefined) {
          elements.push({ ...connector, zIndex: parsedZ !== undefined && Number.isSafeInteger(parsedZ) ? parsedZ : z });
          z++;
        }
        continue;
      }
      if (
        el.localName === 'rect' ||
        el.localName === 'ellipse' ||
        el.localName === 'circle' ||
        el.localName === 'polygon' ||
        el.localName === 'polyline' ||
        el.localName === 'path' ||
        el.localName === 'line'
      ) {
        if (elements.length >= MAX_ELEMENTS_PER_SLIDE) continue;
        const prim = parsePrimitiveShapeElement(el, index, elements.length + 1, ctx, env.graphic);
        if (prim !== undefined) {
          const rawZ = dr(el, 'z-index');
          const parsedZ = rawZ !== undefined && /^-?\d+$/.test(rawZ.trim()) ? Number.parseInt(rawZ.trim(), 10) : undefined;
          elements.push({ ...prim, zIndex: parsedZ !== undefined && Number.isSafeInteger(parsedZ) ? parsedZ : z });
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

      const rawZ = dr(el, 'z-index');
      const parsedZ = rawZ !== undefined && /^-?\d+$/.test(rawZ.trim()) ? Number.parseInt(rawZ.trim(), 10) : undefined;
      const zIndex = parsedZ !== undefined && Number.isSafeInteger(parsedZ) ? parsedZ : z;
      const xf = parseDrawTransform(dr(el, 'transform'));
      const cls = pres(el, 'class');
      // ODF 1.3 `presentation:class` header / footer / date-time / page-number on a master page are
      // field placeholders: keep the frame geometry and substitute the slide's `presentation:use-*-name`
      // values (or the current date / page number). Literal placeholder text such as `<number>` is not drawn.
      let masterFieldText: string | undefined;
      if (visitingMaster && cls !== undefined && MASTER_LAYOUT_ONLY_CLASSES.has(cls)) continue;
      if (visitingMaster && cls !== undefined && MASTER_FIELD_PLACEHOLDER_CLASSES.has(cls)) {
        masterFieldText = placeholderTextFor(cls);
        if (masterFieldText === undefined || masterFieldText === '') continue;
        placedMasterFields.add(cls);
      }
      const userTransformed = pres(el, 'user-transformed') === 'true';
      const ph = !userTransformed && cls !== undefined ? presLayout?.get(cls) : undefined;

      const xPt = (parseOdfLengthPt(sv(el, 'x')) ?? resolveCoordPt(ph?.x, env.slideWidthPt) ?? 0) + xf.tx;
      const yPt = (parseOdfLengthPt(sv(el, 'y')) ?? resolveCoordPt(ph?.y, env.slideHeightPt) ?? 0) + xf.ty;
      const widthPt = Math.max(0, (parseOdfLengthPt(sv(el, 'width')) ?? resolveCoordPt(ph?.width, env.slideWidthPt) ?? 0) * xf.sx);
      const heightPt = Math.max(0, (parseOdfLengthPt(sv(el, 'height')) ?? resolveCoordPt(ph?.height, env.slideHeightPt) ?? 0) * xf.sy);

      const styleName = dr(el, 'style-name');
      const presStyleName = pres(el, 'style-name');
      const gProps = graphicLayerForShape(styleName, presStyleName, ctx);
      const shadowCss = gProps?.shadowCss;

      if (el.localName === 'custom-shape') {
        const geom = childElements(el, ODF_NS.draw, 'enhanced-geometry')[0];
        const blocks = parseTextBlocks(el, ctx);
        let areaInsets: OdfTextInsets | undefined = undefined;
        if (geom !== undefined) {
          const rawPath = dr(geom, 'enhanced-path');
          const geomType = dr(geom, 'type');
          const preset = presetShapePath(geomType);
          const rawViewBox = sv(geom, 'viewBox');
          const modifiers = parseOdfModifiers(dr(geom, 'modifiers'));
          const equationDefs = childElements(geom, ODF_NS.draw, 'equation')
            .map((eq) => ({ name: dr(eq, 'name') ?? '', formula: dr(eq, 'formula') ?? '0' }))
            .filter((eq) => eq.name !== '');
          const viewBox: OdfViewBox = resolveOdfViewBox(rawViewBox);
          // ODF 1.3 §19.171 (draw:formula): `logwidth`/`logheight` are the width and height of the
          // path coordinate space, not `log10` of it. Google Slides exports `svg:viewBox="0 0 0 0"`,
          // which resolves to the 21600 default space; `?f = logwidth` must then be 21600, not
          // log10(21600) ≈ 4.33, or the full-bleed `ooxml-rect` path collapses to a sliver.
          const solved = evalOdfEquations(equationDefs, modifiers, viewBox, {
            hasstroke: gProps?.stroke === 'none' ? 0 : 1,
            hasfill: gProps?.fill === 'none' ? 0 : 1,
            logwidth: viewBox.width,
            logheight: viewBox.height,
          });
          const converted =
            rawPath !== undefined && rawPath.trim() !== ''
              ? expandOdfEnhancedPath(rawPath, { modifiers, equations: solved })
              : '';
          areaInsets = odfTextAreaInsetsPt(dr(geom, 'text-areas'), viewBox, widthPt, heightPt, modifiers, solved);
          // ODF maps `svg:viewBox` onto the frame rectangle (non-uniform scale). A square
          // 21600×21600 ellipse viewBox would otherwise letterbox into a circle in CSS/SVG.
          const mappedEllipse = ellipsePathForFrame(geomType, converted, widthPt, heightPt);
          const svgPath = mappedEllipse?.svgPath ?? (enhancedPathIsSvgSafe(converted) ? converted : preset.svgPath);
          const svgViewBox =
            mappedEllipse?.svgViewBox ??
            (isExplicitOdfViewBox(rawViewBox) ? rawViewBox!.trim().replace(/\s+/g, ' ') : `${viewBox.minX} ${viewBox.minY} ${viewBox.width} ${viewBox.height}`);
          const shape = buildShapeContent(svgPath, svgViewBox, styleName, presStyleName, ctx, env.graphic, widthPt, heightPt);
          elements.push({
            id: `slide${index + 1}-el${elements.length + 1}`,
            xPt,
            yPt,
            widthPt,
            heightPt,
            ...(xf.rotationDeg !== undefined ? { rotationDeg: xf.rotationDeg } : {}),
            zIndex,
            ...(shape.shadowCss !== undefined ? { shadowCss: shape.shadowCss } : {}),
            content: shape.content,
          });
          z++;
        }
        if (blocks.length > 0) {
          const layout = textLayoutFromGraphic(gProps);
          const insetsPt = mergeTextInsets(layout.insetsPt, areaInsets);
          elements.push({
            id: `slide${index + 1}-el${elements.length + 1}`,
            xPt,
            yPt,
            widthPt,
            heightPt,
            ...(xf.rotationDeg !== undefined ? { rotationDeg: xf.rotationDeg } : {}),
            zIndex: geom !== undefined ? zIndex : z++,
            ...(geom === undefined && shadowCss !== undefined ? { shadowCss } : {}),
            content: {
              type: 'text',
              blocks,
              ...(layout.verticalAlign !== undefined ? { verticalAlign: layout.verticalAlign } : {}),
              ...(insetsPt !== undefined ? { insetsPt } : {}),
            },
          });
          if (geom === undefined) z++;
          if (titleText === undefined && cls === 'title') {
            const t = plainText(blocks);
            if (t !== '') titleText = t;
          }
        }
        continue;
      }

      let content = parseFrameContent(el, ctx, presStyleName, masterName, cls === 'outline');
      if (masterFieldText !== undefined) {
        const baseBlocks = content?.type === 'text' ? content.blocks : [];
        const blocks = applyPlaceholderText(baseBlocks, masterFieldText, fieldRunStyle(el, ctx, presStyleName));
        content = { type: 'text', blocks, ...textLayoutFromGraphic(gProps) };
      }
      if (content === undefined) continue;
      z++;
      const drawId = dr(el, 'id');
      const slideJumpIndex = slideJumpFromEventListeners(el, index, env);
      elements.push({
        id: drawId !== undefined && drawId !== '' ? drawId : `slide${index + 1}-el${elements.length + 1}`,
        xPt,
        yPt,
        widthPt,
        heightPt,
        ...(xf.rotationDeg !== undefined ? { rotationDeg: xf.rotationDeg } : {}),
        zIndex,
        ...(shadowCss !== undefined ? { shadowCss } : {}),
        ...(slideJumpIndex !== undefined ? { slideJumpIndex } : {}),
        content,
      });
      if (titleText === undefined && cls === 'title' && content.type === 'text') {
        const t = plainText(content.blocks);
        if (t !== '') titleText = t;
      }
    }
  };

  const styleName = dr(page, 'style-name');
  const masterInfo = masterName === undefined ? undefined : masters.get(masterName);
  const masterStyle = masterInfo?.styleName;
  const pageStyle = styleName === undefined ? undefined : pageProps.get(styleName);
  const masterPageStyle = masterStyle === undefined ? undefined : pageProps.get(masterStyle);
  const bgObjectsVisible = pageStyle?.backgroundObjectsVisible ?? masterPageStyle?.backgroundObjectsVisible ?? true;
  if (bgObjectsVisible && masterInfo !== undefined) {
    // Master-page automatic styles (`MP1`, `Mpr4`, ...) live in styles.xml `office:automatic-styles`
    // (ODF 1.3 §3.15.2), so the master's frames resolve in the styles scope, not the content scope.
    const prevScope = ctx.scope;
    const prevPart = ctx.part;
    ctx.scope = 'styles';
    ctx.part = 'styles.xml';
    visitingMaster = true;
    visitChildren(masterInfo.element, 0);
    visitingMaster = false;
    ctx.scope = prevScope;
    ctx.part = prevPart;
  }
  visitChildren(page, 0);

  const drawName = dr(page, 'name');
  const title = titleText ?? (drawName !== undefined && drawName.trim() !== '' ? drawName.trim() : undefined);

  const bgVisible = pageStyle?.backgroundVisible ?? masterPageStyle?.backgroundVisible ?? true;
  const backgroundColor = pageStyle?.backgroundColor ?? (bgVisible ? masterPageStyle?.backgroundColor : undefined);
  const backgroundGradient = pageStyle?.backgroundGradient ?? (bgVisible ? masterPageStyle?.backgroundGradient : undefined);
  const bitmapStyle = pageStyle?.backgroundFillImageName !== undefined ? pageStyle : bgVisible ? masterPageStyle : undefined;
  const bitmapLoaded =
    bitmapStyle?.backgroundFillImageName !== undefined ? resolveFillImageAsset(ctx, bitmapStyle.backgroundFillImageName) : undefined;
  const backgroundImageAssetId = bitmapLoaded?.assetId;
  const backgroundImageRepeat = bitmapLoaded !== undefined ? (bitmapStyle?.backgroundImageRepeat ?? 'repeat') : undefined;
  const backgroundImageSizePt =
    bitmapLoaded !== undefined && backgroundImageRepeat !== 'stretch'
      ? resolveBitmapTileSizePt(
          ctx,
          bitmapLoaded.assetId,
          env.slideWidthPt,
          env.slideHeightPt,
          bitmapStyle?.backgroundImageWidthPt,
          bitmapStyle?.backgroundImageHeightPt,
          bitmapStyle?.backgroundImageWidthRatio,
          bitmapStyle?.backgroundImageHeightRatio,
        )
      : undefined;
  const backgroundImagePosition =
    bitmapLoaded !== undefined
      ? tiledBackgroundPosition(
          bitmapStyle?.backgroundImageRefPoint,
          bitmapStyle?.backgroundImageRefPointXRatio,
          bitmapStyle?.backgroundImageRefPointYRatio,
          backgroundImageSizePt,
          env.slideWidthPt,
          env.slideHeightPt,
        )
      : undefined;
  const hidden = pageStyle?.hidden ?? masterPageStyle?.hidden;

  const pushHfText = (idSuffix: string, text: string, yPt: number): void => {
    elements.push({
      id: `slide${index + 1}-${idSuffix}`,
      xPt: 36,
      yPt,
      widthPt: env.slideWidthPt - 72,
      heightPt: 24,
      zIndex: z++,
      content: {
        type: 'text',
        blocks: [paragraphOf({ kind: 'text', text, style: { fontSizePt: 10 } })],
      },
    });
  };

  // Fallback geometry only when the master page has no matching field placeholder frame.
  if (!placedMasterFields.has('header') && headerValue !== undefined) {
    pushHfText('header', headerValue, 12);
  }
  if (!placedMasterFields.has('footer') && footerValue !== undefined) {
    pushHfText('footer', footerValue, env.slideHeightPt - 36);
  }
  if (!placedMasterFields.has('date-time') && dateTimeValue !== undefined) {
    pushHfText('datetime', dateTimeValue, env.slideHeightPt - 36);
  }
  if (!placedMasterFields.has('page-number') && pageNumberValue !== undefined) {
    pushHfText('pagenumber', pageNumberValue, env.slideHeightPt - 36);
  }

  // Sort stably by ascending zIndex (breaking ties by document order).
  // Keep document order; CSS stacking honors each element's explicit `zIndex`.

  const comments = parseAnnotations(page, index);
  const transition = pageStyle?.transition;
  const animationSteps = parseOdpAnimationSteps(page);

  return {
    index,
    ...(drawName !== undefined && drawName !== '' ? { name: drawName } : {}),
    ...(hidden === true ? { hidden: true } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    ...(backgroundGradient !== undefined ? { backgroundGradient } : {}),
    ...(backgroundImageAssetId !== undefined ? { backgroundImageAssetId } : {}),
    ...(backgroundImageRepeat !== undefined ? { backgroundImageRepeat } : {}),
    ...(backgroundImageSizePt !== undefined ? { backgroundImageSizePt } : {}),
    ...(backgroundImagePosition !== undefined ? { backgroundImagePosition } : {}),
    elements,
    ...(speakerNotes !== undefined ? { speakerNotes } : {}),
    ...(comments.length > 0 ? { comments } : {}),
    ...(transition !== undefined ? { transition } : {}),
    ...(animationSteps !== undefined ? { animationSteps } : {}),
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
  const color = suppressed
    ? undefined
    : applyStrokeOpacity(sanitizeCssColor(gs?.color) ?? '#000000', gs?.strokeOpacity);
  const widthPt = visibleStrokePt(parseOdfLengthPt(gs?.width) ?? DEFAULT_STROKE_PT);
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

interface OdfDateStylePart {
  readonly kind: 'day' | 'month' | 'year' | 'text';
  readonly long?: boolean;
  readonly text?: string;
}

interface OdfDateStyle {
  readonly parts: readonly OdfDateStylePart[];
}

function collectOdfDateStyles(root: XmlElement, out: Map<string, OdfDateStyle>): void {
  const visit = (el: XmlElement): void => {
    if (el.ns === NUMBER_NS && el.localName === 'date-style') {
      const name = st(el, 'name') ?? getAttrLocal(el, 'name');
      if (name !== undefined && name !== '') {
        const parts: OdfDateStylePart[] = [];
        for (const child of el.children) {
          if (child.type !== 'element') continue;
          if (child.localName === 'text') {
            parts.push({ kind: 'text', text: textContent(child) });
          } else if (child.localName === 'day' || child.localName === 'month' || child.localName === 'year') {
            const long = getAttr(child, NUMBER_NS, 'style') === 'long' || getAttrLocal(child, 'style') === 'long';
            parts.push({ kind: child.localName, ...(long ? { long: true } : {}) });
          }
        }
        if (parts.length > 0) out.set(name, { parts });
      }
      return;
    }
    for (const child of el.children) {
      if (child.type === 'element') visit(child);
    }
  };
  visit(root);
}

/** Formats a date with `number:date-style` (ODF 1.3 §16.27 / §19.366 `number:style="long"` → padded). */
function formatOdfDateStyle(style: OdfDateStyle | undefined, date: Date): string {
  const pad2 = (n: number): string => String(n).padStart(2, '0');
  if (style === undefined || style.parts.length === 0) {
    return `${pad2(date.getDate())}.${pad2(date.getMonth() + 1)}.${date.getFullYear()}`;
  }
  let out = '';
  for (const part of style.parts) {
    if (part.kind === 'text') out += part.text ?? '';
    else if (part.kind === 'day') out += part.long === true ? pad2(date.getDate()) : String(date.getDate());
    else if (part.kind === 'month') out += part.long === true ? pad2(date.getMonth() + 1) : String(date.getMonth() + 1);
    else out += part.long === true ? String(date.getFullYear()) : String(date.getFullYear() % 100).padStart(2, '0');
  }
  return out;
}

/** Replaces a master field-placeholder's inlines with the slide's resolved header/footer/date/page-number text. */
function applyPlaceholderText(blocks: readonly BlockNode[], text: string, inherited: RunStyle): BlockNode[] {
  const firstPara = blocks.find((b): b is ParagraphBlock => b.kind === 'paragraph');
  const sample = firstPara?.children.find((c) => c.kind === 'text' || c.kind === 'field');
  const ownStyle = sample?.kind === 'text' ? sample.style : sample?.kind === 'field' ? sample.style : undefined;
  const runStyle: RunStyle = { ...inherited, ...ownStyle };
  const paraStyle = firstPara?.style ?? {};
  return [{ kind: 'paragraph', style: paraStyle, pagination: {}, children: [{ kind: 'text', text, style: runStyle }] }];
}

/**
 * Run formatting of a master-page header / footer / date-time field (`presentation:footer` etc.). The field
 * has no text node of its own, so it is formatted by the style chain that would format its text: the
 * `default-style` of the graphic family (ODF 1.3 §16.2), the frame's presentation style, the frame's
 * `draw:text-style-name`, the paragraph style, then the enclosing `text:span` style.
 */
function fieldRunStyle(frame: XmlElement, ctx: OdtCtx, presStyleName: string | undefined): RunStyle {
  const textOf = (family: string, name: string | undefined): RunStyle =>
    name === undefined ? {} : { ...ctx.styles.resolve(family, name, ctx.scope).text.set };
  const textBox = childElements(frame, ODF_NS.draw, 'text-box')[0];
  const para = textBox === undefined ? undefined : childElements(textBox, ODF_NS.text, 'p')[0];
  const span = para === undefined ? undefined : childElements(para, ODF_NS.text, 'span')[0];
  return {
    ...ctx.styles.resolve('graphic', undefined, ctx.scope).text.set,
    ...textOf('presentation', presStyleName),
    ...textOf('paragraph', dr(frame, 'text-style-name')),
    ...textOf('paragraph', getAttr(para, ODF_NS.text, 'style-name')),
    ...textOf('text', getAttr(span, ODF_NS.text, 'style-name')),
  };
}

/** Converts one `draw:frame` / `draw:custom-shape` into a slide element's content. */
function parseFrameContent(
  frame: XmlElement,
  ctx: OdtCtx,
  presStyleName?: string,
  masterName?: string,
  isOutline?: boolean,
): SlideElement['content'] | undefined {
  const tableEl = childElements(frame, ODF_NS.table, 'table')[0];
  if (tableEl !== undefined) {
    const out: BlockNode[] = [];
    parseTable(tableEl, ctx, out);
    const table = out.find((b): b is TableBlock => b.kind === 'table');
    return table === undefined ? undefined : { type: 'table', table };
  }

  const textBox = childElements(frame, ODF_NS.draw, 'text-box')[0];
  if (textBox !== undefined) {
    const rawBlocks = parseTextBlocks(textBox, ctx);
    const blocks = applyPresentationDefaults(rawBlocks, ctx, presStyleName, masterName, isOutline, listStyleNamesInOrder(textBox));
    if (blocks.length === 0) return undefined;
    const g = graphicLayerForShape(dr(frame, 'style-name'), presStyleName, ctx);
    return { type: 'text', blocks, ...textLayoutFromGraphic(g) };
  }

  if (frame.localName === 'custom-shape') {
    const rawBlocks = parseTextBlocks(frame, ctx);
    const blocks = applyPresentationDefaults(rawBlocks, ctx, presStyleName, masterName, isOutline);
    if (blocks.length === 0) return undefined;
    const g = graphicLayerForShape(dr(frame, 'style-name'), presStyleName, ctx);
    return { type: 'text', blocks, ...textLayoutFromGraphic(g) };
  }

  // Embedded formula object (MathML), chart (`chart:chart`), or picture; rich objects take precedence over bitmap fallback.
  const node = parseFrame(frame, ctx);
  if (node === undefined) return undefined;
  if (node.kind === 'image') return { type: 'image', image: node };
  if (node.kind === 'chart') return { type: 'chart', chart: node };
  return { type: 'text', blocks: [paragraphOf(node)] };
}

function applyPresentationDefaults(
  blocks: BlockNode[],
  ctx: OdtCtx,
  presStyleName: string | undefined,
  masterName: string | undefined,
  isOutline: boolean | undefined,
  listStyleNames: readonly (string | undefined)[] = [],
): BlockNode[] {
  if (presStyleName === undefined && !isOutline) return blocks;
  const legacyLevels = LEGACY_LIST_LEVELS.get(ctx);
  let listParagraphIndex = 0;
  const resolvePres = (name: string | undefined) =>
    name !== undefined ? ctx.styles.resolve('presentation', name, 'styles') : undefined;
  // A frame's `presentation:style-name` is an automatic style in content.xml (its parent chain reaches the
  // named master style in styles.xml); frames on a master page use styles.xml automatic styles instead.
  // Resolve in the scope of the frame being parsed: `resolve` never yields undefined, so a styles-scope
  // lookup of a content automatic style would shadow it with the family defaults.
  const baseProps =
    presStyleName !== undefined ? ctx.styles.resolve('presentation', presStyleName, ctx.scope) : undefined;

  return blocks.map((b) => {
    if (b.kind !== 'paragraph') return b;
    let props = baseProps;
    if (isOutline && b.list !== undefined) {
      const lvl = Math.min(9, Math.max(1, b.list.level + 1));
      const outlineName = masterName !== undefined ? `${masterName}-outline${lvl}` : `outline${lvl}`;
      const lvlProps = resolvePres(outlineName) ?? resolvePres(`outline${lvl}`);
      if (lvlProps !== undefined) props = lvlProps;
    }
    if (props === undefined) return b;
    const baseRun = props.text.set;
    const basePara = props.para.set;
    let style = { ...basePara, ...b.style };
    const children = b.children.map((chNode) =>
      chNode.kind === 'text' ? { ...chNode, style: { ...baseRun, ...chNode.style } } : chNode,
    );
    let list = b.list;
    if (list !== undefined) {
      const named = listStyleNames[listParagraphIndex++];
      const levelDef =
        legacyLevels?.get(named ?? '')?.get(list.level) ??
        (masterName !== undefined ? legacyLevels?.get(`${masterName}-outline1`)?.get(list.level) : undefined);
      if (levelDef !== undefined) {
        style = {
          ...style,
          indentLeftPt: (style.indentLeftPt ?? 0) + levelDef.spaceBeforePt + levelDef.minLabelWidthPt,
          firstLineIndentPt: (style.firstLineIndentPt ?? 0) - levelDef.minLabelWidthPt,
        };
        const runSize = children.find((c) => c.kind === 'text')?.style.fontSizePt ?? baseRun.fontSizePt;
        if (levelDef.markerScale !== undefined && runSize !== undefined) {
          list = { ...list, markerStyle: { ...list.markerStyle, fontSizePt: Number((runSize * levelDef.markerScale).toFixed(2)) } };
        }
      }
    }
    return { ...b, style, children, ...(list !== undefined ? { list } : {}) };
  });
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
