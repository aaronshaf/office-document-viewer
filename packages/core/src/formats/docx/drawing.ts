import { readRelationships } from '../../archive/opc.js';
import { getPartBytes, hasPart, tryGetPartText } from '../../archive/zip.js';
import type { AnchorAxis, AnchoredPlacement, ChartNode, ImageNode } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, firstChild, getAttr, getAttrLocal, textContent, type XmlElement } from '../../xml/parser.js';
import { transcodeMetafileToSvg } from '../ooxml/metafileToSvg.js';
import { emuToPt } from '../ooxml/units.js';
import { blipRefCandidates, findLineSketchStyleProps, findModel3D, looksLikeSvg, parseModel3D, perturbSvgPathSketchy } from '../ooxml/model3dAndSketchy.js';
import {
  blipAlphaModFixOpacity,
  custGeomToPath,
  parseColorChild,
  parseSolidFill,
  presetGeomToPath,
  resolveEffectiveLine,
  resolveFillRef,
} from '../pptx/shapes.js';
import type { DocxContext } from './context.js';
import { DEFAULT_PAGE_SETUP } from '../../defaults.js';
import { parseChartPartDetailed } from './chart.js';
import { CHARTEX_NS, isChartExXml, parseChartExPartDetailed } from './chartEx.js';
import {
  parseWordprocessingCanvas,
  parseWordprocessingShape,
  parseWp14AnchorExtensions,
  resolveWp14PctOffsetFraction,
  resolveWp14RelativeSizePt,
  type WordprocessingCanvas,
  type WordprocessingDrawingChild,
  type WordprocessingGroup,
  type WordprocessingShape,
} from './drawingCanvas.js';
import { blipEffectsToSvgFilter } from '../ooxml/dmlEffects.js';
import {
  loadSmartArtPartsFromGraphicData,
  parseSmartArtDiagram,
  registerSmartArtSvgAsset,
} from '../ooxml/smartArt.js';
import { hoistVmlTextboxFromPict, hoistWpsShapesFromDrawing } from './textbox.js';

const EXT_MIME: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  emf: 'image/x-emf',
  wmf: 'image/x-wmf',
};

/** Determines an image MIME type from magic bytes, falling back to the file extension. */
export function detectImageMime(bytes: Uint8Array, fileName: string): string {
  const b = bytes;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
    return 'image/webp';
  }
  const dot = fileName.lastIndexOf('.');
  const ext = dot === -1 ? '' : fileName.slice(dot + 1).toLowerCase();
  return EXT_MIME[ext] ?? 'application/octet-stream';
}

const METAFILE_MIME: ReadonlySet<string> = new Set(['image/x-wmf', 'image/wmf', 'image/x-emf', 'image/emf']);

/**
 * Detects the MIME type of an image part and, for Windows metafiles (WMF/EMF), transcodes the bytes to SVG so every
 * browser can paint them. Corrupt or unsupported metafiles keep their original bytes and MIME type.
 */
export function prepareImageBytes(bytes: Uint8Array, fileName: string): { readonly mimeType: string; readonly bytes: Uint8Array } {
  const mimeType = detectImageMime(bytes, fileName);
  if (METAFILE_MIME.has(mimeType) || mimeType === 'application/octet-stream') {
    const svg = transcodeMetafileToSvg(bytes, mimeType);
    if (svg !== undefined) return { mimeType: 'image/svg+xml', bytes: svg };
  }
  return { mimeType, bytes };
}

/**
 * Loads the image related by `relId` into `ctx.assets` (deduplicated by part path) and returns its asset id.
 */
export function loadImageAsset(ctx: DocxContext, relId: string): string | undefined {
  const rel = ctx.rels.byId.get(relId);
  if (rel === undefined) {
    ctx.diagnostics.warn('MISSING_RELATIONSHIP', ctx.partPath, `Image relationship ${relId} not found`);
    return undefined;
  }
  if (rel.targetMode === 'External' || rel.partPath === undefined) {
    ctx.diagnostics.warn('EXTERNAL_IMAGE', ctx.partPath, 'Linked (external) images are not loaded');
    return undefined;
  }
  const path = rel.partPath;
  const id = `img:${path}`;
  if (ctx.assets[id] !== undefined) return id;
  if (!hasPart(ctx.archive, path)) {
    ctx.diagnostics.warn('MISSING_PART', ctx.partPath, `Image part ${path} is missing`);
    return undefined;
  }
  const bytes = getPartBytes(ctx.archive, path);
  const fileName = path.slice(path.lastIndexOf('/') + 1);
  const prepared = prepareImageBytes(bytes, fileName);
  ctx.assets[id] = { id, mimeType: prepared.mimeType, bytes: prepared.bytes, fileName };
  return id;
}

/** Safe inline SVG `<filter>` defs for blip `a:lum` / `a:grayscl` / duotone transforms. */
export function docxBlipFilterDefs(blip: XmlElement | undefined, ctx: DocxContext): string | undefined {
  return blipEffectsToSvgFilter(blip, 'docxblip', (holder) => parseColorChild(holder, ctx.theme))?.defs;
}

/**
 * Prefers `asvg:svgBlip` over the raster fallback on `a:blip` (MS-ODRAWXML §2.26). The SVG is used only when its part is
 * present, readable and actually SVG; a missing part, an unreachable `r:link` or undecodable bytes fall back to the
 * parent raster blip.
 */
export function blipEmbedId(blip: XmlElement | undefined, ctx: DocxContext): string | undefined {
  if (blip === undefined) return undefined;
  const candidates = blipRefCandidates(blip);
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i]!;
    const hasLaterCandidate = i < candidates.length - 1;
    if (cand.isSvg) {
      const rel = ctx.rels.byId.get(cand.relId);
      // An unreachable external SVG link, or a missing relationship, silently yields to the raster fallback.
      if (hasLaterCandidate && (cand.isExternal || rel === undefined || rel.targetMode === 'External' || rel.partPath === undefined)) continue;
      const id = loadImageAsset(ctx, cand.relId);
      if (id === undefined) continue;
      const asset = ctx.assets[id];
      if (hasLaterCandidate && asset !== undefined && !(asset.mimeType === 'image/svg+xml' && looksLikeSvg(asset.bytes))) continue;
      return id;
    }
    const id = loadImageAsset(ctx, cand.relId);
    if (id !== undefined) return id;
  }
  return undefined;
}

/** `a:srcRect` (1/1000 of a percent per side) of the picture's `a:blipFill`, clamped to 0..95%. */
export function parseSrcRectCrop(blipFill: XmlElement | undefined): ImageNode['crop'] | undefined {
  const rect = blipFill === undefined ? undefined : firstChild(blipFill, NS.a, 'srcRect');
  if (rect === undefined) return undefined;
  const side = (name: string): number => {
    const n = Number(getAttr(rect, null, name));
    return Number.isFinite(n) ? Math.max(0, Math.min(95, n / 1000)) : 0;
  };
  const crop = { topPct: side('t'), rightPct: side('r'), bottomPct: side('b'), leftPct: side('l') };
  return crop.topPct > 0 || crop.rightPct > 0 || crop.bottomPct > 0 || crop.leftPct > 0 ? crop : undefined;
}

/**
 * Floating-figure layout from `wp:anchor`. Extra `offsetXPt` / `offsetYPt` fields are the ODF-compatible
 * CSS-float margins the renderer already honours (not on the published `ImageNode.layout` type).
 */
type FloatingLayout = NonNullable<ImageNode['layout']> & {
  readonly offsetXPt?: number;
  readonly offsetYPt?: number;
};

const roundPt2 = (n: number): number => Math.round(n * 100) / 100;

const attrOn = (v: string | undefined): boolean => v === '1' || v === 'true';

/**
 * Maps ECMA-376 `ST_RelFromH` / `ST_RelFromV` onto the two boxes {@link AnchorAxis} can represent.
 * `column` is the text column (the margin box in a single-column section); the named margin sides
 * collapse to the margin box. Paragraph / line / character references cannot be expressed here.
 */
function mapRelFrom(from: string | undefined, axis: 'H' | 'V'): 'page' | 'margin' | undefined {
  if (from === 'page') return 'page';
  if (from === 'margin') return 'margin';
  if (axis === 'H' && (from === 'column' || from === 'leftMargin' || from === 'rightMargin' || from === 'insideMargin' || from === 'outsideMargin')) {
    return 'margin';
  }
  if (axis === 'V' && (from === 'topMargin' || from === 'bottomMargin' || from === 'insideMargin' || from === 'outsideMargin')) {
    return 'margin';
  }
  return undefined;
}

function maxDistEmu(anchor: XmlElement, wrapEl: XmlElement | undefined): number {
  let max = 0;
  for (const name of ['distL', 'distR', 'distT', 'distB'] as const) {
    max = Math.max(max, emuAttr(anchor, name));
    if (wrapEl !== undefined) max = Math.max(max, emuAttr(wrapEl, name));
  }
  return max;
}

function posOffsetPt(holder: XmlElement | undefined): number | undefined {
  const el = holder === undefined ? undefined : firstChild(holder, NS.wp, 'posOffset');
  if (el === undefined) return undefined;
  const emu = Number(textContent(el).trim());
  if (!Number.isFinite(emu)) return undefined;
  return roundPt2(emuToPt(emu));
}

