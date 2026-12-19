import {
  clampHairlineWidthMilliPt,
  type BlockNode,
  type InlineNode,
  type PdfAnnotation,
  type PdfDocumentIR,
  type PdfImagePlacement,
  type PdfInferredFigure,
  type PdfPage,
  type PdfInferredMath,
  type PdfPageSemanticBlock,
  type PdfLinearGradient,
  type PdfRadialGradient,
  type PdfTilingPattern,
  type PdfPathOp,
  type ParagraphBlock,
  type PdfTextSpan,
} from '@office-document-viewer/core';

import { computeFigureRegion, PX_PER_PT, type PdfFigureRegion } from './pdfFigureRegion.js';
import { buildEmbeddedFontFaceCss, resolveFontStack, type HostFontStackOverride } from './fonts.js';
import {
  isInferredCodeParagraph,
  renderBlocks,
  renderInferredCodeBlock,
} from './html/blocks.js';
import { createContext, type RenderContext, type RenderOptions } from './html/context.js';
import {
  escapeAttr,
  escapeHtml,
  hexRelativeLuminance,
  isDarkTheme,
  isVeryDarkHexColor,
  pt,
} from './html/escape.js';
import {
  orderPdfSpansForSelection,
  tagPreorderedPdfSpans,
  type OrderedPdfSpan,
} from './pdfReadingOrder.js';

export type RenderHtmlOptions = RenderOptions;

type HostFontStackFn = (family: string) => HostFontStackOverride | undefined;

let activeHostFontStack: HostFontStackFn | undefined;

function readHostFontStack(options: RenderHtmlOptions): HostFontStackFn | undefined {
  const fn = (options as RenderHtmlOptions & { hostFontStack?: HostFontStackFn }).hostFontStack;
  return typeof fn === 'function' ? fn : undefined;
}

const CSS_BLEND_MODES: ReadonlySet<string> = new Set([
  'normal',
  'multiply',
  'screen',
  'overlay',
  'darken',
  'lighten',
  'color-dodge',
  'color-burn',
  'hard-light',
  'soft-light',
  'difference',
  'exclusion',
  'hue',
  'saturation',
  'color',
  'luminosity',
]);

function ocgVisibility(doc: PdfDocumentIR): ReadonlyMap<string, boolean> {
  const map = new Map<string, boolean>();
  for (const ocg of doc.ocgs ?? []) {
    map.set(ocg.id, ocg.visible);
  }
  return map;
}

function isOcgVisible(visibility: ReadonlyMap<string, boolean>, ocgId: string | undefined): boolean {
  if (ocgId === undefined) {
    return true;
  }
  const visible = visibility.get(ocgId);
  return visible !== false;
}

function safePaintColor(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.toLowerCase() === 'none') {
    return 'none';
  }
  return undefined;
}

