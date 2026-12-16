import { readRelationships } from '../../archive/opc.js';
import { getPartBytes, hasPart, tryGetPartText } from '../../archive/zip.js';
import type { AnchorAxis, AnchoredPlacement, ChartNode, ImageNode } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, firstChild, getAttr, getAttrLocal, textContent, type XmlElement } from '../../xml/parser.js';
import { transcodeMetafileToSvg } from '../ooxml/metafileToSvg.js';
import { emuToPt } from '../ooxml/units.js';
import { parseColorChild, parseSolidFill, presetGeomToPath, resolveEffectiveLine, resolveFillRef } from '../pptx/shapes.js';
import type { DocxContext } from './context.js';
import { parseChartPartDetailed } from './chart.js';
import { CHARTEX_NS, isChartExXml, parseChartExPartDetailed } from './chartEx.js';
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
    const paragraphs = extractSmartArtParagraphs(graphicData, ctx);
    if (paragraphs === undefined) {
      ctx.diagnostics.warn('UNSUPPORTED_DRAWING', ctx.partPath, 'SmartArt data part could not be read', 'w:drawing');
    } else {
      if (ctx.hoist !== undefined) ctx.hoist.push(...paragraphs);
      ctx.diagnostics.info('SMARTART_TEXT_ONLY', ctx.partPath, 'SmartArt diagram is shown as its text content', 'dgm:relIds');
    }
    return undefined;
  }

  const anchoredShape = parseAnchoredWpsShape(drawing, ctx);
  if (anchoredShape !== undefined) return anchoredShape;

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


// ---------------------------------------------------------------------------
// Out-of-flow decorative shapes (wp:anchor + wp:wrapNone) and VML text watermarks
// ---------------------------------------------------------------------------

/** `wp14` (Word 2010 drawing extensions): `wp14:pctPosHOffset` / `wp14:pctPosVOffset` percentage positions. */
const NS_WP14 = 'http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing';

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
    const from = getAttr(holder, null, 'relativeFrom');
    if (from !== 'page' && from !== 'margin') continue;
    const alignEl = firstChild(holder, NS.wp, 'align');
    if (alignEl !== undefined) {
      const v = textContent(alignEl).trim();
      const align = axis === 'H' ? ({ left: 'start', center: 'center', right: 'end' } as const)[v as 'left'] : ({ top: 'start', center: 'center', bottom: 'end' } as const)[v as 'top'];
      if (align !== undefined) return { relativeFrom: from, align };
      continue;
    }
    const pctEl = holder.children.find(
      (c): c is XmlElement => c.type === 'element' && c.ns === NS_WP14 && c.localName === (axis === 'H' ? 'pctPosHOffset' : 'pctPosVOffset'),
    );
    if (pctEl !== undefined) {
      const pct = Number(textContent(pctEl).trim());
      if (Number.isFinite(pct)) return { relativeFrom: from, offsetFraction: pct / 100_000 };
    }
    const offEl = firstChild(holder, NS.wp, 'posOffset');
    if (offEl !== undefined) {
      const emu = Number(textContent(offEl).trim());
      if (Number.isFinite(emu)) return { relativeFrom: from, offsetPt: emuToPt(emu) };
    }
  }
  return undefined;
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

/** SVG markup of one filled / outlined path in a `widthPt` x `heightPt` box (the stroke is drawn inside the box edge). */
function shapeSvg(
  widthPt: number,
  heightPt: number,
  path: string,
  fill: SvgPaint | 'none',
  stroke?: { readonly color: string; readonly widthPt: number; readonly dashArray?: string },
  flip?: { readonly flipX: boolean; readonly flipY: boolean },
): string {
  const pad = stroke === undefined ? 0 : stroke.widthPt / 2;
  const pathEl =
    `<path d="${path}" fill="${fill === 'none' ? 'none' : fill.fill}"${fill !== 'none' && fill.fillOpacity !== undefined ? ` fill-opacity="${svgNum(fill.fillOpacity)}"` : ''}` +
    (stroke !== undefined ? ` stroke="${stroke.color}" stroke-width="${svgNum(stroke.widthPt)}"${stroke.dashArray !== undefined ? ` stroke-dasharray="${stroke.dashArray}"` : ''}` : '') +
    '/>';
  let body = pathEl;
  if (flip !== undefined && (flip.flipX || flip.flipY)) {
    const tx = flip.flipX ? widthPt : 0;
    const ty = flip.flipY ? heightPt : 0;
    const sx = flip.flipX ? -1 : 1;
    const sy = flip.flipY ? -1 : 1;
    body = `<g transform="translate(${svgNum(tx)} ${svgNum(ty)}) scale(${sx} ${sy})">${pathEl}</g>`;
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${svgNum(widthPt)}pt" height="${svgNum(heightPt)}pt" viewBox="${svgNum(-pad)} ${svgNum(-pad)} ${svgNum(widthPt + 2 * pad)} ${svgNum(heightPt + 2 * pad)}" preserveAspectRatio="none">` +
    (fill !== 'none' && fill.defs !== '' ? `<defs>${fill.defs}</defs>` : '') +
    body +
    '</svg>'
  );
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
  const prst = getAttr(prstGeom, null, 'prst');
  const { widthPt, heightPt } = readDrawingMeta(anchor);
  if (prst === undefined || widthPt === undefined || heightPt === undefined) return undefined;
  const path = presetGeomToPath(prst, widthPt, heightPt, prstGeom);
  if (path === undefined) return undefined;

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
  return anchoredSvgNode(ctx, svg, { widthPt, heightPt, horizontal, vertical, behindText: behind === '1' || behind === 'true' }, getAttr(findDescendant(anchor, NS.a, 'xfrm'), null, 'rot'));
}