/** Wrap mode, alignment, wrap distance and CSS-float offsets of a `wp:anchor` (undefined when it carries none). */
export function parseAnchorLayout(anchor: XmlElement): FloatingLayout | undefined {
  let wrap: FloatingLayout['wrap'] | undefined;
  let wrapPolygon: Array<readonly [number, number]> | undefined;
  let wrapEl: XmlElement | undefined;
  for (const child of anchor.children) {
    if (child.type !== 'element' || child.ns !== NS.wp) continue;
    if (child.localName === 'wrapSquare') {
      wrap = 'square';
      wrapEl = child;
      break;
    }
    if (child.localName === 'wrapTight' || child.localName === 'wrapThrough') {
      wrap = 'tight';
      wrapEl = child;
      wrapPolygon = parseWrapPolygon(child);
      break;
    }
    if (child.localName === 'wrapTopAndBottom') {
      wrap = 'topAndBottom';
      wrapEl = child;
      break;
    }
    if (child.localName === 'wrapNone') {
      wrap = 'none';
      wrapEl = child;
      break;
    }
  }
  const positionH = firstChild(anchor, NS.wp, 'positionH');
  const alignEl = positionH === undefined ? undefined : firstChild(positionH, NS.wp, 'align');
  const alignText = alignEl === undefined ? undefined : textContent(alignEl).trim();
  let align: 'left' | 'center' | 'right' | undefined =
    alignText === 'left' || alignText === 'center' || alignText === 'right' ? alignText : undefined;
  const hOffsetPt = posOffsetPt(positionH);
  // ECMA-376 §20.4.2.10: Word typically writes <wp:posOffset> instead of <wp:align> on wrapped
  // floats (e.g. left-floated figures with posOffset≈0 from column/margin).
  if (align === undefined && (wrap === 'square' || wrap === 'tight') && hOffsetPt !== undefined) {
    const relFrom = getAttr(positionH, null, 'relativeFrom') ?? 'column';
    const leftThresh = relFrom === 'page' ? 160 : 100;
    const rightThresh = relFrom === 'page' ? 290 : 220;
    if (hOffsetPt <= leftThresh) align = 'left';
    else if (hOffsetPt >= rightThresh) align = 'right';
  }
  let offsetXPt: number | undefined;
  if ((wrap === 'square' || wrap === 'tight') && hOffsetPt !== undefined && hOffsetPt !== 0 && align !== 'right' && align !== 'center') {
    offsetXPt = hOffsetPt;
  }
  const vOffsetPt = posOffsetPt(firstChild(anchor, NS.wp, 'positionV'));
  let offsetYPt: number | undefined;
  if ((wrap === 'square' || wrap === 'tight') && vOffsetPt !== undefined && vOffsetPt !== 0) {
    offsetYPt = vOffsetPt;
  }
  // A centered `wp:wrapNone` (or a centered anchor without an explicit wrap) is a block-level figure
  // when we cannot place it out of flow via {@link ImageNode.anchor}.
  const effectiveWrap: FloatingLayout['wrap'] | undefined =
    wrap === 'none' && align === 'center' ? 'topAndBottom' : (wrap ?? (align === 'center' ? 'topAndBottom' : undefined));
  const behindText = attrOn(getAttr(anchor, null, 'behindDoc'));
  // Offset-only `wrapNone` in front of the text (behindDoc=0) stays a true inline fallback: existing
  // tests pin `layout` as absent. Behind-text overlays still record `wrap: 'none'`.
  if (effectiveWrap === 'none' && align === undefined && !behindText) return undefined;
  if (effectiveWrap === undefined) return undefined;
  const distEmu = maxDistEmu(anchor, wrapEl);
  const wrapDistancePt = distEmu > 0 ? roundPt2(emuToPt(distEmu)) : 0;
  const includeDist =
    wrapDistancePt > 0 && (wrapPolygon !== undefined || effectiveWrap === 'square' || effectiveWrap === 'tight');
  return {
    wrap: effectiveWrap,
    ...(align !== undefined && effectiveWrap !== 'none' ? { align } : {}),
    ...(wrapPolygon !== undefined ? { wrapPolygon } : {}),
    ...(includeDist ? { wrapDistancePt } : {}),
    ...(behindText ? { behindText: true } : {}),
    ...(offsetXPt !== undefined ? { offsetXPt } : {}),
    ...(offsetYPt !== undefined ? { offsetYPt } : {}),
  };
}

