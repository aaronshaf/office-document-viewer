import { readRelationships } from '../../archive/opc.js';
import { getPartBytes, hasPart, tryGetPartText } from '../../archive/zip.js';
import type { ChartNode, ImageNode } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, firstChild, getAttr, getAttrLocal, textContent, type XmlElement } from '../../xml/parser.js';
import { transcodeMetafileToSvg } from '../ooxml/metafileToSvg.js';
import { emuToPt } from '../ooxml/units.js';
import type { DocxContext } from './context.js';
import { parseChartPartDetailed } from './chart.js';
import { extractSmartArtParagraphs } from './smartart.js';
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

/** Prefers `asvg:svgBlip` over the raster fallback on `a:blip`. */
export function blipEmbedId(blip: XmlElement | undefined, ctx: DocxContext): string | undefined {
  if (blip === undefined) return undefined;
  const extLst = firstChild(blip, NS.a, 'extLst');
  if (extLst !== undefined) {
    for (const ext of childElements(extLst, NS.a, 'ext')) {
      const svgBlip = firstChild(ext, NS.asvg, 'svgBlip');
      const svgEmbed = getAttr(svgBlip, NS.r, 'embed');
      if (svgEmbed !== undefined && svgEmbed !== '') {
        const svgId = loadImageAsset(ctx, svgEmbed);
        if (svgId !== undefined) return svgId;
      }
    }
  }
  const embed = getAttr(blip, NS.r, 'embed') ?? getAttr(blip, NS.r, 'link');
  return embed === undefined ? undefined : loadImageAsset(ctx, embed);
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

/** Wrap mode and horizontal alignment of a `wp:anchor` (undefined when it carries neither). */
function parseAnchorLayout(anchor: XmlElement): ImageNode['layout'] | undefined {
  let wrap: 'inline' | 'square' | 'tight' | 'topAndBottom' | undefined;
  let wrapPolygon: Array<readonly [number, number]> | undefined;
  for (const child of anchor.children) {
    if (child.type !== 'element' || child.ns !== NS.wp) continue;
    if (child.localName === 'wrapSquare') {
      wrap = 'square';
      break;
    }
    if (child.localName === 'wrapTight' || child.localName === 'wrapThrough') {
      wrap = 'tight';
      wrapPolygon = parseWrapPolygon(child);
      break;
    }
    if (child.localName === 'wrapTopAndBottom') {
      wrap = 'topAndBottom';
      break;
    }
  }
  const positionH = firstChild(anchor, NS.wp, 'positionH');
  const alignEl = positionH === undefined ? undefined : firstChild(positionH, NS.wp, 'align');
  const alignText = alignEl === undefined ? undefined : textContent(alignEl).trim();
  const align = alignText === 'left' || alignText === 'center' || alignText === 'right' ? alignText : undefined;
  // A centered anchor without an explicit wrap is a block-level figure.
  const effectiveWrap = wrap ?? (align === 'center' ? 'topAndBottom' : undefined);
  if (effectiveWrap === undefined) return undefined;
  const distEmu = Math.max(emuAttr(anchor, 'distL'), emuAttr(anchor, 'distR'));
  const wrapDistancePt = distEmu > 0 ? Math.round((distEmu / 12700) * 100) / 100 : 0;
  const behind = getAttr(anchor, null, 'behindDoc');
  return {
    wrap: effectiveWrap,
    ...(align !== undefined ? { align } : {}),
    ...(wrapPolygon !== undefined ? { wrapPolygon } : {}),
    ...(wrapPolygon !== undefined && wrapDistancePt > 0 ? { wrapDistancePt } : {}),
    ...(behind === '1' || behind === 'true' ? { behindText: true } : {}),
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
  const docPr = findDescendant(container, NS.wp, 'docPr');
  const descr = getAttr(docPr, null, 'descr');
  const title = getAttr(docPr, null, 'title');
  const name = getAttr(docPr, null, 'name');
  const alt = descr !== undefined && descr !== '' ? descr : title !== undefined && title !== '' ? title : (name ?? '');
  return {
    ...(Number.isFinite(cx) && cx > 0 ? { widthPt: emuToPt(cx) } : {}),
    ...(Number.isFinite(cy) && cy > 0 ? { heightPt: emuToPt(cy) } : {}),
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
  const parsed = parseChartPartDetailed(xml, ctx.theme, {
    partPath: rel.partPath,
    ...(meta?.widthPt !== undefined ? { widthPt: meta.widthPt } : {}),
    ...(meta?.heightPt !== undefined ? { heightPt: meta.heightPt } : {}),
    ...(meta !== undefined && meta.alt !== '' ? { alt: meta.alt } : {}),
    ...(meta?.title !== undefined && meta.title !== '' ? { title: meta.title } : {}),
    resolveImage: (embedId) => loadImageAsset(chartCtx, embedId),
  });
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
  const chartRef = graphicData === undefined ? undefined : findDescendant(graphicData, NS.c, 'chart');
  if (chartRef !== undefined) {
    const chartContainer = findDescendant(drawing, NS.wp, 'inline') ?? findDescendant(drawing, NS.wp, 'anchor');
    return parseChartDrawing(chartRef, chartContainer, ctx);
  }

  if (graphicData !== undefined && findDescendant(graphicData, NS.dgm, 'relIds') !== undefined) {
    const paragraphs = extractSmartArtParagraphs(graphicData, ctx);
    if (paragraphs === undefined) {
      ctx.diagnostics.warn('UNSUPPORTED_DRAWING', ctx.partPath, 'SmartArt data part could not be read', 'w:drawing');
    } else {
      if (ctx.hoist !== undefined) ctx.hoist.push(...paragraphs);
      ctx.diagnostics.info('SMARTART_TEXT_ONLY', ctx.partPath, 'SmartArt diagram is shown as its text content', 'dgm:relIds');
    }
    return undefined;
  }

  const hoistedTextbox = hoistWpsShapesFromDrawing(drawing, ctx);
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
  const blip = findDescendant(container, NS.a, 'blip');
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

  if (container.localName === 'anchor') {
    ctx.diagnostics.info('FLOATING_IMAGE_INLINED', ctx.partPath, 'Floating images are rendered inline', 'wp:anchor');
  }

  const { widthPt, heightPt, alt, title } = readDrawingMeta(container);

  const xfrm = findDescendant(container, NS.a, 'xfrm');
  const rot = Number(getAttr(xfrm, null, 'rot'));
  const isOn = (v: string | undefined): boolean => v === '1' || v === 'true';
  const flipH = isOn(getAttr(xfrm, null, 'flipH'));
  const flipV = isOn(getAttr(xfrm, null, 'flipV'));
  const crop = parseSrcRectCrop(findDescendant(container, NS.pic, 'blipFill') ?? findDescendant(container, NS.a, 'blipFill'));
  const layout = container.localName === 'anchor' ? parseAnchorLayout(container) : undefined;

  return {
    kind: 'image',
    assetId,
    alt,
    ...(title !== undefined && title !== '' && title !== alt ? { title } : {}),
    ...(widthPt !== undefined ? { widthPt } : {}),
    ...(heightPt !== undefined ? { heightPt } : {}),
    ...(Number.isFinite(rot) && rot !== 0 ? { rotationDeg: rot / 60000 } : {}),
    ...(flipH ? { flipH: true } : {}),
    ...(flipV ? { flipV: true } : {}),
    ...(crop !== undefined ? { crop } : {}),
    ...(layout !== undefined ? { layout } : {}),
  };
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