function sanitizeSvgPathD(d: string): string | undefined {
  const trimmed = d.trim();
  if (trimmed === '' || trimmed.length > 500_000) {
    return undefined;
  }
  if (!/^[MmLlHhVvCcSsQqTtAaZz0-9eE+.\s,.-]+$/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function mixBlendCss(blendMode: string | undefined): string | undefined {
  if (blendMode === undefined || blendMode === 'Normal') {
    return undefined;
  }
  const css = blendMode.replace(/([a-z])([A-Z])/g, '$1-$2').toLowerCase();
  return CSS_BLEND_MODES.has(css) ? css : undefined;
}

function safeHref(href: string): string | undefined {
  const trimmed = href.trim();
  if (trimmed === '') {
    return undefined;
  }
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('file:')
  ) {
    return undefined;
  }
  return trimmed;
}

function finiteNumber(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

/**
 * Distance from the top of a CSS `line-height: 1` inline box to its typographic baseline
 * as a fraction of `font-size`. With `line-height: 1`, browsers vertically center the font's
 * `(ascent + descent)` box inside `1em`, placing the baseline at `0.5 + (ascent - descent)/2`
 * (~0.845em for Helvetica/Liberation Sans, ~0.825em for Liberation Serif, ~0.865em for Liberation Mono,
 * ~0.885em for Noto Sans), rather than at `1.0em`.
 */
const PDF_BASELINE_FROM_TOP_RATIO = 0.845;

const embeddedBaselineCache = new WeakMap<
  PdfDocumentIR['assets'],
  Map<string, number | null>
>();

/**
 * Computes the CSS `line-height: 1` baseline-from-top fraction directly from an embedded SFNT's
 * `head.unitsPerEm`, `OS/2` (`USE_TYPO_METRICS`), and `hhea` tables.
 */
function readSfntBaselineRatio(bytes: Uint8Array): number | null {
  if (bytes.length < 12) return null;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sfnt = dv.getUint32(0);
  if (sfnt !== 0x0001_0000 && sfnt !== 0x74727565 && sfnt !== 0x4f54544f) return null;
  const numTables = Math.min(64, dv.getUint16(4));
  let headOff = -1;
  let headLen = 0;
  let hheaOff = -1;
  let hheaLen = 0;
  let os2Off = -1;
  let os2Len = 0;
  for (let i = 0; i < numTables; i += 1) {
    const rec = 12 + i * 16;
    if (rec + 16 > bytes.length) break;
    const tag = dv.getUint32(rec);
    const off = dv.getUint32(rec + 8);
    const len = dv.getUint32(rec + 12);
    if (off + len > bytes.length) continue;
    if (tag === 0x68656164) {
      headOff = off;
      headLen = len;
    } else if (tag === 0x68686561) {
      hheaOff = off;
      hheaLen = len;
    } else if (tag === 0x4f532f32) {
      os2Off = off;
      os2Len = len;
    }
  }
  if (headOff < 0 || headLen < 20) return null;
  const upem = dv.getUint16(headOff + 18);
  if (!(upem > 0)) return null;
  let asc = 0;
  let desc = 0;
  let have = false;
  if (os2Off >= 0 && os2Len >= 72) {
    const fsSel = dv.getUint16(os2Off + 62);
    if ((fsSel & 0x0080) !== 0) {
      asc = dv.getInt16(os2Off + 68);
      desc = dv.getInt16(os2Off + 70);
      have = asc > 0;
    }
  }
  if (!have && hheaOff >= 0 && hheaLen >= 8) {
    asc = dv.getInt16(hheaOff + 4);
    desc = dv.getInt16(hheaOff + 6);
    have = asc > 0;
  }
  if (!have) return null;
  const ratio = 0.5 + (asc + desc) / (2 * upem);
  return Number.isFinite(ratio) ? Math.min(1.0, Math.max(0.6, ratio)) : null;
}

function embeddedBaselineFromTopRatio(
  descriptor: PdfDocumentIR['fonts'][number] | undefined,
  assets: PdfDocumentIR['assets'] | undefined,
): number | undefined {
  const assetId = descriptor?.embedded?.regularAssetId;
  if (assetId === undefined || assets === undefined) return undefined;
  let cache = embeddedBaselineCache.get(assets);
  if (cache === undefined) {
    cache = new Map();
    embeddedBaselineCache.set(assets, cache);
  }
  const hit = cache.get(assetId);
  if (hit !== undefined) return hit ?? undefined;
  const bytes = assets[assetId]?.bytes;
  const computed = bytes !== undefined ? readSfntBaselineRatio(bytes) : null;
  cache.set(assetId, computed);
  return computed ?? undefined;
}

function baselineFromTopRatio(
  span: PdfTextSpan,
  descriptor: PdfDocumentIR['fonts'][number] | undefined,
  assets?: PdfDocumentIR['assets'],
): number {
  const embeddedRatio = embeddedBaselineFromTopRatio(descriptor, assets);
  if (embeddedRatio !== undefined) {
    return embeddedRatio;
  }
  const family = span.fontFamily?.trim().toLowerCase();
  if (family === undefined || family === '') {
    return PDF_BASELINE_FROM_TOP_RATIO;
  }
  if (family === 'trebuchet ms') {
    return 0.885;
  }
  if (family === 'courier new' || descriptor?.genericFamily === 'monospace' || descriptor?.pitch === 'fixed') {
    return 0.865;
  }
  if (family === 'times new roman' || descriptor?.genericFamily === 'serif') {
    return 0.825;
  }
  return PDF_BASELINE_FROM_TOP_RATIO;
}

function spanTopPt(
  span: PdfTextSpan,
  descriptor: PdfDocumentIR['fonts'][number] | undefined,
  assets?: PdfDocumentIR['assets'],
): number {
  // PdfTextSpan.yPt is the baseline in top-down page points (ISO 32000 §9.4.4, flipped).
  return span.yPt - span.fontSizePt * baselineFromTopRatio(span, descriptor, assets);
}

function spanColor(
  color: string | undefined,
  theme: RenderOptions['theme'],
): string | undefined {
  const paint = safePaintColor(color);
  if (paint === undefined || paint === 'none') {
    return undefined;
  }
  if (isDarkTheme(theme) && isVeryDarkHexColor(paint)) {
    return undefined;
  }
  return paint;
}

function renderPath(
  path: PdfPathOp,
  clipId?: string,
  fillGradientId?: string,
  fillRadialGradientId?: string,
  fillPatternId?: string,
): string | undefined {
  const d = sanitizeSvgPathD(path.d);
  if (d === undefined) {
    return undefined;
  }
  const fill = safePaintColor(path.fill);
  const stroke = safePaintColor(path.stroke);
  const attrs: string[] = [`d="${escapeAttr(d)}"`];
  if (fillPatternId !== undefined) {
    attrs.push(`fill="url(#${escapeAttr(fillPatternId)})"`);
  } else if (fillRadialGradientId !== undefined) {
    attrs.push(`fill="url(#${escapeAttr(fillRadialGradientId)})"`);
  } else if (fillGradientId !== undefined) {
    attrs.push(`fill="url(#${escapeAttr(fillGradientId)})"`);
  } else if (fill !== undefined) {
    attrs.push(`fill="${escapeAttr(fill)}"`);
  } else {
    attrs.push('fill="none"');
  }
  if (stroke !== undefined) {
    attrs.push(`stroke="${escapeAttr(stroke)}"`);
  }
  const strokeWidth = finiteNumber(path.strokeWidthPt);
  if (strokeWidth !== undefined) {
    // ISO 32000-1 §8.4.3.2: hairline `0 w` strokes clamp to the thinnest visible device pixel (0.5pt)
    // so technical drawings and form rules never vanish in SVG.
    const effectiveWidth =
      stroke !== undefined && strokeWidth === 0
        ? clampHairlineWidthMilliPt(0, 500) / 1000
        : strokeWidth;
    attrs.push(`stroke-width="${escapeAttr(String(effectiveWidth))}"`);
  }
  if (path.lineCap !== undefined) {
    attrs.push(`stroke-linecap="${escapeAttr(path.lineCap)}"`);
  }
  if (path.lineJoin !== undefined) {
    attrs.push(`stroke-linejoin="${escapeAttr(path.lineJoin)}"`);
  }
  const miter = finiteNumber(path.miterLimit);
  if (miter !== undefined) {
    attrs.push(`stroke-miterlimit="${escapeAttr(String(miter))}"`);
  }
  if (path.fillRule !== undefined) {
    attrs.push(`fill-rule="${escapeAttr(path.fillRule)}"`);
  }
  const fillOpacity = finiteNumber(path.fillOpacity);
  if (fillOpacity !== undefined && fillOpacity < 1) {
    attrs.push(`fill-opacity="${escapeAttr(String(fillOpacity))}"`);
  }
  const strokeOpacity = finiteNumber(path.strokeOpacity);
  if (strokeOpacity !== undefined && strokeOpacity < 1) {
    attrs.push(`stroke-opacity="${escapeAttr(String(strokeOpacity))}"`);
  }
  if (path.dashArray !== undefined && path.dashArray.length > 0) {
    const dash = path.dashArray.filter((n) => Number.isFinite(n) && n >= 0).join(' ');
    if (dash !== '') {
      attrs.push(`stroke-dasharray="${escapeAttr(dash)}"`);
    }
  }
  const blend = mixBlendCss(path.blendMode);
  const style = blend !== undefined ? ` style="mix-blend-mode: ${escapeAttr(blend)}"` : '';
  if (clipId !== undefined) {
    attrs.push(`clip-path="url(#${escapeAttr(clipId)})"`);
  }
  return `<path ${attrs.join(' ')}${style}/>`;
}

function isValidClipRect(
  cr: readonly [number, number, number, number] | undefined,
): cr is readonly [number, number, number, number] {
  if (cr === undefined || cr.length !== 4) return false;
  const [x0, y0, x1, y1] = cr;
  return Number.isFinite(x0) && Number.isFinite(y0) && Number.isFinite(x1) && Number.isFinite(y1) && x1 > x0 && y1 > y0;
}

/** CSS `clip-path: inset(...)` margins trimming an image to the active PDF clip (ISO 32000-1 §8.5.4), relative to the image box. */
function isHeavilyUpscaled(img: PdfImagePlacement): boolean {
  const pw = img.pixelWidth;
  const ph = img.pixelHeight;
  return (
    pw !== undefined &&
    ph !== undefined &&
    pw > 0 &&
    ph > 0 &&
    (img.widthPt / pw >= 2 || img.heightPt / ph >= 2)
  );
}

function imageNeedsSvgRaster(img: PdfImagePlacement): boolean {
  return img.clipText !== undefined;
}

function clipTextDefMarkup(
  clipText: NonNullable<PdfPathOp['clipText']>,
  fonts?: PdfDocumentIR['fonts'],
): string {
  const descriptor =
    clipText.fontFamily.trim() !== ''
      ? fonts?.find((f) => f.name === clipText.fontFamily)
      : undefined;
  const attrs = [
    `x="${escapeAttr(String(clipText.xPt))}"`,
    `y="${escapeAttr(String(clipText.yPt))}"`,
    `font-size="${escapeAttr(pt(clipText.fontSizePt))}"`,
    `font-family="${escapeAttr(resolvePdfFontStack(clipText.fontFamily, descriptor))}"`,
  ];
  if (clipText.bold === true) attrs.push('font-weight="700"');
  if (clipText.italic === true) attrs.push('font-style="italic"');
  const hs = finiteNumber(clipText.horizontalScale);
  if (hs !== undefined && Math.abs(hs - 1) > 0.005) {
    attrs.push(`transform="scale(${escapeAttr(String(round2(hs)))}, 1)"`);
  }
  return `<text ${attrs.join(' ')}>${escapeHtml(clipText.text)}</text>`;
}

function imageClipInsetCss(img: PdfImagePlacement): string | undefined {
  if (!isValidClipRect(img.clipRect)) {
    return undefined;
  }
  const [cx0, cy0, cx1, cy1] = img.clipRect;
  const ix1 = img.xPt + img.widthPt;
  const iy1 = img.yPt + img.heightPt;
  if (
    img.xPt >= cx0 - 1e-3 &&
    img.yPt >= cy0 - 1e-3 &&
    ix1 <= cx1 + 1e-3 &&
    iy1 <= cy1 + 1e-3
  ) {
    return undefined;
  }
  const top = Math.max(0, cy0 - img.yPt);
  const left = Math.max(0, cx0 - img.xPt);
  const bottom = Math.max(0, iy1 - cy1);
  const right = Math.max(0, ix1 - cx1);
  return `clip-path: inset(${pt(top)} ${pt(right)} ${pt(bottom)} ${pt(left)})`;
}

function paintOrderOf(item: PdfPathOp | PdfImagePlacement): number | undefined {
  const z = (item as { readonly _z?: number })._z;
  return typeof z === 'number' && Number.isFinite(z) ? z : undefined;
}

function renderLinearGradientDef(
  id: string,
  grad: PdfLinearGradient,
): string {
  const stops = grad.stops
    .map(
      (s) =>
        `<stop offset="${escapeAttr(String(s.offset))}" stop-color="${escapeAttr(s.color)}"/>`,
    )
    .join('');
  return `<linearGradient id="${escapeAttr(id)}" gradientUnits="userSpaceOnUse" x1="${escapeAttr(String(grad.x1))}" y1="${escapeAttr(String(grad.y1))}" x2="${escapeAttr(String(grad.x2))}" y2="${escapeAttr(String(grad.y2))}">${stops}</linearGradient>`;
}

function renderRadialGradientDef(id: string, grad: PdfRadialGradient): string {
  const stops = grad.stops
    .map(
      (s) =>
        `<stop offset="${escapeAttr(String(s.offset))}" stop-color="${escapeAttr(s.color)}"/>`,
    )
    .join('');
  return `<radialGradient id="${escapeAttr(id)}" gradientUnits="userSpaceOnUse" cx="${escapeAttr(String(grad.cx))}" cy="${escapeAttr(String(grad.cy))}" r="${escapeAttr(String(grad.r))}" fx="${escapeAttr(String(grad.fx))}" fy="${escapeAttr(String(grad.fy))}" fr="${escapeAttr(String(grad.fr))}">${stops}</radialGradient>`;
}

function renderTilingPatternDef(id: string, pat: PdfTilingPattern): string {
  const inner = pat.paths
    .map((p) => renderPath(p))
    .filter((fragment): fragment is string => fragment !== undefined)
    .join('');
  const x = finiteNumber(pat.offsetXPt) ?? 0;
  const y = finiteNumber(pat.offsetYPt) ?? 0;
  return `<pattern id="${escapeAttr(id)}" patternUnits="userSpaceOnUse" width="${escapeAttr(String(pat.xStepPt))}" height="${escapeAttr(String(pat.yStepPt))}" x="${escapeAttr(String(x))}" y="${escapeAttr(String(y))}"><svg viewBox="0 0 ${escapeAttr(String(pat.widthPt))} ${escapeAttr(String(pat.heightPt))}" width="${escapeAttr(String(pat.widthPt))}" height="${escapeAttr(String(pat.heightPt))}">${inner}</svg></pattern>`;
}

function renderSvgPaths(
  paths: readonly PdfPathOp[],
  page: PdfPage,
  groupKey: string,
  zIndex?: number,
  fonts?: PdfDocumentIR['fonts'],
): string {
  if (paths.length === 0) {
    return '';
  }
  const clipIdByKey = new Map<string, string>();
  const defsParts: string[] = [];
  let clipIndex = 0;
  let gradIndex = 0;
  let radialIndex = 0;
  let patternIndex = 0;
  const gradientIdByPath = new Map<PdfPathOp, string>();
  const radialIdByPath = new Map<PdfPathOp, string>();
  const patternIdByPath = new Map<PdfPathOp, string>();
  for (const p of paths) {
    if (p.clipText !== undefined) {
      const ct = p.clipText;
      const key = `text:${ct.text}|${ct.xPt}|${ct.yPt}|${ct.fontSizePt}|${ct.fontFamily}|${ct.bold ?? ''}|${ct.italic ?? ''}|${ct.horizontalScale ?? ''}`;
      if (clipIdByKey.has(key)) continue;
      const id = `odv-pct-${page.pageNumber}-${groupKey}${clipIndex}`;
      clipIndex += 1;
      clipIdByKey.set(key, id);
      defsParts.push(
        `<clipPath id="${escapeAttr(id)}" clipPathUnits="userSpaceOnUse">${clipTextDefMarkup(ct, fonts)}</clipPath>`,
      );
    }
    if (p.clipPathD !== undefined) {
      const d = sanitizeSvgPathD(p.clipPathD);
      if (d === undefined) continue;
      const rule = p.clipRule ?? 'nonzero';
      const key = `path:${d}|${rule}`;
      if (clipIdByKey.has(key)) continue;
      const id = `odv-pcp-${page.pageNumber}-${groupKey}${clipIndex}`;
      clipIndex += 1;
      clipIdByKey.set(key, id);
      defsParts.push(
        `<clipPath id="${escapeAttr(id)}" clipPathUnits="userSpaceOnUse"><path d="${escapeAttr(d)}" clip-rule="${escapeAttr(rule)}"/></clipPath>`,
      );
    }
    if (!isValidClipRect(p.clipRect)) continue;
    const key = `rect:${p.clipRect.join(',')}`;
    if (clipIdByKey.has(key)) continue;
    const id = `odv-pc-${page.pageNumber}-${groupKey}${clipIndex}`;
    clipIndex += 1;
    clipIdByKey.set(key, id);
    const [x0, y0, x1, y1] = p.clipRect;
    defsParts.push(
      `<clipPath id="${escapeAttr(id)}"><rect x="${escapeAttr(String(x0))}" y="${escapeAttr(String(y0))}" width="${escapeAttr(String(x1 - x0))}" height="${escapeAttr(String(y1 - y0))}"/></clipPath>`,
    );
  }
  for (const p of paths) {
    if (p.fillGradient === undefined || gradientIdByPath.has(p)) continue;
    const gid = `odv-pg-${page.pageNumber}-${groupKey}${gradIndex}`;
    gradIndex += 1;
    gradientIdByPath.set(p, gid);
    defsParts.push(renderLinearGradientDef(gid, p.fillGradient));
  }
  for (const p of paths) {
    if (p.fillRadialGradient === undefined || radialIdByPath.has(p)) continue;
    const gid = `odv-prg-${page.pageNumber}-${groupKey}${radialIndex}`;
    radialIndex += 1;
    radialIdByPath.set(p, gid);
    defsParts.push(renderRadialGradientDef(gid, p.fillRadialGradient));
  }
  for (const p of paths) {
    if (p.fillPattern === undefined || patternIdByPath.has(p)) continue;
    const pid = `odv-pp-${page.pageNumber}-${groupKey}${patternIndex}`;
    patternIndex += 1;
    patternIdByPath.set(p, pid);
    defsParts.push(renderTilingPatternDef(pid, p.fillPattern));
  }
  const inner = paths
    .map((p) => {
      let clipId: string | undefined;
      if (p.clipText !== undefined) {
        const ct = p.clipText;
        clipId = clipIdByKey.get(
          `text:${ct.text}|${ct.xPt}|${ct.yPt}|${ct.fontSizePt}|${ct.fontFamily}|${ct.bold ?? ''}|${ct.italic ?? ''}|${ct.horizontalScale ?? ''}`,
        );
      }
      if (p.clipPathD !== undefined) {
        const d = sanitizeSvgPathD(p.clipPathD);
        const rule = p.clipRule ?? 'nonzero';
        if (d !== undefined) {
          clipId = clipId ?? clipIdByKey.get(`path:${d}|${rule}`);
        }
      }
      if (clipId === undefined && p.clipText === undefined && isValidClipRect(p.clipRect)) {
        clipId = clipIdByKey.get(`rect:${p.clipRect.join(',')}`);
      }
      const fillGradId = p.fillGradient !== undefined ? gradientIdByPath.get(p) : undefined;
      const fillRadialId = p.fillRadialGradient !== undefined ? radialIdByPath.get(p) : undefined;
      const fillPatId = p.fillPattern !== undefined ? patternIdByPath.get(p) : undefined;
      return renderPath(p, clipId, fillGradId, fillRadialId, fillPatId);
    })
    .filter((fragment): fragment is string => fragment !== undefined)
    .join('');
  if (inner === '') {
    return '';
  }
  const defs = defsParts.length > 0 ? `<defs>${defsParts.join('')}</defs>` : '';
  const zStyle = zIndex !== undefined ? ` style="z-index: ${zIndex}"` : '';
  return `<svg class="odv-pdf-svg" viewBox="0 0 ${page.widthPt} ${page.heightPt}" width="${pt(page.widthPt)}" height="${pt(page.heightPt)}"${zStyle} aria-hidden="true">${defs}${inner}</svg>`;
}

function renderSvgLayer(
  page: PdfPage,
  visibility: ReadonlyMap<string, boolean>,
  fonts?: PdfDocumentIR['fonts'],
): string {
  const paths = page.paths.filter((p) => isOcgVisible(visibility, p.ocgId));
  return renderSvgPaths(paths, page, '', undefined, fonts);
}

function renderImageTag(
  img: PdfImagePlacement,
  assetUrls: ReadonlyMap<string, string>,
  zIndex?: number,
  page?: PdfPage,
): string | undefined {
  const src = assetUrls.get(img.assetId);
  if (src === undefined) {
    return undefined;
  }
  const pixelated = img.interpolate !== true && isHeavilyUpscaled(img);
  if (imageNeedsSvgRaster(img) && page !== undefined) {
    const opacity = finiteNumber(img.opacity);
    const blend = mixBlendCss(img.blendMode);
    const imgAttrs = [
      `href="${escapeAttr(src)}"`,
      'x="0"',
      'y="0"',
      `width="${escapeAttr(String(img.widthPt))}"`,
      `height="${escapeAttr(String(img.heightPt))}"`,
      pixelated ? 'image-rendering="pixelated"' : undefined,
      opacity !== undefined && opacity < 1 ? `opacity="${escapeAttr(String(opacity))}"` : undefined,
    ]
      .filter((part): part is string => part !== undefined)
      .join(' ');
    let defs = '';
    let clipAttr = '';
    if (img.clipText !== undefined) {
      const clipId = `odv-ict-${page.pageNumber}-${img.assetId}`;
      const ct = img.clipText;
      const localText = {
        ...ct,
        xPt: ct.xPt - img.xPt,
        yPt: ct.yPt - img.yPt,
      };
      defs = `<defs><clipPath id="${escapeAttr(clipId)}">${clipTextDefMarkup(localText)}</clipPath></defs>`;
      clipAttr = ` clip-path="url(#${escapeAttr(clipId)})"`;
    }
    const posStyle = [
      `left: ${pt(img.xPt)}`,
      `top: ${pt(img.yPt)}`,
      `width: ${pt(img.widthPt)}`,
      `height: ${pt(img.heightPt)}`,
      zIndex !== undefined ? `z-index: ${zIndex}` : undefined,
      blend !== undefined ? `mix-blend-mode: ${blend}` : undefined,
      pixelated ? 'image-rendering: pixelated' : undefined,
    ]
      .filter((part): part is string => part !== undefined)
      .join('; ');
    const irStyle = pixelated ? `<style>image{image-rendering:pixelated;image-rendering:crisp-edges;}</style>` : '';
    return `<svg class="odv-pdf-svg odv-pdf-image" style="${escapeAttr(posStyle)}" viewBox="0 0 ${escapeAttr(String(img.widthPt))} ${escapeAttr(String(img.heightPt))}" width="${pt(img.widthPt)}" height="${pt(img.heightPt)}" aria-hidden="true">${irStyle}${defs}<image ${imgAttrs}${clipAttr}/></svg>`;
  }
  const opacity = finiteNumber(img.opacity);
  const blend = mixBlendCss(img.blendMode);
  const clipInset = imageClipInsetCss(img);
  const style = [
    `left: ${pt(img.xPt)}`,
    `top: ${pt(img.yPt)}`,
    `width: ${pt(img.widthPt)}`,
    `height: ${pt(img.heightPt)}`,
    opacity !== undefined && opacity < 1 ? `opacity: ${opacity}` : undefined,
    blend !== undefined ? `mix-blend-mode: ${blend}` : undefined,
    clipInset,
    pixelated ? 'image-rendering: pixelated' : undefined,
    zIndex !== undefined ? `z-index: ${zIndex}` : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join('; ');
  return `<img class="odv-pdf-image" src="${escapeAttr(src)}" alt="${escapeAttr(img.alt ?? '')}" style="${escapeAttr(style)}"${pixelated ? ' image-rendering="pixelated"' : ''} />`;
}

function renderImagesLayer(
  page: PdfPage,
  assetUrls: ReadonlyMap<string, string>,
  visibility: ReadonlyMap<string, boolean>,
): string {
  const parts: string[] = [];
  for (const img of page.images) {
    if (!isOcgVisible(visibility, img.ocgId)) {
      continue;
    }
    const tag = renderImageTag(img, assetUrls, undefined, page);
    if (tag !== undefined) {
      parts.push(tag);
    }
  }
  return parts.join('');
}

/**
 * Emits SVG paths and raster images in ISO 32000-1 §8.2 painter's order when paths are painted
 * after images (e.g. Form XObject vector shapes overlaid onto soft-masked drop shadows).
 */
function renderGraphicsLayers(
  page: PdfPage,
  assetUrls: ReadonlyMap<string, string>,
  visibility: ReadonlyMap<string, boolean>,
  fonts?: PdfDocumentIR['fonts'],
): string {
  const paths = page.paths.filter((p) => isOcgVisible(visibility, p.ocgId));
  const images = page.images.filter((img) => isOcgVisible(visibility, img.ocgId) && assetUrls.has(img.assetId));
  if (paths.length === 0 || images.length === 0) {
    return renderSvgLayer(page, visibility, fonts) + renderImagesLayer(page, assetUrls, visibility);
  }
  let minImgZ = Infinity;
  let maxPathZ = -Infinity;
  for (const img of images) {
    const z = paintOrderOf(img);
    if (z === undefined) return renderSvgLayer(page, visibility, fonts) + renderImagesLayer(page, assetUrls, visibility);
    if (z < minImgZ) minImgZ = z;
  }
  for (const p of paths) {
    const z = paintOrderOf(p);
    if (z === undefined) return renderSvgLayer(page, visibility, fonts) + renderImagesLayer(page, assetUrls, visibility);
    if (z > maxPathZ) maxPathZ = z;
  }
  if (maxPathZ <= minImgZ) {
    return renderSvgLayer(page, visibility, fonts) + renderImagesLayer(page, assetUrls, visibility);
  }
  type PaintItem =
    | { readonly kind: 'path'; readonly z: number; readonly idx: number; readonly path: PdfPathOp }
    | { readonly kind: 'image'; readonly z: number; readonly idx: number; readonly img: PdfImagePlacement };
  const items: PaintItem[] = [
    ...paths.map((path, idx) => ({ kind: 'path' as const, z: paintOrderOf(path)!, idx, path })),
    ...images.map((img, idx) => ({ kind: 'image' as const, z: paintOrderOf(img)!, idx, img })),
  ];
  items.sort((a, b) => a.z - b.z || a.idx - b.idx);
  const out: string[] = [];
  let run: PdfPathOp[] = [];
  let svgRunIdx = 0;
  const flushRun = (): void => {
    if (run.length === 0) return;
    const html = renderSvgPaths(run, page, `r${svgRunIdx}-`, 1, fonts);
    svgRunIdx += 1;
    if (html !== '') out.push(html);
    run = [];
  };
  for (const item of items) {
    if (item.kind === 'path') {
      run.push(item.path);
    } else {
      flushRun();
      const tag = renderImageTag(item.img, assetUrls, 1, page);
      if (tag !== undefined) out.push(tag);
    }
  }
  flushRun();
  return out.join('');
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

interface SpanPlacement {
  /** Page-point origin of the enclosing semantic wrapper; `left` / `top` become offsets from it. */
  readonly originXPt?: number;
  readonly originYPt?: number;
  /** Running header / footer / page number: hidden from assistive tech, still visible and selectable. */
  readonly artifact?: boolean;
  /** Raw scattered equation glyph covered by a `role="math"` landmark: hidden from AT, still visible and selectable. */
  readonly mathRaw?: boolean;
}

function spanFontDescriptor(
  span: PdfTextSpan,
  fonts: PdfDocumentIR['fonts'],
): PdfDocumentIR['fonts'][number] | undefined {
  return span.fontFamily !== undefined && span.fontFamily.trim() !== ''
    ? fonts.find((f) => f.name === span.fontFamily)
    : undefined;
}

function renderTextSpan(
  item: OrderedPdfSpan,
  pageNumber: number,
  options: RenderHtmlOptions,
  fonts: PdfDocumentIR['fonts'],
  assets: PdfDocumentIR['assets'],
  placement: SpanPlacement = {},
): string {
  const span = item.span;
  const descriptor = spanFontDescriptor(span, fonts);
  const topPt = spanTopPt(span, descriptor, assets);
  const decls: string[] = [
    `left: ${pt(placement.originXPt !== undefined ? span.xPt - placement.originXPt : span.xPt)}`,
    `top: ${pt(placement.originYPt !== undefined ? topPt - placement.originYPt : topPt)}`,
    `font-size: ${pt(span.fontSizePt)}`,
  ];
  const isOutline = span.fontFamily !== undefined && /\bOutline\b/i.test(span.fontFamily);
  if (span.fontFamily !== undefined && span.fontFamily.trim() !== '') {
    decls.push(`font-family: ${resolvePdfFontStack(span.fontFamily, descriptor)}`);
    if (span.bold === true) {
      const weight = resolvePdfBoldWeight(span.fontFamily, descriptor);
      decls.push(`font-weight: ${weight}`);
    }
    if (isCondensedFont(span.fontFamily, descriptor)) {
      decls.push('font-stretch: condensed');
    }
  } else if (span.bold === true) {
    decls.push('font-weight: 700');
  }
  if (span.italic === true) {
    decls.push('font-style: italic');
  }
  const color = spanColor(span.color, options.theme);
  if (isOutline) {
    const strokeW = Math.max(0.45, Math.round(span.fontSizePt * 0.04 * 1000) / 1000);
    decls.push('color: transparent');
    decls.push(`-webkit-text-stroke: ${pt(strokeW)} ${color ?? '#000000'}`);
  } else if (color !== undefined) {
    decls.push(`color: ${color}`);
  }
  const opacity = finiteNumber(span.opacity);
  if (opacity !== undefined && opacity < 1) {
    decls.push(`opacity: ${opacity}`);
  }
  const rot = finiteNumber(span.rotationDeg);
  const hs = finiteNumber(span.horizontalScale);
  const embeddedPdfFont =
    span.fontFamily !== undefined && /^odv-pdf-(?:emb|sym)-/i.test(span.fontFamily.trim());
  if (rot !== undefined && rot !== 0 && hs !== undefined && Math.abs(hs - 1) > 0.005) {
    decls.push(`transform: rotate(${rot}deg) scaleX(${round2(hs)})`);
  } else if (rot !== undefined && rot !== 0) {
    decls.push(`transform: rotate(${rot}deg)`);
  } else if (hs !== undefined && Math.abs(hs - 1) > 0.005) {
    decls.push(`transform: scaleX(${round2(hs)})`);
  }
  // ISO 32000-1 §9.3.3 / §9.4.3 justified word spacing. `wordSpacingPt` is in final page points, but CSS
  // `word-spacing` is applied before the span's `scaleX(hs)` transform, so divide the anisotropy back out.
  const wordSpacing = finiteNumber(span.wordSpacingPt);
  if (wordSpacing !== undefined && wordSpacing !== 0) {
    const hsDiv = hs !== undefined && hs > 0 ? hs : 1;
    decls.push(`word-spacing: ${pt(round3(wordSpacing / hsDiv))}`);
  }
  const rotatedClass = item.isRotated ? ' odv-pdf-span-rotated' : '';
  const dataAttrs = [
    `data-pdf-page="${pageNumber}"`,
    `data-pdf-col="${item.colIndex}"`,
    `data-pdf-para="${item.paraIndex}"`,
    `data-pdf-line="${item.lineIndex}"`,
    `data-pdf-x="${round2(span.xPt)}"`,
    `data-pdf-y="${round2(span.yPt)}"`,
    `data-pdf-w="${round2(item.estWidthPt)}"`,
    `data-pdf-fs="${round2(span.fontSizePt)}"`,
    ...(span.widthPt !== undefined && Number.isFinite(span.widthPt) && span.widthPt > 0
      ? [`data-pdf-target-w="${round2(span.widthPt)}"`]
      : []),
    ...(hs !== undefined && Math.abs(hs - 1) > 0.005 ? [`data-pdf-sx="${round2(hs)}"`] : []),
    ...(embeddedPdfFont ? ['data-pdf-embedded="1"'] : []),
    ...(rot !== undefined && rot !== 0 ? [`data-pdf-rot="${rot}"`] : []),
  ].join(' ');
  const artifactAttrs =
    (placement.artifact === true || placement.mathRaw === true ? ' aria-hidden="true"' : '') +
    (placement.artifact === true ? ' data-pdf-artifact="true"' : '') +
    (placement.mathRaw === true ? ' data-pdf-math-raw="true"' : '');
  return `<span class="odv-pdf-span${rotatedClass}"${artifactAttrs} ${dataAttrs} style="${escapeAttr(decls.join('; '))}">${escapeHtml(span.text)}</span>`;
}

function resolveFontStackFromName(
  name: string,
  descriptor: PdfDocumentIR['fonts'][number],
  host?: HostFontStackOverride,
): string {
  return resolveFontStack(
    name,
    descriptor.genericFamily,
    descriptor.pitch,
    descriptor.panose1,
    descriptor.altNames,
    host,
  );
}

function sanitizePdfCssFontUrl(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('javascript:') || lower.startsWith('vbscript:')) {
    return undefined;
  }
  const escaped = trimmed.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `url("${escaped}")`;
}

function pdfEmbeddedFontFormat(
  mimeType: string | undefined,
  assetUrl: string,
): 'opentype' | 'truetype' | undefined {
  const mime = mimeType?.toLowerCase();
  if (mime === 'font/otf' || mime === 'application/font-sfnt') {
    return 'opentype';
  }
  if (mime === 'font/ttf') {
    return 'truetype';
  }
  const lowerUrl = assetUrl.trim().toLowerCase();
  if (lowerUrl.startsWith('data:font/otf') || /\.otf(?:$|[?#])/i.test(lowerUrl)) {
    return 'opentype';
  }
  if (lowerUrl.startsWith('data:font/ttf') || /\.ttf(?:$|[?#])/i.test(lowerUrl)) {
    return 'truetype';
  }
  return undefined;
}

/** Inline `@font-face` rules for PDF embedded font assets (SSR / headless visual diff). */
export function renderEmbeddedFontFaceCss(
  doc: PdfDocumentIR,
  assetUrls: ReadonlyMap<string, string>,
): string {
  const rules: string[] = [];
  const passthroughFonts: PdfDocumentIR['fonts'][number][] = [];

  for (const font of doc.fonts) {
    const embedded = font.embedded;
    if (embedded === undefined) {
      continue;
    }
    if (!/^odv-pdf-(?:sym|emb)-/i.test(font.name.trim())) {
      passthroughFonts.push(font);
      continue;
    }
    const family = `'${font.name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    const assetIds = [
      embedded.regularAssetId,
      embedded.boldAssetId,
      embedded.italicAssetId,
      embedded.boldItalicAssetId,
    ].filter((id): id is string => id !== undefined);
    for (const assetId of assetIds) {
      const assetUrl = assetUrls.get(assetId);
      if (assetUrl === undefined) {
        continue;
      }
      const srcUrl = sanitizePdfCssFontUrl(assetUrl);
      if (srcUrl === undefined) {
        continue;
      }
      const fmt = pdfEmbeddedFontFormat(doc.assets[assetId]?.mimeType, assetUrl);
      const src = fmt !== undefined ? `${srcUrl} format('${fmt}')` : srcUrl;
      // Cover the full weight/style/stretch range so browsers never apply synthetic bold/italic/condense
      // on top of an embedded PDF subset that already bakes weight/slant/width into its outlines.
      rules.push(
        `@font-face{font-family: ${family};src: ${src};font-display: swap;font-weight: 100 900;font-style: oblique -90deg 90deg;font-stretch: 50% 200%}`,
      );
    }
  }

  const baseCss =
    passthroughFonts.length > 0
      ? buildEmbeddedFontFaceCss({ ...doc, fonts: passthroughFonts }, assetUrls)
      : '';
  return baseCss + rules.join('');
}

function resolvePdfFontStack(
  name: string,
  descriptor: PdfDocumentIR['fonts'][number] | undefined,
): string {
  const trimmed = name.trim();
  // PDF symbolic subsets encode glyph-IDs, not Unicode — never overlay host fonts.
  if (/^odv-pdf-sym-\d+$/i.test(trimmed)) {
    return `'${trimmed.replace(/'/g, '')}'`;
  }
  if (/^odv-pdf-emb-/i.test(trimmed)) {
    const embQuoted = `'${trimmed.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    const alts = descriptor?.altNames ?? [];
    const fallbackFamily =
      alts.find((a) => a !== name && !/^[A-Z]{6}\+/.test(a) && !/^odv-pdf-/i.test(a)) ??
      alts.find((a) => a !== name && !/^odv-pdf-/i.test(a));
    if (fallbackFamily !== undefined && descriptor !== undefined) {
      const cleanFallback = fallbackFamily.replace(/^[A-Z]{6}\+/, '');
      const restAlts = alts.filter((a) => a !== name && a !== fallbackFamily && a !== cleanFallback);
      const fallbackStack = resolvePdfFontStack(cleanFallback, {
        ...descriptor,
        name: cleanFallback,
        ...(restAlts.length > 0 ? { altNames: restAlts } : { altNames: [] }),
      });
      return `${embQuoted}, ${fallbackStack}`;
    }
    const generic =
      descriptor?.genericFamily ?? (descriptor?.pitch === 'fixed' ? 'monospace' : 'sans-serif');
    return `${embQuoted}, ${generic}`;
  }
  if (name.trim().toLowerCase() === 'trebuchet ms') {
    return "'Trebuchet MS', 'Noto Sans', 'Liberation Sans', sans-serif";
  }
  if (/^helvetica\s+(?:condensed|black(?:\s+condensed)?|outline)$/i.test(name.trim())) {
    return "'Helvetica', 'Arial', 'Liberation Sans', sans-serif";
  }
  if (/^arial\s+(?:condensed|black(?:\s+condensed)?|outline)$/i.test(name.trim())) {
    return "'Arial', 'Liberation Sans', 'Arimo', Helvetica, sans-serif";
  }
  const host = activeHostFontStack?.(trimmed);
  const base =
    descriptor !== undefined
      ? resolveFontStackFromName(name, descriptor, host)
      : resolveFontStack(name, undefined, undefined, undefined, undefined, host);
  if (
    (descriptor?.genericFamily === 'monospace' || descriptor?.pitch === 'fixed') &&
    !base.includes('Liberation Mono')
  ) {
    return `'${name.replace(/'/g, '')}', 'Liberation Mono', 'DejaVu Sans Mono', monospace`;
  }
  if (
    descriptor?.genericFamily === 'sans-serif' &&
    /franklin/i.test(name) &&
    base.endsWith(', sans-serif') &&
    !base.includes('Liberation Sans')
  ) {
    return base.replace(/, sans-serif$/, `, 'Liberation Sans', 'Arial', sans-serif`);
  }
  return base;
}

function resolvePdfBoldWeight(
  name: string,
  descriptor: PdfDocumentIR['fonts'][number] | undefined,
): number {
  if (/\b(?:Black|Heavy)\b/i.test(name)) {
    return 900;
  }
  const alts = descriptor?.altNames;
  if (alts === undefined || alts.length === 0) {
    return 700;
  }
  const hasHeavy = alts.some((a) => /(?:heavy|black|[-,]blk(?:cn|cond)?\b)/i.test(a));
  const hasStdBold = alts.some((a) => /(?:bold|[-,]bd(?:it|cn|cno|ou)?\b)/i.test(a) && !/semibold|demibold|extrabold|ultrabold/i.test(a));
  const hasDemi = alts.some((a) => /(?:demi(?!.*light)|semibold)/i.test(a));
  if (hasDemi && !hasStdBold && !hasHeavy) {
    return 600;
  }
  if (hasHeavy && !hasStdBold) {
    return 900;
  }
  return 700;
}

function isCondensedOnlyFont(descriptor: PdfDocumentIR['fonts'][number] | undefined): boolean {
  const alts = descriptor?.altNames;
  if (alts === undefined || alts.length === 0) {
    return false;
  }
  return alts.every((a) => /(?:condensed|[-,]blkcn\b|[-,](?:bd)?cn(?:o)?\b|narrow)/i.test(a));
}

function isCondensedFont(
  name: string,
  descriptor: PdfDocumentIR['fonts'][number] | undefined,
): boolean {
  return /\b(?:Condensed|Narrow)\b/i.test(name) || isCondensedOnlyFont(descriptor);
}

// ---------------------------------------------------------------------------
// Pages-mode semantic wrappers (headings, paragraphs, lists, footnotes)
// ---------------------------------------------------------------------------

/** One horizontal, visible span of the text layer in DOM (reading) order. */
interface SemSpanGeo {
  readonly idx: number;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly baselineY: number;
  readonly fontSizePt: number;
}

interface SemBox {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

interface SemItemPlan {
  readonly bbox: SemBox;
  /** Positions in the ordered horizontal list. */
  readonly members: readonly number[];
}

interface SemTableCellPlan {
  readonly bbox: SemBox;
  /** Positions in the ordered horizontal list. */
  readonly members: readonly number[];
  readonly role: 'cell' | 'columnheader' | 'rowheader';
  /** 0-based grid coordinates. */
  readonly rowIndex: number;
  readonly colIndex: number;
  readonly colSpan: number;
  readonly rowSpan: number;
}

interface SemTableRowPlan {
  readonly rowIndex: number;
  readonly cells: readonly SemTableCellPlan[];
}

type SemBlockTag = 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'p' | 'blockquote' | 'aside';

type SemPlan =
  | {
      readonly kind: 'block';
      readonly semKind: PdfPageSemanticBlock['kind'];
      readonly tag: SemBlockTag;
      readonly source: 'struct-tree' | 'inferred';
      readonly bbox: SemBox;
      readonly members: readonly number[];
    }
  | {
      readonly kind: 'list';
      readonly ordered: boolean;
      readonly start: number | undefined;
      readonly source: 'struct-tree' | 'inferred';
      readonly items: readonly SemItemPlan[];
    }
  | {
      readonly kind: 'table';
      readonly source: 'struct-tree' | 'inferred';
      readonly rowCount: number;
      readonly colCount: number;
      readonly caption: string | undefined;
      readonly rows: readonly SemTableRowPlan[];
    };

/** Slack (pt) between a span's own centre and its cell box: the core maps spans with approximate metrics. */
const SEM_TABLE_CELL_SLACK_PT = 3;
/** Every table cell must keep at least this many spans overall, else the grid does not describe the text. */
const SEM_TABLE_MIN_MEMBERS = 2;

function planSemanticTable(
  block: PdfPageSemanticBlock,
  claimed: ReadonlySet<number>,
  posByIdx: ReadonlyMap<number, number>,
  geoAt: (pos: number) => SemSpanGeo,
): SemPlan | undefined {
  const rows = block.rows;
  if (rows === undefined || rows.length === 0) return undefined;
  const taken = new Set<number>();
  const rowPlans: SemTableRowPlan[] = [];
  let withMembers = 0;
  let total = 0;
  let maxRow = 0;
  let maxCol = 0;
  for (const row of rows) {
    const cellPlans: SemTableCellPlan[] = [];
    for (const cell of row.cells) {
      if (!isUsableSemBox(cell.bbox)) return undefined;
      const members: number[] = [];
      for (const idx of cell.spanIndices) {
        const pos = posByIdx.get(idx);
        if (pos === undefined || claimed.has(pos) || taken.has(pos)) continue;
        const g = geoAt(pos);
        if (g.left < 0 || g.top < 0) continue;
        const cx = (g.left + g.right) / 2;
        const cy = (g.top + g.bottom) / 2;
        if (
          cx < cell.bbox.x0 - SEM_TABLE_CELL_SLACK_PT ||
          cx > cell.bbox.x1 + SEM_TABLE_CELL_SLACK_PT ||
          cy < cell.bbox.y0 - SEM_TABLE_CELL_SLACK_PT ||
          cy > cell.bbox.y1 + SEM_TABLE_CELL_SLACK_PT
        ) {
          continue;
        }
        taken.add(pos);
        members.push(pos);
      }
      members.sort((a, b) => a - b);
      if (members.length > 0) withMembers += 1;
      total += members.length;
      const colSpan = Math.max(1, cell.colSpan ?? 1);
      const rowSpan = Math.max(1, cell.rowSpan ?? 1);
      maxRow = Math.max(maxRow, cell.rowIndex + rowSpan);
      maxCol = Math.max(maxCol, cell.colIndex + colSpan);
      cellPlans.push({
        bbox: { x0: cell.bbox.x0, y0: cell.bbox.y0, x1: cell.bbox.x1, y1: cell.bbox.y1 },
        members,
        role: cell.isHeader ? (cell.scope === 'row' ? 'rowheader' : 'columnheader') : 'cell',
        rowIndex: cell.rowIndex,
        colIndex: cell.colIndex,
        colSpan,
        rowSpan,
      });
    }
    if (cellPlans.length === 0) continue;
    rowPlans.push({ rowIndex: Math.min(...cellPlans.map((c) => c.rowIndex)), cells: cellPlans });
  }
  if (rowPlans.length === 0 || withMembers < 2 || total < SEM_TABLE_MIN_MEMBERS) return undefined;
  const declaredRows = block.rowCount ?? maxRow;
  const declaredCols = block.colCount ?? maxCol;
  return {
    kind: 'table',
    source: block.source,
    rowCount: Math.max(declaredRows, maxRow),
    colCount: Math.max(declaredCols, maxCol),
    caption: block.caption,
    rows: rowPlans,
  };
}

function semPlanMembers(plan: SemPlan): number[] {
  if (plan.kind === 'block') return [...plan.members];
  if (plan.kind === 'list') return plan.items.flatMap((it) => it.members);
  return plan.rows.flatMap((row) => row.cells.flatMap((cell) => cell.members));
}

/** Blink stores layout lengths in 1/64 px; origins on that grid keep `origin + offset` bit-identical to the direct position. */
function snapDownToLayoutGridPt(valuePt: number): number {
  return (Math.floor((valuePt * 256) / 3) * 3) / 256;
}

function isUsableSemBox(box: SemBox): boolean {
  return (
    Number.isFinite(box.x0) &&
    Number.isFinite(box.y0) &&
    Number.isFinite(box.x1) &&
    Number.isFinite(box.y1) &&
    box.x1 - box.x0 > 0 &&
    box.y1 - box.y0 > 0
  );
}

function unionSemGeo(geos: readonly SemSpanGeo[]): SemBox {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const g of geos) {
    if (g.left < x0) x0 = g.left;
    if (g.top < y0) y0 = g.top;
    if (g.right > x1) x1 = g.right;
    if (g.bottom > y1) y1 = g.bottom;
  }
  return { x0, y0, x1, y1 };
}

/** Prefers the inferred bbox when it plausibly describes the same text; otherwise the spans' own union. */
function chooseSemBox(inferred: SemBox | undefined, union: SemBox): SemBox {
  if (inferred === undefined || !isUsableSemBox(inferred)) return union;
  const cx = (union.x0 + union.x1) / 2;
  const cy = (union.y0 + union.y1) / 2;
  if (cx < inferred.x0 || cx > inferred.x1 || cy < inferred.y0 || cy > inferred.y1) return union;
  const inferredArea = (inferred.x1 - inferred.x0) * (inferred.y1 - inferred.y0);
  const unionArea = Math.max(1, (union.x1 - union.x0) * (union.y1 - union.y0));
  if (inferredArea > unionArea * 3 + 400) return union;
  return inferred;
}

/**
 * Tracks line-by-line continuity of a semantic block in reading order. A span continues the current run when it
 * shares the current line, or starts a new line that is below (never a large upward jump), not wildly far below, and
 * horizontally overlaps the current line. Anything else (column change, misordered fragment) starts a new run so a
 * wrapper bbox never spans two columns.
 */
class SemRunTracker {
  private lineY: number | undefined;
  private lineLeft = 0;
  private lineRight = 0;
  private lineFs = 0;

  accepts(g: SemSpanGeo): boolean {
    if (this.lineY === undefined) return true;
    const fs = Math.max(this.lineFs, g.fontSizePt, 1);
    const dy = g.baselineY - this.lineY;
    if (Math.abs(dy) <= 0.5 * fs) return true;
    if (dy < -0.75 * fs) return false;
    if (dy > 4 * fs) return false;
    return Math.min(g.right, this.lineRight) - Math.max(g.left, this.lineLeft) > 0;
  }

  push(g: SemSpanGeo): void {
    const fs = Math.max(this.lineFs, g.fontSizePt, 1);
    if (this.lineY === undefined || Math.abs(g.baselineY - this.lineY) > 0.5 * fs) {
      this.lineY = g.baselineY;
      this.lineLeft = g.left;
      this.lineRight = g.right;
      this.lineFs = g.fontSizePt;
    } else {
      this.lineLeft = Math.min(this.lineLeft, g.left);
      this.lineRight = Math.max(this.lineRight, g.right);
      this.lineFs = Math.max(this.lineFs, g.fontSizePt);
    }
  }
}

function splitSemRuns(
  members: readonly number[],
  geoAt: (pos: number) => SemSpanGeo,
): number[][] {
  const runs: number[][] = [];
  let current: number[] = [];
  let tracker = new SemRunTracker();
  for (const pos of members) {
    const g = geoAt(pos);
    if (!tracker.accepts(g)) {
      runs.push(current);
      current = [];
      tracker = new SemRunTracker();
    }
    tracker.push(g);
    current.push(pos);
  }
  if (current.length > 0) runs.push(current);
  return runs;
}

function semTagFor(block: PdfPageSemanticBlock): SemBlockTag {
  switch (block.kind) {
    case 'heading': {
      const level = block.level ?? 2;
      return `h${level}` as SemBlockTag;
    }
    case 'blockquote':
      return 'blockquote';
    case 'footnote':
      return 'aside';
    default:
      return 'p';
  }
}

/**
 * Plans non-overlapping semantic wrappers over the page's horizontal spans. Every span is claimed at most once;
 * anything unclaimed (artifacts, tables, math, odd fragments) renders unwrapped in the text layer.
 */
function planSemanticWrappers(
  semantics: readonly PdfPageSemanticBlock[],
  posByIdx: ReadonlyMap<number, number>,
  geoAt: (pos: number) => SemSpanGeo,
): SemPlan[] {
  const claimed = new Set<number>();
  const plans: SemPlan[] = [];
  const unclaimedPositions = (indices: readonly number[]): number[] => {
    const out: number[] = [];
    for (const idx of indices) {
      const pos = posByIdx.get(idx);
      if (pos === undefined || claimed.has(pos)) continue;
      const g = geoAt(pos);
      if (g.left < 0 || g.top < 0) continue;
      out.push(pos);
    }
    return [...new Set(out)].sort((a, b) => a - b);
  };

  // Tables first: they are the highest-precision claim on their spans (a paragraph pass must not swallow cells).
  for (const block of semantics) {
    if (block.kind !== 'table') continue;
    const plan = planSemanticTable(block, claimed, posByIdx, geoAt);
    if (plan === undefined) continue;
    for (const pos of semPlanMembers(plan)) claimed.add(pos);
    plans.push(plan);
  }

  for (const block of semantics) {
    if (block.kind === 'table') continue;
    if (block.kind === 'list') {
      const itemPlans: Array<{ readonly itemIndex: number; readonly item: SemItemPlan }> = [];
      (block.items ?? []).forEach((item, itemIndex) => {
        const members = unclaimedPositions(item.spanIndices);
        if (members.length === 0) return;
        const runs = splitSemRuns(members, geoAt);
        if (runs.length !== 1) return;
        const union = unionSemGeo(members.map(geoAt));
        itemPlans.push({ itemIndex, item: { bbox: chooseSemBox(item.bbox, union), members } });
      });
      // Group consecutive items into per-column list runs.
      let run: Array<{ readonly itemIndex: number; readonly item: SemItemPlan }> = [];
      const flush = (): void => {
        if (run.length === 0) return;
        const first = run[0]!;
        for (const entry of run) for (const pos of entry.item.members) claimed.add(pos);
        plans.push({
          kind: 'list',
          ordered: block.ordered === true,
          start: block.ordered === true ? (block.start ?? 1) + first.itemIndex : undefined,
          source: block.source,
          items: run.map((entry) => entry.item),
        });
        run = [];
      };
      let tracker = new SemRunTracker();
      let prevIndex = -1;
      for (const entry of itemPlans) {
        const memberGeos = entry.item.members.map(geoAt);
        if (!tracker.accepts(memberGeos[0]!) || entry.itemIndex !== prevIndex + 1) {
          flush();
          tracker = new SemRunTracker();
        }
        for (const g of memberGeos) tracker.push(g);
        run.push(entry);
        prevIndex = entry.itemIndex;
      }
      flush();
      continue;
    }
    const members = unclaimedPositions(block.spanIndices);
    if (members.length === 0) continue;
    const runs = splitSemRuns(members, geoAt);
    for (const runMembers of runs) {
      const union = unionSemGeo(runMembers.map(geoAt));
      const bbox = chooseSemBox(runs.length === 1 ? block.bbox : undefined, union);
      if (!isUsableSemBox(bbox)) continue;
      for (const pos of runMembers) claimed.add(pos);
      plans.push({
        kind: 'block',
        semKind: block.kind,
        tag: semTagFor(block),
        source: block.source,
        bbox,
        members: runMembers,
      });
    }
  }
  return plans;
}

function semOrigin(box: SemBox, members: readonly SemSpanGeo[]): { readonly x: number; readonly y: number } {
  let minX = box.x0;
  let minY = box.y0;
  for (const g of members) {
    if (g.left < minX) minX = g.left;
    if (g.top < minY) minY = g.top;
  }
  return { x: snapDownToLayoutGridPt(Math.max(0, minX)), y: snapDownToLayoutGridPt(Math.max(0, minY)) };
}

function semBoxStyle(left: number, top: number, width: number, height: number): string {
  return `left: ${pt(left)}; top: ${pt(top)}; width: ${pt(Math.max(0, width))}; height: ${pt(Math.max(0, height))}`;
}

/**
 * ARIA table grid: `div[role=table] > div[role=row] > div[role=cell|columnheader|rowheader]`, every level an exact-bbox
 * absolutely positioned box (never `display: table` / `contents`). Each origin is the grid-snapped minimum of its own
 * box and everything inside it, and every child offset is `childOrigin - parentOrigin`, so the sum down to a span is
 * its original page coordinate and painted pixels do not move.
 */
function renderSemanticTable(
  plan: Extract<SemPlan, { readonly kind: 'table' }>,
  geos: readonly SemSpanGeo[],
  spanHtml: (pos: number, placement?: SpanPlacement) => string,
): string {
  const rowData = plan.rows.map((row) => {
    const cells = row.cells.map((cell) => ({
      cell,
      origin: semOrigin(cell.bbox, cell.members.map((p) => geos[p]!)),
    }));
    const x = Math.min(...cells.map((c) => c.origin.x));
    const y = Math.min(...cells.map((c) => c.origin.y));
    const x1 = Math.max(...cells.map((c) => c.cell.bbox.x1));
    const y1 = Math.max(...cells.map((c) => c.cell.bbox.y1));
    return { row, cells, origin: { x, y }, x1, y1 };
  });
  const tx = Math.min(...rowData.map((r) => r.origin.x));
  const ty = Math.min(...rowData.map((r) => r.origin.y));
  const tx1 = Math.max(...rowData.map((r) => r.x1));
  const ty1 = Math.max(...rowData.map((r) => r.y1));
  const rowsHtml = rowData
    .map((rd) => {
      const cellsHtml = rd.cells
        .map(({ cell, origin }) => {
          const inner = cell.members
            .map((pos) => spanHtml(pos, { originXPt: origin.x, originYPt: origin.y }))
            .join('');
          const style = semBoxStyle(
            origin.x - rd.origin.x,
            origin.y - rd.origin.y,
            cell.bbox.x1 - origin.x,
            cell.bbox.y1 - origin.y,
          );
          const spanAttrs =
            (cell.colSpan > 1 ? ` aria-colspan="${cell.colSpan}"` : '') +
            (cell.rowSpan > 1 ? ` aria-rowspan="${cell.rowSpan}"` : '');
          return `<div class="odv-pdf-sem-cell" role="${cell.role}" aria-colindex="${cell.colIndex + 1}"${spanAttrs} style="${escapeAttr(style)}">${inner}</div>`;
        })
        .join('');
      const style = semBoxStyle(rd.origin.x - tx, rd.origin.y - ty, rd.x1 - rd.origin.x, rd.y1 - rd.origin.y);
      return `<div class="odv-pdf-sem-row" role="row" aria-rowindex="${rd.row.rowIndex + 1}" style="${escapeAttr(style)}">${cellsHtml}</div>`;
    })
    .join('');
  const style = semBoxStyle(tx, ty, tx1 - tx, ty1 - ty);
  const label =
    plan.caption !== undefined && plan.caption.trim() !== ''
      ? ` aria-label="${escapeAttr(plan.caption.trim())}"`
      : '';
  return `<div class="odv-pdf-sem-table" role="table"${label} aria-rowcount="${plan.rowCount}" aria-colcount="${plan.colCount}" data-pdf-sem="table" data-a11y-source="${plan.source}" style="${escapeAttr(style)}">${rowsHtml}</div>`;
}

function renderSemanticPlan(
  plan: SemPlan,
  geos: readonly SemSpanGeo[],
  spanHtml: (pos: number, placement?: SpanPlacement) => string,
): string {
  if (plan.kind === 'block') {
    const origin = semOrigin(plan.bbox, plan.members.map((p) => geos[p]!));
    const inner = plan.members
      .map((pos) => spanHtml(pos, { originXPt: origin.x, originYPt: origin.y }))
      .join('');
    const style = semBoxStyle(origin.x, origin.y, plan.bbox.x1 - origin.x, plan.bbox.y1 - origin.y);
    const role = plan.tag === 'aside' ? ' role="doc-footnote"' : '';
    return `<${plan.tag} class="odv-pdf-sem-block"${role} data-pdf-sem="${plan.semKind}" data-a11y-source="${plan.source}" style="${escapeAttr(style)}">${inner}</${plan.tag}>`;
  }
  if (plan.kind === 'table') return renderSemanticTable(plan, geos, spanHtml);
  const itemOrigins = plan.items.map((it) => semOrigin(it.bbox, it.members.map((p) => geos[p]!)));
  const ulX = Math.min(...itemOrigins.map((o) => o.x));
  const ulY = Math.min(...itemOrigins.map((o) => o.y));
  const ulX1 = Math.max(...plan.items.map((it) => it.bbox.x1));
  const ulY1 = Math.max(...plan.items.map((it) => it.bbox.y1));
  const lis = plan.items
    .map((it, i) => {
      const o = itemOrigins[i]!;
      const inner = it.members
        .map((pos) => spanHtml(pos, { originXPt: o.x, originYPt: o.y }))
        .join('');
      const style = semBoxStyle(o.x - ulX, o.y - ulY, it.bbox.x1 - o.x, it.bbox.y1 - o.y);
      return `<li class="odv-pdf-sem-item" role="listitem" data-a11y-source="${plan.source}" style="${escapeAttr(style)}">${inner}</li>`;
    })
    .join('');
  const tag = plan.ordered ? 'ol' : 'ul';
  const startAttr = plan.ordered && plan.start !== undefined && plan.start !== 1 ? ` start="${plan.start}"` : '';
  const style = semBoxStyle(ulX, ulY, ulX1 - ulX, ulY1 - ulY);
  return `<${tag} class="odv-pdf-sem-list" role="list"${startAttr} data-pdf-sem="list" data-a11y-source="${plan.source}" style="${escapeAttr(style)}">${lis}</${tag}>`;
}

function renderTextLayer(
  page: PdfPage,
  options: RenderHtmlOptions,
  doc: PdfDocumentIR,
  visibility: ReadonlyMap<string, boolean>,
): string {
  const visibleSpans = page.textSpans.filter((span) => isOcgVisible(visibility, span.ocgId));
  if (visibleSpans.length === 0) {
    return '';
  }
  let ordered: readonly OrderedPdfSpan[];
  if (
    page.spanOrder !== undefined &&
    page.spanOrder.length === page.textSpans.length &&
    page.spanOrder.every((idx) => Number.isInteger(idx) && idx >= 0 && idx < page.textSpans.length)
  ) {
    const orderedSpans: PdfTextSpan[] = [];
    for (let i = 0; i < page.spanOrder.length; i += 1) {
      const span = page.textSpans[page.spanOrder[i]!];
      if (span !== undefined && isOcgVisible(visibility, span.ocgId)) {
        orderedSpans.push(span);
      }
    }
    ordered = tagPreorderedPdfSpans(orderedSpans);
  } else {
    ordered = orderPdfSpansForSelection(visibleSpans, page.widthPt);
  }
  const artifactIndices =
    page.artifactSpanIndices !== undefined && page.artifactSpanIndices.length > 0
      ? new Set(page.artifactSpanIndices)
      : undefined;
  const mathRawIndices = new Set<number>();
  for (const m of visibleInferredMath(page, visibility)) for (const idx of m.spanIndices) mathRawIndices.add(idx);
  const spanIndexOf = new Map<PdfTextSpan, number>();
  page.textSpans.forEach((span, idx) => spanIndexOf.set(span, idx));

  const horizontalItems: Array<{ readonly item: OrderedPdfSpan; readonly idx: number }> = [];
  const rotated: string[] = [];
  for (const item of ordered) {
    const idx = spanIndexOf.get(item.span) ?? -1;
    if (item.isRotated) {
      rotated.push(
        renderTextSpan(item, page.pageNumber, options, doc.fonts, doc.assets, {
          artifact: artifactIndices?.has(idx) === true,
          mathRaw: mathRawIndices.has(idx),
        }),
      );
    } else {
      horizontalItems.push({ item, idx });
    }
  }
  const spanHtml = (pos: number, placement: SpanPlacement = {}): string => {
    const { item, idx } = horizontalItems[pos]!;
    return renderTextSpan(item, page.pageNumber, options, doc.fonts, doc.assets, {
      ...placement,
      artifact: artifactIndices?.has(idx) === true,
      mathRaw: mathRawIndices.has(idx),
    });
  };

  const horizontal: string[] = [];
  const semantics = page.pageSemantics;
  if (semantics !== undefined && semantics.length > 0) {
    const geos: SemSpanGeo[] = horizontalItems.map(({ item, idx }) => {
      const span = item.span;
      const descriptor = spanFontDescriptor(span, doc.fonts);
      const top = spanTopPt(span, descriptor, doc.assets);
      return {
        idx,
        left: span.xPt,
        top,
        right: span.xPt + item.estWidthPt,
        bottom: top + span.fontSizePt,
        baselineY: span.yPt,
        fontSizePt: span.fontSizePt,
      };
    });
    const posByIdx = new Map<number, number>();
    geos.forEach((g, pos) => {
      if (g.idx >= 0 && Number.isFinite(g.left) && Number.isFinite(g.top)) posByIdx.set(g.idx, pos);
    });
    const plans = planSemanticWrappers(semantics, posByIdx, (pos) => geos[pos]!);
    const planAt = new Map<number, SemPlan>();
    const claimedPos = new Set<number>();
    for (const plan of plans) {
      const all = semPlanMembers(plan);
      for (const pos of all) claimedPos.add(pos);
      planAt.set(Math.min(...all), plan);
    }
    for (let pos = 0; pos < horizontalItems.length; pos += 1) {
      const plan = planAt.get(pos);
      if (plan !== undefined) {
        horizontal.push(renderSemanticPlan(plan, geos, spanHtml));
      } else if (!claimedPos.has(pos)) {
        horizontal.push(spanHtml(pos));
      }
    }
  } else {
    for (let pos = 0; pos < horizontalItems.length; pos += 1) {
      horizontal.push(spanHtml(pos));
    }
  }
  const rotatedLayer =
    rotated.length === 0
      ? ''
      : `<div class="odv-pdf-rotated-layer">${rotated.join('')}</div>`;
  const endOfContent = '<div class="odv-pdf-end-of-content" aria-hidden="true"></div>';
  return `<div class="odv-pdf-text-layer">${horizontal.join('')}${endOfContent}${rotatedLayer}</div>`;
}

function rectBoxStyle(rect: PdfInferredFigure['rect']): string {
  const left = rect.x0;
  const top = rect.y0;
  const width = Math.max(0, rect.x1 - rect.x0);
  const height = Math.max(0, rect.y1 - rect.y0);
  return `left: ${pt(left)}; top: ${pt(top)}; width: ${pt(width)}; height: ${pt(height)};`;
}

type PdfAnnotationVisual = PdfAnnotation & {
  readonly subtype?: string;
  readonly quadPoints?: readonly number[];
  readonly appearancePaths?: readonly PdfPathOp[];
  readonly appearanceImages?: readonly PdfImagePlacement[];
  readonly appearanceAssets?: Readonly<Record<string, import('@office-document-viewer/core').AssetEntry>>;
  readonly appearanceOpacity?: number;
};

function annotBoxStyle(annot: PdfAnnotation): string {
  return rectBoxStyle(annot.rect);
}

function assetDataUrl(asset: PdfDocumentIR['assets'][string]): string {
  const b64 =
    typeof Buffer !== 'undefined'
      ? Buffer.from(asset.bytes).toString('base64')
      : btoa(String.fromCharCode(...asset.bytes));
  return `data:${asset.mimeType};base64,${b64}`;
}

function renderAnnotAppearanceContent(
  annot: PdfAnnotationVisual,
  docAssets: PdfDocumentIR['assets'],
  assetUrls?: ReadonlyMap<string, string>,
): string {
  const paths = annot.appearancePaths ?? [];
  const images = annot.appearanceImages ?? [];
  if (paths.length === 0 && images.length === 0) return '';
  const mergedAssets = { ...docAssets, ...(annot.appearanceAssets ?? {}) };
  const opAttr =
    annot.appearanceOpacity !== undefined && annot.appearanceOpacity < 1
      ? ` opacity="${escapeAttr(String(annot.appearanceOpacity))}"`
      : '';
  const ox = annot.rect.x0;
  const oy = annot.rect.y0;
  const aw = Math.max(0.01, annot.rect.x1 - ox);
  const ah = Math.max(0.01, annot.rect.y1 - oy);
  const pathInner = paths
    .map((p) => renderPath(p))
    .filter((fragment): fragment is string => fragment !== undefined)
    .join('');
  const wrappedPaths = pathInner !== '' ? `<g transform="translate(${escapeAttr(String(-ox))} ${escapeAttr(String(-oy))})">${pathInner}</g>` : '';
  const imageInner = images
    .map((img) => {
      const src = assetUrls?.get(img.assetId) ?? (mergedAssets[img.assetId] !== undefined ? assetDataUrl(mergedAssets[img.assetId]!) : undefined);
      if (src === undefined) return '';
      return `<image href="${escapeAttr(src)}" x="${escapeAttr(String(img.xPt - ox))}" y="${escapeAttr(String(img.yPt - oy))}" width="${escapeAttr(String(img.widthPt))}" height="${escapeAttr(String(img.heightPt))}"/>`;
    })
    .join('');
  if (wrappedPaths === '' && imageInner === '') return '';
  return `<svg class="odv-pdf-annot-ap" width="100%" height="100%" viewBox="0 0 ${escapeAttr(String(aw))} ${escapeAttr(String(ah))}" preserveAspectRatio="none" overflow="visible" aria-hidden="true"${opAttr}>${wrappedPaths}${imageInner}</svg>`;
}

function renderMarkupQuads(annot: PdfAnnotationVisual, className: string, fallbackOpacity = 0.35): string {
  const qp = annot.quadPoints;
  if (qp === undefined || qp.length < 8) {
    const box = annotBoxStyle(annot);
    const fill = safePaintColor(annot.backgroundColor) ?? '#ffff00';
    return `<span class="odv-pdf-annot ${className}" style="${escapeAttr(box)} background: ${escapeAttr(fill)}; opacity: ${fallbackOpacity};"></span>`;
  }
  const fill = safePaintColor(annot.backgroundColor) ?? '#ffff00';
  const polys: string[] = [];
  for (let i = 0; i + 7 < qp.length; i += 8) {
    const pts: Array<[number, number]> = [
      [qp[i] as number, qp[i + 1] as number],
      [qp[i + 2] as number, qp[i + 3] as number],
      [qp[i + 4] as number, qp[i + 5] as number],
      [qp[i + 6] as number, qp[i + 7] as number],
    ];
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    const left = Math.min(...xs);
    const top = Math.min(...ys);
    const w = Math.max(...xs) - left;
    const h = Math.max(...ys) - top;
    const local = pts
      .map(([x, y]) => `${String(x - left)} ${String(y - top)}`)
      .join(' ');
    const vw = Math.max(0.01, w);
    const vh = Math.max(0.01, h);
    polys.push(
      `<span class="odv-pdf-annot ${className}" style="left: ${pt(left)}; top: ${pt(top)}; width: ${pt(w)}; height: ${pt(h)};"><svg width="100%" height="100%" viewBox="0 0 ${escapeAttr(String(vw))} ${escapeAttr(String(vh))}" preserveAspectRatio="none" overflow="visible" aria-hidden="true"><polygon points="${escapeAttr(local)}" fill="${escapeAttr(fill)}" opacity="${fallbackOpacity}"/></svg></span>`,
    );
  }
  return polys.join('');
}

/**
 * Accessible name for a form control, in priority order:
 * 1. author `/TU` (`contents`) — authoritative, never tagged as inferred;
 * 2. spatially inferred label (`inferredLabel`) — tagged `data-a11y-source="inferred"`;
 * 3. cleaned `/T` field name;
 * 4. generic type label.
 */
function resolveFieldLabel(annot: PdfAnnotation): { readonly text: string; readonly inferred: boolean } {
  const authorTu = annot.tuLabel?.trim();
  if (authorTu !== undefined && authorTu !== '') {
    return { text: authorTu, inferred: false };
  }
  const contents = annot.contents?.trim();
  if (contents !== undefined && contents !== '') {
    return { text: contents, inferred: false };
  }
  const inferred = annot.inferredLabel?.trim();
  if (inferred !== undefined && inferred !== '') {
    return { text: inferred, inferred: true };
  }
  return { text: fieldNameOrGenericLabel(annot), inferred: false };
}

function fieldNameOrGenericLabel(annot: PdfAnnotation): string {
  const name = annot.fieldName?.trim();
  if (name !== undefined && name !== '') {
    // Strip verbose XFA/AcroForm dot-path prefixes for cleaner screen-reader announcements.
    const leaf = name.split('.').pop() ?? name;
    return leaf.replace(/\[\d+\]/g, '').replace(/[_-]+/g, ' ').trim() || name;
  }
  switch (annot.fieldType) {
    case 'checkbox':
      return 'Checkbox';
    case 'radio':
      return 'Radio option';
    case 'choice':
      return 'Choice field';
    default:
      return 'Text field';
  }
}

function isEditableWidget(annot: PdfAnnotation): boolean {
  return (
    annot.kind === 'widget' &&
    annot.readOnly !== true &&
    annot.hidden !== true &&
    annot.noView !== true &&
    (annot.fieldType === 'text' ||
      annot.fieldType === 'checkbox' ||
      annot.fieldType === 'radio' ||
      annot.fieldType === 'choice')
  );
}

function widgetKey(annot: PdfAnnotation): string {
  if (annot.objectNumber !== undefined) {
    return `obj:${annot.objectNumber}`;
  }
  return annot.fieldName ?? '';
}

function widgetFontSizePt(annot: PdfAnnotation): number {
  const heightPt = Math.max(0, annot.rect.y1 - annot.rect.y0);
  if (annot.multiline === true) {
    return Math.max(7.5, Math.min(10, heightPt * 0.35));
  }
  if (heightPt <= 0) {
    return 9;
  }
  return Math.round(Math.max(6.5, Math.min(11, heightPt * 0.62)) * 10) / 10;
}

function renderEditableWidget(annot: PdfAnnotation): string {
  const box = annotBoxStyle(annot);
  const key = widgetKey(annot);
  const keyAttr = key !== '' ? ` data-field-key="${escapeAttr(key)}"` : '';
  const nameAttr =
    annot.fieldName !== undefined ? ` data-field-name="${escapeAttr(annot.fieldName)}"` : '';
  const typeAttr =
    annot.fieldType !== undefined ? ` data-field-type="${escapeAttr(annot.fieldType)}"` : '';
  const { text: label, inferred: labelInferred } = resolveFieldLabel(annot);
  const a11yAttr = labelInferred ? ' data-a11y-source="inferred"' : '';
  const rawValue = annot.fieldValue ?? '';
  const extraStyles: string[] = [box];
  const borderCol = safePaintColor(annot.borderColor);
  if (borderCol !== undefined && borderCol !== 'none') {
    extraStyles.push(`border: 0.75pt solid ${borderCol}`);
  }
  const bgCol = safePaintColor(annot.backgroundColor);
  if (bgCol !== undefined && bgCol !== 'none') {
    extraStyles.push(`background: ${bgCol}`);
  }
  if (annot.textAlign !== undefined) {
    extraStyles.push(`text-align: ${annot.textAlign}`);
  }
  const fontSize = widgetFontSizePt(annot);
  if (annot.fieldType === 'text' || annot.fieldType === 'choice') {
    extraStyles.push(`font-size: ${pt(fontSize)}`);
  }
  const widgetStyle = `${extraStyles.map((s) => s.replace(/;\s*$/, '')).join('; ')};`;

  if (annot.fieldType === 'checkbox' || annot.fieldType === 'radio') {
    const checked = rawValue !== '' && rawValue.toLowerCase() !== 'off';
    const onValue = annot.onValue ?? (annot.fieldType === 'checkbox' ? 'Yes' : 'On');
    const glyph = checked ? (annot.fieldType === 'radio' ? '●' : '✓') : '';
    return `<button type="button" role="${annot.fieldType}" aria-checked="${checked ? 'true' : 'false'}" aria-label="${escapeAttr(label)}"${a11yAttr} class="odv-pdf-annot odv-pdf-annot-widget odv-pdf-annot-checkbox odv-pdf-field-control" data-field-editable="true"${keyAttr}${nameAttr}${typeAttr} data-field-on-value="${escapeAttr(onValue)}" data-field-checked="${checked ? 'true' : 'false'}" style="${escapeAttr(widgetStyle)}">${glyph}</button>`;
  }

  if (annot.comb === true && annot.maxLen !== undefined && annot.maxLen > 0) {
    const chars = Array.from(rawValue).slice(0, annot.maxLen);
    const cells = Array.from({ length: annot.maxLen }, (_, idx) => {
      const ch = chars[idx] ?? '';
      return `<span class="odv-pdf-comb-cell" aria-hidden="true">${escapeHtml(ch)}</span>`;
    }).join('');
    const combStyle = `${widgetStyle} grid-template-columns: repeat(${annot.maxLen}, minmax(0, 1fr));`;
    return `<div class="odv-pdf-annot odv-pdf-annot-widget odv-pdf-annot-comb odv-pdf-field-control" data-field-editable="true" data-field-comb="true" data-field-maxlen="${annot.maxLen}"${a11yAttr}${keyAttr}${nameAttr}${typeAttr} style="${escapeAttr(combStyle)}">${cells}<input type="text" class="odv-pdf-comb-input" value="${escapeAttr(rawValue)}" maxlength="${annot.maxLen}" aria-label="${escapeAttr(label)}" autocomplete="off" spellcheck="false" /></div>`;
  }

  if (annot.fieldType === 'choice') {
    const opts = annot.options ?? [];
    const optHtml = [
      ...(rawValue === '' ? ['<option value=""></option>'] : []),
      ...opts.map(
        (opt) =>
          `<option value="${escapeAttr(opt)}"${opt === rawValue ? ' selected' : ''}>${escapeHtml(opt)}</option>`,
      ),
      ...(rawValue !== '' && !opts.includes(rawValue)
        ? [`<option value="${escapeAttr(rawValue)}" selected>${escapeHtml(rawValue)}</option>`]
        : []),
    ].join('');
    return `<select class="odv-pdf-annot odv-pdf-annot-widget odv-pdf-field-control odv-pdf-field-select" data-field-editable="true"${keyAttr}${nameAttr}${typeAttr} aria-label="${escapeAttr(label)}"${a11yAttr} style="${escapeAttr(widgetStyle)}">${optHtml}</select>`;
  }

  const maxLenAttr =
    annot.maxLen !== undefined && annot.maxLen > 0 ? ` maxlength="${annot.maxLen}"` : '';
  if (annot.multiline === true) {
    return `<textarea class="odv-pdf-annot odv-pdf-annot-widget odv-pdf-annot-multiline odv-pdf-field-control odv-pdf-field-textarea" data-field-editable="true"${keyAttr}${nameAttr}${typeAttr}${maxLenAttr} aria-label="${escapeAttr(label)}"${a11yAttr} style="${escapeAttr(widgetStyle)}">${escapeHtml(rawValue.replace(/\r\n?/g, '\n'))}</textarea>`;
  }
  const inputType = annot.password === true ? 'password' : 'text';
  const passwordAttr = annot.password === true ? ' data-field-password="true"' : '';
  return `<input type="${inputType}" class="odv-pdf-annot odv-pdf-annot-widget odv-pdf-field-control odv-pdf-field-input" data-field-editable="true"${keyAttr}${nameAttr}${typeAttr}${passwordAttr}${maxLenAttr} value="${escapeAttr(rawValue)}" aria-label="${escapeAttr(label)}"${a11yAttr} autocomplete="off" style="${escapeAttr(widgetStyle)}" />`;
}

function renderAnnotation(
  annot: PdfAnnotation,
  docAssets: PdfDocumentIR['assets'],
  assetUrls?: ReadonlyMap<string, string>,
): string {
  const a = annot as PdfAnnotationVisual;
  if (a.hidden === true || a.noView === true || isEditableWidget(a)) {
    return '';
  }
  const apSvg = renderAnnotAppearanceContent(a, docAssets, assetUrls);
  const box = annotBoxStyle(a);
  if (a.kind === 'link') {
    const linkStyles = [box];
    const borderCol = safePaintColor(a.borderColor);
    if (borderCol !== undefined && borderCol !== 'none') {
      linkStyles.push(`border: 1pt solid ${borderCol}`);
      linkStyles.push('box-sizing: border-box');
    }
    const style = `${linkStyles.map((s) => s.replace(/;\s*$/, '')).join('; ')};`;
    if (a.href !== undefined) {
      const href = safeHref(a.href);
      if (href === undefined) {
        return `<span class="odv-pdf-annot odv-pdf-annot-link odv-pdf-annot-link-blocked" style="${escapeAttr(style)}">${apSvg}</span>`;
      }
      const label = a.contents ?? a.href;
      return `<a class="odv-pdf-annot odv-pdf-annot-link" href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer" style="${escapeAttr(style)}" aria-label="${escapeAttr(label)}">${apSvg}</a>`;
    }
    if (a.targetPage !== undefined) {
      return `<a class="odv-pdf-annot odv-pdf-annot-link" href="#odv-pdf-page-${a.targetPage}" style="${escapeAttr(style)}" aria-label="Go to page ${a.targetPage}">${apSvg}</a>`;
    }
    if (borderCol !== undefined) {
      return `<span class="odv-pdf-annot odv-pdf-annot-link" style="${escapeAttr(style)}">${apSvg}</span>`;
    }
    return '';
  }
  if (annot.kind === 'widget') {
    const nameAttr =
      annot.fieldName !== undefined ? ` data-field-name="${escapeAttr(annot.fieldName)}"` : '';
    const typeAttr =
      annot.fieldType !== undefined ? ` data-field-type="${escapeAttr(annot.fieldType)}"` : '';
    const rawValue = annot.fieldValue ?? '';
    const extraStyles: string[] = [box];
    const borderCol = safePaintColor(annot.borderColor);
    if (borderCol !== undefined && borderCol !== 'none') {
      extraStyles.push(`border: 0.75pt solid ${borderCol}`);
    }
    const bgCol = safePaintColor(annot.backgroundColor);
    if (bgCol !== undefined && bgCol !== 'none') {
      extraStyles.push(`background: ${bgCol}`);
    }
    if (annot.textAlign !== undefined) {
      extraStyles.push(`text-align: ${annot.textAlign}`);
      const justify =
        annot.textAlign === 'center'
          ? 'center'
          : annot.textAlign === 'right'
            ? 'flex-end'
            : 'flex-start';
      extraStyles.push(`justify-content: ${justify}`);
    }
    const widgetStyle = `${extraStyles.map((s) => s.replace(/;\s*$/, '')).join('; ')};`;
    // ISO 32000-1 §12.7.4.2.3 (pdf.forms.buttonTextChoiceSemantics): checkbox/radio `/V /Off`
    // represents the unchecked state and must never render the literal text "Off".
    if (annot.fieldType === 'checkbox' || annot.fieldType === 'radio') {
      const checked = rawValue !== '' && rawValue.toLowerCase() !== 'off';
      const checkedAttr = ` data-field-checked="${checked ? 'true' : 'false'}"`;
      const glyph = checked ? (annot.fieldType === 'radio' ? '●' : '✓') : '';
      return `<span class="odv-pdf-annot odv-pdf-annot-widget odv-pdf-annot-checkbox"${nameAttr}${typeAttr}${checkedAttr} style="${escapeAttr(widgetStyle)}">${glyph}</span>`;
    }
    // ISO 32000-1 §12.7.4.3 (pdf.formap.txCombMaxLenAndFlags): comb fields split /Rect into
    // /MaxLen equal-width cells with one character centered per cell.
    if (annot.comb === true && annot.maxLen !== undefined && annot.maxLen > 0) {
      const chars = Array.from(rawValue).slice(0, annot.maxLen);
      const cells = Array.from({ length: annot.maxLen }, (_, idx) => {
        const ch = chars[idx] ?? '';
        return `<span class="odv-pdf-comb-cell">${escapeHtml(ch)}</span>`;
      }).join('');
      const combStyle = `${widgetStyle} grid-template-columns: repeat(${annot.maxLen}, minmax(0, 1fr));`;
      return `<span class="odv-pdf-annot odv-pdf-annot-widget odv-pdf-annot-comb"${nameAttr}${typeAttr} data-field-comb="true" style="${escapeAttr(combStyle)}">${cells}</span>`;
    }
    const displayValue =
      annot.password === true
        ? '•'.repeat(Array.from(rawValue).length)
        : rawValue.replace(/\r\n?/g, '\n');
    const multilineClass = annot.multiline === true ? ' odv-pdf-annot-multiline' : '';
    const emptyAttr = displayValue.trim() === '' ? ' data-field-empty="true"' : '';
    const passwordAttr = annot.password === true ? ' data-field-password="true"' : '';
    return `<span class="odv-pdf-annot odv-pdf-annot-widget${multilineClass}"${nameAttr}${typeAttr}${emptyAttr}${passwordAttr} style="${escapeAttr(widgetStyle)}">${escapeHtml(displayValue)}</span>`;
  }
  if (a.kind === 'highlight') {
    return renderMarkupQuads(a, 'odv-pdf-annot-highlight', 0.4);
  }
  if (a.kind === 'underline') {
    return renderMarkupQuads(a, 'odv-pdf-annot-underline', 0.85);
  }
  if (a.kind === 'text' || a.kind === 'freetext') {
    const noteClass = 'odv-pdf-annot-note';
  const noteStyle = `${box} pointer-events: auto;`;
    return `<span class="odv-pdf-annot ${noteClass}" title="${escapeAttr(a.contents ?? '')}" style="${escapeAttr(noteStyle)}">${apSvg || '&#128221;'}</span>`;
  }
  if (apSvg !== '') {
    const stampClass =
      a.subtype === 'Stamp' ? 'odv-pdf-annot-stamp' : 'odv-pdf-annot-appearance';
    return `<span class="odv-pdf-annot ${stampClass}" style="${escapeAttr(`${box} overflow: visible;`)}">${apSvg}</span>`;
  }
  if (a.subtype === 'Stamp') {
    const stampStyles = [box, 'box-sizing: border-box'];
    const borderCol = safePaintColor(a.borderColor);
    if (borderCol !== undefined) stampStyles.push(`border: 2pt solid ${borderCol}`);
    const bg = safePaintColor(a.backgroundColor);
    if (bg !== undefined) stampStyles.push(`background: ${bg}`);
    return `<span class="odv-pdf-annot odv-pdf-annot-stamp" style="${escapeAttr(`${stampStyles.join('; ')};`)}"></span>`;
  }
  return '';
}

function renderAnnotsLayer(
  page: PdfPage,
  docAssets: PdfDocumentIR['assets'],
  assetUrls?: ReadonlyMap<string, string>,
): string {
  const inner = page.annotations
    .map((a) => renderAnnotation(a, docAssets, assetUrls))
    .filter((html) => html.length > 0)
    .join('');
  if (inner === '') {
    return '';
  }
  return `<div class="odv-pdf-annots">${inner}</div>`;
}

function renderFormLayer(page: PdfPage): string {
  const inner = page.annotations
    .filter(isEditableWidget)
    .map(renderEditableWidget)
    .join('');
  if (inner === '') {
    return '';
  }
  return `<div class="odv-pdf-form-layer">${inner}</div>`;
}

function pdfPageAriaLabel(page: PdfPage, totalPages: number): string {
  const numeric = `Page ${page.pageNumber} of ${totalPages}`;
  if (
    page.label !== undefined &&
    page.label.trim() !== '' &&
    page.label.trim() !== String(page.pageNumber)
  ) {
    return `Page ${page.label.trim()} (${page.pageNumber} of ${totalPages})`;
  }
  return numeric;
}

/** Document-level provenance (`struct-tree`, `hybrid`, `inferred`) for pages; empty when no inference ran. */
function a11ySourceAttr(doc: PdfDocumentIR): string {
  return doc.a11yInference !== undefined
    ? ` data-a11y-source="${escapeAttr(doc.a11yInference.source)}"`
    : '';
}

function pageSectionOpen(page: PdfPage, totalPages: number, extraAttrs: string): string {
  const labelAttr =
    page.label !== undefined && page.label !== ''
      ? ` data-page-label="${escapeAttr(page.label)}"`
      : '';
  const ariaLabel = escapeAttr(pdfPageAriaLabel(page, totalPages));
  return `<section class="odv-page odv-pdf-page" id="odv-pdf-page-${page.pageNumber}" data-page="${page.pageNumber}" data-page-number="${page.pageNumber}"${labelAttr}${extraAttrs} aria-label="${ariaLabel}" style="width: ${pt(page.widthPt)}; height: ${pt(page.heightPt)};">`;
}

function figureCaptionText(fig: PdfInferredFigure): string {
  const caption = fig.caption?.trim();
  return caption !== undefined && caption !== '' ? caption : fig.summary;
}

/**
 * Pages mode: zero-ink, non-pointer-blocking figure landmarks over the inferred graphic region.
 * Painted pixels are unchanged (see `.odv-pdf-inferred-figure`); assistive tech gets a named figure.
 */
function renderPagesFigureLandmarks(page: PdfPage): string {
  return (page.inferredFigures ?? [])
    .map(
      (fig) =>
        `<figure class="odv-pdf-inferred-figure" role="figure" aria-label="${escapeAttr(fig.summary)}" data-a11y-source="inferred" data-figure-kind="${escapeAttr(fig.kind)}" style="${escapeAttr(rectBoxStyle(fig.rect))}"><figcaption class="odv-sr-only">${escapeHtml(figureCaptionText(fig))}</figcaption></figure>`,
    )
    .join('');
}

/** Display-math regions worth a landmark: valid box, a spoken label, and at least one glyph actually rendered. */
function visibleInferredMath(
  page: PdfPage,
  visibility: ReadonlyMap<string, boolean>,
): readonly PdfInferredMath[] {
  const claimed = new Set<number>();
  const out: PdfInferredMath[] = [];
  for (const m of page.inferredMath ?? []) {
    if (m.ariaLabel.trim() === '' || !isUsableSemBox(m.bbox)) continue;
    const spanIndices = m.spanIndices.filter((idx) => {
      const span = page.textSpans[idx];
      return span !== undefined && isOcgVisible(visibility, span.ocgId) && !claimed.has(idx);
    });
    if (spanIndices.length === 0) continue;
    for (const idx of spanIndices) claimed.add(idx);
    out.push({ ...m, spanIndices });
  }
  return out;
}

/**
 * Pages mode: zero-ink `role="math"` landmarks over inferred display equations. The scattered raw glyphs they cover
 * are `aria-hidden` (still painted and selectable), so assistive tech reads one clean description instead.
 */
function renderPagesMathLandmarks(page: PdfPage, visibility: ReadonlyMap<string, boolean>): string {
  return visibleInferredMath(page, visibility)
    .map(
      (m) =>
        `<div class="odv-pdf-inferred-math" role="math" aria-label="${escapeAttr(m.ariaLabel.trim())}" data-a11y-source="inferred" style="${escapeAttr(rectBoxStyle(m.bbox))}"></div>`,
    )
    .join('');
}

function renderFixedPage(
  page: PdfPage,
  doc: PdfDocumentIR,
  options: RenderHtmlOptions,
  assetUrls: ReadonlyMap<string, string>,
  visibility: ReadonlyMap<string, boolean>,
): string {
  return (
    pageSectionOpen(page, doc.pages.length, a11ySourceAttr(doc)) +
    renderGraphicsLayers(page, assetUrls, visibility, doc.fonts) +
    renderAnnotsLayer(page, doc.assets, assetUrls) +
    renderTextLayer(page, options, doc, visibility) +
    renderFormLayer(page) +
    renderPagesFigureLandmarks(page) +
    renderPagesMathLandmarks(page, visibility) +
    '</section>'
  );
}

function renderReflowFallback(
  page: PdfPage,
  assetUrls: ReadonlyMap<string, string>,
  visibility: ReadonlyMap<string, boolean>,
  owned: ReadonlySet<number> = new Set<number>(),
): string {
  const parts: string[] = [];
  const text = page.textSpans
    .filter((span) => isOcgVisible(visibility, span.ocgId))
    .map((span) => span.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text !== '') {
    parts.push(`<p class="odv-paragraph">${escapeHtml(text)}</p>`);
  }
  parts.push(renderReflowImages(page, assetUrls, visibility, owned));
  return parts.join('');
}

function renderReflowImages(
  page: PdfPage,
  assetUrls: ReadonlyMap<string, string>,
  visibility: ReadonlyMap<string, boolean>,
  owned: ReadonlySet<number> = new Set<number>(),
): string {
  const parts: string[] = [];
  page.images.forEach((img, idx) => {
    if (owned.has(idx) || !isOcgVisible(visibility, img.ocgId)) {
      return;
    }
    const src = assetUrls.get(img.assetId);
    if (src === undefined) {
      return;
    }
    // Natural size (PDF points → CSS px), shrunk to the column; height reserved by aspect-ratio so late loads don't shift layout.
    const wPx = Math.max(1, Math.round(img.widthPt * PX_PER_PT * 100) / 100);
    const hPx = Math.max(1, Math.round(img.heightPt * PX_PER_PT * 100) / 100);
    parts.push(
      `<img class="odv-image odv-pdf-reflow-image" src="${escapeAttr(src)}" alt="${escapeAttr(img.alt ?? '')}" width="${wPx}" height="${hPx}" loading="lazy" decoding="async" />`,
    );
  });
  return parts.join('');
}

/** Indices of page images that belong to a graphical figure region (rendered inside its SVG, not loose). */
function figureImageSet(page: PdfPage, ctx: ReflowFigureCtx): ReadonlySet<number> {
  const owned = new Set<number>();
  for (const fig of page.inferredFigures ?? []) {
    const region = figureRegionOf(fig, ctx);
    if (region !== undefined) for (const i of region.imageIdx) owned.add(i);
  }
  return owned;
}

const PDF_REFLOW_TARGET_BODY_PT = 11.5;
const PDF_REFLOW_MIN_BODY_PT = 10.5;
const PDF_REFLOW_MAX_HEADING_PT = 26;
const PDF_REFLOW_MAX_SCALE = 1.65;

function collectInlineFontSamples(nodes: readonly InlineNode[], out: Array<{ pt: number; weight: number }>): void {
  for (const node of nodes) {
    if (node.kind === 'text') {
      const fs = node.style.fontSizePt;
      const len = node.text.trim().length;
      if (fs !== undefined && Number.isFinite(fs) && fs > 0 && len > 0) {
        out.push({ pt: fs, weight: len });
      }
    } else if (node.kind === 'hyperlink') {
      collectInlineFontSamples(node.children, out);
    }
  }
}

function computePdfReflowFontScale(doc: PdfDocumentIR): number {
  const samples: Array<{ pt: number; weight: number }> = [];
  for (const page of doc.pages) {
    for (const block of page.blocks) {
      if (block.kind === 'paragraph') {
        collectInlineFontSamples(block.children, samples);
      }
    }
  }
  if (samples.length === 0) {
    return 1;
  }
  samples.sort((a, b) => a.pt - b.pt);
  const totalWeight = samples.reduce((sum, s) => sum + s.weight, 0);
  const half = totalWeight / 2;
  let seen = 0;
  let medianPt = samples[0]!.pt;
  for (const sample of samples) {
    seen += sample.weight;
    if (seen >= half) {
      medianPt = sample.pt;
      break;
    }
  }
  if (!(medianPt > 0) || medianPt >= PDF_REFLOW_TARGET_BODY_PT) {
    return 1;
  }
  return Math.min(PDF_REFLOW_MAX_SCALE, PDF_REFLOW_TARGET_BODY_PT / medianPt);
}

function normalizeReflowInline(node: InlineNode, scale: number, stripLightInk: boolean): InlineNode {
  if (node.kind === 'text') {
    let style = node.style;
    let changed = false;
    if (stripLightInk && style.color !== undefined) {
      const lum = hexRelativeLuminance(style.color);
      // In Reflow mode, vector background banners/shapes are omitted; drop white/pale ink
      // on light surfaces so banner titles and subtitles fall back to readable dark theme ink.
      if (lum !== undefined && lum > 0.55) {
        const { color: _dropped, ...restStyle } = style;
        void _dropped;
        style = restStyle;
        changed = true;
      }
    }
    if (style.fontSizePt !== undefined && Number.isFinite(style.fontSizePt) && style.fontSizePt > 0) {
      const isScript =
        style.verticalAlign === 'superscript' || style.verticalAlign === 'subscript';
      const minPt = isScript ? 8.5 : PDF_REFLOW_MIN_BODY_PT;
      const maxPt = isScript ? 14 : PDF_REFLOW_MAX_HEADING_PT;
      const nextPt = Math.round(Math.min(maxPt, Math.max(minPt, style.fontSizePt * scale)) * 10) / 10;
      if (nextPt !== style.fontSizePt) {
        style = { ...style, fontSizePt: nextPt };
        changed = true;
      }
    }
    return changed ? { ...node, style } : node;
  }
  if (node.kind === 'hyperlink') {
    return {
      ...node,
      children: node.children.map((child) => normalizeReflowInline(child, scale, stripLightInk)),
    };
  }
  return node;
}

function normalizeReflowBlocks(
  blocks: readonly BlockNode[],
  scale: number,
  stripLightInk: boolean,
): readonly BlockNode[] {
  return blocks.map((block) => {
    if (block.kind === 'paragraph') {
      const { lineHeight: _lh, lineHeightRule: _lhr, ...restParaStyle } = block.style;
      void _lh;
      void _lhr;
      return {
        ...block,
        style: restParaStyle,
        children: block.children.map((child) => normalizeReflowInline(child, scale, stripLightInk)),
      };
    }
    return block;
  });
}

interface ReflowFigureCtx {
  readonly page: PdfPage;
  readonly doc: PdfDocumentIR;
  readonly options: RenderHtmlOptions;
  readonly assetUrls: ReadonlyMap<string, string>;
  readonly visibility: ReadonlyMap<string, boolean>;
}

/** Graphical figures (chart / picture) that own page images or vector paths render as one inline SVG region. */
function figureRegionOf(fig: PdfInferredFigure, ctx: ReflowFigureCtx): PdfFigureRegion | undefined {
  if (fig.textLines !== undefined && fig.textLines.length > 0) return undefined;
  return computeFigureRegion(ctx.page, fig.rect, fig.caption, (ocg) => isOcgVisible(ctx.visibility, ocg));
}

function renderReflowGraphicFigure(fig: PdfInferredFigure, region: PdfFigureRegion, ctx: ReflowFigureCtx): string {
  const { page, doc } = ctx;
  const c = region.crop;
  const sub: PdfPage = {
    ...page,
    images: region.imageIdx.map((i) => page.images[i]!),
    paths: region.pathIdx.map((i) => page.paths[i]!),
    textSpans: region.spanIdx.map((i) => page.textSpans[i]!),
    annotations: [],
    blocks: [],
    inferredFigures: [],
    pageSemantics: undefined,
    spanOrder: undefined,
    artifactSpanIndices: undefined,
    inferredMath: undefined,
  } as unknown as PdfPage;
  const layers =
    renderGraphicsLayers(sub, ctx.assetUrls, ctx.visibility, doc.fonts) +
    renderTextLayer(sub, ctx.options, doc, ctx.visibility);
  const k = PX_PER_PT;
  const vbW = round2((c.x1 - c.x0) * k);
  const vbH = round2((c.y1 - c.y0) * k);
  const caption = fig.caption?.trim();
  const alt = caption !== undefined && caption !== '' ? caption : fig.summary;
  const pageWPx = round2(page.widthPt * k);
  const pageHPx = round2(page.heightPt * k);
  const svg =
    `<svg class="odv-pdf-figure-svg" xmlns="http://www.w3.org/2000/svg" viewBox="${round2(c.x0 * k)} ${round2(c.y0 * k)} ${vbW} ${vbH}" ` +
    `width="${vbW}" height="${vbH}" preserveAspectRatio="xMidYMid meet" style="aspect-ratio: ${vbW} / ${vbH}; max-width: min(100%, ${vbW}px);" ` +
    `role="group" aria-label="${escapeAttr(alt)}" data-figure-region="${escapeAttr(fig.id)}">` +
    `<title>${escapeHtml(alt)}</title>` +
    `<foreignObject x="0" y="0" width="${pageWPx}" height="${pageHPx}"><div xmlns="http://www.w3.org/1999/xhtml" class="odv-pdf-figure-page" style="width: ${pt(page.widthPt)}; height: ${pt(page.heightPt)};">${layers}</div></foreignObject></svg>`;
  const cap = caption !== undefined && caption !== '' ? `<figcaption>${escapeHtml(caption)}</figcaption>` : '';
  return `<figure class="odv-pdf-reflow-figure odv-pdf-reflow-graphic" data-a11y-source="inferred" data-figure-kind="${escapeAttr(fig.kind)}" data-figure-graphic="true">${svg}${cap}</figure>`;
}

function renderReflowFigure(fig: PdfInferredFigure, ctx: ReflowFigureCtx): string {
  const region = figureRegionOf(fig, ctx);
  if (region !== undefined) return renderReflowGraphicFigure(fig, region, ctx);
  const attrs = `class="odv-pdf-reflow-figure" data-a11y-source="inferred" data-figure-kind="${escapeAttr(fig.kind)}"`;
  const caption = fig.caption?.trim();
  if (fig.textLines !== undefined && fig.textLines.length > 0) {
    // Boxed text listing: preformatted, one source line per row; the caption stays with its own box.
    const pre = `<pre class="odv-code-block odv-pdf-reflow-listing" data-a11y-source="inferred"><code>${escapeHtml(fig.textLines.join('\n'))}</code></pre>`;
    const cap = caption !== undefined && caption !== '' ? `<figcaption>${escapeHtml(caption)}</figcaption>` : '';
    return `<figure ${attrs} data-figure-listing="true">${pre}${cap}</figure>`;
  }
  if (fig.kind === 'diagram' && fig.nodes !== undefined && fig.nodes.length > 0) {
    const items = fig.nodes.map((n) => `<li>${escapeHtml(n)}</li>`).join('');
    const head = caption !== undefined && caption !== '' ? `Inferred diagram — ${caption}` : 'Inferred diagram';
    return `<figure ${attrs}><figcaption>${escapeHtml(head)}</figcaption><ul class="odv-pdf-reflow-figure-nodes">${items}</ul></figure>`;
  }
  return `<figure ${attrs}><figcaption>${escapeHtml(fig.summary)}</figcaption></figure>`;
}

/** Reader mode: inferred figures with a fixed `blockIndex`, inserted at that slot in the block stream. */
function renderReflowFiguresAt(page: PdfPage, blockIndex: number, ctx: ReflowFigureCtx): string {
  return (page.inferredFigures ?? [])
    .filter((fig) => fig.blockIndex === blockIndex)
    .map((fig) => renderReflowFigure(fig, ctx))
    .join('');
}

/** Reader mode: figures without `blockIndex` still render after the page body. */
function renderReflowFiguresTrailing(page: PdfPage, ctx: ReflowFigureCtx): string {
  return (page.inferredFigures ?? [])
    .filter((fig) => fig.blockIndex === undefined)
    .map((fig) => renderReflowFigure(fig, ctx))
    .join('');
}

/** Reader mode: all inferred figures (legacy path when blocks are empty). */
function renderReflowFigures(page: PdfPage, ctx: ReflowFigureCtx): string {
  return (page.inferredFigures ?? []).map((fig) => renderReflowFigure(fig, ctx)).join('');
}

/**
 * Renders reflow blocks, grouping each run of inferred `Code` paragraphs into one `<pre>` block.
 * Non-code runs go through the shared `renderBlocks` so lists, headings and tables are unchanged.
 */
function renderReflowBlocks(blocks: readonly BlockNode[], ctx: RenderContext): string {
  const parts: string[] = [];
  let pending: BlockNode[] = [];
  let codeRun: ParagraphBlock[] = [];
  for (const block of blocks) {
    if (isInferredCodeParagraph(block)) {
      if (pending.length > 0) {
        parts.push(renderBlocks(pending, ctx));
        pending = [];
      }
      codeRun.push(block);
      continue;
    }
    if (codeRun.length > 0) {
      parts.push(renderInferredCodeBlock(codeRun));
      codeRun = [];
    }
    pending.push(block);
  }
  if (codeRun.length > 0) {
    parts.push(renderInferredCodeBlock(codeRun));
  }
  if (pending.length > 0) {
    parts.push(renderBlocks(pending, ctx));
  }
  return parts.join('');
}

function reflowListId(block: BlockNode): string | undefined {
  return block.kind === 'paragraph' && block.headingLevel === undefined ? block.list?.listId : undefined;
}

function renderReflowPage(
  page: PdfPage,
  doc: PdfDocumentIR,
  options: RenderHtmlOptions,
  assetUrls: ReadonlyMap<string, string>,
  visibility: ReadonlyMap<string, boolean>,
  fontScale: number,
): string {
  const theme = options.theme ?? (options.highContrast ? 'high-contrast' : 'light');
  const ctx = createContext(doc, { ...options, assetUrls }, theme);
  const figCtx: ReflowFigureCtx = { page, doc, options, assetUrls, visibility };
  let inner: string;
  if (page.blocks.length > 0) {
    const blocks = normalizeReflowBlocks(page.blocks, fontScale, !isDarkTheme(theme));
    const interleaved: string[] = [];
    for (let i = 0; i < blocks.length; i += 1) {
      interleaved.push(renderReflowFiguresAt(page, i, figCtx));
      // Items of one list render as ONE <ol>/<ul> (not one list per item) unless a figure interrupts them.
      let end = i + 1;
      const listId = reflowListId(blocks[i]!);
      if (listId !== undefined) {
        while (
          end < blocks.length &&
          reflowListId(blocks[end]!) === listId &&
          renderReflowFiguresAt(page, end, figCtx) === ''
        ) {
          end += 1;
        }
      }
      interleaved.push(renderReflowBlocks(blocks.slice(i, end), ctx));
      i = end - 1;
    }
    interleaved.push(renderReflowFiguresAt(page, blocks.length, figCtx));
    inner =
      interleaved.join('') +
      renderReflowImages(page, assetUrls, visibility, figureImageSet(page, figCtx)) +
      renderReflowFiguresTrailing(page, figCtx);
  } else {
    inner = renderReflowFallback(page, assetUrls, visibility, figureImageSet(page, figCtx)) + renderReflowFigures(page, figCtx);
  }
  const ariaLabel = escapeAttr(pdfPageAriaLabel(page, doc.pages.length));
  return `<section class="odv-pdf-reflow-page" id="odv-pdf-page-${page.pageNumber}" data-page="${page.pageNumber}"${a11ySourceAttr(doc)} aria-label="${ariaLabel}">${inner}</section>`;
}

const PT_TO_PX = 96 / 72;
const WIDTH_FIT_EPSILON = 0.015;
const WIDTH_FIT_MIN_RATIO = 0.55;
const WIDTH_FIT_MAX_RATIO = 1.45;
const WIDTH_FIT_SKIP_TINY_PX = 8;

function parseCssPt(value: string | undefined | null): number | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const match = /(-?[\d.]+)\s*pt/i.exec(value);
  if (match === null) {
    return undefined;
  }
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : undefined;
}

function pageWidthPtFromStyle(page: HTMLElement): number | undefined {
  const fromStyle = parseCssPt(page.style?.width);
  if (fromStyle !== undefined) {
    return fromStyle;
  }
  const attr = typeof page.getAttribute === 'function' ? page.getAttribute('style') : null;
  if (attr === null || attr === '') {
    return undefined;
  }
  const match = /(?:^|;)\s*width:\s*(-?[\d.]+)\s*pt/i.exec(attr);
  if (match === null) {
    return undefined;
  }
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : undefined;
}

function pageScaleFactor(page: HTMLElement): number {
  const widthPt = pageWidthPtFromStyle(page);
  if (widthPt === undefined || !(widthPt > 0) || typeof page.getBoundingClientRect !== 'function') {
    return 1;
  }
  const rect = page.getBoundingClientRect();
  const nominalPx = widthPt * PT_TO_PX;
  if (!(rect.width > 0) || !(nominalPx > 0)) {
    return 1;
  }
  const scale = rect.width / nominalPx;
  return Number.isFinite(scale) && scale > 0 ? scale : 1;
}

function collectPdfPages(root: HTMLElement): HTMLElement[] {
  if (typeof root.matches === 'function' && root.matches('.odv-pdf-page')) {
    return [root];
  }
  if (typeof root.querySelectorAll !== 'function') {
    return [];
  }
  return Array.from(root.querySelectorAll<HTMLElement>('.odv-pdf-page'));
}

/**
 * Per-run horizontal `/Widths` locking (`pdf.docfmt.fontSubstitutionMetricDrift`).
 *
 * Measures laid-out `.odv-pdf-span[data-pdf-target-w]` widths and applies a clamped
 * `scaleX(...)` so substituted fonts occupy the same advance as the PDF `/Widths` run.
 * Rotated stamps (`data-pdf-rot`) keep their `rotate(...)` transform and are not scaled.
 * Safe in non-DOM / jsdom environments where `getBoundingClientRect` returns 0.
 */
function pdfStaticScaleTransform(el: HTMLElement): string {
  const sx = el.dataset.pdfSx;
  return sx !== undefined && sx !== '' ? `scaleX(${sx})` : '';
}

function embeddedPdfFontFaceLoaded(el: HTMLElement): boolean {
  if (el.dataset.pdfEmbedded !== '1') {
    return true;
  }
  if (typeof document === 'undefined' || document.fonts === undefined) {
    return true;
  }
  const raw = el.style.fontFamily ?? '';
  const first = raw.split(',')[0]?.trim() ?? '';
  const family = first.replace(/^['"]|['"]$/g, '');
  if (family === '') {
    return false;
  }
  let sawFace = false;
  for (const face of document.fonts) {
    if (face.family !== family && face.family !== `"${family}"`) {
      continue;
    }
    sawFace = true;
    if (face.status === 'loaded') {
      return true;
    }
    if (face.status === 'loading' || face.status === 'unloaded' || face.status === 'error') {
      return false;
    }
  }
  return !sawFace;
}

export function fitPdfTextLayerWidths(root: HTMLElement): void {
  if (root === undefined || root === null) {
    return;
  }
  const pages = collectPdfPages(root);
  for (const page of pages) {
    const pageScale = pageScaleFactor(page);
    if (typeof page.querySelectorAll !== 'function') {
      continue;
    }
    const spans = Array.from(page.querySelectorAll<HTMLElement>('.odv-pdf-span[data-pdf-target-w]'));

    for (const el of spans) {
      if (el.dataset.pdfRot !== undefined && el.dataset.pdfRot !== '') {
        continue;
      }
      if (el.dataset.pdfScaled === '1') {
        el.style.transform = pdfStaticScaleTransform(el);
        delete el.dataset.pdfScaled;
      }
    }

    const queued: Array<{ el: HTMLElement; transform: string }> = [];
    for (const el of spans) {
      if (el.dataset.pdfRot !== undefined && el.dataset.pdfRot !== '') {
        continue;
      }
      if (!embeddedPdfFontFaceLoaded(el)) {
        continue;
      }
      const targetPt = Number(el.dataset.pdfTargetW);
      if (!(targetPt > 0) || !Number.isFinite(targetPt)) {
        continue;
      }
      const targetPx = targetPt * PT_TO_PX;
      const text = el.textContent ?? '';
      if (text.length <= 1 && targetPx < WIDTH_FIT_SKIP_TINY_PX) {
        continue;
      }
      if (typeof el.getBoundingClientRect !== 'function') {
        continue;
      }
      const savedTransform = el.style.transform;
      el.style.transform = '';
      const rawNaturalPx = el.getBoundingClientRect().width / pageScale;
      el.style.transform = savedTransform;
      const fsPt = Number(el.dataset.pdfFs);
      const padPx = fsPt > 0 && Number.isFinite(fsPt) ? fsPt * PT_TO_PX * 0.08 : 0;
      const naturalPx = rawNaturalPx > padPx + 0.5 ? rawNaturalPx - padPx : rawNaturalPx;
      if (!(naturalPx > 0) || !Number.isFinite(naturalPx)) {
        continue;
      }
      const ratio = targetPx / naturalPx;
      if (!Number.isFinite(ratio) || Math.abs(ratio - 1) <= WIDTH_FIT_EPSILON) {
        continue;
      }
      const clamped = Math.min(WIDTH_FIT_MAX_RATIO, Math.max(WIDTH_FIT_MIN_RATIO, ratio));
      queued.push({ el, transform: `scaleX(${clamped.toFixed(4)})` });
    }

    for (const { el, transform } of queued) {
      el.style.transform = transform;
      el.dataset.pdfScaled = '1';
    }
  }
}

function emptyState(): string {
  return '<p class="odv-pdf-empty">This PDF has no pages.</p>';
}

function modeClass(mode: RenderOptions['mode']): string {
  if (mode === 'page-sheet') {
    return 'odv-mode-page-sheet';
  }
  if (mode === 'paginated') {
    return 'odv-mode-paginated';
  }
  return 'odv-mode-reflow';
}

/**
 * Renders a fixed-layout PDF (ISO 32000) to HTML: positioned pages in page-sheet/paginated
 * modes, semantic block reflow otherwise.
 */
export function renderPdfDocumentToHtml(
  doc: PdfDocumentIR,
  options: RenderHtmlOptions,
  assetUrls: ReadonlyMap<string, string>,
): string {
  const previousHostStack = activeHostFontStack;
  activeHostFontStack = readHostFontStack(options);
  try {
    const mode = options.mode ?? 'reflow';
    const visibility = ocgVisibility(doc);
    const fontFaceCss = renderEmbeddedFontFaceCss(doc, assetUrls);
    const stylePrefix =
      fontFaceCss.length > 0 ? `<style data-odv-fonts="true">${fontFaceCss}</style>` : '';
    const wrapperOpen = `<div class="${modeClass(mode)}">`;
    if (doc.pages.length === 0) {
      return `${stylePrefix}${wrapperOpen}${emptyState()}</div>`;
    }
    if (mode === 'reflow') {
      const fontScale = computePdfReflowFontScale(doc);
      const pages = doc.pages
        .map((page) => renderReflowPage(page, doc, options, assetUrls, visibility, fontScale))
        .join('');
      return `${stylePrefix}${wrapperOpen}${pages}</div>`;
    }
    const pages = doc.pages
      .map((page) => renderFixedPage(page, doc, options, assetUrls, visibility))
      .join('');
    return `${stylePrefix}${wrapperOpen}${pages}</div>`;
  } finally {
    activeHostFontStack = previousHostStack;
  }
}
