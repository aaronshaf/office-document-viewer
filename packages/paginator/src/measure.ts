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
 * That factor is OpenType OS/2 `(usWinAscent + usWinDescent) / unitsPerEm` (or USE_TYPO_METRICS): Garamond /
 * EB Garamond stay 1.15, Aptos / Inter / Segoe UI stay 1.2, and LibreOffice's Aptos→Noto Sans substitute is 1.362
 * only when the IR family is already `Noto Sans` — never remap Aptos itself or flagship page counts drift.
 */
export function lineHeightPt(
  paragraph: ParagraphBlock,
  line: MeasureLine,
  ctx?: LineHeightContext,
): number {
  const font = line.font > 0 ? line.font : paragraphDefaultFontPt(paragraph, ctx);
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

/** ECMA-376 Part 1 §17.3.2.38: omitted `w:sz` defaults to 20 half-points (10pt). */
export const DOCX_DEFAULT_FONT_PT = 10;
const LEGACY_DEFAULT_FONT_PT = 11;
const HEADING_SCALE: readonly number[] = [1.9, 1.5, 1.3, 1.15, 1.05, 1];

/** Optional document typography passed alongside {@link LineHeightContext} (structural extras). */
export interface DocumentTypographyContext extends LineHeightContext {
  readonly documentFormat?: string;
  readonly defaultFontSizePt?: number;
  /** Section column count. Multi-column DOCX body runs without `w:sz` use 10pt. */
  readonly columns?: number;
}

export function resolveBaseFontSizePt(ctx?: LineHeightContext): number {
  const ext = ctx as DocumentTypographyContext | undefined;
  if (ext?.defaultFontSizePt !== undefined && ext.defaultFontSizePt > 0) {
    return ext.defaultFontSizePt;
  }
  if (ext?.documentFormat === 'docx') return DOCX_DEFAULT_FONT_PT;
  return LEGACY_DEFAULT_FONT_PT;
}

/**
 * Default run font when `fontSizePt` is omitted.
 * DOCX: ECMA-376 §17.3.2.38 / `wml.default.size` — omitted `w:sz` is 20 half-points (10pt).
 * Headings follow that default. Body runs in a multi-column section do too: the docx
 * renderer root is 10pt, and measuring those runs at 11pt ends the IEEE column early.
 * Single-column body runs stay at 11pt so thesis pagination that was tuned to that
 * fallback (and already carries an explicit `w:sz` when the document sets one) is unchanged.
 */
export function resolveParagraphDefaultFontPt(p: ParagraphBlock, ctx?: LineHeightContext): number {
  const ext = ctx as DocumentTypographyContext | undefined;
  if (ext?.documentFormat === 'docx') {
    if (p.headingLevel !== undefined) return DOCX_DEFAULT_FONT_PT;
    if ((ext.columns ?? 1) > 1) return DOCX_DEFAULT_FONT_PT;
    return LEGACY_DEFAULT_FONT_PT;
  }
  const base = resolveBaseFontSizePt(ctx);
  const scale = p.headingLevel !== undefined ? (HEADING_SCALE[p.headingLevel - 1] ?? 1) : 1;
  return base * scale;
}

function paragraphDefaultFontPt(p: ParagraphBlock, ctx?: LineHeightContext): number {
  return resolveParagraphDefaultFontPt(p, ctx);
}