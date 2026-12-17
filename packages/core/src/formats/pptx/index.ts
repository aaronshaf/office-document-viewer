import { formatOleEmbedLabel, inspectOleEmbedPackage } from '../../archive/cfb.js';
import {
  firstRelOfType,
  parseContentTypes,
  readRelationships,
  type RelationshipSet,
} from '../../archive/opc.js';
import { getPartBytes, getPartText, hasPart, readArchive, type Archive } from '../../archive/zip.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import { DocumentParseError } from '../../errors.js';
import { collectIRViolations, IRValidationError } from '../../ir/validate.js';
import type {
  AssetEntry,
  BlockNode,
  DocumentMetadata,
  FontDescriptor,
  FontGenericFamily,
  PresentationCustomShow,
  PresentationIR,
  PresentationShowSettings,
  SlideComment,
  SlideElement,
  SlideHeaderFooterFlags,
  SlideNode,
  SlideTransition,
} from '../../ir/types.js';
import { ScriptDetector } from '../../text/scripts.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, firstChild, getAttr, getAttrLocal, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import { parseChartPartDetailed } from '../docx/chart.js';
import { detectImageMime, parseSrcRectCrop } from '../docx/drawing.js';
import type { ParseOptions } from '../docx/index.js';
import { parsePptxTiming } from '../ooxml/animations.js';
import { preprocessMce } from '../ooxml/mce.js';
import { deobfuscateOdttf } from '../ooxml/fonts.js';
import { isHeaderFooterEnabled, isSlideHidden } from '../ooxml/formControls.js';
import {
  connectorEndpointsValid,
  hasArrowMarker,
  normalizeArrowMarker,
  ooxmlCapToSvg,
  ooxmlConnectorToRoute,
  prstDashToArray,
  resolveLineWidthEmu,
} from '../ooxml/connectorsLines.js';
import {
  DEFAULT_KIOSK_RESTART_MS,
  filterCustomShowSlides,
  lookupSlideCommentAuthor,
  resolveShowLoop,
  resolveShowMode,
  resolveSlideRange,
  type ShowMode,
} from '../ooxml/presentationShows.js';
import { parseTheme, type Theme } from '../ooxml/theme.js';
import { emuToPt, parseIntAttr, parseOnOffToken } from '../ooxml/units.js';
import {
  adjustValue,
  blipAlphaModFixOpacity,
  inkAlternateContentFallbackPics,
  parseColorChild,
  parseLineStroke,
  parseLineStyle,
  resolveEffectiveLine,
  parseShapeAppearance,
  parseSmartArtGraphicFrame,
  PML_NS,
  pptxModel3DRasterRef,
  pptxPictureBlipCandidates,
  presetGeomToPath,
  resolveFillRef,
  applyGroupToXfrm,
  composeGroupTransforms,
  readGroupTransformEmu,
  readPartialXfrm,
  resolveXfrm,
  type ColorMap,
  type GroupTransformEmu,
} from './shapes.js';
import {
  InheritanceCache,
  parseBackgroundInfo,
  readColorMapOverride,
  readPlaceholderRef,
  resolvePlaceholderParents,
  type LayoutInfo,
  type MasterInfo,
  type PlaceholderParents,
} from './masters.js';
import {
  blocksPlainText,
  parseLevelStyles,
  parseTextBody,
  textBodyHasContent,
  textBoxLayout,
  type LevelStyles,
  type TextParseContext,
} from './text.js';
import { parseDrawingTable } from './table.js';
import { parsePmlModernComments, type PmlModernComment } from './modern.js';

export type { ParseOptions };

const PRESENTATION_FALLBACK = 'ppt/presentation.xml';
const DEFAULT_SLIDE_WIDTH_PT = 960;
const DEFAULT_SLIDE_HEIGHT_PT = 540;

export interface PptxContext {
  readonly archive: Archive;
  theme: Theme | undefined;
  readonly diagnostics: DiagnosticCollector;
  readonly assets: Record<string, AssetEntry>;
  partPath: string;
  rels: RelationshipSet;
  readonly fontNames: Set<string>;
  elementCounter: number;
  /** Effective logical → theme slot color map for this part. */
  readonly colorMap?: ColorMap | undefined;
  /** `p:defaultTextStyle` of the presentation. */
  readonly defaults?: LevelStyles | undefined;
  readonly layout?: LayoutInfo | undefined;
  readonly master?: MasterInfo | undefined;
  /** Parsing master/layout chrome: placeholders are skipped. */
  readonly decorative?: boolean;
  /** Prefix keeping master/layout element ids distinct from slide ids. */
  readonly idPrefix?: string;
  /** Slide part path → 1-based slide number (internal slide-jump hyperlinks). */
  readonly slidePartToNumber?: ReadonlyMap<string, number> | undefined;
  /** 0-based index of the slide part being parsed. */
  readonly slideIndex?: number | undefined;
  /** Total slides in the deck (bounds slide-jump targets). */
  readonly slideCount?: number | undefined;
  /** Numeric `cNvPr/@id` of every non-connector shape in the part (connector endpoint validation). */
  readonly shapeIds?: readonly number[] | undefined;
}

/** Collects numeric `cNvPr/@id` of every non-connector shape under `spTree`, recursing into groups. */
function collectShapeIds(spTree: XmlElement | undefined, out: number[] = []): number[] {
  if (spTree === undefined) return out;
  for (const child of spTree.children) {
    if (child.type !== 'element' || child.ns !== PML_NS) continue;
    if (child.localName === 'cxnSp') continue;
    if (child.localName === 'sp' || child.localName === 'pic' || child.localName === 'graphicFrame' || child.localName === 'grpSp') {
      const cNvPr = findDescendant(child, PML_NS, 'cNvPr');
      const id = Number(getAttr(cNvPr, null, 'id'));
      if (Number.isFinite(id)) out.push(id);
      if (child.localName === 'grpSp') collectShapeIds(childElements(child, PML_NS, 'spTree')[0] ?? child, out);
    }
  }
  return out;
}

function textCtxOf(ctx: PptxContext): TextParseContext {
  return {
    theme: ctx.theme,
    rels: ctx.rels,
    partPath: ctx.partPath,
    diagnostics: ctx.diagnostics,
    fonts: ctx.fontNames,
    colorMap: ctx.colorMap,
    defaults: ctx.defaults,
    slidePartToNumber: ctx.slidePartToNumber,
  };
}

function partOf(archive: Archive, rels: RelationshipSet, typeSuffix: string, fallback: string): string | undefined {
  const rel = firstRelOfType(rels, typeSuffix);
  if (rel?.partPath !== undefined && hasPart(archive, rel.partPath)) return rel.partPath;
  return hasPart(archive, fallback) ? fallback : undefined;
}

function loadImageAsset(ctx: PptxContext, relId: string): string | undefined {
  const rel = ctx.rels.byId.get(relId);
  if (rel === undefined || rel.targetMode === 'External' || rel.partPath === undefined) return undefined;
  const path = rel.partPath;
  const id = `img:${path}`;
  if (ctx.assets[id] !== undefined) return id;
  if (!hasPart(ctx.archive, path)) return undefined;
  const bytes = getPartBytes(ctx.archive, path);
  const fileName = path.slice(path.lastIndexOf('/') + 1);
  ctx.assets[id] = { id, mimeType: detectImageMime(bytes, fileName), bytes, fileName };
  return id;
}

function isShapeHidden(sp: XmlElement): boolean {
  const cNvPr = findDescendant(sp, PML_NS, 'cNvPr');
  const hidden = getAttr(cNvPr, null, 'hidden');
  return hidden === '1' || hidden === 'true';
}

function parseShapeSlideJump(sp: XmlElement, ctx: PptxContext): number | undefined {
  const cNvPr = findDescendant(sp, PML_NS, 'cNvPr');
  const hlink = cNvPr === undefined ? undefined : childElements(cNvPr, NS.a, 'hlinkClick')[0];
  if (hlink === undefined) return undefined;
  const action = (getAttr(hlink, null, 'action') ?? '').toLowerCase();
  const slideIndex = ctx.slideIndex ?? 0;
  const slideCount = ctx.slideCount ?? 0;

  if (action.includes('hlinkshowjump')) {
    const jump = /jump=([^&]+)/i.exec(action)?.[1]?.toLowerCase();
    if (jump === 'nextslide' && slideIndex + 1 < slideCount) return slideIndex + 1;
    if (jump === 'previousslide' && slideIndex > 0) return slideIndex - 1;
    if (jump === 'firstslide' && slideCount > 0) return 0;
    if (jump === 'lastslide' && slideCount > 0) return slideCount - 1;
    return undefined;
  }

  const rid = getAttr(hlink, NS.r, 'id');
  if (rid === undefined) return undefined;
  const rel = ctx.rels.byId.get(rid);
  const part = rel?.partPath;
  if (part === undefined) return undefined;
  const num = ctx.slidePartToNumber?.get(part);
  if (num === undefined) return undefined;
  return num - 1;
}

function shapeId(sp: XmlElement, ctx: PptxContext): string {
  const cNvPr = findDescendant(sp, PML_NS, 'cNvPr');
  const id = getAttr(cNvPr, null, 'id');
  const prefix = ctx.idPrefix ?? '';
  return id !== undefined ? `${prefix}shape-${id}` : `${prefix}el-${ctx.partPath}-${(ctx.elementCounter += 1)}`;
}

function hasExplicitNoFill(spPr: XmlElement | undefined): boolean {
  return spPr !== undefined && childElements(spPr, NS.a, 'noFill')[0] !== undefined;
}

function hasExplicitNoLine(spPr: XmlElement | undefined): boolean {
  const ln = spPr === undefined ? undefined : childElements(spPr, NS.a, 'ln')[0];
  return ln !== undefined && childElements(ln, NS.a, 'noFill')[0] !== undefined;
}