function emuAttr(el: XmlElement, name: string): number {
  const n = Number(getAttr(el, null, name));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** `wp:wrapPolygon` (0..21600 space) → vertices normalized to 0..1; needs >= 3 distinct points. */
function parseWrapPolygon(wrapEl: XmlElement): Array<readonly [number, number]> | undefined {
  const poly = firstChild(wrapEl, NS.wp, 'wrapPolygon');
  if (poly === undefined) return undefined;
  const pts: Array<readonly [number, number]> = [];
  const seen = new Set<string>();
  for (const c of poly.children) {
    if (c.type !== 'element' || c.ns !== NS.wp || (c.localName !== 'start' && c.localName !== 'lineTo')) continue;
    const x = Number(getAttr(c, null, 'x'));
    const y = Number(getAttr(c, null, 'y'));
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const clamp = (v: number): number => Math.max(0, Math.min(1, v / 21600));
    const pt: readonly [number, number] = [Math.round(clamp(x) * 10000) / 10000, Math.round(clamp(y) * 10000) / 10000];
    pts.push(pt);
    seen.add(`${pt[0]},${pt[1]}`);
  }
  return seen.size >= 3 ? pts : undefined;
}

/** Extent (pt), alt text and title of a `wp:inline` / `wp:anchor`. */
function readDrawingMeta(container: XmlElement): { widthPt?: number; heightPt?: number; alt: string; title: string | undefined } {
  const extent = findDescendant(container, NS.wp, 'extent');
  const cx = Number(getAttr(extent, null, 'cx'));
  const cy = Number(getAttr(extent, null, 'cy'));
  const wp14 = parseWp14AnchorExtensions(container);
  let widthPt = Number.isFinite(cx) && cx > 0 ? emuToPt(cx) : undefined;
  let heightPt = Number.isFinite(cy) && cy > 0 ? emuToPt(cy) : undefined;
  // `wp14:sizeRelH` / `sizeRelV` supply the box when `wp:extent` is zero or omitted (relative sizing).
  if (widthPt === undefined && wp14.sizeRelH !== undefined) {
    widthPt = resolveWp14RelativeSizePt(wp14.sizeRelH.pctWidth, wp14.sizeRelH.relativeFrom, 'H', DEFAULT_PAGE_SETUP);
  }
  if (heightPt === undefined && wp14.sizeRelV !== undefined) {
    heightPt = resolveWp14RelativeSizePt(wp14.sizeRelV.pctHeight, wp14.sizeRelV.relativeFrom, 'V', DEFAULT_PAGE_SETUP);
  }
  const docPr = findDescendant(container, NS.wp, 'docPr');
  const descr = getAttr(docPr, null, 'descr');
  const title = getAttr(docPr, null, 'title');
  const name = getAttr(docPr, null, 'name');
  const alt = descr !== undefined && descr !== '' ? descr : title !== undefined && title !== '' ? title : (name ?? '');
  return {
    ...(widthPt !== undefined ? { widthPt } : {}),
    ...(heightPt !== undefined ? { heightPt } : {}),
    alt,
    title,
  };
}

/** `c:chart r:id` → chart part → `ChartNode` (or a warning when the part cannot be read). */
function parseChartDrawing(chartRef: XmlElement, container: XmlElement | undefined, ctx: DocxContext): ChartNode | undefined {
  const rid = getAttr(chartRef, NS.r, 'id');
  const rel = rid === undefined ? undefined : ctx.rels.byId.get(rid);
  const xml = rel?.partPath === undefined || rel.targetMode === 'External' ? undefined : tryGetPartText(ctx.archive, rel.partPath);
  if (rel?.partPath === undefined || xml === undefined) {
    ctx.diagnostics.warn('MISSING_PART', ctx.partPath, `Chart part for ${rid ?? 'c:chart'} is missing`, 'c:chart');
    return undefined;
  }
  const meta = container === undefined ? undefined : readDrawingMeta(container);
  const chartRels = readRelationships(ctx.archive, rel.partPath);
  const chartCtx: DocxContext = { ...ctx, partPath: rel.partPath, rels: chartRels };
  const chartMeta = {
    partPath: rel.partPath,
    ...(meta?.widthPt !== undefined ? { widthPt: meta.widthPt } : {}),
    ...(meta?.heightPt !== undefined ? { heightPt: meta.heightPt } : {}),
    ...(meta !== undefined && meta.alt !== '' ? { alt: meta.alt } : {}),
    ...(meta?.title !== undefined && meta.title !== '' ? { title: meta.title } : {}),
    resolveImage: (embedId: string) => loadImageAsset(chartCtx, embedId),
  };
  // A `cx:chartSpace` part (MS-ODRAWXML ChartEx) is reached through the same `c:chart` / `cx:chart` r:id reference.
  const chartEx = isChartExXml(xml);
  const parsed = chartEx ? parseChartExPartDetailed(xml, ctx.theme, chartMeta) : parseChartPartDetailed(xml, ctx.theme, chartMeta);
  if (parsed === undefined) {
    ctx.diagnostics.warn('UNSUPPORTED_DRAWING', ctx.partPath, 'Unsupported drawing content (chart type)', 'w:drawing');
    return undefined;
  }
  if (parsed.kinds.length > 2) {
    ctx.diagnostics.info('CHART_COMBO_SIMPLIFIED', ctx.partPath, `Combo chart (${parsed.kinds.join(' + ')}) is shown as ${parsed.kinds[0]} plus one overlay chart type`, 'c:plotArea');
  }
  return parsed.node;
}

/**
 * Parses a `w:drawing` into an `ImageNode` or native `ChartNode`. Group shapes, text-box shapes and SmartArt text
 * are hoisted as blocks after the host paragraph (producing `undefined`); other shape content is reported as a diagnostic.
 */
export function parseDrawing(drawing: XmlElement, ctx: DocxContext): ImageNode | ChartNode | undefined {
  const graphicData = findDescendant(drawing, NS.a, 'graphicData');
  // `c:chart` (ECMA-376 §21.2.2.27) or the ChartEx `cx:chart` reference (MS-ODRAWXML §2.24.3.4) carries the part r:id.
  const chartRef =
    graphicData === undefined
      ? undefined
      : (findDescendant(graphicData, NS.c, 'chart') ?? findDescendant(graphicData, CHARTEX_NS, 'chart'));
  if (chartRef !== undefined) {
    const chartContainer = findDescendant(drawing, NS.wp, 'inline') ?? findDescendant(drawing, NS.wp, 'anchor');
    return parseChartDrawing(chartRef, chartContainer, ctx);
  }

  if (graphicData !== undefined && findDescendant(graphicData, NS.dgm, 'relIds') !== undefined) {
    const container = findDescendant(drawing, NS.wp, 'inline') ?? findDescendant(drawing, NS.wp, 'anchor');
    const meta = readDrawingMeta(container ?? drawing);
    const parts = loadSmartArtPartsFromGraphicData(graphicData, ctx);
    const parsed = parseSmartArtDiagram({
      ...parts,
      widthPt: meta.widthPt ?? 400,
      heightPt: meta.heightPt ?? 300,
    });
    if (parsed === undefined) {
      ctx.diagnostics.warn('UNSUPPORTED_DRAWING', ctx.partPath, 'SmartArt data part could not be read', 'w:drawing');
      return undefined;
    }
    const assetId = registerSmartArtSvgAsset(ctx.assets, parsed.svg);
    const alt = meta.alt !== '' ? meta.alt : parsed.altList.join('; ');
    const anchorLayout = container?.localName === 'anchor' ? parseAnchorLayout(container) : undefined;
    const placement = container?.localName === 'anchor' ? parseFloatingPicturePlacement(container, meta) : undefined;
    const node: ImageNode = {
      kind: 'image',
      assetId,
      alt,
      altList: parsed.altList,
      ...(meta.title !== undefined && meta.title !== '' && meta.title !== alt ? { title: meta.title } : {}),
      ...(placement !== undefined
        ? { widthPt: 0, heightPt: 0, layout: layoutForPlacement(placement, anchorLayout), anchor: placement }
        : {
            ...(meta.widthPt !== undefined ? { widthPt: meta.widthPt } : {}),
            ...(meta.heightPt !== undefined ? { heightPt: meta.heightPt } : {}),
            ...(anchorLayout !== undefined ? { layout: anchorLayout } : {}),
          }),
    };
    return node;
  }

  const anchoredShape = parseAnchoredWpsShape(drawing, ctx);
  if (anchoredShape !== undefined) return anchoredShape;

  const hoistedTextbox = hoistWpsShapesFromDrawing(drawing, ctx);

  const canvasNode = renderWordprocessingCanvasDrawing(drawing, ctx);
  if (canvasNode !== undefined) return canvasNode;

  if (graphicData !== undefined && findDescendant(graphicData, NS.wpg, 'wgp') !== undefined) {
    // Group shapes are fully handled by the shape walker (textboxes, pictures, nested groups).
    if (!hoistedTextbox) {
      ctx.diagnostics.info('DECORATIVE_GROUP', ctx.partPath, 'Group shape without text or pictures was not rendered', 'wpg:wgp');
    }
    return undefined;
  }

  const container = findDescendant(drawing, NS.wp, 'inline') ?? findDescendant(drawing, NS.wp, 'anchor');
  if (container === undefined) {
    if (hoistedTextbox) return undefined;
    ctx.diagnostics.warn('UNSUPPORTED_DRAWING', ctx.partPath, 'Drawing without wp:inline or wp:anchor', 'w:drawing');
    return undefined;
  }
  // `am3d:model3d` (MS-ODRAWXML §2.31): no 3D pipeline here, so paint its pre-rasterized `raster/a:blip` snapshot.
  const model3dEl = graphicData === undefined ? undefined : findModel3D(graphicData);
  const model3d = model3dEl === undefined ? undefined : parseModel3D(model3dEl);
  const rasterBlip = model3dEl === undefined ? undefined : findDescendant(firstChild(model3dEl, NS.am3d, 'raster') ?? model3dEl, NS.a, 'blip');
  if (model3d !== undefined && rasterBlip === undefined) {
    ctx.diagnostics.warn('UNSUPPORTED_DRAWING', ctx.partPath, '3D model without a raster fallback image', 'am3d:model3d');
    return undefined;
  }
  const blip = rasterBlip ?? findDescendant(container, NS.a, 'blip');
  const assetId = blipEmbedId(blip, ctx);
  if (assetId === undefined) {
    if (hoistedTextbox) return undefined;
    const graphicData = findDescendant(container, NS.a, 'graphicData');
    const uri = getAttrLocal(graphicData, 'uri') ?? '';
    const kind = uri.endsWith('/chart') ? 'chart' : uri.endsWith('/diagram') ? 'smartart' : 'shape';
    ctx.diagnostics.warn('UNSUPPORTED_DRAWING', ctx.partPath, `Unsupported drawing content (${kind})`, 'w:drawing');
    return undefined;
  }
  if (assetId === undefined) return undefined;

  const { widthPt, heightPt, alt, title } = readDrawingMeta(container);

  const xfrm = findDescendant(container, NS.a, 'xfrm');
  const rot = Number(getAttr(xfrm, null, 'rot'));
  const isOn = (v: string | undefined): boolean => v === '1' || v === 'true';
  const flipH = isOn(getAttr(xfrm, null, 'flipH'));
  const flipV = isOn(getAttr(xfrm, null, 'flipV'));
  const blipFill = findDescendant(container, NS.pic, 'blipFill') ?? findDescendant(container, NS.a, 'blipFill');
  const crop = parseSrcRectCrop(blipFill);
  const blipOpacity = blipAlphaModFixOpacity(blip);
  const layout = container.localName === 'anchor' ? parseAnchorLayout(container) : undefined;
  const placement =
    container.localName === 'anchor'
      ? parseFloatingPicturePlacement(container, {
          ...(widthPt !== undefined ? { widthPt } : {}),
          ...(heightPt !== undefined ? { heightPt } : {}),
        })
      : undefined;
  if (container.localName === 'anchor' && floatingImageStillInlined(layout, placement)) {
    ctx.diagnostics.info('FLOATING_IMAGE_INLINED', ctx.partPath, 'Floating images are rendered inline', 'wp:anchor');
  }

  return {
    kind: 'image',
    assetId,
    alt,
    ...(title !== undefined && title !== '' && title !== alt ? { title } : {}),
    ...(placement !== undefined
      ? { widthPt: 0, heightPt: 0, layout: layoutForPlacement(placement, layout), anchor: placement }
      : {
          ...(widthPt !== undefined ? { widthPt } : {}),
          ...(heightPt !== undefined ? { heightPt } : {}),
          ...(layout !== undefined ? { layout } : {}),
        }),
    ...(Number.isFinite(rot) && rot !== 0 ? { rotationDeg: rot / 60000 } : {}),
    ...(flipH ? { flipH: true } : {}),
    ...(flipV ? { flipV: true } : {}),
    ...(crop !== undefined ? { crop } : {}),
    ...(blipOpacity !== undefined && blipOpacity < 0.9995 ? { opacity: blipOpacity } : {}),
  };
}


// ---------------------------------------------------------------------------
// Out-of-flow decorative shapes (wp:anchor + wp:wrapNone) and VML text watermarks
// ---------------------------------------------------------------------------


/** Longest decorative text (watermark) string turned into an SVG label. */
const MAX_WATERMARK_CHARS = 200;

const svgNum = (n: number): string => String(Math.round(n * 100) / 100);

/** FNV-1a hash of `text` as 8 hex digits: a deterministic asset id suffix. */
function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Registers generated SVG markup as a deduplicated asset and returns its id. */
function addGeneratedSvgAsset(ctx: DocxContext, svg: string): string {
  const id = `shape:${shortHash(svg)}`;
  if (ctx.assets[id] === undefined) {
    ctx.assets[id] = { id, mimeType: 'image/svg+xml', bytes: new TextEncoder().encode(svg), fileName: `${id.slice(6)}.svg` };
  }
  return id;
}

/** One `wp:positionH` / `wp:positionV` (or `wp14:pctPos*Offset`) → {@link AnchorAxis}; `undefined` for unsupported references. */
function parseAnchorAxis(anchor: XmlElement, axis: 'H' | 'V'): AnchorAxis | undefined {
  // The percentage form sits in an `mc:AlternateContent/mc:Choice Requires="wp14"` beside the EMU fallback; read either.
  const holders = [...findDescendants(anchor, NS.wp, axis === 'H' ? 'positionH' : 'positionV')];
  for (const holder of holders) {
    const from = mapRelFrom(getAttr(holder, null, 'relativeFrom'), axis);
    if (from === undefined) continue;
    const alignEl = firstChild(holder, NS.wp, 'align');
    if (alignEl !== undefined) {
      const v = textContent(alignEl).trim();
      const align = axis === 'H' ? ({ left: 'start', center: 'center', right: 'end' } as const)[v as 'left'] : ({ top: 'start', center: 'center', bottom: 'end' } as const)[v as 'top'];
      if (align !== undefined) return { relativeFrom: from, align };
      continue;
    }
    const pctEl = holder.children.find(
      (c): c is XmlElement => c.type === 'element' && c.ns === NS.wp14 && c.localName === (axis === 'H' ? 'pctPosHOffset' : 'pctPosVOffset'),
    );
    if (pctEl !== undefined) {
      const pct = Number(textContent(pctEl).trim());
      if (Number.isFinite(pct)) return { relativeFrom: from, offsetFraction: resolveWp14PctOffsetFraction(pct) };
    }
    const offEl = firstChild(holder, NS.wp, 'posOffset');
    if (offEl !== undefined) {
      const emu = Number(textContent(offEl).trim());
      if (Number.isFinite(emu)) return { relativeFrom: from, offsetPt: emuToPt(emu) };
    }
  }
  return undefined;
}

/**
 * Out-of-flow box for a `wp:anchor` + `wp:wrapNone` picture (ECMA-376 §20.4.2.3 / §20.4.2.15).
 * Square / tight / top-and-bottom wraps stay in the text flow via {@link ImageNode.layout}.
 */
function parseFloatingPicturePlacement(
  anchor: XmlElement,
  size: { readonly widthPt?: number; readonly heightPt?: number },
): AnchoredPlacement | undefined {
  if (findDescendant(anchor, NS.wp, 'wrapNone') === undefined) return undefined;
  const widthPt = size.widthPt;
  const heightPt = size.heightPt;
  if (widthPt === undefined || heightPt === undefined || widthPt <= 0 || heightPt <= 0) return undefined;
  const behindText = attrOn(getAttr(anchor, null, 'behindDoc'));
  // `simplePos="1"`: the `wp:simplePos` child is the page-relative EMU position (§20.4.2.3).
  if (attrOn(getAttr(anchor, null, 'simplePos'))) {
    const sp = firstChild(anchor, NS.wp, 'simplePos');
    const x = Number(getAttr(sp, null, 'x'));
    const y = Number(getAttr(sp, null, 'y'));
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return {
        widthPt,
        heightPt,
        horizontal: { relativeFrom: 'page', offsetPt: emuToPt(x) },
        vertical: { relativeFrom: 'page', offsetPt: emuToPt(y) },
        behindText,
      };
    }
  }
  const horizontal = parseAnchorAxis(anchor, 'H');
  const vertical = parseAnchorAxis(anchor, 'V');
  if (horizontal === undefined || vertical === undefined) return undefined;
  return { widthPt, heightPt, horizontal, vertical, behindText };
}

/** True when a `wp:anchor` picture is still painted in the text flow without a represented wrap/placement. */
function floatingImageStillInlined(layout: FloatingLayout | undefined, placement: AnchoredPlacement | undefined): boolean {
  if (placement !== undefined) return false;
  if (layout === undefined) return true;
  // Tight wrapping without alignment or a polygon is still a CSS-float fallback (Wave 28 pins this diagnostic).
  return layout.wrap === 'tight' && layout.align === undefined && layout.wrapPolygon === undefined;
}

