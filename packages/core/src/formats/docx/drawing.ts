import { getPartBytes, hasPart } from '../../archive/zip.js';
import type { ImageNode } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, firstChild, getAttr, getAttrLocal, textContent, type XmlElement } from '../../xml/parser.js';
import { emuToPt } from '../ooxml/units.js';
import type { DocxContext } from './context.js';
import { hoistVmlTextboxFromPict, hoistWpsTextboxFromDrawing } from './textbox.js';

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
  ctx.assets[id] = { id, mimeType: detectImageMime(bytes, fileName), bytes, fileName };
  return id;
}

/** Prefers `asvg:svgBlip` over the raster fallback on `a:blip`. */
function blipEmbedId(blip: XmlElement | undefined, ctx: DocxContext): string | undefined {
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
  let wrap: 'inline' | 'square' | 'topAndBottom' | undefined;
  for (const child of anchor.children) {
    if (child.type !== 'element' || child.ns !== NS.wp) continue;
    if (child.localName === 'wrapSquare' || child.localName === 'wrapTight' || child.localName === 'wrapThrough') {
      wrap = 'square';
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
  return { wrap: effectiveWrap, ...(align !== undefined ? { align } : {}) };
}

/**
 * Parses a `w:drawing` into an `ImageNode`. Charts, SmartArt and shape/text-box drawings are reported
 * as diagnostics and produce `undefined`.
 */
export function parseDrawing(drawing: XmlElement, ctx: DocxContext): ImageNode | undefined {
  const hoistedTextbox = hoistWpsTextboxFromDrawing(drawing, ctx);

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

  const extent = findDescendant(container, NS.wp, 'extent');
  const cx = Number(getAttr(extent, null, 'cx'));
  const cy = Number(getAttr(extent, null, 'cy'));
  const docPr = findDescendant(container, NS.wp, 'docPr');
  const descr = getAttr(docPr, null, 'descr');
  const title = getAttr(docPr, null, 'title');
  const name = getAttr(docPr, null, 'name');
  const alt = descr !== undefined && descr !== '' ? descr : title !== undefined && title !== '' ? title : (name ?? '');

  const xfrm = findDescendant(container, NS.a, 'xfrm');
  const rot = Number(getAttr(xfrm, null, 'rot'));
  const crop = parseSrcRectCrop(findDescendant(container, NS.pic, 'blipFill') ?? findDescendant(container, NS.a, 'blipFill'));
  const layout = container.localName === 'anchor' ? parseAnchorLayout(container) : undefined;

  return {
    kind: 'image',
    assetId,
    alt,
    ...(title !== undefined && title !== '' && title !== alt ? { title } : {}),
    ...(Number.isFinite(cx) && cx > 0 ? { widthPt: emuToPt(cx) } : {}),
    ...(Number.isFinite(cy) && cy > 0 ? { heightPt: emuToPt(cy) } : {}),
    ...(Number.isFinite(rot) && rot !== 0 ? { rotationDeg: rot / 60000 } : {}),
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