function parseShape(
  sp: XmlElement,
  ctx: PptxContext,
  zIndex: number,
  group: GroupTransformEmu | undefined,
  titleOut: { value?: string },
): SlideElement[] {
  const phRef = readPlaceholderRef(sp);
  if (phRef !== undefined && ctx.decorative === true) return [];
  const parents: PlaceholderParents | undefined =
    phRef === undefined ? undefined : resolvePlaceholderParents(phRef, ctx.layout, ctx.master);
  const spPr = childElements(sp, PML_NS, 'spPr')[0];
  const rawXfrm = resolveXfrm(readPartialXfrm(spPr), parents?.layout?.xfrm, parents?.master?.xfrm);
  const xfrm = applyGroupToXfrm(rawXfrm, group);
  const txBody = childElements(sp, PML_NS, 'txBody')[0];
  const textCtx = textCtxOf(ctx);
  const id = shapeId(sp, ctx);
  const elements: SlideElement[] = [];
  const slideJumpIndex = parseShapeSlideJump(sp, ctx);
  const phType = phRef?.type;

  const appearance = parseShapeAppearance(spPr, ctx.theme, ctx.colorMap);
  const shapeShadowCss = appearance.shadowCss;
  const styleEl = childElements(sp, PML_NS, 'style')[0];
  const refFill = hasExplicitNoFill(spPr) ? undefined : resolveFillRef(styleEl, ctx.theme, ctx.colorMap);
  const fill =
    appearance.fill ??
    (hasExplicitNoFill(spPr) ? undefined : (refFill?.fill ?? parents?.layout?.appearance.fill ?? parents?.master?.appearance.fill));
  const refLine = styleEl === undefined ? undefined : resolveEffectiveLine(spPr, styleEl, ctx.theme, ctx.colorMap);
  const stroke =
    refLine?.stroke ??
    appearance.stroke ??
    (hasExplicitNoLine(spPr) ? undefined : (parents?.layout?.appearance.stroke ?? parents?.master?.appearance.stroke));
  const fillGradient =
    appearance.fillGradient ??
    (appearance.fill === undefined && !hasExplicitNoFill(spPr)
      ? (refFill?.fillGradient ?? parents?.layout?.appearance.fillGradient ?? parents?.master?.appearance.fillGradient)
      : undefined);
  const strokeWidthPt = refLine?.strokeWidthPt ?? appearance.strokeWidthPt ?? parents?.layout?.appearance.strokeWidthPt ?? parents?.master?.appearance.strokeWidthPt;
  const strokeDash = refLine?.strokeDash ?? appearance.strokeDash ?? parents?.layout?.appearance.strokeDash ?? parents?.master?.appearance.strokeDash;
  const strokeDashArray = refLine?.strokeDashArray ?? appearance.strokeDashArray ?? parents?.layout?.appearance.strokeDashArray ?? parents?.master?.appearance.strokeDashArray;
  const prstGeom = spPr === undefined ? undefined : findDescendant(spPr, NS.a, 'prstGeom');
  const prst = getAttr(prstGeom, null, 'prst') ?? (fill !== undefined || stroke !== undefined || fillGradient !== undefined ? (phRef !== undefined ? 'rect' : undefined) : undefined);
  const path =
    appearance.svgPath ??
    (prst !== undefined && xfrm.widthPt > 0 && xfrm.heightPt > 0
      ? presetGeomToPath(prst, xfrm.widthPt, xfrm.heightPt, prstGeom)
      : undefined);

  if (path !== undefined && (fill !== undefined || stroke !== undefined || fillGradient !== undefined || prst !== undefined)) {
    elements.push({
      id: `${id}-shape`,
      ...xfrm,
      zIndex,
      ...(slideJumpIndex !== undefined ? { slideJumpIndex } : {}),
      ...(shapeShadowCss !== undefined ? { shadowCss: shapeShadowCss } : {}),
      content: {
        type: 'shape',
        svgPath: path,
        ...(appearance.svgViewBox !== undefined ? { svgViewBox: appearance.svgViewBox } : {}),
        ...(fill !== undefined ? { fill } : {}),
        ...(appearance.fillOpacity !== undefined
          ? { fillOpacity: appearance.fillOpacity }
          : refFill?.fillOpacity !== undefined
            ? { fillOpacity: refFill.fillOpacity }
            : {}),
        ...(stroke !== undefined ? { stroke } : {}),
        ...(stroke !== undefined && strokeWidthPt !== undefined ? { strokeWidthPt } : {}),
        ...(stroke !== undefined && strokeDash !== undefined ? { strokeDash } : {}),
        ...(stroke !== undefined && strokeDashArray !== undefined ? { strokeDashArray } : {}),
        ...(fillGradient !== undefined ? { fillGradient } : {}),
      },
    });
  }

  if (textBodyHasContent(txBody)) {
    const inheritedLevels =
      parents === undefined
        ? ctx.master?.otherStyle === undefined
          ? []
          : [parseLevelStyles(ctx.master.otherStyle, textCtx)]
        : [parents.masterTextStyle, parents.master?.lstStyle, parents.layout?.lstStyle].map((el) => parseLevelStyles(el, textCtx));
    const blocks = parseTextBody(txBody, textCtx, inheritedLevels);
    if (phType === 'title' || phType === 'ctrTitle') {
      const t = blocksPlainText(blocks);
      if (t !== '') titleOut.value = t;
    }
    elements.push({
      id: `${id}-text`,
      ...xfrm,
      zIndex: zIndex + 1,
      ...(slideJumpIndex !== undefined ? { slideJumpIndex } : {}),
      content: { type: 'text', blocks, ...textBoxLayout(txBody) },
    });
  }

  return elements;
}

/**
 * Straight/elbow/curved connector (`p:cxnSp`) drawn as a stroked path from its `a:xfrm` box.
 * Every connector is kept; one without a stroke (`a:ln/a:noFill` or no line source) simply has no stroke.
 * Endpoint ids (`a:stCxn`/`a:endCxn`) that name no shape on the part are dropped with a diagnostic.
 */
function parseConnector(cxn: XmlElement, ctx: PptxContext, zIndex: number, group: GroupTransformEmu | undefined): SlideElement {
  const spPr = childElements(cxn, PML_NS, 'spPr')[0];
  const partial = readPartialXfrm(spPr);
  const xfrm = applyGroupToXfrm(resolveXfrm(partial), group);
  const lnEl = spPr === undefined ? undefined : childElements(spPr, NS.a, 'ln')[0];
  const styleEl = childElements(cxn, PML_NS, 'style')[0];
  const eff = resolveEffectiveLine(spPr, styleEl, ctx.theme, ctx.colorMap);
  let stroke = eff.stroke;
  if (stroke === undefined && !hasExplicitNoLine(spPr) && parseLineStroke(spPr, ctx.theme, ctx.colorMap) === undefined) {
    const lnRef = styleEl === undefined ? undefined : childElements(styleEl, NS.a, 'lnRef')[0];
    stroke = parseColorChild(lnRef, ctx.theme, ctx.colorMap);
  }
  const widthAttr = getAttr(lnEl, null, 'w');
  const strokeWidthPt =
    widthAttr === undefined && eff.strokeWidthPt !== undefined
      ? eff.strokeWidthPt
      : emuToPt(resolveLineWidthEmu(widthAttr === undefined ? undefined : Number(widthAttr)));
  const capRaw = getAttr(lnEl, null, 'cap');
  const strokeLineCap = capRaw === undefined ? undefined : ooxmlCapToSvg(capRaw) ?? undefined;
  const dashVal = getAttr(lnEl === undefined ? undefined : childElements(lnEl, NS.a, 'prstDash')[0], null, 'val');
  const lineStyle = { ...parseLineStyle(spPr), ...(eff.strokeDash !== undefined ? { strokeDash: eff.strokeDash } : {}) };
  const strokeDashArray =
    eff.strokeDashArray !== undefined && (dashVal === undefined || dashVal === 'solid' || lnEl === undefined || childElements(lnEl, NS.a, 'custDash')[0] !== undefined)
      ? eff.strokeDashArray
      : dashVal === undefined || dashVal === 'solid'
        ? undefined
        : prstDashToArray(dashVal, strokeWidthPt);
  const headType = getAttr(lnEl === undefined ? undefined : childElements(lnEl, NS.a, 'headEnd')[0], null, 'type');
  const tailType = getAttr(lnEl === undefined ? undefined : childElements(lnEl, NS.a, 'tailEnd')[0], null, 'type');
  const prstGeom = spPr === undefined ? undefined : findDescendant(spPr, NS.a, 'prstGeom');
  const prst = getAttr(prstGeom, null, 'prst') ?? 'line';
  const connectorRoute = ooxmlConnectorToRoute(prst) ?? 'straight';

  // Bound endpoints: keep only ids that name a shape on this part.
  const cNvCxnSpPr = findDescendant(cxn, PML_NS, 'cNvCxnSpPr');
  const shapeIds = ctx.shapeIds ?? [];
  const endpoint = (tag: 'stCxn' | 'endCxn'): string | undefined => {
    const raw = getAttr(cNvCxnSpPr === undefined ? undefined : childElements(cNvCxnSpPr, NS.a, tag)[0], null, 'id');
    if (raw === undefined) return undefined;
    const num = Number(raw);
    if (connectorEndpointsValid(shapeIds, num, null)) return raw;
    ctx.diagnostics.warn(
      'DANGLING_CONNECTOR_ENDPOINT',
      ctx.partPath,
      `Connector ${getAttr(findDescendant(cxn, PML_NS, 'cNvPr'), null, 'id') ?? '?'} references missing shape ${raw} via a:${tag}`,
      'p:cxnSp',
    );
    return undefined;
  };
  const startShapeId = endpoint('stCxn');
  const endShapeId = endpoint('endCxn');

  const w0 = xfrm.widthPt;
  const h0 = xfrm.heightPt;
  // Degenerate (horizontal/vertical) lines get a 1pt box so the SVG viewBox is valid; the path stays centered.
  const boxW = Math.max(w0, 1);
  const boxH = Math.max(h0, 1);
  const dx = (boxW - w0) / 2;
  const dy = (boxH - h0) / 2;
  const fx = (x: number): number => dx + (partial.flipH === true ? w0 - x : x);
  const fy = (y: number): number => dy + (partial.flipV === true ? h0 - y : y);
  const P = (x: number, y: number): string => `${fx(x)} ${fy(y)}`;
  let svgPath: string;
  if (prst === 'bentConnector2') {
    svgPath = `M ${P(0, 0)} L ${P(w0, 0)} L ${P(w0, h0)}`;
  } else if (prst === 'bentConnector3') {
    const mid = w0 * adjustValue(prstGeom, 'adj1', 0.5);
    svgPath = `M ${P(0, 0)} L ${P(mid, 0)} L ${P(mid, h0)} L ${P(w0, h0)}`;
  } else if (prst === 'curvedConnector3') {
    svgPath = `M ${P(0, 0)} C ${P(w0 / 2, 0)} ${P(w0 / 2, h0)} ${P(w0, h0)}`;
  } else {
    svgPath = `M ${P(0, 0)} L ${P(w0, h0)}`;
  }

  const headMarker = normalizeArrowMarker(headType);
  const tailMarker = normalizeArrowMarker(tailType);
  const hasStroke = stroke !== undefined;
  return {
    id: shapeId(cxn, ctx),
    xPt: xfrm.xPt - dx,
    yPt: xfrm.yPt - dy,
    widthPt: boxW,
    heightPt: boxH,
    ...(xfrm.rotationDeg !== undefined ? { rotationDeg: xfrm.rotationDeg } : {}),
    zIndex,
    content: {
      type: 'shape',
      svgPath,
      ...(stroke !== undefined ? { stroke } : {}),
      ...(hasStroke ? { strokeWidthPt } : {}),
      ...(hasStroke && lineStyle.strokeDash !== undefined ? { strokeDash: lineStyle.strokeDash } : {}),
      ...(hasStroke && strokeLineCap !== undefined ? { strokeLineCap } : {}),
      ...(hasStroke && strokeDashArray !== undefined ? { strokeDashArray } : {}),
      ...(hasArrowMarker(headType) ? { headMarker } : {}),
      ...(hasArrowMarker(tailType) ? { tailMarker } : {}),
      connectorRoute,
      ...(startShapeId !== undefined ? { startShapeId } : {}),
      ...(endShapeId !== undefined ? { endShapeId } : {}),
    },
  };
}

