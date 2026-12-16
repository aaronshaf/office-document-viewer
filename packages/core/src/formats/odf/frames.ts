import { getPartBytes, getPartText, hasPart, normalizeEntryName } from '../../archive/zip.js';
import { DocumentParseError } from '../../errors.js';
import type { ChartNode, ImageNode, MathNode } from '../../ir/types.js';
import { childElements, getAttr, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import { detectImageMime } from '../docx/drawing.js';
import { parseOdfChart } from './chart.js';
import { sanitizeOdfMathMl } from './mathml.js';
import { ODF_NS } from './ns.js';
import type { GraphicLayer } from './styles.js';
import { parseOdfLengthPt, rasterPixelSize } from './units.js';
import { dr, sv, type OdtCtx } from './odtTypes.js';

const DECODABLE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/bmp',
  'image/avif',
]);

function detectOdfImageMime(bytes: Uint8Array, fileName: string, hintMime?: string): string {
  const base = detectImageMime(bytes, fileName);
  if (base !== 'application/octet-stream') return base;
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (
    bytes.length >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70 &&
    bytes[8] === 0x61 && bytes[9] === 0x76 && bytes[10] === 0x69 && (bytes[11] === 0x66 || bytes[11] === 0x73)
  ) {
    return 'image/avif';
  }
  const dot = fileName.lastIndexOf('.');
  if (dot !== -1 && fileName.slice(dot + 1).toLowerCase() === 'avif') return 'image/avif';
  // Detect inline SVG payloads when no filename extension is available.
  let head = '';
  const limit = Math.min(bytes.length, 256);
  for (let i = 0; i < limit; i++) head += String.fromCharCode(bytes[i] as number);
  const trimmedHead = head.trimStart();
  if (trimmedHead.startsWith('<svg') || (trimmedHead.startsWith('<?xml') && trimmedHead.includes('<svg'))) {
    return 'image/svg+xml';
  }
  if (hintMime !== undefined && DECODABLE_IMAGE_MIMES.has(hintMime)) return hintMime;
  return base;
}

function decodeBase64(raw: string): Uint8Array | undefined {
  const cleaned = raw.replace(/\s+/g, '');
  if (cleaned === '') return undefined;
  try {
    const bin = atob(cleaned);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return undefined;
  }
}

interface ImageCandidate {
  readonly id?: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly fileName?: string;
}

function inspectImage(image: XmlElement, ctx: OdtCtx, deferredWarnings: Array<() => void>): ImageCandidate | undefined {
  const hintMime = dr(image, 'mime-type');
  const href = getAttr(image, ODF_NS.xlink, 'href');
  if (href !== undefined && href !== '') {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) || href.startsWith('//')) {
      deferredWarnings.push(() => ctx.diag.warn('EXTERNAL_IMAGE', ctx.part, 'Linked (external) images are not loaded', 'draw:image'));
      return undefined;
    }
    let path = href.replace(/^(\.\/)+/, '');
    try {
      path = decodeURIComponent(path);
    } catch {
      // keep the raw spelling
    }
    try {
      path = normalizeEntryName(path);
    } catch {
      deferredWarnings.push(() => ctx.diag.warn('UNSAFE_PATH', ctx.part, `Image path ${JSON.stringify(href)} is not allowed`, 'draw:image'));
      return undefined;
    }
    if (!hasPart(ctx.archive, path)) {
      deferredWarnings.push(() => ctx.diag.warn('MISSING_PART', ctx.part, `Image part ${path} is missing`, 'draw:image'));
      return undefined;
    }
    const id = `img:${path}`;
    const existing = ctx.assets[id];
    if (existing !== undefined) {
      return {
        id,
        mimeType: existing.mimeType,
        bytes: existing.bytes,
        ...(existing.fileName !== undefined ? { fileName: existing.fileName } : {}),
      };
    }
    const bytes = getPartBytes(ctx.archive, path);
    const fileName = path.slice(path.lastIndexOf('/') + 1);
    return { id, mimeType: detectOdfImageMime(bytes, fileName, hintMime), bytes, fileName };
  }

  const binEl = childElements(image, ODF_NS.office, 'binary-data')[0];
  if (binEl === undefined) return undefined;
  const bytes = decodeBase64(textContent(binEl));
  if (bytes === undefined || bytes.length === 0) return undefined;
  return { mimeType: detectOdfImageMime(bytes, '', hintMime), bytes };
}