function layoutForPlacement(placement: AnchoredPlacement, fallback?: FloatingLayout): FloatingLayout {
  const base = fallback ?? { wrap: 'none' as const, ...(placement.behindText ? { behindText: true } : {}) };
  return placement.behindText && base.behindText !== true ? { ...base, wrap: 'none', behindText: true } : { ...base, wrap: 'none' };
}

/** All descendants (document order) of `root` with the given namespace and local name. */
function findDescendants(root: XmlElement, ns: string, localName: string): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (el: XmlElement): void => {
    for (const c of el.children) {
      if (c.type !== 'element') continue;
      if (c.ns === ns && c.localName === localName) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}

type SvgPaint = { readonly defs: string; readonly fill: string; readonly fillOpacity?: number };

/** SVG paint for a `wps:spPr` / `wps:style` fill: solid, linear/radial gradient, or `undefined` (no fill / unsupported). */
function resolveShapeFill(spPr: XmlElement | undefined, style: XmlElement | undefined, ctx: DocxContext, wPt: number, hPt: number): SvgPaint | 'none' | undefined {
  const explicit = spPr === undefined ? [] : ['noFill', 'solidFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill'].filter((n) => childElements(spPr, NS.a, n).length > 0);
  if (explicit.includes('noFill')) return 'none';
  if (spPr !== undefined && explicit.includes('gradFill')) {
    const grad = childElements(spPr, NS.a, 'gradFill')[0]!;
    const stops: { pos: number; color: string }[] = [];
    for (const gs of childElements(firstChild(grad, NS.a, 'gsLst') ?? grad, NS.a, 'gs')) {
      const color = parseColorChild(gs, ctx.theme);
      const pos = Number(getAttr(gs, null, 'pos'));
      if (color !== undefined && Number.isFinite(pos)) stops.push({ pos: Math.max(0, Math.min(100_000, pos)) / 1000, color });
    }
    if (stops.length < 2) return undefined;
    stops.sort((a, b) => a.pos - b.pos);
    const stopXml = stops.map((st) => `<stop offset="${svgNum(st.pos)}%" stop-color="${st.color}"/>`).join('');
    if (childElements(grad, NS.a, 'path').length > 0) {
      return { defs: `<radialGradient id="g" gradientUnits="userSpaceOnUse" cx="${svgNum(wPt / 2)}" cy="${svgNum(hPt / 2)}" r="${svgNum(Math.hypot(wPt, hPt) / 2)}">${stopXml}</radialGradient>`, fill: 'url(#g)' };
    }
    // `a:lin@ang` is clockwise from the +x axis (§20.1.8.41); Word shapes without `a:lin` shade top-to-bottom (90°).
    const ang = Number(getAttr(childElements(grad, NS.a, 'lin')[0], null, 'ang'));
    const rad = ((Number.isFinite(ang) ? ang / 60_000 : 90) * Math.PI) / 180;
    const dx = Math.cos(rad);
    const dy = Math.sin(rad);
    const half = (Math.abs(wPt * dx) + Math.abs(hPt * dy)) / 2;
    const [cx, cy] = [wPt / 2, hPt / 2];
    return {
      defs: `<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="${svgNum(cx - dx * half)}" y1="${svgNum(cy - dy * half)}" x2="${svgNum(cx + dx * half)}" y2="${svgNum(cy + dy * half)}">${stopXml}</linearGradient>`,
      fill: 'url(#g)',
    };
  }
  if (spPr !== undefined && explicit.includes('solidFill')) {
    const color = parseSolidFill(spPr, ctx.theme);
    return color === undefined ? undefined : { defs: '', fill: color };
  }
  if (explicit.length > 0) return undefined; // blip / pattern / group fills are not drawn here
  const ref = resolveFillRef(style, ctx.theme);
  if (ref?.fill !== undefined && ref.fill !== 'none') return { defs: '', fill: ref.fill, ...(ref.fillOpacity !== undefined ? { fillOpacity: ref.fillOpacity } : {}) };
  return ref === undefined ? 'none' : undefined;
}

export type VmlProjectedPath = { readonly d: string; readonly fill: boolean; readonly stroke: boolean };

/** `w10:wrap` on a VML shape → {@link ImageNode.layout}. */
export function parseVmlW10Wrap(shape: XmlElement): ImageNode['layout'] | undefined {
  for (const child of shape.children) {
    if (child.type !== 'element' || child.ns !== NS.w10 || child.localName !== 'wrap') continue;
    const type = getAttr(child, null, 'type')?.trim();
    if (type === 'square') return { wrap: 'square' };
    if (type === 'tight') return { wrap: 'tight' };
    if (type === 'through') return { wrap: 'through' };
    if (type === 'topAndBottom') return { wrap: 'topAndBottom' };
    if (type === 'none') return { wrap: 'none' };
  }
  return undefined;
}

interface VmlDropShadow {
  readonly color: string;
  readonly dxPt: number;
  readonly dyPt: number;
  readonly opacity: number;
}

const vmlFlagOn = (v: string | undefined): boolean => v !== undefined && ['t', 'true', '1'].includes(v.trim().toLowerCase());

function parseVmlShadow(shape: XmlElement): VmlDropShadow | undefined {
  const shadow = firstChild(shape, NS.v, 'shadow');
  if (shadow === undefined || !vmlFlagOn(getAttr(shadow, null, 'on'))) return undefined;
  const color = vmlColorToHex(getAttr(shadow, null, 'color')) ?? '#808080';
  const off = (getAttr(shadow, null, 'offset') ?? '2pt,2pt').split(/[\s,]+/);
  const dxPt = vmlLengthToPt(off[0]) ?? 1.5;
  const dyPt = vmlLengthToPt(off[1] ?? off[0]) ?? 1.5;
  const opacity = vmlOpacity(getAttr(shadow, null, 'opacity')) ?? 0.45;
  return { color, dxPt, dyPt, opacity };
}

function parseVmlAdjustList(raw: string | undefined): number[] {
  if (raw === undefined || raw.trim() === '') return [];
  return raw.split(',').map((s) => Number(s.trim())).map((n) => (Number.isFinite(n) ? n : 0));
}

function vmlFormulaRef(token: string, adjust: readonly number[], prior: readonly number[]): number {
  if (token.startsWith('#')) return adjust[Number(token.slice(1))] ?? 0;
  if (token.startsWith('@')) return prior[Number(token.slice(1))] ?? 0;
  const n = Number(token);
  return Number.isFinite(n) ? n : 0;
}

/** Evaluate one `v:f/@eqn` (`val`, `sum`, `prod`, `mid`, `abs`, `min`, `max`, `if`). */
export function evaluateVmlFormula(eqn: string, adjust: readonly number[], prior: readonly number[]): number {
  const parts = eqn.trim().split(/\s+/).filter((p) => p !== '');
  if (parts.length === 0) return 0;
  const op = parts[0]!.toLowerCase();
  const arg = (i: number): number => vmlFormulaRef(parts[i] ?? '0', adjust, prior);
  switch (op) {
    case 'val':
      return arg(1);
    case 'sum':
      return arg(1) + arg(2);
    case 'prod':
      return arg(1) * arg(2);
    case 'mid':
      return (arg(1) + arg(2)) / 2;
    case 'abs':
      return Math.abs(arg(1));
    case 'min':
      return Math.min(arg(1), arg(2));
    case 'max':
      return Math.max(arg(1), arg(2));
    case 'if':
      return arg(1) > 0 ? arg(2) : arg(3);
    default:
      return 0;
  }
}

/** Resolve `adj` and `v:formulas` into a concrete `v:path` / `path` attribute string. */
export function resolveVmlShapePathAttribute(shape: XmlElement): string | undefined {
  let raw = getAttr(shape, null, 'path') ?? getAttr(firstChild(shape, NS.v, 'path'), null, 'v');
  if (raw === undefined) return undefined;
  const adjust = parseVmlAdjustList(getAttr(shape, null, 'adj'));
  const formulasEl = firstChild(shape, NS.v, 'formulas');
  const vals: number[] = [];
  if (formulasEl !== undefined) {
    for (const f of childElements(formulasEl, NS.v, 'f')) {
      vals.push(evaluateVmlFormula(getAttr(f, null, 'eqn') ?? '', adjust, vals));
    }
  }
  raw = raw.replace(/@(\d+)/g, (_, d) => String(vals[Number(d)] ?? 0));
  raw = raw.replace(/#(\d+)/g, (_, d) => String(adjust[Number(d)] ?? 0));
  return raw;
}

/** SVG markup of one filled / outlined path in a `widthPt` x `heightPt` box (the stroke is drawn inside the box edge). */
function shapeSvg(
  widthPt: number,
  heightPt: number,
  path: string | readonly VmlProjectedPath[],
  fill: SvgPaint | 'none',
  stroke?: { readonly color: string; readonly widthPt: number; readonly dashArray?: string },
  flip?: { readonly flipX: boolean; readonly flipY: boolean },
  shadow?: VmlDropShadow,
): string {
  const pad = stroke === undefined ? 0 : stroke.widthPt / 2;
  const segments: readonly VmlProjectedPath[] = typeof path === 'string' ? [{ d: path, fill: true, stroke: true }] : path;
  const pathEls = segments
    .map((seg) => {
      const paint = seg.fill && fill !== 'none' ? fill : 'none';
      const strokeOn = seg.stroke && stroke !== undefined;
      return (
        `<path d="${seg.d}" fill="${paint === 'none' ? 'none' : paint.fill}"${paint !== 'none' && paint.fillOpacity !== undefined ? ` fill-opacity="${svgNum(paint.fillOpacity)}"` : ''}` +
        (strokeOn ? ` stroke="${stroke!.color}" stroke-width="${svgNum(stroke!.widthPt)}"${stroke!.dashArray !== undefined ? ` stroke-dasharray="${stroke!.dashArray}"` : ''}` : ' stroke="none"') +
        '/>'
      );
    })
    .join('');
  let body = pathEls;
  let shadowDefs = '';
  if (shadow !== undefined) {
    shadowDefs = `<filter id="vsh" x="-40%" y="-40%" width="180%" height="180%"><feDropShadow dx="${svgNum(shadow.dxPt)}" dy="${svgNum(shadow.dyPt)}" flood-color="${shadow.color}" flood-opacity="${svgNum(shadow.opacity)}" stdDeviation="0.5"/></filter>`;
    body = `<g filter="url(#vsh)">${pathEls}</g>`;
  }
  if (flip !== undefined && (flip.flipX || flip.flipY)) {
    const tx = flip.flipX ? widthPt : 0;
    const ty = flip.flipY ? heightPt : 0;
    const sx = flip.flipX ? -1 : 1;
    const sy = flip.flipY ? -1 : 1;
    body = `<g transform="translate(${svgNum(tx)} ${svgNum(ty)}) scale(${sx} ${sy})">${body}</g>`;
  }
  const fillDefs = fill !== 'none' && fill.defs !== '' ? fill.defs : '';
  const defs = fillDefs !== '' || shadowDefs !== '' ? `<defs>${fillDefs}${shadowDefs}</defs>` : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${svgNum(widthPt)}pt" height="${svgNum(heightPt)}pt" viewBox="${svgNum(-pad)} ${svgNum(-pad)} ${svgNum(widthPt + 2 * pad)} ${svgNum(heightPt + 2 * pad)}" preserveAspectRatio="none">` +
    defs +
    body +
    '</svg>'
  );
}

const SVG_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function bytesToDataUri(mimeType: string, bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    out += SVG_B64[a >> 2]!;
    out += SVG_B64[((a & 3) << 4) | (b >> 4)]!;
    out += i + 1 < bytes.length ? SVG_B64[((b & 15) << 2) | (c >> 6)]! : '=';
    out += i + 2 < bytes.length ? SVG_B64[c & 63]! : '=';
  }
  return `data:${mimeType};base64,${out}`;
}