function parsePicture(
  pic: XmlElement,
  ctx: PptxContext,
  zIndex: number,
  group: GroupTransformEmu | undefined,
): SlideElement | undefined {
  const phRef = readPlaceholderRef(pic);
  if (phRef !== undefined && ctx.decorative === true) return undefined;
  const parents = phRef === undefined ? undefined : resolvePlaceholderParents(phRef, ctx.layout, ctx.master);
  const spPr = childElements(pic, PML_NS, 'spPr')[0];
  const partialOwn = readPartialXfrm(spPr);
  const xfrmResolved = resolveXfrm(partialOwn, parents?.layout?.xfrm, parents?.master?.xfrm);
  const pickFlip = (key: 'flipH' | 'flipV'): boolean | undefined => {
    for (const x of [partialOwn, parents?.layout?.xfrm, parents?.master?.xfrm]) {
      if (x?.[key] === true) return true;
    }
    return undefined;
  };
  const xfrm = applyGroupToXfrm(
    {
      ...xfrmResolved,
      ...(pickFlip('flipH') ? { flipH: true } : {}),
      ...(pickFlip('flipV') ? { flipV: true } : {}),
    },
    group,
  );
  const blipFill = childElements(pic, PML_NS, 'blipFill')[0];
  const blip = findDescendant(pic, NS.a, 'blip');
  const crop = parseSrcRectCrop(blipFill);
  const blipOpacity = blipAlphaModFixOpacity(blip);
  let assetId: string | undefined;
  for (const candidate of pptxPictureBlipCandidates(blip)) {
    if (candidate.isExternal) continue;
    const loaded = loadImageAsset(ctx, candidate.relId);
    if (loaded === undefined) continue;
    if (candidate.isSvg && ctx.assets[loaded]?.mimeType !== 'image/svg+xml') continue;
    assetId = loaded;
    break;
  }
  if (assetId === undefined) return undefined;
  const cNvPr = findDescendant(pic, PML_NS, 'cNvPr');
  const descr = getAttr(cNvPr, null, 'descr');
  const name = getAttr(cNvPr, null, 'name');
  const alt = descr !== undefined && descr !== '' ? descr : (name ?? '');
  const id = shapeId(pic, ctx);
  const slideJumpIndex = parseShapeSlideJump(pic, ctx);
  const { flipH, flipV, ...slideBox } = xfrm;
  return {
    id,
    ...slideBox,
    zIndex,
    ...(slideJumpIndex !== undefined ? { slideJumpIndex } : {}),
    content: {
      type: 'image',
      image: {
        kind: 'image',
        assetId,
        alt,
        ...(xfrm.widthPt > 0 ? { widthPt: xfrm.widthPt } : {}),
        ...(xfrm.heightPt > 0 ? { heightPt: xfrm.heightPt } : {}),
        ...(flipH === true ? { flipH: true } : {}),
        ...(flipV === true ? { flipV: true } : {}),
        ...(crop !== undefined ? { crop } : {}),
        ...(blipOpacity !== undefined && blipOpacity < 0.9995 ? { opacity: blipOpacity } : {}),
      },
    },
  };
}

function parseGraphicFrame(
  frame: XmlElement,
  ctx: PptxContext,
  zIndex: number,
  group: GroupTransformEmu | undefined,
): SlideElement | undefined {
  const spPr = childElements(frame, PML_NS, 'xfrm')[0] ?? childElements(frame, PML_NS, 'spPr')[0];
  const xfrmParent = spPr ?? frame;
  const off = findDescendant(xfrmParent, NS.a, 'off');
  const ext = findDescendant(xfrmParent, NS.a, 'ext');
  const x = Number(getAttr(off, null, 'x'));
  const y = Number(getAttr(off, null, 'y'));
  const cx = Number(getAttr(ext, null, 'cx'));
  const cy = Number(getAttr(ext, null, 'cy'));
  const rawXfrm = {
    xPt: Number.isFinite(x) ? emuToPt(x) : 0,
    yPt: Number.isFinite(y) ? emuToPt(y) : 0,
    widthPt: Number.isFinite(cx) && cx > 0 ? emuToPt(cx) : 0,
    heightPt: Number.isFinite(cy) && cy > 0 ? emuToPt(cy) : 0,
  };
  const xfrm = applyGroupToXfrm(rawXfrm, group);
  const tbl = findDescendant(frame, NS.a, 'tbl');
  if (tbl !== undefined) {
    const textCtx = textCtxOf(ctx);
    const table = parseDrawingTable(tbl, ctx.theme, textCtx);
    return {
      id: shapeId(frame, ctx),
      ...xfrm,
      zIndex,
      content: { type: 'table', table },
    };
  }
  const chartRef = findDescendant(frame, NS.c, 'chart');
  if (chartRef !== undefined) {
    const rid = getAttr(chartRef, NS.r, 'id');
    const rel = rid === undefined ? undefined : ctx.rels.byId.get(rid);
    if (rel?.partPath !== undefined && rel.targetMode !== 'External' && hasPart(ctx.archive, rel.partPath)) {
      const xml = getPartText(ctx.archive, rel.partPath);
      const chartRels = readRelationships(ctx.archive, rel.partPath);
      const chartCtx: PptxContext = { ...ctx, rels: chartRels };
      const parsed = parseChartPartDetailed(xml, ctx.theme, {
        partPath: rel.partPath,
        ...(xfrm.widthPt > 0 ? { widthPt: xfrm.widthPt } : {}),
        ...(xfrm.heightPt > 0 ? { heightPt: xfrm.heightPt } : {}),
        resolveImage: (embedId) => loadImageAsset(chartCtx, embedId),
      });
      if (parsed !== undefined) {
        return {
          id: shapeId(frame, ctx),
          ...xfrm,
          zIndex,
          content: { type: 'chart', chart: parsed.node },
        };
      }
    }
  }
  const smartArt = parseSmartArtGraphicFrame(
    frame,
    {
      archive: ctx.archive,
      rels: ctx.rels,
      partPath: ctx.partPath,
      assets: ctx.assets,
    },
    {
      id: shapeId(frame, ctx),
      ...xfrm,
      zIndex,
    },
  );
  if (smartArt !== undefined) return smartArt;
  const model3dRaster = pptxModel3DRasterRef(frame);
  if (model3dRaster !== undefined && !model3dRaster.isExternal) {
    const assetId = loadImageAsset(ctx, model3dRaster.relId);
    if (assetId !== undefined) {
      const cNvPr = findDescendant(frame, PML_NS, 'cNvPr');
      const descr = getAttr(cNvPr, null, 'descr');
      const name = getAttr(cNvPr, null, 'name');
      const alt = descr !== undefined && descr !== '' ? descr : (name ?? '3D model');
      return {
        id: shapeId(frame, ctx),
        ...xfrm,
        zIndex,
        content: {
          type: 'image',
          image: {
            kind: 'image',
            assetId,
            alt,
            ...(xfrm.widthPt > 0 ? { widthPt: xfrm.widthPt } : {}),
            ...(xfrm.heightPt > 0 ? { heightPt: xfrm.heightPt } : {}),
            ...(xfrm.rotationDeg !== undefined ? { rotationDeg: xfrm.rotationDeg } : {}),
          },
        },
      };
    }
  }
  const oleObj = findDescendant(frame, PML_NS, 'oleObj');
  if (oleObj !== undefined) {
    const oleRid = getAttr(oleObj, NS.r, 'id') ?? getAttr(oleObj, null, 'id');
    let oleProg = getAttr(oleObj, null, 'progId') ?? getAttr(oleObj, null, 'ProgID');
    if (oleRid !== undefined) {
      const oleRel = ctx.rels.byId.get(oleRid);
      if (
        oleRel?.partPath !== undefined &&
        oleRel.targetMode !== 'External' &&
        hasPart(ctx.archive, oleRel.partPath)
      ) {
        const summary = inspectOleEmbedPackage(getPartBytes(ctx.archive, oleRel.partPath), oleProg);
        if (summary !== undefined && (oleProg === undefined || oleProg === '')) {
          oleProg = formatOleEmbedLabel(summary);
        }
      }
    }
    const blip = findDescendant(frame, NS.a, 'blip');
    const embedId = blip === undefined ? undefined : getAttr(blip, NS.r, 'embed');
    const previewAsset = embedId !== undefined && embedId !== '' ? loadImageAsset(ctx, embedId) : undefined;
    if (previewAsset !== undefined) {
      const cNvPr = findDescendant(frame, PML_NS, 'cNvPr');
      const descr = getAttr(cNvPr, null, 'descr');
      const name = getAttr(cNvPr, null, 'name');
      const alt =
        descr !== undefined && descr !== ''
          ? descr
          : oleProg !== undefined && oleProg !== ''
            ? `Embedded ${oleProg}`
            : (name ?? 'Embedded object');
      return {
        id: shapeId(frame, ctx),
        ...xfrm,
        zIndex,
        content: {
          type: 'image',
          image: {
            kind: 'image',
            assetId: previewAsset,
            alt,
            ...(xfrm.widthPt > 0 ? { widthPt: xfrm.widthPt } : {}),
            ...(xfrm.heightPt > 0 ? { heightPt: xfrm.heightPt } : {}),
          },
        },
      };
    }
  }
  return undefined;
}

