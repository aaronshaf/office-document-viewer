import type { PresentationIR } from '@office-document-viewer/core';

import type { RenderContext } from './context.js';
import { escapeAttr, pt, styleAttr } from './escape.js';
import { renderBlocks } from './blocks.js';
import { renderInlineNode } from './inlines.js';
import { renderTable } from './tables.js';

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
  return `<defs><linearGradient id="${escapeAttr(gradId)}" x1="${x1}%" y1="${y1}%" x2="${x2}%" y2="${y2}%">${stops.join('')}</linearGradient></defs>`;
}

function renderPresentation(doc: PresentationIR, ctx: RenderContext): string {
  const aspect = doc.slideWidthPt / doc.slideHeightPt;
  const slides = doc.slides
    .map((slide) => {
      const sorted = [...slide.elements].sort((a, b) => a.zIndex - b.zIndex);
      const elements = sorted
        .map((el) => {
          const pos = {
            left: pt(el.xPt),
            top: pt(el.yPt),
            width: pt(el.widthPt),
            height: pt(el.heightPt),
          };
          if (el.rotationDeg !== undefined) {
            Object.assign(pos, { transform: `rotate(${el.rotationDeg}deg)` });
          }
          let inner = '';
          let extraClass = '';
          switch (el.content.type) {
            case 'text':
              inner = renderBlocks(el.content.blocks, ctx);
              break;
            case 'image':
              inner = renderInlineNode(el.content.image, ctx);
              break;
            case 'table':
              inner = renderTable(el.content.table, ctx);
              break;
            case 'shape': {
              extraClass = ' odv-slide-shape';
              let defs = '';
              let fillValue = el.content.fill ?? 'none';
              if (el.content.fillGradient !== undefined) {
                const gradId = `odv-grad-${slide.index}-${el.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                const svgDef = buildSvgLinearGradient(gradId, el.content.fillGradient);
                if (svgDef !== undefined) {
                  defs = svgDef;
                  fillValue = `url(#${gradId})`;
                }
              }
              const strokeWidthAttr =
                el.content.strokeWidthPt !== undefined && el.content.strokeWidthPt > 0
                  ? ` stroke-width="${el.content.strokeWidthPt}"`
                  : '';
              const strokeDashAttr =
                el.content.strokeDash === 'dashed'
                  ? ' stroke-dasharray="6 4"'
                  : el.content.strokeDash === 'dotted'
                    ? ' stroke-dasharray="2 3"'
                    : '';
              inner = `<svg viewBox="0 0 ${el.widthPt} ${el.heightPt}" width="100%" height="100%" aria-hidden="true">${defs}<path d="${escapeAttr(el.content.svgPath)}" fill="${escapeAttr(fillValue)}" stroke="${escapeAttr(el.content.stroke ?? 'none')}"${strokeWidthAttr}${strokeDashAttr} /></svg>`;
              break;
            }
            default: {
              const _exhaustive: never = el.content;
              inner = _exhaustive;
            }
          }
          return `<div class="odv-slide-element${extraClass}" data-element-id="${escapeAttr(el.id)}"${styleAttr(pos)}>${inner}</div>`;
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
      const slideCanvas = `<section class="odv-slide" id="odv-slide-${slide.index + 1}" data-slide-index="${slide.index}"${styleAttr({
        width: pt(doc.slideWidthPt),
        height: pt(doc.slideHeightPt),
        'aspect-ratio': `${doc.slideWidthPt} / ${doc.slideHeightPt}`,
        'background-color': bg,
        'background-image': bgImage,
        'background-size': bgImgUrl !== undefined ? 'cover' : undefined,
        'background-position': bgImgUrl !== undefined ? 'center' : undefined,
      })} aria-label="${escapeAttr(slide.title ?? `Slide ${slide.index + 1}`)}">${elements}</section>`;
      const slideNumber = `<span class="odv-slide-number" aria-hidden="true">${slide.index + 1}</span>`;
      const speakerNotes =
        slide.speakerNotes !== undefined && slide.speakerNotes.length > 0
          ? `<details class="odv-slide-speaker-notes"><summary>Speaker notes</summary>${renderBlocks(slide.speakerNotes, ctx)}</details>`
          : '';
      return `<article class="odv-slide-frame">${slideNumber}${slideCanvas}${speakerNotes}</article>`;
    })
    .join('');

  return `<div class="odv-slide-stage" style="--odv-slide-aspect: ${aspect}">${slides}</div>`;
}

export { renderPresentation };