function xfrmBox(holder: XmlElement | undefined): { x: number; y: number; w: number; h: number } {
  const xfrm =
    holder === undefined
      ? undefined
      : holder.localName === 'xfrm'
        ? holder
        : (firstChild(holder, NS.a, 'xfrm') ?? firstChild(holder, NS.wpg, 'xfrm') ?? firstChild(holder, NS.wpc, 'xfrm'));
  const off = xfrm === undefined ? undefined : firstChild(xfrm, NS.a, 'off');
  const ext = xfrm === undefined ? undefined : firstChild(xfrm, NS.a, 'ext');
  const x = emuToPt(Number(getAttr(off, null, 'x')) || 0);
  const y = emuToPt(Number(getAttr(off, null, 'y')) || 0);
  const wRaw = emuToPt(Number(getAttr(ext, null, 'cx')) || 0);
  const hRaw = emuToPt(Number(getAttr(ext, null, 'cy')) || 0);
  return { x, y, w: wRaw > 0 ? wRaw : 1, h: hRaw > 0 ? hRaw : 1 };
}

function paintShapeOnCanvas(shape: WordprocessingShape, ctx: DocxContext, groupSpPr: XmlElement | undefined): string {
  const spPr = shape.spPr;
  const box = xfrmBox(spPr);
  const prstGeom = spPr === undefined ? undefined : firstChild(spPr, NS.a, 'prstGeom');
  const custGeom = spPr === undefined ? undefined : firstChild(spPr, NS.a, 'custGeom');
  const prst = getAttr(prstGeom, null, 'prst');
  const path =
    custGeomToPath(custGeom, box.w, box.h)?.svgPath ??
    (prst !== undefined ? presetGeomToPath(prst, box.w, box.h, prstGeom) : undefined);
  if (path === undefined) return '';
  const childFill = resolveShapeFill(spPr, shape.style, ctx, box.w, box.h);
  const groupFill = groupSpPr === undefined ? undefined : resolveShapeFill(groupSpPr, undefined, ctx, box.w, box.h);
  const fill = childFill !== undefined ? childFill : groupFill;
  if (fill === undefined) return '';
  const childLine = resolveEffectiveLine(spPr, shape.style, ctx.theme);
  const groupLine = groupSpPr === undefined ? undefined : resolveEffectiveLine(groupSpPr, undefined, ctx.theme);
  const stroke = childLine.stroke ?? groupLine?.stroke;
  const strokeWidthPt = childLine.strokeWidthPt ?? groupLine?.strokeWidthPt ?? 0.75;
  const dashArray = childLine.strokeDashArray ?? groupLine?.strokeDashArray;
  const svg = shapeSvg(
    box.w,
    box.h,
    path,
    fill,
    stroke === undefined ? undefined : { color: stroke, widthPt: strokeWidthPt, ...(dashArray !== undefined ? { dashArray } : {}) },
  );
  return `<g transform="translate(${svgNum(box.x)} ${svgNum(box.y)})">${svg}</g>`;
}

function paintPictureOnCanvas(pic: XmlElement, ctx: DocxContext): string {
  const blipFill = firstChild(pic, NS.pic, 'blipFill') ?? findDescendant(pic, NS.a, 'blipFill');
  const blip = blipFill === undefined ? undefined : (firstChild(blipFill, NS.a, 'blip') ?? findDescendant(pic, NS.a, 'blip'));
  const assetId = blipEmbedId(blip, ctx);
  if (assetId === undefined) return '';
  const asset = ctx.assets[assetId];
  if (asset === undefined) return '';
  const spPr = firstChild(pic, NS.pic, 'spPr') ?? firstChild(pic, NS.a, 'spPr');
  const box = xfrmBox(spPr);
  const href = bytesToDataUri(asset.mimeType, asset.bytes);
  return `<image href="${href}" x="${svgNum(box.x)}" y="${svgNum(box.y)}" width="${svgNum(box.w)}" height="${svgNum(box.h)}" preserveAspectRatio="none"/>`;
}

function paintGroupOnCanvas(group: WordprocessingGroup, ctx: DocxContext, parentGrpSpPr: XmlElement | undefined): string {
  const grpSpPr = group.grpSpPr ?? parentGrpSpPr;
  const box = xfrmBox(group.grpSpPr);
  const inner = group.children.map((c) => paintCanvasChild(c, ctx, grpSpPr)).join('');
  return `<g transform="translate(${svgNum(box.x)} ${svgNum(box.y)})">${inner}</g>`;
}

function paintCanvasChild(child: WordprocessingDrawingChild, ctx: DocxContext, groupSpPr: XmlElement | undefined): string {
  if (child.kind === 'shape') return paintShapeOnCanvas(child.shape, ctx, groupSpPr);
  if (child.kind === 'picture') return paintPictureOnCanvas(child.pic, ctx);
  if (child.kind === 'group') return paintGroupOnCanvas(child.group, ctx, groupSpPr);
  if (child.kind === 'graphicFrame') {
    const graphic = child.frame.graphic;
    const pic = graphic === undefined ? undefined : findDescendant(graphic, NS.pic, 'pic');
    if (pic !== undefined) return paintPictureOnCanvas(pic, ctx);
    const nestedWsp = graphic === undefined ? undefined : findDescendant(graphic, NS.wps, 'wsp');
    if (nestedWsp !== undefined) return paintShapeOnCanvas(parseWordprocessingShape(nestedWsp), ctx, groupSpPr);
    return '';
  }
  return '';
}

function composeCanvasSvg(canvas: WordprocessingCanvas, widthPt: number, heightPt: number, ctx: DocxContext): string {
  const defs: string[] = [];
  const body: string[] = [];
  const bgFill = canvas.bg === undefined ? undefined : resolveShapeFill(canvas.bg, undefined, ctx, widthPt, heightPt);
  if (bgFill !== undefined && bgFill !== 'none') {
    if (bgFill.defs !== '') defs.push(bgFill.defs);
    body.push(
      `<rect width="${svgNum(widthPt)}" height="${svgNum(heightPt)}" fill="${bgFill.fill}"${bgFill.fillOpacity !== undefined ? ` fill-opacity="${svgNum(bgFill.fillOpacity)}"` : ''}/>`,
    );
  }
  for (const child of canvas.children) body.push(paintCanvasChild(child, ctx, undefined));
  const wholeLine = canvas.whole === undefined ? undefined : resolveEffectiveLine(canvas.whole, undefined, ctx.theme);
  if (wholeLine !== undefined && wholeLine.stroke !== undefined) {
    body.push(
      `<rect width="${svgNum(widthPt)}" height="${svgNum(heightPt)}" fill="none" stroke="${wholeLine.stroke}" stroke-width="${svgNum(wholeLine.strokeWidthPt ?? 0.75)}"/>`,
    );
  }
  const defXml = defs.length > 0 ? `<defs>${defs.join('')}</defs>` : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${svgNum(widthPt)}pt" height="${svgNum(heightPt)}pt" viewBox="0 0 ${svgNum(widthPt)} ${svgNum(heightPt)}" preserveAspectRatio="none">` +
    defXml +
    body.join('') +
    '</svg>'
  );
}

/**
 * Flattens a `wpc:wpc` drawing canvas (background, whole-canvas outline, child shapes / pictures / groups)
 * into a generated SVG `ImageNode` instead of dropping the canvas as unsupported content.
 */
function renderWordprocessingCanvasDrawing(drawing: XmlElement, ctx: DocxContext): ImageNode | undefined {
  const graphicData = findDescendant(drawing, NS.a, 'graphicData');
  const wpcEl = graphicData === undefined ? undefined : findDescendant(graphicData, NS.wpc, 'wpc');
  if (wpcEl === undefined) return undefined;
  const canvas = parseWordprocessingCanvas(wpcEl);
  const container = findDescendant(drawing, NS.wp, 'inline') ?? findDescendant(drawing, NS.wp, 'anchor');
  const meta = readDrawingMeta(container ?? drawing);
  const widthPt = meta.widthPt ?? 200;
  const heightPt = meta.heightPt ?? 150;
  const svg = composeCanvasSvg(canvas, widthPt, heightPt, ctx);
  const layout = container?.localName === 'anchor' ? parseAnchorLayout(container) : undefined;
  const placement = container?.localName === 'anchor' ? parseFloatingPicturePlacement(container, { widthPt, heightPt }) : undefined;
  const xfrm = findDescendant(container ?? drawing, NS.a, 'xfrm');
  const rot = Number(getAttr(xfrm, null, 'rot'));
  return {
    kind: 'image',
    assetId: addGeneratedSvgAsset(ctx, svg),
    alt: meta.alt,
    ...(meta.title !== undefined && meta.title !== '' && meta.title !== meta.alt ? { title: meta.title } : {}),
    ...(placement !== undefined
      ? { widthPt: 0, heightPt: 0, layout: layoutForPlacement(placement, layout), anchor: placement }
      : { widthPt, heightPt, ...(layout !== undefined ? { layout } : {}) }),
    ...(Number.isFinite(rot) && rot !== 0 ? { rotationDeg: rot / 60000 } : {}),
  };
}