function walkSpTree(
  spTree: XmlElement,
  ctx: PptxContext,
  zCounter: { n: number },
  group: GroupTransformEmu | undefined,
  titleOut: { value?: string },
): SlideElement[] {
  const out: SlideElement[] = [];
  for (const child of spTree.children) {
    if (child.type !== 'element') continue;
    if (child.ns === NS.mc && child.localName === 'AlternateContent') {
      const fallbackPics = inkAlternateContentFallbackPics(child);
      if (fallbackPics !== undefined) {
        for (const pic of fallbackPics) {
          if (isShapeHidden(pic)) continue;
          const el = parsePicture(pic, ctx, zCounter.n++, group);
          if (el !== undefined) out.push(el);
        }
      }
      continue;
    }
    if (child.ns !== PML_NS) continue;
    const z = zCounter.n++;
    switch (child.localName) {
      case 'sp':
        if (!isShapeHidden(child)) out.push(...parseShape(child, ctx, z, group, titleOut));
        break;
      case 'pic': {
        if (isShapeHidden(child)) break;
        const el = parsePicture(child, ctx, z, group);
        if (el !== undefined) out.push(el);
        break;
      }
      case 'graphicFrame': {
        const el = parseGraphicFrame(child, ctx, z, group);
        if (el !== undefined) out.push(el);
        break;
      }
      case 'cxnSp': {
        const el = parseConnector(child, ctx, z, group);
        if (el !== undefined) out.push(el);
        break;
      }
      case 'grpSp': {
        if (isShapeHidden(child)) break;
        const grpSpPr = childElements(child, PML_NS, 'grpSpPr')[0];
        const frame = composeGroupTransforms(group, readGroupTransformEmu(grpSpPr));
        const inner = childElements(child, PML_NS, 'spTree')[0] ?? child;
        out.push(...walkSpTree(inner, ctx, zCounter, frame, titleOut));
        break;
      }
      default:
        break;
    }
  }
  return out;
}

type CtxBase = Pick<PptxContext, 'archive' | 'diagnostics' | 'assets' | 'fontNames' | 'slidePartToNumber' | 'slideCount'>;

/** Non-placeholder shapes/pictures of a layout or master, parsed once with zIndex relative to that part. */
function decorOf(
  info: LayoutInfo | MasterInfo,
  kind: 'layout' | 'master',
  theme: Theme | undefined,
  defaults: LevelStyles | undefined,
  ctxBase: CtxBase,
): SlideElement[] {
  if (info.decor !== undefined) return info.decor;
  const ctx: PptxContext = {
    ...ctxBase,
    theme,
    partPath: info.path,
    rels: info.rels,
    elementCounter: 0,
    colorMap: info.colorMap,
    defaults,
    decorative: true,
    idPrefix: `${kind}-`,
  };
  const cSld = childElements(info.root, PML_NS, 'cSld')[0];
  const spTree = cSld === undefined ? undefined : childElements(cSld, PML_NS, 'spTree')[0];
  info.decor = spTree === undefined ? [] : walkSpTree(spTree, { ...ctx, shapeIds: collectShapeIds(spTree) }, { n: 0 }, undefined, {});
  return info.decor;
}

/** Legacy comment author (`ppt/commentAuthors.xml` `p:cmAuthor`), keyed by its integer `id`. */
interface CommentAuthorInfo {
  readonly name: string;
  readonly initials?: string;
}

/** Both author tables: legacy integer ids and modern GUID ids (`ppt/authors.xml`). */
interface CommentAuthors {
  readonly legacy: ReadonlyMap<number, CommentAuthorInfo>;
  readonly modern: ReadonlyMap<string, CommentAuthorInfo>;
}

/** Modern threaded comments namespace (`p188:`, PowerPoint 2018/8). */
const P188_NS = 'http://schemas.microsoft.com/office/powerpoint/2018/8/main';

function loadModernAuthors(archive: Archive, presRels: RelationshipSet, diagnostics: DiagnosticCollector): Map<string, CommentAuthorInfo> {
  const out = new Map<string, CommentAuthorInfo>();
  const path = partOf(archive, presRels, '/authors', 'ppt/authors.xml');
  if (path === undefined) return out;
  try {
    const root = parseXml(getPartText(archive, path), path);
    for (const author of childElements(root, undefined, 'author')) {
      const id = getAttr(author, null, 'id');
      if (id === undefined || id === '') continue;
      const initials = getAttr(author, null, 'initials');
      out.set(id.toLowerCase(), { name: getAttr(author, null, 'name') ?? '', ...(initials !== undefined && initials !== '' ? { initials } : {}) });
    }
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    diagnostics.warn(error.code, path, `Modern comment authors could not be parsed: ${error.message}`);
  }
  return out;
}

function loadCommentAuthors(archive: Archive, presRels: RelationshipSet, diagnostics: DiagnosticCollector): CommentAuthors {
  return { legacy: loadLegacyCommentAuthors(archive, presRels, diagnostics), modern: loadModernAuthors(archive, presRels, diagnostics) };
}

/** Paragraph text of a `p188:txBody` / `p:text`, one line per `a:p`. */
function paragraphsText(txBody: XmlElement): string {
  const paras = childElements(txBody, NS.a, 'p');
  if (paras.length === 0) return textContent(txBody);
  return paras.map((para) => childElements(para, NS.a).map((c) => (c.localName === 'br' ? '\n' : c.localName === 'r' || c.localName === 'fld' ? textContent(findDescendant(c, NS.a, 't') ?? c) : '')).join('')).join('\n');
}

function parseModernComments(
  root: XmlElement,
  slideNumber: number,
  authors: ReadonlyMap<string, CommentAuthorInfo>,
  commentPath: string,
  diagnostics: DiagnosticCollector,
  out: SlideComment[],
): void {
  const lookup = (id: string | undefined): CommentAuthorInfo | undefined => {
    if (id === undefined) return undefined;
    const info = authors.get(id.toLowerCase());
    if (info === undefined) {
      diagnostics.warn('DANGLING_COMMENT_AUTHOR', commentPath, `Comment authorId ${id} has no matching p188:author`, 'p188:cm');
    }
    return info;
  };
  for (const cm of childElements(root, undefined, 'cm')) {
    const info = lookup(getAttr(cm, null, 'authorId'));
    const pos = childElements(cm, undefined, 'pos')[0];
    const x = Number(getAttr(pos, null, 'x'));
    const y = Number(getAttr(pos, null, 'y'));
    const created = getAttr(cm, null, 'created');
    const body = childElements(cm, undefined, 'txBody')[0];
    const parentId = `slide${slideNumber}-comment${out.length + 1}`;
    out.push({
      id: parentId,
      ...(info !== undefined && info.name !== '' ? { author: info.name } : {}),
      ...(info?.initials !== undefined ? { initials: info.initials } : {}),
      ...(created !== undefined && created !== '' ? { date: created } : {}),
      ...(pos !== undefined && Number.isFinite(x) ? { xPt: emuToPt(x) } : {}),
      ...(pos !== undefined && Number.isFinite(y) ? { yPt: emuToPt(y) } : {}),
      text: body === undefined ? '' : paragraphsText(body),
    });
    const replyLst = childElements(cm, undefined, 'replyLst')[0];
    let n = 0;
    for (const reply of replyLst === undefined ? [] : childElements(replyLst, undefined, 'reply')) {
      n++;
      const rInfo = lookup(getAttr(reply, null, 'authorId'));
      const rCreated = getAttr(reply, null, 'created');
      const rBody = childElements(reply, undefined, 'txBody')[0];
      out.push({
        id: `${parentId}-reply${n}`,
        ...(rInfo !== undefined && rInfo.name !== '' ? { author: rInfo.name } : {}),
        ...(rInfo?.initials !== undefined ? { initials: rInfo.initials } : {}),
        ...(rCreated !== undefined && rCreated !== '' ? { date: rCreated } : {}),
        ...(pos !== undefined && Number.isFinite(x) ? { xPt: emuToPt(x) } : {}),
        ...(pos !== undefined && Number.isFinite(y) ? { yPt: emuToPt(y) } : {}),
        text: rBody === undefined ? '' : paragraphsText(rBody),
      });
    }
  }
}