function commitImage(candidate: ImageCandidate, ctx: OdtCtx): string {
  const id = candidate.id ?? `img:inline-${++ctx.counters.inlineImage}`;
  if (ctx.assets[id] === undefined) {
    ctx.assets[id] = {
      id,
      mimeType: candidate.mimeType,
      bytes: candidate.bytes,
      ...(candidate.fileName !== undefined ? { fileName: candidate.fileName } : {}),
    };
  }
  return id;
}


export function registerOdfImageAsset(ctx: OdtCtx, href: string | undefined, binaryBase64?: string): string | undefined {
  if (href !== undefined && href !== '') {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) || href.startsWith('//')) return undefined;
    let path = href.replace(/^(\.\/)+/, '');
    try {
      path = decodeURIComponent(path);
    } catch {
      // keep the raw spelling
    }
    try {
      path = normalizeEntryName(path);
    } catch {
      return undefined;
    }
    if (!hasPart(ctx.archive, path)) return undefined;
    const id = `img:${path}`;
    const existing = ctx.assets[id];
    if (existing !== undefined) return id;
    const bytes = getPartBytes(ctx.archive, path);
    const fileName = path.slice(path.lastIndexOf('/') + 1);
    ctx.assets[id] = { id, mimeType: detectOdfImageMime(bytes, fileName), bytes, fileName };
    return id;
  }
  if (binaryBase64 === undefined || binaryBase64 === '') return undefined;
  const bytes = decodeBase64(binaryBase64);
  if (bytes === undefined || bytes.length === 0) return undefined;
  const id = `img:inline-${++ctx.counters.inlineImage}`;
  ctx.assets[id] = { id, mimeType: detectOdfImageMime(bytes, ''), bytes };
  return id;
}


export function rasterSizePt(bytes: Uint8Array): { widthPt: number; heightPt: number } | undefined {
  const px = rasterPixelSize(bytes);
  if (px === undefined) return undefined;
  const dpiX = px.dpiX !== undefined && px.dpiX > 0 ? px.dpiX : 96;
  const dpiY = px.dpiY !== undefined && px.dpiY > 0 ? px.dpiY : 96;
  return { widthPt: (px.width * 72) / dpiX, heightPt: (px.height * 72) / dpiY };
}


function objectContentPath(href: string): string | undefined {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) || href.startsWith('//')) return undefined;
  let path = href.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  try {
    path = decodeURIComponent(path);
  } catch {
    // keep the raw spelling
  }
  try {
    return `${normalizeEntryName(path)}/content.xml`;
  } catch {
    return undefined;
  }
}

/** Parses an embedded `draw:object`: MathML formula objects become `MathNode`, chart objects become `ChartNode`. */
function parseEmbeddedObject(
  obj: XmlElement,
  ctx: OdtCtx,
  frameDims: { widthPt?: number; heightPt?: number; alt?: string },
): MathNode | ChartNode | undefined {
  const href = getAttr(obj, ODF_NS.xlink, 'href');
  if (href === undefined || href === '') return undefined;
  const path = objectContentPath(href);
  if (path === undefined || !hasPart(ctx.archive, path)) return undefined;
  const xml = getPartText(ctx.archive, path);
  let root: XmlElement;
  try {
    root = parseXml(xml, path);
  } catch (error) {
    if (!(error instanceof DocumentParseError)) throw error;
    ctx.diag.warn(error.code, path, `Embedded object could not be parsed: ${error.message}`, 'draw:object');
    return undefined;
  }
  const math = sanitizeOdfMathMl(root);
  if (math !== undefined) return math;
  return parseOdfChart(xml, frameDims);
}