function textBoxHasContent(wsp: XmlElement): boolean {
  const content = firstChild(firstChild(wsp, NS.wps, 'txbx'), NS.w, 'txbxContent');
  if (content === undefined) return false;
  if (textContent(content).trim() !== '') return true;
  return findDescendant(content, NS.w, 'drawing') !== undefined || findDescendant(content, NS.w, 'pict') !== undefined || findDescendant(content, NS.w, 'tbl') !== undefined;
}

/**
 * A `wp:anchor` + `wp:wrapNone` `wps:wsp` that paints only fill/outline (no text, picture or table) and is positioned
 * from the page or margin box becomes an out-of-flow SVG `ImageNode` (ECMA-376 §20.4.2.3 `wp:anchor`, §20.4.2.15
 * `wp:wrapNone`, §20.4.2.10 `wp:positionH`). Anything else returns `undefined` and keeps the existing handling.
 */
function parseAnchoredWpsShape(drawing: XmlElement, ctx: DocxContext): ImageNode | undefined {
  const anchor = findDescendant(drawing, NS.wp, 'anchor');
  if (anchor === undefined || findDescendant(anchor, NS.wp, 'wrapNone') === undefined) return undefined;
  const graphicData = findDescendant(anchor, NS.a, 'graphicData');
  const wsp = graphicData === undefined ? undefined : firstChild(graphicData, NS.wps, 'wsp');
  if (wsp === undefined || textBoxHasContent(wsp)) return undefined;
  const spPr = firstChild(wsp, NS.wps, 'spPr');
  const style = firstChild(wsp, NS.wps, 'style');
  const prstGeom = spPr === undefined ? undefined : firstChild(spPr, NS.a, 'prstGeom');
  const custGeom = spPr === undefined ? undefined : firstChild(spPr, NS.a, 'custGeom');
  const prst = getAttr(prstGeom, null, 'prst');
  const { widthPt, heightPt } = readDrawingMeta(anchor);
  if (widthPt === undefined || heightPt === undefined) return undefined;
  const custom = custGeomToPath(custGeom, widthPt, heightPt);
  const sketch = findLineSketchStyleProps(spPr);
  // `lineSketchStyleProps` may store the original geometry when the shape itself carries none.
  const sketchPrst = sketch?.prstGeom;
  const basePath =
    custom?.svgPath ??
    (prst !== undefined
      ? presetGeomToPath(prst, widthPt, heightPt, prstGeom)
      : (() => {
          const sketchPrstName = getAttr(sketchPrst, null, 'prst');
          const sketchCust = custGeomToPath(sketch?.custGeom, widthPt, heightPt)?.svgPath;
          return sketchCust ?? (sketchPrstName !== undefined ? presetGeomToPath(sketchPrstName, widthPt, heightPt, sketchPrst) : undefined);
        })());
  if (basePath === undefined) return undefined;
  // Hand-drawn outline: seeded PRNG ⇒ identical output for identical (path, type, seed) in every viewer.
  const path = sketch !== undefined && sketch.sketchType !== 'lineSketchNone' ? perturbSvgPathSketchy(basePath, sketch.sketchType, sketch.seed ?? 0) : basePath;

  const horizontal = parseAnchorAxis(anchor, 'H');
  const vertical = parseAnchorAxis(anchor, 'V');
  if (horizontal === undefined || vertical === undefined) return undefined;

  const fill = resolveShapeFill(spPr, style, ctx, widthPt, heightPt);
  if (fill === undefined) return undefined;
  const line = resolveEffectiveLine(spPr, style, ctx.theme);
  const stroke = line.stroke;
  if (fill === 'none' && stroke === undefined) return undefined; // nothing visible to paint

  const svg = shapeSvg(widthPt, heightPt, path, fill, stroke === undefined ? undefined : { color: stroke, widthPt: line.strokeWidthPt ?? 0.75, ...(line.strokeDashArray !== undefined ? { dashArray: line.strokeDashArray } : {}) });
  const behind = getAttr(anchor, null, 'behindDoc');
  return anchoredSvgNode(ctx, svg, { widthPt, heightPt, horizontal, vertical, behindText: attrOn(behind) }, getAttr(findDescendant(anchor, NS.a, 'xfrm'), null, 'rot'));
}

/** Zero-flow `ImageNode` for an SVG asset painted at `placement` (see `ImageNode.anchor`). */
function anchoredSvgNode(
  ctx: DocxContext,
  svg: string,
  placement: AnchoredPlacement,
  rot?: string,
  layout?: ImageNode['layout'],
): ImageNode {
  const rotDeg = rot === undefined ? 0 : Number(rot) / 60_000;
  const baseLayout = layout ?? { wrap: 'none' as const, ...(placement.behindText ? { behindText: true } : {}) };
  return {
    kind: 'image',
    assetId: addGeneratedSvgAsset(ctx, svg),
    alt: '',
    widthPt: 0,
    heightPt: 0,
    ...(Number.isFinite(rotDeg) && rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
    layout: placement.behindText && baseLayout.behindText !== true ? { ...baseLayout, behindText: true } : baseLayout,
    anchor: placement,
  };
}


/** `key:value;…` VML `style` attribute → lower-cased key map (later duplicates win, as in `mso-*` percent pairs). */
function parseVmlStyle(style: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const decl of (style ?? '').split(';')) {
    const i = decl.indexOf(':');
    if (i > 0) out.set(decl.slice(0, i).trim().toLowerCase(), decl.slice(i + 1).trim());
  }
  return out;
}

/** VML length (`527.85pt`, `1in`, `2cm`, `10px`) → points; a bare number is points. */
function vmlLengthToPt(raw: string | undefined): number | undefined {
  const m = raw === undefined ? null : /^(-?\d*\.?\d+)\s*(pt|px|in|mm|cm|pc)?$/i.exec(raw.trim());
  if (m === null) return undefined;
  const f = { pt: 1, px: 0.75, in: 72, mm: 72 / 25.4, cm: 72 / 2.54, pc: 12 }[(m[2] ?? 'pt').toLowerCase() as 'pt'] ?? 1;
  return Number(m[1]) * f;
}

const VML_COLORS: Readonly<Record<string, string>> = {
  silver: '#c0c0c0', gray: '#808080', grey: '#808080', black: '#000000', white: '#ffffff', red: '#ff0000', blue: '#0000ff',
  green: '#008000', yellow: '#ffff00', lightgray: '#d3d3d3', lightgrey: '#d3d3d3', darkgray: '#a9a9a9', darkgrey: '#a9a9a9',
};

/** `v:fill/@opacity` (`.5`, `50%`, or 16.16 fixed point such as `32768f`) → 0..1. */
function vmlOpacity(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const t = raw.trim();
  const n = t.endsWith('f') ? Number(t.slice(0, -1)) / 65536 : t.endsWith('%') ? Number(t.slice(0, -1)) / 100 : Number(t);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : undefined;
}

/** VML `mso-position-*` reference box name → {@link AnchorAxis.relativeFrom}. */
function vmlAnchorAxis(style: Map<string, string>, axis: 'horizontal' | 'vertical'): AnchorAxis | undefined {
  const from = style.get(`mso-position-${axis}-relative`);
  if (from !== 'page' && from !== 'margin') return undefined;
  const pos = style.get(`mso-position-${axis}`);
  const align = axis === 'horizontal' ? ({ left: 'start', center: 'center', right: 'end' } as const)[pos as 'left'] : ({ top: 'start', center: 'center', bottom: 'end' } as const)[pos as 'top'];
  if (align !== undefined) return { relativeFrom: from, align };
  if (pos === undefined || pos === 'absolute') {
    // `mso-left-percent` / `mso-top-percent` are tenths of a percent of the reference box (e.g. 455 = 45.5%).
    const pct = Number(style.get(axis === 'horizontal' ? 'mso-left-percent' : 'mso-top-percent'));
    if (Number.isFinite(pct) && pct !== 0) return { relativeFrom: from, offsetFraction: pct / 1000 };
    const offset = vmlLengthToPt(style.get(axis === 'horizontal' ? 'margin-left' : 'margin-top'));
    return { relativeFrom: from, offsetPt: offset ?? 0 };
  }
  return undefined;
}

/**
 * A VML WordArt `v:shape` with `v:textpath` (Word's "CONFIDENTIAL" / "DRAFT" watermark, a `Watermarks` doc-part in a
 * header) becomes an out-of-flow SVG label, stretched to the shape box (`fitshape`), rotated by `rotation`, filled with
 * `fillcolor` at `v:fill/@opacity`, and placed from the `mso-position-*` page/margin references. It sits behind the
 * text (negative `z-index`). Other VML keeps its existing handling.
 */