/** Zero-flow `ImageNode` for an SVG asset painted at `placement` (see `ImageNode.anchor`). */
function anchoredSvgNode(ctx: DocxContext, svg: string, placement: AnchoredPlacement, rot?: string): ImageNode {
  const rotDeg = rot === undefined ? 0 : Number(rot) / 60_000;
  return {
    kind: 'image',
    assetId: addGeneratedSvgAsset(ctx, svg),
    alt: '',
    widthPt: 0,
    heightPt: 0,
    ...(Number.isFinite(rotDeg) && rotDeg !== 0 ? { rotationDeg: rotDeg } : {}),
    layout: { wrap: 'none', ...(placement.behindText ? { behindText: true } : {}) },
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

/** Project a VML path (`m`, `l`, `x`, `e`) from `coordorigin`/`coordsize` into SVG box `(widthPt, heightPt)`. */
function projectVmlPathToSvg(
  vmlPath: string,
  coordOrigin: readonly [number, number],
  coordSize: readonly [number, number],
  widthPt: number,
  heightPt: number,
): string | undefined {
  const [ox, oy] = coordOrigin;
  const [sx, sy] = coordSize;
  if (Math.abs(sx) < 1e-6 || Math.abs(sy) < 1e-6) return undefined;
  const px = (x: number): string => svgNum(((x - ox) * widthPt) / sx);
  const py = (y: number): string => svgNum(((y - oy) * heightPt) / sy);
  const tokens = vmlPath.match(/[a-zA-Z]+|-?\d+(?:\.\d+)?/g);
  if (tokens === null || tokens.length === 0) return undefined;
  const out: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    const cmd = tokens[i]!.toLowerCase();
    i += 1;
    if (cmd === 'm' || cmd === 'l') {
      while (i + 1 < tokens.length && !/^[a-zA-Z]/.test(tokens[i]!)) {
        const x = Number(tokens[i]!);
        const y = Number(tokens[i + 1]!);
        i += 2;
        if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
        out.push(`${cmd === 'm' ? 'M' : 'L'}${px(x)} ${py(y)}`);
      }
    } else if (cmd === 'x') {
      out.push('Z');
    } else if (cmd === 'e') {
      break;
    } else {
      return undefined;
    }
  }
  return out.length > 0 ? out.join(' ') : undefined;
}

function parseVmlGeometryShape(pict: XmlElement, ctx: DocxContext): ImageNode | undefined {
  for (const shape of pict.children) {
    if (shape.type !== 'element' || shape.ns !== NS.v || !['rect', 'roundrect', 'oval', 'shape'].includes(shape.localName)) continue;
    const vmlPathAttr = shape.localName === 'shape' ? (getAttr(shape, null, 'path') ?? getAttr(firstChild(shape, NS.v, 'path'), null, 'v')) : undefined;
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
          ? presetGeomToPath('ellipse', widthPt, heightPt, undefined)
          : presetGeomToPath(shape.localName === 'roundrect' ? 'roundRect' : 'rect', widthPt, heightPt, undefined);
    if (path === undefined) continue;
    const zIndex = Number(style.get('z-index'));
    const rotation = Number(style.get('rotation'));
    const flip = parseVmlFlip(style.get('flip'));
    return anchoredSvgNode(
      ctx,
      shapeSvg(widthPt, heightPt, path, fill, stroke, flip),
      { widthPt, heightPt, horizontal, vertical, behindText: Number.isFinite(zIndex) && zIndex < 0 },
      Number.isFinite(rotation) && rotation !== 0 ? String(rotation * 60_000) : undefined,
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