function loadLegacyCommentAuthors(archive: Archive, presRels: RelationshipSet, diagnostics: DiagnosticCollector): Map<number, CommentAuthorInfo> {
  const out = new Map<number, CommentAuthorInfo>();
  const path = partOf(archive, presRels, '/commentAuthors', 'ppt/commentAuthors.xml');
  if (path === undefined) return out;
  try {
    const root = parseXml(getPartText(archive, path), path);
    for (const author of childElements(root, PML_NS, 'cmAuthor')) {
      const id = Number(getAttr(author, null, 'id'));
      if (!Number.isSafeInteger(id)) continue;
      const name = getAttr(author, null, 'name') ?? '';
      const initials = getAttr(author, null, 'initials');
      out.set(id, { name, ...(initials !== undefined && initials !== '' ? { initials } : {}) });
    }
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    diagnostics.warn(error.code, path, `Comment authors could not be parsed: ${error.message}`);
  }
  return out;
}

/**
 * Slide comments from every `/comments` relationship (`p:cmLst/p:cm`). `p:pos` is in PowerPoint master units
 * (576 per inch, so 8 per point). A comment whose `authorId` names no `p:cmAuthor` keeps its text with the author omitted.
 */
function parseSlideComments(
  slideNumber: number,
  rels: RelationshipSet,
  archive: Archive,
  commentAuthors: CommentAuthors,
  diagnostics: DiagnosticCollector,
): SlideComment[] {
  const out: SlideComment[] = [];
  const authors = commentAuthors.legacy;
  const authorList = [...authors].map(([id, a]) => ({ id, name: a.name }));
  const parsed: Array<{ root: XmlElement; commentPath: string }> = [];
  for (const rel of rels.all) {
    if (!rel.type.endsWith('/comments') || rel.partPath === undefined || !hasPart(archive, rel.partPath)) continue;
    const commentPath = rel.partPath;
    try {
      parsed.push({ root: parseXml(getPartText(archive, commentPath), commentPath), commentPath });
    } catch (error) {
      if (!(error instanceof DocumentParseError)) throw error;
      diagnostics.warn(error.code, commentPath, `Comments part could not be parsed: ${error.message}`);
    }
  }
  // Producers dual-write a legacy `p:cm` fallback beside the modern part; the modern thread is authoritative.
  const hasModern = parsed.some((p) => p.root.localName === 'cmLst' && p.root.ns === P188_NS);
  for (const { root, commentPath } of parsed) {
    const isModern = root.localName === 'cmLst' && root.ns === P188_NS;
    if (hasModern && !isModern) continue;
    if (root.localName === 'cmLst' && root.ns === P188_NS) {
      parseModernComments(root, slideNumber, commentAuthors.modern, commentPath, diagnostics, out);
      continue;
    }
    for (const cm of childElements(root, PML_NS, 'cm')) {
      const authorIdRaw = getAttr(cm, null, 'authorId');
      const authorId = authorIdRaw === undefined ? Number.NaN : Number(authorIdRaw);
      const name = lookupSlideCommentAuthor(authorList, authorId);
      if (name === null) {
        diagnostics.warn(
          'DANGLING_COMMENT_AUTHOR',
          commentPath,
          `Comment authorId ${authorIdRaw ?? '(missing)'} has no matching p:cmAuthor`,
          'p:cm',
        );
      }
      const info = Number.isSafeInteger(authorId) ? authors.get(authorId) : undefined;
      const pos = childElements(cm, PML_NS, 'pos')[0];
      const x = Number(getAttr(pos, null, 'x'));
      const y = Number(getAttr(pos, null, 'y'));
      const date = getAttr(cm, null, 'dt');
      const textEl = childElements(cm, PML_NS, 'text')[0];
      out.push({
        id: `slide${slideNumber}-comment${out.length + 1}`,
        ...(name !== null ? { author: name } : {}),
        ...(info?.initials !== undefined ? { initials: info.initials } : {}),
        ...(Number.isSafeInteger(authorId) ? { authorId } : {}),
        ...(date !== undefined && date !== '' ? { date } : {}),
        ...(Number.isFinite(x) && pos !== undefined ? { xPt: x / 8 } : {}),
        ...(Number.isFinite(y) && pos !== undefined ? { yPt: y / 8 } : {}),
        text: textEl === undefined ? '' : textContent(textEl),
      });
    }
  }
  return out;
}

/**
 * `mc:AlternateContent` wrapping `p:transition` (MS-PPTX §3.1): the first `mc:Choice` whose `Requires` prefixes are all
 * understood wins (e.g. `p14:ripple`), otherwise the `mc:Fallback` transition. The branches are never merged. MCE
 * resolution runs on a shell that keeps the slide root's namespace declarations, so prefixes bind as in the document.
 */
function resolveAlternateContentTransition(root: XmlElement): XmlElement | undefined {
  for (const ac of childElements(root, NS.mc, 'AlternateContent')) {
    const holdsTransition = ac.children.some(
      (branch) => branch.type === 'element' && branch.children.some((c) => c.type === 'element' && c.ns === PML_NS && c.localName === 'transition'),
    );
    if (!holdsTransition) continue;
    try {
      const resolved = preprocessMce({ ...root, children: [ac] }, { strictIgnorable: false });
      const chosen = childElements(resolved, PML_NS, 'transition')[0];
      if (chosen !== undefined) return chosen;
    } catch (error) {
      if (!(error instanceof DocumentParseError)) throw error;
    }
  }
  return undefined;
}

/** Slide transition (`p:transition`): `spd` maps fast→500ms, med→750ms (default), slow→1000ms. */
function parseTransition(root: XmlElement): SlideTransition | undefined {
  const tr = childElements(root, PML_NS, 'transition')[0] ?? resolveAlternateContentTransition(root);
  if (tr === undefined) return undefined;
  const spd = getAttr(tr, null, 'spd');
  const speed: 'fast' | 'med' | 'slow' | undefined = spd === 'fast' || spd === 'med' || spd === 'slow' ? spd : undefined;
  // `p14:dur` (MS-PPTX §2.3.1, milliseconds) on an extension transition wins over the `spd` presets.
  const dur = getAttr(tr, NS.p14, 'dur');
  const extDurationMs = dur === undefined || dur.trim() === '' ? NaN : Number(dur);
  const durationMs = Number.isFinite(extDurationMs) && extDurationMs >= 0 ? extDurationMs : speed === 'fast' ? 500 : speed === 'slow' ? 1000 : 750;
  // The effect element is a `p:` ISO transition or an extension such as `p14:ripple` / `p159:morph`.
  const kind = childElements(tr).find((c) => c.localName !== 'sndAc' && c.localName !== 'extLst')?.localName;
  const advClick = parseOnOffToken(getAttr(tr, null, 'advClick') ?? '');
  const advTm = Number(getAttr(tr, null, 'advTm'));
  return {
    ...(kind !== undefined ? { kind } : {}),
    ...(speed !== undefined ? { speed } : {}),
    durationMs,
    ...(advClick !== null ? { advanceOnClick: advClick } : {}),
    ...(getAttr(tr, null, 'advTm') !== undefined && Number.isFinite(advTm) && advTm >= 0 ? { advanceAfterMs: advTm } : {}),
  };
}

/**
 * Modern `p188` threads fill `slide.comments` only when the slide has no legacy `p:cm` comments.
 * Existing dual-write handling (modern wins when both relationship parts are present) is unchanged.
 */
function modernP188FallbackComments(archive: Archive, slidePath: string, slideNumber: number): SlideComment[] {
  let modern: readonly PmlModernComment[];
  try {
    modern = parsePmlModernComments(archive, slidePath);
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    return [];
  }
  const out: SlideComment[] = [];
  for (const cm of modern) {
    const parentId = `slide${slideNumber}-comment${out.length + 1}`;
    const xPt = cm.xEmu !== undefined && Number.isFinite(cm.xEmu) ? emuToPt(cm.xEmu) : undefined;
    const yPt = cm.yEmu !== undefined && Number.isFinite(cm.yEmu) ? emuToPt(cm.yEmu) : undefined;
    const push = (id: string, author: string | undefined, initials: string | undefined, date: string | undefined, text: string): void => {
      out.push({
        id,
        ...(author !== undefined && author !== '' ? { author } : {}),
        ...(initials !== undefined && initials !== '' ? { initials } : {}),
        ...(date !== undefined && date !== '' ? { date } : {}),
        ...(xPt !== undefined ? { xPt } : {}),
        ...(yPt !== undefined ? { yPt } : {}),
        text,
      });
    };
    push(parentId, cm.author, cm.initials, cm.created, cm.text);
    for (let i = 0; i < cm.replies.length; i++) {
      const reply = cm.replies[i];
      if (reply === undefined) continue;
      push(`${parentId}-reply${i + 1}`, reply.author, reply.initials, reply.created, reply.text);
    }
  }
  return out;
}

