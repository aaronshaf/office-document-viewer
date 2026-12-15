import {
  naturalFontLineFactor,
  snapLineHeightToGridPt,
  type ParagraphBlock,
} from '@office-document-viewer/core';
import type { LineHeightContext } from './types.js';

/** Line box inputs for one wrapped row (font size, inline-object height, family). */
export interface MeasureLine {
  font: number;
  image: number;
  fontFamily?: string;
}

/**
 * Resolves one paragraph line box height (pt) from ECMA-376 §17.3.1.16 `w:spacing` / ODF `style:line-height`.
 * `auto` / omitted rule: `w:line` is a multiple of font-metrics single spacing (`naturalFontLineFactor`), not CSS 1.0.
 */
export function lineHeightPt(
  paragraph: ParagraphBlock,
  line: MeasureLine,
  ctx?: LineHeightContext,
): number {
  const font = line.font > 0 ? line.font : paragraphDefaultFontPt(paragraph);
  const naturalFactor = naturalFontLineFactor(line.fontFamily, ctx?.noLeading);
  const naturalH = font * naturalFactor;
  const extra =
    paragraph.style.lineSpacingExtraPt !== undefined && paragraph.style.lineSpacingExtraPt > 0
      ? paragraph.style.lineSpacingExtraPt
      : 0;
  const rule = paragraph.style.lineHeightRule ?? 'auto';
  const lh =
    rule === 'exact' || rule === 'atLeast'
      ? (paragraph.style.lineHeightPt ?? paragraph.style.lineHeight)
      : paragraph.style.lineHeight;
  let raw: number;
  if (rule === 'exact' && lh !== undefined && lh > 0) {
    raw = lh;
  } else if (rule === 'atLeast' && lh !== undefined && lh > 0) {
    raw = Math.max(lh, naturalH + extra, line.image);
  } else {
    const text = (lh !== undefined && lh > 0 ? naturalH * lh : naturalH) + extra;
    raw = Math.max(text, line.image);
  }
  return snapLineHeightToGridPt(raw, ctx?.lineGridPitchPt, paragraph.style.snapToGrid);
}

export function defaultNaturalLineHeightPt(
  fontPt: number,
  fontFamily?: string,
  ctx?: LineHeightContext,
): number {
  return fontPt * naturalFontLineFactor(fontFamily, ctx?.noLeading);
}

/** §17.3.1.33 compat: suppress inflated first-line auto leading at page tops (`w:suppressTopSpacing`). */
export function applySuppressTopAutoLeadingToHeights(
  paragraph: ParagraphBlock,
  heights: readonly number[],
  ctx?: LineHeightContext,
): readonly number[] {
  if (ctx?.suppressTopAutoLeading !== true || heights.length === 0) return heights;
  const rule = paragraph.style.lineHeightRule ?? 'auto';
  const lhMult = paragraph.style.lineHeight;
  if (rule === 'exact' || lhMult === undefined || !(lhMult > 1)) return heights;
  const h0 = heights[0]!;
  const capped = h0 / lhMult;
  if (!(capped < h0 - 1e-6)) return heights;
  return [capped, ...heights.slice(1)];
}

const DEFAULT_FONT_PT = 11;
const HEADING_SCALE: readonly number[] = [1.9, 1.5, 1.3, 1.15, 1.05, 1];

function paragraphDefaultFontPt(p: ParagraphBlock): number {
  const scale = p.headingLevel !== undefined ? (HEADING_SCALE[p.headingLevel - 1] ?? 1) : 1;
  return DEFAULT_FONT_PT * scale;
}