function parseVmlTextWatermark(pict: XmlElement, ctx: DocxContext): ImageNode | undefined {
  for (const shape of findDescendants(pict, NS.v, 'shape')) {
    const textpath = firstChild(shape, NS.v, 'textpath');
    const label = getAttr(textpath, null, 'string');
    if (textpath === undefined || label === undefined || label.trim() === '' || label.length > MAX_WATERMARK_CHARS) continue;
    const style = parseVmlStyle(getAttr(shape, null, 'style'));
    if (style.get('position') !== 'absolute') continue;
    const widthPt = vmlLengthToPt(style.get('width'));
    const heightPt = vmlLengthToPt(style.get('height'));
    const horizontal = vmlAnchorAxis(style, 'horizontal');
    const vertical = vmlAnchorAxis(style, 'vertical');
    if (widthPt === undefined || heightPt === undefined || widthPt <= 0 || heightPt <= 0 || horizontal === undefined || vertical === undefined) continue;
    const rotation = Number(style.get('rotation'));
    const rawColor = (getAttr(shape, null, 'fillcolor') ?? 'silver').trim().split(/\s+/)[0]!.toLowerCase();
    const fill = /^#[0-9a-f]{6}$/.test(rawColor) ? rawColor : /^#[0-9a-f]{3}$/.test(rawColor) ? `#${[...rawColor.slice(1)].map((c) => c + c).join('')}` : (VML_COLORS[rawColor] ?? '#c0c0c0');
    const opacity = vmlOpacity(getAttr(firstChild(shape, NS.v, 'fill'), null, 'opacity'));
    const tp = parseVmlStyle(getAttr(textpath, null, 'style'));
    const family = (tp.get('font-family') ?? 'Calibri').replace(/["&;<>']/g, '').trim() || 'Calibri';
    const weight = tp.get('font-weight') === 'bold' ? ' font-weight="bold"' : '';
    const italic = tp.get('font-style') === 'italic' ? ' font-style="italic"' : '';
    const escaped = label.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    // `fitshape="t"` (v:textpath, VML): the text path is fitted to the shape box. The em equals the box height (the baseline
    // sits ~0.86 em down) and `textLength` squeezes the run to the box width, which reproduces LibreOffice's WordArt box.
    const fontSize = heightPt;
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${svgNum(widthPt)}pt" height="${svgNum(heightPt)}pt" viewBox="0 0 ${svgNum(widthPt)} ${svgNum(heightPt)}" preserveAspectRatio="none">` +
      `<text x="0" y="${svgNum(heightPt * 0.86)}" font-family="'${family}', Carlito, 'Noto Sans', 'Liberation Sans', Arial, sans-serif" font-size="${svgNum(fontSize)}"${weight}${italic}` +
      ` fill="${fill}"${opacity !== undefined ? ` fill-opacity="${svgNum(opacity)}"` : ''} textLength="${svgNum(widthPt)}" lengthAdjust="spacingAndGlyphs">${escaped}</text></svg>`;
    const zIndex = Number(style.get('z-index'));
    return anchoredSvgNode(
      ctx,
      svg,
      { widthPt, heightPt, horizontal, vertical, behindText: !(Number.isFinite(zIndex) && zIndex > 0) },
      Number.isFinite(rotation) && rotation !== 0 ? String(rotation * 60_000) : undefined,
    );
  }
  return undefined;
}


/** `#rrggbb` (or a VML named color) from a VML color such as `#5b9bd5 [3204]`; `undefined` when unrecognized. */
function vmlColorToHex(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const head = raw.trim().split(/\s+/)[0]!.toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(head)) return head;
  if (/^#[0-9a-f]{3}$/.test(head)) return `#${[...head.slice(1)].map((c) => c + c).join('')}`;
  return VML_COLORS[head];
}

const vmlFlagOff = (v: string | undefined): boolean => v !== undefined && ['f', 'false', '0'].includes(v.trim().toLowerCase());

/**
 * A text-free VML `v:rect` / `v:roundrect` / `v:oval` positioned from the page or margin box (Word's VML fallback for a
 * vector-only DrawingML shape, and legacy decorative bars/backdrops) becomes an out-of-flow SVG `ImageNode`. `fillcolor`
 * (plus `v:fill type="gradient"` with `color2`, top to bottom) and `stroked` / `strokecolor` / `strokeweight` are honoured;
 * `mso-left-percent` / `mso-top-percent` are tenths of a percent of the page.
 */
/** Parse VML `coordorigin` / `coordsize` pair (`"ox,oy"` or `"ox oy"`). */
function parseVmlCoordPair(raw: string | undefined, defX: number, defY: number): readonly [number, number] {
  if (raw === undefined) return [defX, defY];
  const parts = raw.trim().split(/[\s,]+/).map(Number);
  const x = parts[0];
  const y = parts[1];
  return [
    x !== undefined && Number.isFinite(x) ? x : defX,
    y !== undefined && Number.isFinite(y) ? y : defY,
  ];
}

/** Parse VML CSS `flip` style token (`x`, `y`, `xy`, `yx`, `x y`). */
function parseVmlFlip(raw: string | undefined): { readonly flipX: boolean; readonly flipY: boolean } | undefined {
  if (raw === undefined) return undefined;
  const norm = raw.trim().toLowerCase().replace(/\s+/g, '');
  if (norm === '') return undefined;
  const flipX = norm.includes('x');
  const flipY = norm.includes('y');
  return flipX || flipY ? { flipX, flipY } : undefined;
}

function vmlPathTokens(vmlPath: string): Array<{ readonly cmd: string; readonly nums: number[] }> | undefined {
  const tokens = vmlPath.match(/[a-zA-Z][a-zA-Z0-9]*|-?\d+(?:\.\d+)?/g);
  if (tokens === null || tokens.length === 0) return undefined;
  const out: Array<{ cmd: string; nums: number[] }> = [];
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (!/^[a-zA-Z]/.test(tok)) return undefined;
    const cmd = tok.toLowerCase();
    i += 1;
    const nums: number[] = [];
    while (i < tokens.length && !/^[a-zA-Z]/.test(tokens[i]!)) {
      const n = Number(tokens[i]!);
      if (!Number.isFinite(n)) return undefined;
      nums.push(n);
      i += 1;
    }
    out.push({ cmd, nums });
  }
  return out;
}

/** Project VML `v:path/@v` commands into SVG path data in box `(widthPt, heightPt)`. */
export function projectVmlPathToSvg(
  vmlPath: string,
  coordOrigin: readonly [number, number],
  coordSize: readonly [number, number],
  widthPt: number,
  heightPt: number,
): VmlProjectedPath[] | undefined {
  const [ox, oy] = coordOrigin;
  const [sx, sy] = coordSize;
  if (Math.abs(sx) < 1e-6 || Math.abs(sy) < 1e-6) return undefined;
  const cmds = vmlPathTokens(vmlPath);
  if (cmds === undefined) return undefined;
  const px = (x: number): number => ((x - ox) * widthPt) / sx;
  const py = (y: number): number => ((y - oy) * heightPt) / sy;
  const pxs = (x: number): string => svgNum(px(x));
  const pys = (y: number): string => svgNum(py(y));
  let cx = 0;
  let cy = 0;
  let fillSeg = true;
  let strokeSeg = true;
  let d = '';
  const flush = (): void => {
    if (d.trim() !== '') {
      out.push({ d: d.trim(), fill: fillSeg, stroke: strokeSeg });
      d = '';
    }
  };
  const out: VmlProjectedPath[] = [];
  for (const { cmd, nums } of cmds) {
    if (cmd === 'e') break;
    if (cmd === 'nf') {
      if (d !== '') {
        flush();
        strokeSeg = true;
      }
      fillSeg = false;
      continue;
    }
    if (cmd === 'ns') {
      strokeSeg = false;
      continue;
    }
    if (cmd === 'x') {
      d += ' Z';
      continue;
    }
    let q = 0;
    if (cmd === 'm' || cmd === 'l' || cmd === 'r' || cmd === 't') {
      while (q + 1 < nums.length) {
        let x = nums[q]!;
        let y = nums[q + 1]!;
        q += 2;
        if (cmd === 'r') {
          x += cx;
          y += cy;
        } else if (cmd === 't') {
          x += cx;
          y += cy;
          flush();
          fillSeg = true;
          strokeSeg = true;
        } else if (cmd === 'm' && d !== '') {
          flush();
        }
        cx = x;
        cy = y;
        const letter = cmd === 'm' || cmd === 't' ? 'M' : 'L';
        d += `${d === '' ? '' : ' '}${letter}${pxs(x)} ${pys(y)}`;
      }
      continue;
    }
    if (cmd === 'c' || cmd === 'v') {
      while (q + 5 < nums.length) {
        let x1 = nums[q]!;
        let y1 = nums[q + 1]!;
        let x2 = nums[q + 2]!;
        let y2 = nums[q + 3]!;
        let x3 = nums[q + 4]!;
        let y3 = nums[q + 5]!;
        q += 6;
        if (cmd === 'v') {
          x1 += cx;
          y1 += cy;
          x2 += cx;
          y2 += cy;
          x3 += cx;
          y3 += cy;
        }
        if (d === '') d = `M${pxs(cx)} ${pys(cy)}`;
        cx = x3;
        cy = y3;
        d += ` C${pxs(x1)} ${pys(y1)} ${pxs(x2)} ${pys(y2)} ${pxs(x3)} ${pys(y3)}`;
      }
      continue;
    }
    if (cmd === 'qb') {
      while (q + 3 < nums.length) {
        const x1 = nums[q]!;
        const y1 = nums[q + 1]!;
        const x2 = nums[q + 2]!;
        const y2 = nums[q + 3]!;
        q += 4;
        cx = x2;
        cy = y2;
        d += `${d === '' ? '' : ' '}Q${pxs(x1)} ${pys(y1)} ${pxs(x2)} ${pys(y2)}`;
      }
      continue;
    }
    if (cmd === 'qx' || cmd === 'qy') {
      while (q + 1 < nums.length) {
        const x2 = nums[q]!;
        const y2 = nums[q + 1]!;
        q += 2;
        const x1 = cmd === 'qx' ? x2 : cx;
        const y1 = cmd === 'qy' ? y2 : cy;
        cx = x2;
        cy = y2;
        d += `${d === '' ? '' : ' '}Q${pxs(x1)} ${pys(y1)} ${pxs(x2)} ${pys(y2)}`;
      }
      continue;
    }
    if (cmd === 'at' || cmd === 'al' || cmd === 'ae' || cmd === 'ar' || cmd === 'wa' || cmd === 'wr') {
      while (q + 5 < nums.length) {
        const wl = nums[q]!;
        const wt = nums[q + 1]!;
        const wr = nums[q + 2]!;
        const wb = nums[q + 3]!;
        const x2 = nums[q + 4]!;
        const y2 = nums[q + 5]!;
        q += 6;
        const rx = Math.abs(px(wr) - px(wl)) / 2;
        const ry = Math.abs(py(wb) - py(wt)) / 2;
        const sweep = cmd === 'wa' || cmd === 'wr' ? 1 : 0;
        if (d === '') d = `M${pxs(cx)} ${pys(cy)}`;
        cx = x2;
        cy = y2;
        d += ` A${svgNum(rx)} ${svgNum(ry)} 0 0 ${sweep} ${pxs(x2)} ${pys(y2)}`;
      }
      continue;
    }
    return undefined;
  }
  flush();
  return out.length > 0 ? out : undefined;
}

function parseVmlGeometryShape(pict: XmlElement, ctx: DocxContext): ImageNode | undefined {
  for (const shape of pict.children) {
    if (shape.type !== 'element' || shape.ns !== NS.v || !['rect', 'roundrect', 'oval', 'shape'].includes(shape.localName)) continue;
    const vmlPathAttr = shape.localName === 'shape' ? resolveVmlShapePathAttribute(shape) : undefined;
    if (shape.localName === 'shape' && vmlPathAttr === undefined) continue;
    const textbox = firstChild(shape, NS.v, 'textbox');
    const content = textbox === undefined ? undefined : firstChild(textbox, NS.w, 'txbxContent');
    if (content !== undefined && (textContent(content).trim() !== '' || findDescendant(content, NS.w, 'drawing') !== undefined || findDescendant(content, NS.w, 'pict') !== undefined || findDescendant(content, NS.w, 'tbl') !== undefined)) continue;
    const style = parseVmlStyle(getAttr(shape, null, 'style'));
    if (style.get('position') !== 'absolute') continue;
    const widthPt = vmlLengthToPt(style.get('width'));
    const heightPt = vmlLengthToPt(style.get('height'));
    const horizontal = vmlAnchorAxis(style, 'horizontal');
    const vertical = vmlAnchorAxis(style, 'vertical');
    if (widthPt === undefined || heightPt === undefined || widthPt <= 0 || heightPt <= 0 || horizontal === undefined || vertical === undefined) continue;

    const fillEl = firstChild(shape, NS.v, 'fill');
    const fillOn = !vmlFlagOff(getAttr(shape, null, 'filled')) && !vmlFlagOff(getAttr(fillEl, null, 'on'));
    const color = vmlColorToHex(getAttr(fillEl, null, 'color') ?? getAttr(shape, null, 'fillcolor')) ?? (fillOn ? '#ffffff' : undefined);
    let fill: SvgPaint | 'none' = 'none';
    if (fillOn && color !== undefined) {
      const color2 = vmlColorToHex(getAttr(fillEl, null, 'color2'));
      const angle = Number(getAttr(fillEl, null, 'angle') ?? 0);
      const opacity = vmlOpacity(getAttr(fillEl, null, 'opacity'));
      if (getAttr(fillEl, null, 'type') === 'gradient' && color2 !== undefined && (angle === 0 || !Number.isFinite(angle))) {
        fill = {
          defs: `<linearGradient id="g" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="${svgNum(heightPt)}"><stop offset="0%" stop-color="${color}"/><stop offset="100%" stop-color="${color2}"/></linearGradient>`,
          fill: 'url(#g)',
          ...(opacity !== undefined ? { fillOpacity: opacity } : {}),
        };
      } else if (getAttr(fillEl, null, 'type') === 'gradient' || getAttr(fillEl, null, 'type') === 'tile' || getAttr(fillEl, null, 'type') === 'frame') {
        continue; // angled gradients, textures and picture fills are not painted here
      } else {
        fill = { defs: '', fill: color, ...(opacity !== undefined ? { fillOpacity: opacity } : {}) };
      }
    }
    // VML outlines default to on (`stroked` omitted = true): black, 0.75pt.
    const stroked = !vmlFlagOff(getAttr(shape, null, 'stroked'));
    const stroke = stroked ? { color: vmlColorToHex(getAttr(shape, null, 'strokecolor')) ?? '#000000', widthPt: vmlLengthToPt(getAttr(shape, null, 'strokeweight')) ?? 0.75 } : undefined;
    if (fill === 'none' && stroke === undefined) continue;

    const path =
      shape.localName === 'shape' && vmlPathAttr !== undefined
        ? projectVmlPathToSvg(
            vmlPathAttr,
            parseVmlCoordPair(getAttr(shape, null, 'coordorigin'), 0, 0),
            parseVmlCoordPair(getAttr(shape, null, 'coordsize'), 1000, 1000),
            widthPt,
            heightPt,
          )
        : shape.localName === 'oval'
          ? [{ d: presetGeomToPath('ellipse', widthPt, heightPt, undefined) ?? '', fill: true, stroke: true }]
          : [{ d: presetGeomToPath(shape.localName === 'roundrect' ? 'roundRect' : 'rect', widthPt, heightPt, undefined) ?? '', fill: true, stroke: true }];
    if (path === undefined || path.length === 0 || path[0]!.d === '') continue;
    const zIndex = Number(style.get('z-index'));
    const rotation = Number(style.get('rotation'));
    const flip = parseVmlFlip(style.get('flip'));
    const shadow = parseVmlShadow(shape);
    const wrapLayout = parseVmlW10Wrap(shape);
    return anchoredSvgNode(
      ctx,
      shapeSvg(widthPt, heightPt, path, fill, stroke, flip, shadow),
      { widthPt, heightPt, horizontal, vertical, behindText: Number.isFinite(zIndex) && zIndex < 0 },
      Number.isFinite(rotation) && rotation !== 0 ? String(rotation * 60_000) : undefined,
      wrapLayout,
    );
  }
  return undefined;
}

/** VML drawing primitives that paint geometry only (no text, no picture). */
const VML_DECORATIVE = new Set(['rect', 'line', 'oval', 'roundrect', 'shapetype', 'shape', 'group', 'polyline', 'curve', 'arc']);
/** VML child elements that only style a primitive (stroke, fill, …). */
const VML_STYLING = new Set(['stroke', 'fill', 'shadow', 'path', 'formulas', 'handles', 'extrusion', 'skew', 'callout', 'lock', 'textpath']);

/**
 * True when `pict` consists solely of decorative VML primitives (rules, frames, ovals, …),
 * with no text box, no `v:imagedata`, and no unrecognized content.
 */
function isDecorativeVmlPict(pict: XmlElement): boolean {
  let primitives = 0;
  const check = (el: XmlElement): boolean => {
    for (const child of el.children) {
      if (child.type !== 'element') continue;
      if (child.ns === NS.v) {
        if (VML_DECORATIVE.has(child.localName)) {
          primitives++;
          if (!check(child)) return false;
        } else if (!VML_STYLING.has(child.localName)) {
          return false; // textbox, imagedata, or unknown VML
        }
      } else if (child.ns !== NS.o && child.ns !== NS.w10) {
        return false;
      }
    }
    return true;
  };
  return check(pict) && primitives > 0;
}

/** Legacy VML picture (`w:pict` / `v:imagedata` / `v:textbox`). */
export function parseVmlPicture(pict: XmlElement, ctx: DocxContext): ImageNode | undefined {
  const watermark = parseVmlTextWatermark(pict, ctx) ?? parseVmlGeometryShape(pict, ctx);
  if (watermark !== undefined) return watermark;
  const hoistedTextbox = hoistVmlTextboxFromPict(pict, ctx);

  const imageData = findDescendant(pict, NS.v, 'imagedata');
  const rid =
    getAttr(imageData, NS.r, 'id') ??
    getAttr(imageData, NS.o, 'relid');
  if (imageData === undefined || rid === undefined) {
    if (hoistedTextbox) return undefined;
    if (imageData === undefined && isDecorativeVmlPict(pict)) {
      ctx.diagnostics.info('DECORATIVE_VML', ctx.partPath, 'Decorative VML shape (no text or picture) was not rendered', 'w:pict');
      return undefined;
    }
    ctx.diagnostics.warn('UNSUPPORTED_PICT', ctx.partPath, 'Unsupported VML picture content', 'w:pict');
    return undefined;
  }
  const assetId = loadImageAsset(ctx, rid);
  if (assetId === undefined) return undefined;
  const alt = getAttr(imageData, null, 'title') ?? getAttr(findDescendant(pict, NS.v, 'shape'), null, 'alt') ?? '';
  return { kind: 'image', assetId, alt };
}


/** Image types browsers can paint directly. */
const RENDERABLE_IMAGE_MIME: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml', 'image/bmp']);

/** `width:77.25pt;height:50.25pt` from a VML `style` attribute. */
function vmlSizePt(style: string | undefined): { widthPt?: number; heightPt?: number } {
  if (style === undefined) return {};
  const pt = (prop: string): number | undefined => {
    const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([0-9.]+)pt`, 'i').exec(style);
    const n = m === null ? NaN : Number(m[1]);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const widthPt = pt('width');
  const heightPt = pt('height');
  return { ...(widthPt !== undefined ? { widthPt } : {}), ...(heightPt !== undefined ? { heightPt } : {}) };
}

/**
 * Legacy OLE embed (`w:object`). A browser-renderable preview (`v:imagedata`) becomes an `ImageNode`; Windows-metafile
 * previews are transcoded to SVG first, and only those that cannot be transcoded (and binary OLE payloads) are
 * recorded as an `info` diagnostic (`LEGACY_OLE_OBJECT`).
 */
export function parseOleObject(object: XmlElement, ctx: DocxContext): ImageNode | ChartNode | undefined {
  const modern = findDescendant(object, NS.w, 'drawing');
  if (modern !== undefined) return parseDrawing(modern, ctx);

  const ole = findDescendant(object, NS.o, 'OLEObject');
  const progId = getAttr(ole, null, 'ProgID');
  const label = progId !== undefined && progId !== '' ? ` (${progId})` : '';
  const shape = findDescendant(object, NS.v, 'shape');
  const imageData = findDescendant(object, NS.v, 'imagedata');
  const rid = getAttr(imageData, NS.r, 'id') ?? getAttr(imageData, NS.o, 'relid');

  if (imageData === undefined || rid === undefined) {
    if (ole === undefined && shape === undefined) {
      ctx.diagnostics.warn('UNSUPPORTED_OBJECT', ctx.partPath, 'Unsupported embedded object content', 'w:object');
    } else {
      ctx.diagnostics.info('LEGACY_OLE_OBJECT', ctx.partPath, `Embedded OLE object${label} has no preview image and was not rendered`, 'w:object');
    }
    return undefined;
  }

  const rel = ctx.rels.byId.get(rid);
  if (rel === undefined || rel.targetMode === 'External' || rel.partPath === undefined || !hasPart(ctx.archive, rel.partPath)) {
    ctx.diagnostics.info('LEGACY_OLE_OBJECT', ctx.partPath, `Embedded OLE object${label} preview image is unavailable`, 'w:object');
    return undefined;
  }
  const bytes = getPartBytes(ctx.archive, rel.partPath);
  const mime = prepareImageBytes(bytes, rel.partPath.slice(rel.partPath.lastIndexOf('/') + 1)).mimeType;
  if (!RENDERABLE_IMAGE_MIME.has(mime)) {
    ctx.diagnostics.info('LEGACY_OLE_OBJECT', ctx.partPath, `Embedded OLE object${label} preview (${mime}) is not rendered`, 'w:object');
    return undefined;
  }
  const assetId = loadImageAsset(ctx, rid);
  if (assetId === undefined) return undefined;
  const alt = getAttr(shape, null, 'alt') ?? getAttr(imageData, null, 'title') ?? (progId !== undefined ? `Embedded ${progId}` : '');
  return { kind: 'image', assetId, alt, ...vmlSizePt(getAttr(shape, null, 'style')) };
}