/** `p:hf` flags from the nearest part that declares them: the slide, then its layout, then its master. */
function parseHeaderFooterFlags(...sources: ReadonlyArray<XmlElement | undefined>): SlideHeaderFooterFlags | undefined {
  for (const source of sources) {
    if (source === undefined) continue;
    const hf = childElements(source, PML_NS, 'hf')[0];
    if (hf === undefined) continue;
    return {
      header: isHeaderFooterEnabled(getAttr(hf, null, 'hdr')),
      footer: isHeaderFooterEnabled(getAttr(hf, null, 'ftr')),
      dateTime: isHeaderFooterEnabled(getAttr(hf, null, 'dt')),
      slideNumber: isHeaderFooterEnabled(getAttr(hf, null, 'sldNum')),
    };
  }
  return undefined;
}

function parseSlide(
  path: string,
  slideRid: string,
  theme: Theme | undefined,
  index: number,
  ctxBase: CtxBase,
  cache: InheritanceCache,
  defaults: LevelStyles | undefined,
  authors: CommentAuthors,
): SlideNode {
  const archive = ctxBase.archive;
  const rels = readRelationships(archive, path);
  const root = parseXml(getPartText(archive, path), path);
  const layoutPath = firstRelOfType(rels, '/slideLayout')?.partPath;
  const layout = layoutPath === undefined ? undefined : cache.layout(layoutPath);
  const master = layout?.master;
  const slideTheme = layout?.theme ?? master?.theme ?? theme;
  const colorMap = readColorMapOverride(root) ?? layout?.colorMap ?? master?.colorMap ?? {};
  const ctx: PptxContext = {
    ...ctxBase,
    theme: slideTheme,
    partPath: path,
    rels,
    elementCounter: 0,
    colorMap,
    defaults,
    layout,
    master,
    slideIndex: index,
    slideCount: ctxBase.slideCount ?? 0,
  };
  const cSld = childElements(root, PML_NS, 'cSld')[0];
  const slideBg = parseBackgroundInfo(cSld, slideTheme, colorMap);
  const bgOwner =
    slideBg !== undefined
      ? { info: slideBg, rels }
      : layout?.background !== undefined
        ? { info: layout.background, rels: layout.rels }
        : master?.background !== undefined
          ? { info: master.background, rels: master.rels }
          : undefined;
  const bgColor = bgOwner?.info.color;
  const bgGradient = bgOwner?.info.gradient;
  let bgImageAssetId: string | undefined;
  if (bgOwner?.info.imageRelId !== undefined) {
    bgImageAssetId = loadImageAsset({ ...ctx, rels: bgOwner.rels }, bgOwner.info.imageRelId);
  }
  const spTree = cSld === undefined ? undefined : childElements(cSld, PML_NS, 'spTree')[0];

  // Master → layout chrome sits behind the slide's own shapes.
  const hideAll = getAttr(root, null, 'showMasterSp') === '0' || getAttr(root, null, 'showMasterSp') === 'false';
  const decor: SlideElement[] = [];
  let zBase = 0;
  const addDecor = (els: readonly SlideElement[]): void => {
    let max = -1;
    for (const el of els) {
      decor.push({ ...el, zIndex: el.zIndex + zBase });
      max = Math.max(max, el.zIndex);
    }
    zBase += max + 1;
  };
  if (!hideAll) {
    if (master !== undefined && layout?.showMasterSp !== false) addDecor(decorOf(master, 'master', master.theme ?? theme, defaults, ctxBase));
    if (layout !== undefined) addDecor(decorOf(layout, 'layout', layout.theme ?? theme, defaults, ctxBase));
  }

  const titleOut: { value?: string } = {};
  const own = spTree === undefined ? [] : walkSpTree(spTree, { ...ctx, shapeIds: collectShapeIds(spTree) }, { n: zBase }, undefined, titleOut);
  const elements = [...decor, ...own];
  let comments = parseSlideComments(index + 1, rels, archive, authors, ctx.diagnostics);
  if (comments.length === 0) comments = modernP188FallbackComments(archive, path, index + 1);
  const transition = parseTransition(root);
  const headerFooterFlags = parseHeaderFooterFlags(root, layout?.root, master?.root);

  let speakerNotes: BlockNode[] | undefined;
  const notesRel = rels.all.find((r) => r.type.endsWith('/notesSlide'));
  if (notesRel?.partPath !== undefined && hasPart(archive, notesRel.partPath)) {
    const notesRoot = parseXml(getPartText(archive, notesRel.partPath), notesRel.partPath);
    const notesBody = findDescendant(notesRoot, PML_NS, 'txBody');
    const textCtx: TextParseContext = {
      theme: slideTheme,
      rels: readRelationships(archive, notesRel.partPath),
      partPath: notesRel.partPath,
      diagnostics: ctx.diagnostics,
      fonts: ctx.fontNames,
      slidePartToNumber: ctx.slidePartToNumber,
    };
    const blocks = parseTextBody(notesBody, textCtx);
    if (blocks.length > 0) speakerNotes = blocks;
  }

  const hidden = isSlideHidden(getAttr(root, null, 'show'));
  const animationSteps = parsePptxTiming(root, '');
  return {
    index,
    name: slideRid,
    elements,
    ...(animationSteps !== undefined ? { animationSteps } : {}),
    ...(hidden ? { hidden: true } : {}),
    ...(titleOut.value !== undefined ? { title: titleOut.value } : {}),
    ...(comments.length > 0 ? { comments } : {}),
    ...(transition !== undefined ? { transition } : {}),
    ...(headerFooterFlags !== undefined ? { headerFooterFlags } : {}),
    ...(bgColor !== undefined ? { backgroundColor: bgColor } : {}),
    ...(bgGradient !== undefined ? { backgroundGradient: bgGradient } : {}),
    ...(bgImageAssetId !== undefined ? { backgroundImageAssetId: bgImageAssetId } : {}),
    ...(speakerNotes !== undefined ? { speakerNotes } : {}),
  };
}

function readMetadata(archive: Archive, rootRels: RelationshipSet, diagnostics: DiagnosticCollector): DocumentMetadata {
  const path = partOf(archive, rootRels, '/core-properties', 'docProps/core.xml');
  const meta: { -readonly [K in keyof DocumentMetadata]: DocumentMetadata[K] } = {};
  if (path === undefined) return meta;
  try {
    const root = parseXml(getPartText(archive, path), path);
    const read = (ns: string, name: string): string | undefined => {
      const el = firstChild(root, ns, name);
      const v = el === undefined ? undefined : textContent(el).trim();
      return v === undefined || v === '' ? undefined : v;
    };
    const title = read(NS.dc, 'title');
    const author = read(NS.dc, 'creator');
    const subject = read(NS.dc, 'subject');
    const createdAt = read(NS.dcterms, 'created');
    const modifiedAt = read(NS.dcterms, 'modified');
    const language = read(NS.dc, 'language');
    if (title !== undefined) meta.title = title;
    if (author !== undefined) meta.author = author;
    if (subject !== undefined) meta.subject = subject;
    if (createdAt !== undefined) meta.createdAt = createdAt;
    if (modifiedAt !== undefined) meta.modifiedAt = modifiedAt;
    if (language !== undefined) meta.language = language;
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    diagnostics.warn(error.code, path, `Document properties could not be parsed: ${error.message}`);
  }
  return meta;
}

function buildFonts(names: Set<string>, theme: Theme | undefined): FontDescriptor[] {
  const list: FontDescriptor[] = [];
  const add = (name: string, generic?: FontGenericFamily): void => {
    if (name === '' || list.some((f) => f.name === name)) return;
    list.push({ name, ...(generic !== undefined ? { genericFamily: generic } : {}) });
  };
  if (theme?.majorFont.latin !== undefined) add(theme.majorFont.latin);
  if (theme?.minorFont.latin !== undefined) add(theme.minorFont.latin);
  for (const n of names) add(n);
  return list;
}

const MAX_PPTX_FONT_BYTES = 10 * 1024 * 1024;
const EOT_MAGIC = 0x504c;
const TTEMBED_TTCOMPRESSED = 0x00000004;
const TTEMBED_XORENCRYPTDATA = 0x10000000;
const EOT_XOR_KEY = 0x50;
const EOT_V2_1 = 0x00020001;
const EOT_V2_2 = 0x00020002;
const GUID_IN_NAME = /\{?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\}?/;

const PPTX_FONT_SLOTS = [
  ['regular', 'regularAssetId'],
  ['bold', 'boldAssetId'],
  ['italic', 'italicAssetId'],
  ['boldItalic', 'boldItalicAssetId'],
] as const;

type PptxFontSlot = (typeof PPTX_FONT_SLOTS)[number][1];
type PptxSlotMap = { -readonly [K in PptxFontSlot]?: string };

function u16le(bytes: Uint8Array, offset: number): number | undefined {
  if (offset + 2 > bytes.length) return undefined;
  return (bytes[offset] as number) | ((bytes[offset + 1] as number) << 8);
}

function u32le(bytes: Uint8Array, offset: number): number | undefined {
  if (offset + 4 > bytes.length) return undefined;
  return (
    ((bytes[offset] as number) |
      ((bytes[offset + 1] as number) << 8) |
      ((bytes[offset + 2] as number) << 16) |
      ((bytes[offset + 3] as number) << 24)) >>>
    0
  );
}

function pptxFontMime(bytes: Uint8Array): string | undefined {
  if (bytes.length < 4) return undefined;
  const a = bytes[0] as number;
  const b = bytes[1] as number;
  const c = bytes[2] as number;
  const d = bytes[3] as number;
  if (a === 0x00 && b === 0x01 && c === 0x00 && d === 0x00) return 'font/ttf';
  if (a === 0x74 && b === 0x72 && c === 0x75 && d === 0x65) return 'font/ttf';
  if (a === 0x4f && b === 0x54 && c === 0x54 && d === 0x4f) return 'font/otf';
  if (a === 0x77 && b === 0x4f && c === 0x46 && d === 0x46) return 'font/woff';
  if (a === 0x77 && b === 0x4f && c === 0x46 && d === 0x32) return 'font/woff2';
  if (a === 0x74 && b === 0x74 && c === 0x63 && d === 0x66) return 'font/ttf';
  return undefined;
}

