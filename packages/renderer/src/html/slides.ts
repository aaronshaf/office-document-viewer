import type { ArrowMarkerKind, BlockNode, BoxSpacingPt, InlineNode, PresentationIR } from '@office-document-viewer/core';

import { renderChartToSvg } from '../chart.js';
import type { RenderContext } from './context.js';
import { escapeAttr, escapeHtml, pt, styleAttr } from './escape.js';
import { renderBlocks } from './blocks.js';
import { renderInlineNode } from './inlines.js';
import { renderTable } from './tables.js';

function sanitizeSvgViewBox(raw: string | undefined, widthPt: number, heightPt: number): string {
  if (raw !== undefined) {
    const parts = raw.trim().split(/[\s,]+/).filter((p) => p.length > 0);
    if (parts.length === 4 && parts.every((p) => Number.isFinite(Number(p)))) {
      return parts.map((p) => String(Number(p))).join(' ');
    }
    return '0 0 100 100';
  }
  const w = Number.isFinite(widthPt) ? widthPt : 100;
  const h = Number.isFinite(heightPt) ? heightPt : 100;
  return `0 0 ${w} ${h}`;
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) {
    return 1;
  }
  return Math.min(1, Math.max(0, v));
}

function safeDropShadow(css: string | undefined): string | undefined {
  if (css === undefined) {
    return undefined;
  }
  const trimmed = css.trim();
  if (trimmed.length === 0 || trimmed.length > 240) {
    return undefined;
  }
  if (!/^drop-shadow\((?:[^()]*|\([^()]*\))*\)$/i.test(trimmed)) {
    return undefined;
  }
  if (/url\s*\(|expression|javascript:|<|>/i.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function buildSvgArrowMarker(
  markerId: string,
  kind: ArrowMarkerKind,
  color: string,
): string | undefined {
  const safeId = escapeAttr(markerId);
  const safeColor = escapeAttr(color);
  switch (kind) {
    case 'triangle':
      return `<marker id="${safeId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" markerUnits="strokeWidth" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${safeColor}" /></marker>`;
    case 'stealth':
      return `<marker id="${safeId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" markerUnits="strokeWidth" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 L 3 5 z" fill="${safeColor}" /></marker>`;
    case 'diamond':
      return `<marker id="${safeId}" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6" markerUnits="strokeWidth" orient="auto-start-reverse"><path d="M 0 5 L 5 1 L 10 5 L 5 9 z" fill="${safeColor}" /></marker>`;
    case 'oval':
      return `<marker id="${safeId}" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="5" markerHeight="5" markerUnits="strokeWidth" orient="auto-start-reverse"><circle cx="5" cy="5" r="4" fill="${safeColor}" /></marker>`;
    case 'arrow':
      return `<marker id="${safeId}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" markerUnits="strokeWidth" orient="auto-start-reverse"><path d="M 1 1 L 9 5 L 1 9" fill="none" stroke="${safeColor}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></marker>`;
    case 'none':
    default:
      return undefined;
  }
}

function safeBackgroundPosition(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const t = raw.trim().toLowerCase();
  const token = String.raw`(?:left|center|right|top|bottom|-?\d+(?:\.\d+)?(?:%|pt|px))`;
  if (new RegExp(`^${token}(?:\\s+${token})?$`).test(t)) {
    return t;
  }
  return undefined;
}

/**
 * Space before the first paragraph of a presentation text frame is not applied (LibreOffice Impress and
 * PowerPoint start the first line at the frame's top inset; `fo:margin-top` / `a:spcBef` separate a
 * paragraph from the one before it), so the first line of a frame sits at the frame's top edge.
 */
function maxRunFontPt(nodes: readonly InlineNode[]): number {
  let max = 0;
  for (const n of nodes) {
    if ((n.kind === 'text' || n.kind === 'field') && n.style.fontSizePt !== undefined && n.style.fontSizePt > max) {
      max = n.style.fontSizePt;
    } else if (n.kind === 'hyperlink') {
      max = Math.max(max, maxRunFontPt(n.children));
    }
  }
  return max;
}

/**
 * True when two CSS 1.5 line boxes of the frame's largest run would overflow the content box.
 * ECMA-376 §21.1.2.2.5 omitted `a:lnSpc` is 100%; `a:spAutoFit` titles sized to that natural box
 * clip under `.odv-root` 1.5× leading (54pt × 1.5 × 2 lines > ~131pt). Callers emit
 * `line-height: normal` (unitless `1` plus `overflow: visible` dropped slide-1 SSIM).
 */
function pptxFrameNeedsNaturalLineHeight(
  blocks: readonly BlockNode[],
  heightPt: number,
  insetsPt: BoxSpacingPt | undefined,
  widthPt: number,
): boolean {
  let maxFont = 0;
  for (const b of blocks) {
    if (b.kind === 'paragraph') maxFont = Math.max(maxFont, maxRunFontPt(b.children));
  }
  // Display titles: 54pt `a:spAutoFit` (keyframes oval) or a full-bleed 40pt banner
  // (keyframes running header, 720pt). 44pt placeholders at 612pt (poi-themes /
  // poi-comments-deck) must keep root 1.5. A one-line 54pt box shorter than two ems
  // (keyframes slide 2 body) must also keep 1.5 — tightening it dropped that page.
  const display = maxFont >= 48 || (maxFont >= 40 && widthPt >= 700);
  if (!display || !(heightPt > 48)) return false;
  const contentH = Math.max(0, heightPt - (insetsPt?.top ?? 0) - (insetsPt?.bottom ?? 0));
  return 2 * maxFont <= contentH && 2 * maxFont * 1.5 > contentH;
}

/**
 * Extra bottom clip allowance, in multiples of the frame's largest font size. Sized for the reported
 * deck (4 wrapped lines of 80pt Helvetica Light, ~1.15 line height, in a 319pt frame overflow by
 * 0.6 em); bigger values draw more over neighbouring content and cost SSIM against the LibreOffice
 * import (measured in docs/key-text-frame-overflow.md).
 */
const KEYNOTE_TEXT_OVERFLOW_LINES = 0.7;

/**
 * Extra bottom clip allowance (pt) for a Keynote text frame: `KEYNOTE_TEXT_OVERFLOW_LINES` em of its largest run. Zero for
 * frames without authored geometry (legacy placeholders, auto-grow zero-height boxes) or with an
 * element-level shadow filter (a clip-path would cut the shadow).
 */
export function keynoteTextOverflowAllowancePt(
  el: { readonly id: string; readonly heightPt: number; readonly shadowCss?: string },
  blocks: readonly BlockNode[],
): number {
  if (!el.id.startsWith('kn-') || !(el.heightPt > 0) || el.shadowCss !== undefined) return 0;
  let maxFont = 0;
  for (const b of blocks) {
    if (b.kind === 'paragraph') maxFont = Math.max(maxFont, maxRunFontPt(b.children));
  }
  return maxFont > 0 ? +(maxFont * KEYNOTE_TEXT_OVERFLOW_LINES).toFixed(2) : 0;
}

function dropLeadingSpaceBefore(blocks: readonly BlockNode[]): readonly BlockNode[] {
  const first = blocks[0];
  if (first === undefined || first.kind !== 'paragraph' || !((first.style.spaceBeforePt ?? 0) > 0)) {
    return blocks;
  }
  return [{ ...first, style: { ...first.style, spaceBeforePt: 0 } }, ...blocks.slice(1)];
}

/**
 * Resolves a tiled-background origin to explicit `pt` lengths from the slide box and tile size.
 *
 * ODF 1.3 §20.127 / OOXML `a:tile algn`: the named point of one tile is aligned with the same named
 * point of the slide, i.e. `origin = fraction * (slide - tile)`. Emitting that arithmetic explicitly
 * (instead of CSS keywords / `%`) keeps browsers from snapping a centred, fractionally-sized tile up
 * to a CSS pixel away from the exact origin, which shifts every tile edge of a dense bitmap.
 * Lengths and unrecognised values are returned unchanged.
 */
function resolveTileOrigin(
  position: string,
  slideWidthPt: number,
  slideHeightPt: number,
  tile: { readonly widthPt: number; readonly heightPt: number },
): string {
  const parts = position.split(/\s+/);
  if (parts.length > 2) return position;
  const axis = (token: string | undefined, startKey: string, endKey: string, area: number, size: number): number | undefined => {
    if (token === undefined || token === 'center') return (area - size) / 2;
    if (token === startKey) return 0;
    if (token === endKey) return area - size;
    const pct = /^(-?\d+(?:\.\d+)?)%$/.exec(token);
    return pct !== null ? (Number(pct[1]) / 100) * (area - size) : undefined;
  };
  let [a, b] = parts as [string, string | undefined];
  // A lone vertical keyword (`top`, `bottom`) leaves the horizontal axis centred, as in CSS.
  if (b === undefined && (a === 'top' || a === 'bottom')) {
    b = a;
    a = 'center';
  } else if ((a === 'top' || a === 'bottom') && (b === 'left' || b === 'right')) {
    [a, b] = [b, a];
  }
  const x = axis(a, 'left', 'right', slideWidthPt, tile.widthPt);
  const y = axis(b, 'top', 'bottom', slideHeightPt, tile.heightPt);
  if (x === undefined || y === undefined) return position;
  return `${pt(Number(x.toFixed(3)))} ${pt(Number(y.toFixed(3)))}`;
}

function viewBoxSize(raw: string | undefined, widthPt: number, heightPt: number): { w: number; h: number } {
  const vb = sanitizeSvgViewBox(raw, widthPt, heightPt).split(' ');
  const w = Number(vb[2]);
  const h = Number(vb[3]);
  return {
    w: Number.isFinite(w) && w > 0 ? w : Math.max(widthPt, 1),
    h: Number.isFinite(h) && h > 0 ? h : Math.max(heightPt, 1),
  };
}

function buildSvgImagePattern(
  patId: string,
  url: string,
  repeat: 'stretch' | 'repeat' | 'no-repeat',
  sizePt: { readonly widthPt: number; readonly heightPt: number } | undefined,
  svgViewBox: string | undefined,
  shapeW: number,
  shapeH: number,
): string | undefined {
  const safeUrl = url.replace(/["\\<>]/g, '');
  if (safeUrl.length === 0) {
    return undefined;
  }
  const vb = viewBoxSize(svgViewBox, shapeW, shapeH);
  const boxW = Math.max(shapeW, 1e-3);
  const boxH = Math.max(shapeH, 1e-3);
  let patW: number;
  let patH: number;
  if (repeat === 'stretch') {
    patW = vb.w;
    patH = vb.h;
  } else if (sizePt !== undefined && sizePt.widthPt > 0 && sizePt.heightPt > 0) {
    patW = (sizePt.widthPt / boxW) * vb.w;
    patH = (sizePt.heightPt / boxH) * vb.h;
  } else {
    patW = vb.w;
    patH = vb.h;
  }
  const units = 'userSpaceOnUse';
  return `<pattern id="${escapeAttr(patId)}" patternUnits="${units}" width="${patW}" height="${patH}"><image href="${escapeAttr(safeUrl)}" x="0" y="0" width="${patW}" height="${patH}" preserveAspectRatio="${repeat === 'stretch' ? 'none' : 'xMinYMin slice'}" /></pattern>`;
}

function buildSvgLinearGradient(
  gradId: string,
  cssGradient: string,
): string | undefined {
  const m = /^linear-gradient\(\s*(-?\d+(?:\.\d+)?)deg\s*,\s*(.+)\)$/i.exec(cssGradient.trim());
  if (!m) {
    return undefined;
  }
  const angleDeg = Number(m[1]);
  const stopParts = (m[2] ?? '').split(/,(?![^(]*\))/).map((s) => s.trim());
  const stops: string[] = [];
  for (const part of stopParts) {
    const sm = /^(.+?)\s+(\d+(?:\.\d+)?)%$/.exec(part);
    if (!sm) {
      continue;
    }
    stops.push(`<stop offset="${escapeAttr(sm[2] ?? '0')}%" stop-color="${escapeAttr((sm[1] ?? '').trim())}" />`);
  }
  if (stops.length < 2) {
    return undefined;
  }
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  const x1 = +(50 - Math.cos(rad) * 50).toFixed(2);
  const y1 = +(50 - Math.sin(rad) * 50).toFixed(2);
  const x2 = +(50 + Math.cos(rad) * 50).toFixed(2);
  const y2 = +(50 + Math.sin(rad) * 50).toFixed(2);
  return `<linearGradient id="${escapeAttr(gradId)}" x1="${x1}%" y1="${y1}%" x2="${x2}%" y2="${y2}%">${stops.join('')}</linearGradient>`;
}

function renderPresentation(doc: PresentationIR, ctx: RenderContext): string {
  const aspect = doc.slideWidthPt / doc.slideHeightPt;
  const slides = doc.slides
    .map((slide) => {
      const sorted = [...slide.elements].sort((a, b) => a.zIndex - b.zIndex);
      const elements = sorted
        .map((el, elIdx) => {
          const pos = {
            left: pt(el.xPt),
            top: pt(el.yPt),
            width: pt(el.widthPt),
            height: pt(el.heightPt),
          };
          if (el.rotationDeg !== undefined) {
            Object.assign(pos, { transform: `rotate(${el.rotationDeg}deg)` });
          }
          const shadow = safeDropShadow(el.shadowCss);
          if (shadow !== undefined) {
            Object.assign(pos, { filter: shadow });
          }
          let inner = '';
          let extraClass = '';
          switch (el.content.type) {
            case 'text':
              inner = renderBlocks(dropLeadingSpaceBefore(el.content.blocks), ctx);
              Object.assign(pos, {
                display: 'flex',
                'flex-direction': 'column',
                'box-sizing': 'border-box',
              });
              // ODF 1.3 §20.204 `fo:line-height`: an omitted line spacing is `normal` (the font's natural
              // line height), not the viewer root's 1.5× reading lead.
              if (doc.format === 'odp') {
                Object.assign(pos, { 'line-height': 'normal' });
              } else if (
                doc.format === 'pptx' &&
                pptxFrameNeedsNaturalLineHeight(el.content.blocks, el.heightPt, el.content.insetsPt, el.widthPt)
              ) {
                // ECMA-376 §21.1.2.2.5: omitted `a:lnSpc` is 100%. Two CSS 1.5 line boxes of a
                // display-size run overflow an `a:spAutoFit` title (54pt in ~138pt) and clip it.
                // Independently-sized frames (comments-deck 44pt title in 150pt) keep root 1.5.
                // `.odv-slide-element { overflow: hidden }` would still clip a 3-line wrap of 54pt
                // in a 131pt box; the shape was sized to the natural 100% line box, so unclip.
                Object.assign(pos, { 'line-height': 'normal' });
              }
              if (el.content.verticalAlign === 'middle') {
                Object.assign(pos, { 'justify-content': 'center' });
              } else if (el.content.verticalAlign === 'bottom') {
                Object.assign(pos, { 'justify-content': 'flex-end' });
              } else {
                Object.assign(pos, { 'justify-content': 'flex-start' });
              }
              if (el.content.insetsPt !== undefined) {
                const ins = el.content.insetsPt;
                Object.assign(pos, {
                  padding: `${pt(ins.top)} ${pt(ins.right)} ${pt(ins.bottom)} ${pt(ins.left)}`,
                });
              }
              // Keynote draws a fixed-size text box's overflowing lines past its frame edge (the frame
              // is a layout box, not a mask). A fallback font that is wider than the authoring font
              // wraps one line more, and `.odv-slide-element { overflow: hidden }` then cut that last
              // line in half. Allow exactly that: the frame clips on the left, right and top as before
              // but extends its bottom clip edge by a bounded allowance (see KEYNOTE_TEXT_OVERFLOW_LINES).
              // Larger overflows stay clipped (they mean a mis-sized frame or a mis-measured wrap, and
              // drawing them over neighbouring content scores worse against the LibreOffice import).
              // Zero-height frames are auto-grow boxes whose stored height is not a layout size, and
              // legacy `index.apxl` decks carry synthesized 100x100 placeholder frames (`key-N-M-...`
              // ids, not `kn-` ids); both keep the historical clip, as do frames with a drop shadow.
              if (doc.format === 'key') {
                const allowance = keynoteTextOverflowAllowancePt(el, el.content.blocks);
                if (allowance > 0) {
                  Object.assign(pos, { overflow: 'visible', 'clip-path': `inset(0 0 -${pt(allowance)} 0)` });
                }
              }
              extraClass = ' odv-slide-el';
              break;
            case 'image':
              inner = renderInlineNode(el.content.image, ctx);
              break;
            case 'table':
              inner = renderTable(el.content.table, ctx);
              break;
            case 'chart':
              inner = renderChartToSvg(el.content.chart, {
                resolveAssetUrl: (id) => ctx.assetUrls.get(id),
              });
              break;
            case 'shape': {
              extraClass = ' odv-slide-shape';
              const defItems: string[] = [];
              const safeElId = el.id.replace(/[^a-zA-Z0-9_-]/g, '_');
              let fillValue = el.content.fill ?? 'none';
              if (el.content.fillGradient !== undefined) {
                const gradId = `odv-grad-${slide.index}-${safeElId}`;
                const svgDef = buildSvgLinearGradient(gradId, el.content.fillGradient);
                if (svgDef !== undefined) {
                  defItems.push(svgDef);
                  fillValue = `url(#${gradId})`;
                }
              }
              const fillImgUrl =
                el.content.fillImageAssetId !== undefined
                  ? ctx.assetUrls.get(el.content.fillImageAssetId)
                  : undefined;
              if (fillImgUrl !== undefined) {
                const patId = `odv-pat-${slide.index}-${safeElId}`;
                const svgDef = buildSvgImagePattern(
                  patId,
                  fillImgUrl,
                  el.content.fillImageRepeat ?? 'stretch',
                  el.content.fillImageSizePt,
                  el.content.svgViewBox,
                  el.widthPt,
                  el.heightPt,
                );
                if (svgDef !== undefined) {
                  defItems.push(svgDef);
                  fillValue = `url(#${patId})`;
                }
              }
              const strokeColor =
                el.content.stroke !== undefined && el.content.stroke !== 'none'
                  ? el.content.stroke
                  : 'currentColor';
              let markerAttrs = '';
              if (el.content.headMarker !== undefined && el.content.headMarker !== 'none') {
                const headId = `odv-mhead-${slide.index}-${elIdx}-${safeElId}`;
                const markerDef = buildSvgArrowMarker(headId, el.content.headMarker, strokeColor);
                if (markerDef !== undefined) {
                  defItems.push(markerDef);
                  markerAttrs += ` marker-start="url(#${escapeAttr(headId)})"`;
                }
              }
              if (el.content.tailMarker !== undefined && el.content.tailMarker !== 'none') {
                const tailId = `odv-mtail-${slide.index}-${elIdx}-${safeElId}`;
                const markerDef = buildSvgArrowMarker(tailId, el.content.tailMarker, strokeColor);
                if (markerDef !== undefined) {
                  defItems.push(markerDef);
                  markerAttrs += ` marker-end="url(#${escapeAttr(tailId)})"`;
                }
              }
              const defs = defItems.length > 0 ? `<defs>${defItems.join('')}</defs>` : '';
              const strokeWidthAttr =
                el.content.strokeWidthPt !== undefined && el.content.strokeWidthPt > 0
                  ? ` stroke-width="${el.content.strokeWidthPt}"`
                  : '';
              const strokeDashAttr =
                el.content.strokeDashArray !== undefined && el.content.strokeDashArray.trim().length > 0
                  ? ` stroke-dasharray="${escapeAttr(el.content.strokeDashArray.trim())}"`
                  : el.content.strokeDash === 'dashed'
                    ? ' stroke-dasharray="6 4"'
                    : el.content.strokeDash === 'dotted'
                      ? ' stroke-dasharray="2 3"'
                      : '';
              const strokeLineCapAttr =
                el.content.strokeLineCap !== undefined
                  ? ` stroke-linecap="${escapeAttr(el.content.strokeLineCap)}"`
                  : '';
              const fillOpacityAttr =
                el.content.fillOpacity !== undefined
                  ? ` fill-opacity="${clamp01(el.content.fillOpacity)}"`
                  : '';
              const viewBox = sanitizeSvgViewBox(el.content.svgViewBox, el.widthPt, el.heightPt);
              // ODF 1.3 §19.145 / §19.576: `draw:custom-shape` stretches its `svg:viewBox` non-uniformly to the frame box.
              const preserveAspectAttr = el.content.svgViewBox !== undefined ? ' preserveAspectRatio="none"' : '';
              inner = `<svg viewBox="${escapeAttr(viewBox)}"${preserveAspectAttr} width="100%" height="100%" aria-hidden="true">${defs}<path d="${escapeAttr(el.content.svgPath)}" fill="${escapeAttr(fillValue)}"${fillOpacityAttr} stroke="${escapeAttr(el.content.stroke ?? 'none')}"${strokeWidthAttr}${strokeDashAttr}${strokeLineCapAttr}${markerAttrs} /></svg>`;
              break;
            }
            default: {
              const _exhaustive: never = el.content;
              inner = _exhaustive;
            }
          }
          const jumpAttr =
            el.slideJumpIndex !== undefined
              ? ` data-slide-jump="${el.slideJumpIndex}" role="button" tabindex="0"`
              : '';
          return `<div class="odv-slide-element${extraClass}${el.slideJumpIndex !== undefined ? ' odv-slide-jumpable' : ''}" data-element-id="${escapeAttr(el.id)}"${jumpAttr}${styleAttr(pos)}>${inner}</div>`;
        })
        .join('');
      const bg = slide.backgroundColor !== undefined ? slide.backgroundColor : undefined;
      const bgImgUrl =
        slide.backgroundImageAssetId !== undefined
          ? ctx.assetUrls.get(slide.backgroundImageAssetId)
          : undefined;
      const bgImage =
        bgImgUrl !== undefined
          ? `url("${bgImgUrl.replace(/["\\]/g, '')}")`
          : slide.backgroundGradient;
      const repeatMode = slide.backgroundImageRepeat ?? (bgImgUrl !== undefined ? 'stretch' : undefined);
      const bgRepeat =
        repeatMode === 'repeat' ? 'repeat' : repeatMode === 'no-repeat' ? 'no-repeat' : bgImgUrl !== undefined ? 'no-repeat' : undefined;
      const bgSize =
        bgImgUrl === undefined
          ? undefined
          : repeatMode === 'stretch' || repeatMode === undefined
            ? '100% 100%'
            : slide.backgroundImageSizePt !== undefined
              ? `${pt(slide.backgroundImageSizePt.widthPt)} ${pt(slide.backgroundImageSizePt.heightPt)}`
              : 'auto';
      const bgPosRaw =
        bgImgUrl === undefined
          ? undefined
          : safeBackgroundPosition(slide.backgroundImagePosition) ?? (repeatMode === 'stretch' || repeatMode === undefined ? 'left top' : 'center');
      const bgPos =
        bgPosRaw !== undefined && repeatMode !== 'stretch' && repeatMode !== undefined && slide.backgroundImageSizePt !== undefined
          ? resolveTileOrigin(bgPosRaw, doc.slideWidthPt, doc.slideHeightPt, slide.backgroundImageSizePt)
          : bgPosRaw;
      const slideNum = slide.index + 1;
      const slideCanvas = `<section class="odv-slide" id="odv-slide-${slideNum}" data-slide-index="${slide.index}" data-odv-slide-idx="${slideNum}" data-odv-node-id="slide-${slideNum}"${styleAttr({
        width: pt(doc.slideWidthPt),
        height: pt(doc.slideHeightPt),
        'aspect-ratio': `${doc.slideWidthPt} / ${doc.slideHeightPt}`,
        'background-color': bg,
        'background-image': bgImage,
        // ECMA-376 §20.1.8.56: default slide `a:blipFill` with `a:stretch/a:fillRect` fills the slide box.
        // ODF 1.3 §20.341 `style:repeat`: `repeat` tiles; `stretch` fills the box; `no-repeat` paints once.
        'background-repeat': bgRepeat,
        'background-size': bgSize,
        'background-position': bgPos,
      })} aria-label="${escapeAttr(slide.title ?? `Slide ${slide.index + 1}`)}">${elements}</section>`;
      const slideNumber = `<span class="odv-slide-number" aria-hidden="true">${slide.index + 1}</span>`;
      const speakerNotes =
        slide.speakerNotes !== undefined && slide.speakerNotes.length > 0
          ? `<details class="odv-slide-speaker-notes"><summary>Speaker notes</summary>${renderBlocks(slide.speakerNotes, ctx)}</details>`
          : '';
      const comments =
        ctx.showMarkup && slide.comments !== undefined && slide.comments.length > 0
          ? `<aside class="odv-slide-comments" aria-label="Slide comments"><h3 class="odv-slide-comments-title">Comments</h3><ol class="odv-slide-comments-list">${slide.comments
              .map((comment) => {
                const author = escapeHtml(
                  comment.author !== undefined && comment.author.trim().length > 0
                    ? comment.author
                    : 'Comment',
                );
                const datePart =
                  comment.date !== undefined && comment.date.trim().length > 0
                    ? ` <span class="odv-slide-comment-date">${escapeHtml(comment.date)}</span>`
                    : '';
                return `<li class="odv-slide-comment"><strong class="odv-slide-comment-author">${author}</strong>${datePart}: <span class="odv-slide-comment-text">${escapeHtml(comment.text)}</span></li>`;
              })
              .join('')}</ol></aside>`
          : '';
      return `<article class="odv-slide-frame">${slideNumber}${slideCanvas}${speakerNotes}${comments}</article>`;
    })
    .join('');

  return `<div class="odv-slide-stage" style="--odv-slide-aspect: ${aspect}">${slides}</div>`;
}

export { renderPresentation };