/**
 * Frame offsets from `svg:x` / `svg:y`. `ImageNode.layout` in types.ts has no offset fields, so
 * these travel as extra properties for the HTML renderer (ODF 1.3 §20.298 / §20.327).
 */
type OdfImageLayout = NonNullable<ImageNode['layout']> & {
  readonly offsetXPt?: number;
  readonly offsetYPt?: number;
};

function roundLayoutPt(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * ODF 1.3 §20.298: `style:horizontal-pos="from-left"|"from-inside"` uses `svg:x`.
 * ODF 1.3 §20.327: `style:vertical-pos="from-top"` uses `svg:y`.
 */
function frameOffsets(frame: XmlElement, g: GraphicLayer | undefined): { offsetXPt?: number; offsetYPt?: number } {
  const hPos = g?.horizontalPos;
  const vPos = g?.verticalPos;
  const xPt = parseOdfLengthPt(sv(frame, 'x'));
  const yPt = parseOdfLengthPt(sv(frame, 'y'));
  const offsetXPt =
    (hPos === 'from-left' || hPos === 'from-inside') && xPt !== undefined && xPt !== 0
      ? roundLayoutPt(xPt)
      : undefined;
  const offsetYPt =
    vPos === 'from-top' && yPt !== undefined && yPt !== 0 ? roundLayoutPt(yPt) : undefined;
  return {
    ...(offsetXPt !== undefined ? { offsetXPt } : {}),
    ...(offsetYPt !== undefined ? { offsetYPt } : {}),
  };
}

/**
 * ODF 1.3 §20.393 `style:wrap` + §19.6 `text:anchor-type`: `as-char` stays in the line box;
 * other anchors are floating figures whose wrap mode maps onto IR `ImageNode.layout`.
 *
 * `wrapDistancePt` is always set (0 when `fo:margin-*` is absent) so the renderer can replace
 * UA float margins with the spec wrap distance instead of the DOCX-oriented 1rem default.
 */
function imageLayoutFromFrame(frame: XmlElement, ctx: OdtCtx): OdfImageLayout | undefined {
  const anchor = getAttr(frame, ODF_NS.text, 'anchor-type');
  if (anchor === undefined || anchor === 'as-char') return undefined;
  const styleName = dr(frame, 'style-name');
  const g: GraphicLayer | undefined = ctx.styles.resolve('graphic', styleName, ctx.scope).graphic;
  const wrap = g?.wrap ?? 'parallel';
  const dist = g?.wrapDistancePt;
  const distField = { wrapDistancePt: dist !== undefined && dist > 0 ? dist : 0 };
  const offsets = frameOffsets(frame, g);
  if (wrap === 'none') {
    return { wrap: 'topAndBottom', ...wrapAlign(g?.horizontalPos), ...distField, ...offsets };
  }
  if (wrap === 'run-through') {
    return {
      wrap: 'through',
      ...wrapAlign(g?.horizontalPos),
      ...(g?.runThrough === 'background' ? { behindText: true } : {}),
      ...distField,
      ...offsets,
    };
  }
  // left / right / parallel / dynamic / biggest → square wrap (paginator floats square/tight).
  const align =
    wrap === 'right' ? ('right' as const) : wrap === 'left' ? ('left' as const) : wrapAlign(g?.horizontalPos).align;
  return { wrap: 'square', ...(align !== undefined ? { align } : {}), ...distField, ...offsets };
}

function wrapAlign(horizontalPos: string | undefined): { align?: 'left' | 'center' | 'right' } {
  if (horizontalPos === 'right' || horizontalPos === 'outside') return { align: 'right' };
  if (horizontalPos === 'center') return { align: 'center' };
  if (horizontalPos === 'left' || horizontalPos === 'inside' || horizontalPos === 'from-left' || horizontalPos === 'from-inside') {
    return { align: 'left' };
  }
  return {};
}

export function parseOdfFrame(
  frame: XmlElement,
  ctx: OdtCtx,
  hoistBlocks?: (el: XmlElement, ctx: OdtCtx) => void,
): ImageNode | MathNode | ChartNode | undefined {
  const desc = childElements(frame, ODF_NS.svg, 'desc')[0];
  const title = childElements(frame, ODF_NS.svg, 'title')[0];
  const descText = desc === undefined ? '' : textContent(desc).trim();
  const titleText = title === undefined ? '' : textContent(title).trim();
  const widthPt = parseOdfLengthPt(sv(frame, 'width'));
  const heightPt = parseOdfLengthPt(sv(frame, 'height'));
  const alt = descText !== '' ? descText : titleText;

  // Prefer rich representation (`draw:object`: MathML formula or ODF chart) over fallback `draw:image`.
  for (const c of frame.children) {
    if (c.type === 'element' && c.ns === ODF_NS.draw && c.localName === 'object') {
      const rich = parseEmbeddedObject(c, ctx, {
        ...(widthPt !== undefined ? { widthPt } : {}),
        ...(heightPt !== undefined ? { heightPt } : {}),
        ...(alt !== '' ? { alt } : {}),
      });
      if (rich !== undefined) return rich;
    }
  }

  const images = childElements(frame, ODF_NS.draw, 'image');
  let node: ImageNode | undefined;
  if (images.length > 0) {
    const deferredWarnings: Array<() => void> = [];
    let firstValid: ImageCandidate | undefined;
    let chosen: ImageCandidate | undefined;
    for (const imageEl of images) {
      const cand = inspectImage(imageEl, ctx, deferredWarnings);
      if (cand === undefined) continue;
      if (firstValid === undefined) firstValid = cand;
      if (DECODABLE_IMAGE_MIMES.has(cand.mimeType)) {
        chosen = cand;
        break;
      }
    }
    chosen ??= firstValid;
    if (chosen !== undefined) {
      const assetId = commitImage(chosen, ctx);
      const desc = childElements(frame, ODF_NS.svg, 'desc')[0];
      const title = childElements(frame, ODF_NS.svg, 'title')[0];
      const descText = desc === undefined ? '' : textContent(desc).trim();
      const titleText = title === undefined ? '' : textContent(title).trim();
      const widthPt = parseOdfLengthPt(sv(frame, 'width'));
      const heightPt = parseOdfLengthPt(sv(frame, 'height'));
      const layout = imageLayoutFromFrame(frame, ctx);
      node = {
        kind: 'image',
        assetId,
        alt: descText !== '' ? descText : titleText,
        ...(titleText !== '' ? { title: titleText } : {}),
        ...(widthPt !== undefined ? { widthPt } : {}),
        ...(heightPt !== undefined ? { heightPt } : {}),
        ...(layout !== undefined ? { layout } : {}),
      };
      if (layout === undefined && getAttr(frame, ODF_NS.text, 'anchor-type') !== undefined && getAttr(frame, ODF_NS.text, 'anchor-type') !== 'as-char') {
        ctx.diag.info('FLOATING_IMAGE_INLINED', ctx.part, 'Floating images are rendered inline', 'draw:frame');
      }
    } else {
      for (const warn of deferredWarnings) warn();
    }
  }
  for (const c of frame.children) {
    if (c.type !== 'element' || c.ns !== ODF_NS.draw) continue;
    if (c.localName === 'text-box') hoistBlocks?.(c, ctx);
    else if (c.localName === 'object' || c.localName === 'object-ole' || c.localName === 'plugin') {
      ctx.diag.info('UNSUPPORTED_DRAWING', ctx.part, 'Embedded objects are not rendered', `draw:${c.localName}`);
    }
  }
  return node;
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------