function skipEotString(bytes: Uint8Array, offset: number): number | undefined {
  const size = u16le(bytes, offset);
  if (size === undefined) return undefined;
  const next = offset + 2 + size;
  return next > bytes.length ? undefined : next;
}

function skipEotPaddingAndString(bytes: Uint8Array, offset: number): number | undefined {
  if (offset + 2 > bytes.length) return undefined;
  return skipEotString(bytes, offset + 2);
}

/**
 * Walks an uncompressed EOT header (magic 0x504C at offset 34) and returns the
 * trailing SFNT bytes. Per W3C EOT, Flags live at offset 12 (`TTEMBED_SUBSET` =
 * 0x00000001, `TTEMBED_TTCOMPRESSED` = 0x00000004, `TTEMBED_XORENCRYPTDATA` =
 * 0x10000000 with XOR key 0x50); compressed MTX payloads are refused rather than
 * emitted as broken bytes.
 */
function unwrapUncompressedEot(bytes: Uint8Array): { sfnt: Uint8Array } | { compressed: true } | undefined {
  if (bytes.length < 82) return undefined;
  if (u16le(bytes, 34) !== EOT_MAGIC) return undefined;
  const flags = u32le(bytes, 12);
  if (flags === undefined) return undefined;
  if ((flags & TTEMBED_TTCOMPRESSED) !== 0) return { compressed: true };
  const version = u32le(bytes, 8);
  const fontDataSize = u32le(bytes, 4);
  if (version === undefined || fontDataSize === undefined) return undefined;
  let o: number | undefined = 82;
  o = skipEotString(bytes, o);
  o = o === undefined ? undefined : skipEotPaddingAndString(bytes, o);
  o = o === undefined ? undefined : skipEotPaddingAndString(bytes, o);
  o = o === undefined ? undefined : skipEotPaddingAndString(bytes, o);
  if (o === undefined) return undefined;
  if (version === EOT_V2_1 || version === EOT_V2_2) {
    o = skipEotPaddingAndString(bytes, o);
    if (o === undefined) return undefined;
  }
  if (version === EOT_V2_2) {
    if (o + 8 > bytes.length) return undefined;
    o += 8;
    o = skipEotPaddingAndString(bytes, o);
    if (o === undefined || o + 8 > bytes.length) return undefined;
    o += 8;
  }
  const remaining = bytes.length - o;
  const n = fontDataSize > 0 && fontDataSize <= remaining ? fontDataSize : remaining;
  if (n < 4) return undefined;
  const rawSfnt = bytes.subarray(o, o + n);
  if ((flags & TTEMBED_XORENCRYPTDATA) !== 0) {
    const decoded = new Uint8Array(rawSfnt.length);
    for (let i = 0; i < rawSfnt.length; i += 1) {
      decoded[i] = (rawSfnt[i] as number) ^ EOT_XOR_KEY;
    }
    return { sfnt: decoded };
  }
  return { sfnt: rawSfnt };
}

function guidFromFontRef(path: string, fontKey: string | undefined): string | undefined {
  if (fontKey !== undefined) {
    const hex = fontKey.replace(/[^0-9a-fA-F]/g, '');
    if (hex.length === 32) return fontKey;
  }
  const base = path.slice(path.lastIndexOf('/') + 1);
  const m = GUID_IN_NAME.exec(base);
  return m?.[0];
}

function compactPptxEmbedded(slots: PptxSlotMap): FontDescriptor['embedded'] | undefined {
  const out: PptxSlotMap = {};
  for (const [, field] of PPTX_FONT_SLOTS) {
    const v = slots[field];
    if (v !== undefined) out[field] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function mergePptxEmbeddedFonts(base: readonly FontDescriptor[], extra: readonly FontDescriptor[]): FontDescriptor[] {
  if (extra.length === 0) return [...base];
  const out: FontDescriptor[] = base.map((f) => ({ ...f }));
  for (const e of extra) {
    const i = out.findIndex((f) => f.name === e.name);
    if (i === -1) {
      out.push(e);
      continue;
    }
    const cur = out[i] as FontDescriptor;
    const embedded = compactPptxEmbedded({ ...e.embedded, ...cur.embedded });
    out[i] = {
      ...cur,
      ...(cur.panose1 === undefined && e.panose1 !== undefined ? { panose1: e.panose1 } : {}),
      ...(embedded !== undefined ? { embedded } : {}),
    };
  }
  return out;
}

/** Reads `p:embeddedFontLst` (ECMA-376 §19.2.1.11) and extracts font parts via presentation rels. */
function extractPptxEmbeddedFonts(
  root: XmlElement,
  archive: Archive,
  rels: RelationshipSet,
  assets: Record<string, AssetEntry>,
  diagnostics: DiagnosticCollector,
  part: string,
): FontDescriptor[] {
  const lst = childElements(root, PML_NS, 'embeddedFontLst')[0];
  if (lst === undefined) return [];

  const pathToAssetId = new Map<string, string>();
  let nextIndex = 0;
  const out: FontDescriptor[] = [];

  const decodeFontPart = (path: string, raw: Uint8Array, fontKey: string | undefined): Uint8Array | undefined => {
    let bytes = raw;
    const guid = guidFromFontRef(path, fontKey);
    if (guid !== undefined) {
      try {
        bytes = deobfuscateOdttf(bytes, guid);
      } catch (error) {
        diagnostics.warn(
          'EMBEDDED_FONT',
          path,
          `Embedded font GUID deobfuscation failed: ${error instanceof Error ? error.message : String(error)}`,
          'p:embeddedFont',
        );
        return undefined;
      }
    }
    if (pptxFontMime(bytes) !== undefined) return bytes;
    const eot = unwrapUncompressedEot(bytes);
    if (eot === undefined) {
      diagnostics.warn('EMBEDDED_FONT', path, 'Embedded font has unrecognized or corrupt magic', 'p:embeddedFont');
      return undefined;
    }
    if ('compressed' in eot) {
      diagnostics.warn('EMBEDDED_FONT', path, 'Compressed MTX EOT is not supported', 'p:embeddedFont');
      return undefined;
    }
    if (pptxFontMime(eot.sfnt) === undefined) {
      diagnostics.warn('EMBEDDED_FONT', path, 'Unwrapped EOT does not contain a valid SFNT font', 'p:embeddedFont');
      return undefined;
    }
    return eot.sfnt;
  };

  for (const embed of childElements(lst, PML_NS, 'embeddedFont')) {
    const fontEl = childElements(embed, PML_NS, 'font')[0];
    const typeface = getAttr(fontEl, null, 'typeface') ?? getAttrLocal(fontEl, 'typeface');
    if (typeface === undefined || typeface === '') continue;
    const panose = getAttr(fontEl, null, 'panose') ?? getAttrLocal(fontEl, 'panose');
    const slots: PptxSlotMap = {};

    for (const [elName, field] of PPTX_FONT_SLOTS) {
      const slotEl = childElements(embed, PML_NS, elName)[0];
      if (slotEl === undefined) continue;
      const rid = getAttr(slotEl, NS.r, 'id') ?? getAttrLocal(slotEl, 'id');
      if (rid === undefined || rid === '') continue;
      const rel = rels.byId.get(rid);
      if (rel === undefined || rel.targetMode === 'External' || rel.partPath === undefined) {
        diagnostics.warn('EMBEDDED_FONT', part, `Embedded font relationship ${rid} could not be resolved`, 'p:embeddedFont');
        continue;
      }
      const path = rel.partPath;
      const existing = pathToAssetId.get(path);
      if (existing !== undefined) {
        slots[field] = existing;
        continue;
      }
      if (!hasPart(archive, path)) {
        diagnostics.warn('MISSING_PART', path, `Embedded font part ${path} is missing`, 'p:embeddedFont');
        continue;
      }
      const raw = getPartBytes(archive, path);
      if (raw.length > MAX_PPTX_FONT_BYTES) {
        diagnostics.warn('EMBEDDED_FONT', path, `Embedded font exceeds ${MAX_PPTX_FONT_BYTES} bytes`, 'p:embeddedFont');
        continue;
      }
      const fontKey = getAttrLocal(slotEl, 'fontKey') ?? getAttr(slotEl, null, 'fontKey');
      const bytes = decodeFontPart(path, raw, fontKey);
      if (bytes === undefined) continue;
      const mime = pptxFontMime(bytes);
      if (mime === undefined) continue;
      const id = `pptx-font-${nextIndex}`;
      nextIndex += 1;
      const fileName = path.slice(path.lastIndexOf('/') + 1);
      assets[id] = { id, mimeType: mime, bytes, fileName };
      pathToAssetId.set(path, id);
      slots[field] = id;
    }

    const embedded = compactPptxEmbedded(slots);
    if (embedded === undefined) continue;
    out.push({
      name: typeface,
      ...(panose !== undefined && panose.trim() !== '' ? { panose1: panose.trim() } : {}),
      embedded,
    });
  }
  return out;
}

function collectText(blocks: readonly BlockNode[] | undefined, detector: ScriptDetector): void {
  if (blocks === undefined) return;
  for (const b of blocks) {
    if (b.kind === 'paragraph') {
      for (const n of b.children) {
        if (n.kind === 'text') detector.add(n.text);
        else if (n.kind === 'hyperlink') {
          for (const c of n.children) if (c.kind === 'text') detector.add(c.text);
        } else if (n.kind === 'field') {
          detector.add(n.fallbackText);
        }
      }
    } else if (b.kind === 'table') {
      for (const row of b.rows) {
        for (const cell of row.cells) collectText(cell.blocks, detector);
      }
    }
  }
}

/** `p:custShowLst/p:custShow`: slide references resolved through the presentation rels, unknown ones dropped. */
function parseCustomShows(root: XmlElement, presRels: RelationshipSet, deckParts: readonly string[]): PresentationCustomShow[] {
  const lst = childElements(root, PML_NS, 'custShowLst')[0];
  if (lst === undefined) return [];
  const out: PresentationCustomShow[] = [];
  for (const show of childElements(lst, PML_NS, 'custShow')) {
    const name = getAttr(show, null, 'name') ?? '';
    const idRaw = getAttr(show, null, 'id');
    const id = idRaw === undefined ? Number.NaN : Number(idRaw);
    const sldLst = childElements(show, PML_NS, 'sldLst')[0];
    const refs: string[] = [];
    for (const sld of sldLst === undefined ? [] : childElements(sldLst, PML_NS, 'sld')) {
      const part = presRels.byId.get(getAttr(sld, NS.r, 'id') ?? '')?.partPath;
      if (part !== undefined) refs.push(part);
    }
    const kept = filterCustomShowSlides(deckParts, refs);
    out.push({
      ...(Number.isSafeInteger(id) ? { id } : {}),
      name,
      slideIndices: kept.map((part) => deckParts.indexOf(part)),
    });
  }
  return out;
}

function optionalBool(raw: string | undefined): boolean | null {
  return raw === undefined ? null : parseOnOffToken(raw);
}

/** `ppt/presProps.xml` `p:showPr`: playback mode, loop and slide selection. */
function parseShowSettings(
  presProps: XmlElement,
  customShows: readonly PresentationCustomShow[],
  slideCount: number,
): PresentationShowSettings {
  const showPr = childElements(presProps, PML_NS, 'showPr')[0];
  const child = (name: string): XmlElement | undefined => (showPr === undefined ? undefined : childElements(showPr, PML_NS, name)[0]);
  const kioskEl = child('kiosk');
  const mode: ShowMode = resolveShowMode(child('present') !== undefined, child('browse') !== undefined, kioskEl !== undefined);
  const loopAttr = optionalBool(getAttr(showPr, null, 'loop'));
  const showNarration = optionalBool(getAttr(showPr, null, 'showNarration'));
  const showAnimation = optionalBool(getAttr(showPr, null, 'showAnimation'));
  const useTimings = optionalBool(getAttr(showPr, null, 'useTimings'));
  const restartRaw = getAttr(kioskEl, null, 'restart');
  const restart = restartRaw === undefined ? Number.NaN : Number(restartRaw);
  const kioskRestartMs = mode === 'kiosk' ? (Number.isFinite(restart) && restart >= 0 ? restart : DEFAULT_KIOSK_RESTART_MS) : undefined;

  let slideRange: { start: number; end: number } | undefined;
  const sldRg = child('sldRg');
  if (sldRg !== undefined) {
    const nums = resolveSlideRange(slideCount, parseIntAttr(sldRg, 'st', null), parseIntAttr(sldRg, 'end', null));
    const first = nums[0];
    const last = nums[nums.length - 1];
    if (first !== undefined && last !== undefined) slideRange = { start: first, end: last };
  }

  let activeCustomShowName: string | undefined;
  const custSel = child('custShow');
  if (custSel !== undefined) {
    const selId = Number(getAttr(custSel, null, 'id'));
    activeCustomShowName = customShows.find((s) => s.id === selId)?.name;
  }

  return {
    mode,
    loop: resolveShowLoop(loopAttr, mode),
    ...(showNarration !== null ? { showNarration } : {}),
    ...(showAnimation !== null ? { showAnimation } : {}),
    ...(useTimings !== null ? { useTimings } : {}),
    ...(kioskRestartMs !== undefined ? { kioskRestartMs } : {}),
    ...(activeCustomShowName !== undefined ? { activeCustomShowName } : {}),
    ...(slideRange !== undefined ? { slideRange } : {}),
  };
}

export function parsePptx(bytes: Uint8Array, options: ParseOptions = {}): PresentationIR {
  return parsePptxArchive(readArchive(bytes, options.limits), options);
}

export function parsePptxArchive(archive: Archive, options: ParseOptions = {}): PresentationIR {
  const diagnostics = new DiagnosticCollector();
  const rootRels = readRelationships(archive, '');
  const mainPath = firstRelOfType(rootRels, '/officeDocument')?.partPath ?? PRESENTATION_FALLBACK;
  if (!hasPart(archive, mainPath)) {
    throw new DocumentParseError('MISSING_PART', `Missing presentation part: ${mainPath}`, { part: mainPath });
  }
  if (hasPart(archive, '[Content_Types].xml')) {
    const type = parseContentTypes(archive).contentTypeOf(mainPath);
    if (type !== undefined && !type.includes('presentationml') && !type.includes('ms-powerpoint')) {
      throw new DocumentParseError('UNSUPPORTED_FORMAT', `Main part ${mainPath} is not PresentationML (${type})`, {
        part: mainPath,
      });
    }
  }

  const presRels = readRelationships(archive, mainPath);
  const themePath = partOf(archive, presRels, '/theme', 'ppt/theme/theme1.xml');
  let theme: Theme | undefined;
  if (themePath !== undefined) {
    try {
      theme = parseTheme(getPartText(archive, themePath), themePath);
    } catch (error) {
      if (!(error instanceof DocumentParseError)) throw error;
      diagnostics.warn(error.code, themePath, `Theme could not be parsed: ${error.message}`);
    }
  }

  const root = parseXml(getPartText(archive, mainPath), mainPath);
  const sldSz = childElements(root, PML_NS, 'sldSz')[0];
  const cx = parseIntAttr(sldSz, 'cx', null);
  const cy = parseIntAttr(sldSz, 'cy', null);
  const slideWidthPt = cx !== undefined && cx > 0 ? emuToPt(cx) : DEFAULT_SLIDE_WIDTH_PT;
  const slideHeightPt = cy !== undefined && cy > 0 ? emuToPt(cy) : DEFAULT_SLIDE_HEIGHT_PT;

  const slideIds: string[] = [];
  const slideRids: string[] = [];
  const sldIdLst = childElements(root, PML_NS, 'sldIdLst')[0];
  if (sldIdLst !== undefined) {
    for (const sldId of childElements(sldIdLst, PML_NS, 'sldId')) {
      const rid = getAttr(sldId, NS.r, 'id');
      if (rid === undefined) continue;
      const rel = presRels.byId.get(rid);
      if (rel?.partPath === undefined || !hasPart(archive, rel.partPath)) {
        diagnostics.warn(
          'MISSING_PART',
          rel?.partPath ?? mainPath,
          `Slide relationship ${rid} references a missing slide part`,
          'p:sldId',
        );
        continue;
      }
      slideIds.push(rel.partPath);
      slideRids.push(rid);
    }
  }

  const assets: Record<string, AssetEntry> = {};
  const fontNames = new Set<string>();
  const slidePartToNumber = new Map<string, number>();
  slideIds.forEach((path, i) => {
    if (!slidePartToNumber.has(path)) slidePartToNumber.set(path, i + 1);
  });
  const ctxBase: CtxBase = { archive, diagnostics, assets, fontNames, slidePartToNumber, slideCount: slideIds.length };

  const defaultsCtx: TextParseContext = {
    theme,
    rels: presRels,
    partPath: mainPath,
    diagnostics,
    fonts: fontNames,
    colorMap: {},
    defaults: undefined,
  };
  const defaults = parseLevelStyles(childElements(root, PML_NS, 'defaultTextStyle')[0], defaultsCtx);
  const cache = new InheritanceCache({ archive, diagnostics, fontNames, presentationTheme: theme, defaults });
  const authors = loadCommentAuthors(archive, presRels, diagnostics);
  const slides: SlideNode[] = slideIds.map((path, index) =>
    parseSlide(path, slideRids[index] ?? `slide${index + 1}`, theme, index, ctxBase, cache, defaults, authors),
  );
  const customShows = parseCustomShows(root, presRels, slideIds);
  const presPropsPath = partOf(archive, presRels, '/presProps', 'ppt/presProps.xml');
  let showSettings: PresentationShowSettings | undefined;
  if (presPropsPath !== undefined) {
    try {
      showSettings = parseShowSettings(parseXml(getPartText(archive, presPropsPath), presPropsPath), customShows, slideIds.length);
    } catch (error) {
      if (!(error instanceof DocumentParseError)) throw error;
      diagnostics.warn(error.code, presPropsPath, `Presentation properties could not be parsed: ${error.message}`);
    }
  }

  const metadata = readMetadata(archive, rootRels, diagnostics);
  const fonts = mergePptxEmbeddedFonts(
    buildFonts(fontNames, theme),
    options.extractEmbeddedFonts === false
      ? []
      : extractPptxEmbeddedFonts(root, archive, presRels, assets, diagnostics, mainPath),
  );

  const detector = new ScriptDetector();
  for (const slide of slides) {
    for (const el of slide.elements) {
      const c = el.content;
      if (c.type === 'text') collectText(c.blocks, detector);
      else if (c.type === 'table') collectText(c.table.rows.flatMap((r) => r.cells.flatMap((cell) => cell.blocks)), detector);
    }
    collectText(slide.speakerNotes, detector);
  }

  const draft: PresentationIR = {
    kind: 'presentation',
    format: 'pptx',
    metadata,
    fonts,
    detectedScripts: detector.result(),
    assets,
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
    for (const v of violations) diagnostics.error('IR_INVARIANT', mainPath, v);
  }

  return { ...draft, diagnostics: diagnostics.toArray() };
}