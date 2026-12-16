/**
 * Pure, dependency-free line-height helpers shared by the OOXML (WML / DrawingML) and ODF models.
 * Spec anchors: ECMA-376 Part 1 §17.3.1.32/.33/.39, §17.6.5, §21.1.2.2.5; OASIS ODF 1.4 Part 3 §20.204, §20.317, §20.318.
 */
import type { ParagraphStyle } from './types.js';

const FAMILY_FACTORS: ReadonlyArray<readonly [readonly string[], number]> = [
  [['calibri', 'carlito'], 1.22],
  [['cambria', 'caladea'], 1.18],
  [['times new roman', 'times', 'tinos', 'liberation serif', 'nimbus roman'], 1.15],
  [['arial', 'helvetica', 'arimo', 'liberation sans'], 1.15],
  [['georgia', 'gelasio'], 1.14],
  [['courier new', 'courier', 'cousine', 'liberation mono'], 1.13],
  [
    [
      'garamond',
      'eb garamond',
      'palatino',
      'palatino linotype',
      'stix two text',
      'stix two math',
      'cambria math',
      'crimson pro',
      'tex gyre pagella',
    ],
    1.15,
  ],
  [['aptos', 'aptos display', 'inter', 'segoe ui'], 1.2],
  // Fontconfig/LibreOffice substitute missing Aptos → Noto Sans; the live face's OS/2
  // `(usWinAscent + usWinDescent) / unitsPerEm` is 1.362 (NotoSans-Regular 1069+293 / 1000).
  // `aptos` stays 1.2 (OpenType of the named family / facts-r38). Pagination of substituted
  // glyphs uses this factor when the IR font-family is already `Noto Sans`.
  [['noto sans'], 1.362],
  [
    [
      'yu mincho', 'yu gothic', 'ms mincho', 'ms gothic', 'meiryo', 'simsun', 'simhei', 'noto serif jp', 'noto sans jp',
      'noto serif cjk', 'noto sans cjk', 'hiragino', 'malgun gothic',
    ],
    1.25,
  ],
];

const FACTOR_BY_FAMILY: ReadonlyMap<string, number> = new Map(FAMILY_FACTORS.flatMap(([names, f]) => names.map((n) => [n, f] as const)));

const DEFAULT_FACTOR = 1.15;

/**
 * Single-line height ratio `(usWinAscent + usWinDescent) / unitsPerEm` (OpenType OS/2, or the USE_TYPO_METRICS
 * equivalent) for common document families. `noLeading` (`w:compat/w:noLeading`) drops external leading → 1.0.
 */
export function naturalFontLineFactor(fontFamily?: string, noLeading?: boolean): number {
  if (noLeading === true) return 1;
  if (fontFamily === undefined) return DEFAULT_FACTOR;
  const primary = (fontFamily.split(',')[0] ?? '').trim().replace(/^["']+|["']+$/g, '').trim().toLowerCase();
  return FACTOR_BY_FAMILY.get(primary) ?? DEFAULT_FACTOR;
}

/** Rounds a line box up to the next whole multiple of the layout-grid pitch (§17.6.5); no-op when snapping is off or inputs are invalid. */
export function snapLineHeightToGridPt(lineHeightPt: number, gridPitchPt: number | undefined, snapToGrid?: boolean): number {
  if (snapToGrid === false || gridPitchPt === undefined || !(gridPitchPt > 0) || !(lineHeightPt > 0)) return lineHeightPt;
  return Math.ceil((lineHeightPt - 1e-6) / gridPitchPt) * gridPitchPt;
}

/** ODF line-height precedence: `fo:line-height` (normal / % / length) beats `style:line-height-at-least` and `style:line-spacing`. */
export function resolveOdfEffectiveLineHeightPt(opts: {
  foLineHeight?: 'normal' | number;
  foLineHeightIsPercent?: boolean;
  atLeastPt?: number;
  extraSpacingPt?: number;
  contentLineHeightPt: number;
}): number {
  const { foLineHeight, contentLineHeightPt } = opts;
  if (foLineHeight === 'normal') return contentLineHeightPt;
  if (foLineHeight !== undefined) {
    return opts.foLineHeightIsPercent === true ? contentLineHeightPt * (foLineHeight / 100) : foLineHeight;
  }
  return Math.max(opts.atLeastPt ?? 0, contentLineHeightPt + (opts.extraSpacingPt ?? 0));
}

/** DrawingML `a:spcPct` minus the active `a:normAutofit/@lnSpcReduction`, both in thousandths of a percent, clamped at 0. */
export function resolveDmlEffectiveLinePct(spcPctThousandths: number, lnSpcReductionThousandths?: number): number {
  return Math.max(0, spcPctThousandths - Math.max(0, lnSpcReductionThousandths ?? 0));
}

/** Maps IR `textVerticalAlign` (or the ODF `middle` token) to a CSS `vertical-align` keyword; `auto` / unset → `undefined`. */
export function mapTextVerticalAlignToCss(
  val: ParagraphStyle['textVerticalAlign'] | 'middle' | undefined,
): 'top' | 'middle' | 'baseline' | 'bottom' | undefined {
  switch (val) {
    case 'top':
      return 'top';
    case 'center':
    case 'middle':
      return 'middle';
    case 'baseline':
      return 'baseline';
    case 'bottom':
      return 'bottom';
    default:
      return undefined;
  }
}

/**
 * Word `auto` line height (twips) when an inline object is present. `line240` scales the *text* height only; the inline
 * object keeps its natural height and the extra leading above a single line is added on top of
 * `max(text, inlineObject)` (`#39`; `240, 480, 600 -> 840`, `240, 360, 100 -> 360`).
 */
export function resolveWmlAutoLineHeightWithInlineTwips(textHeightTwips: number, line240: number, inlineObjTwips: number): number {
  const scaledText = Math.floor((textHeightTwips * line240) / 240);
  const extraLeading = Math.max(0, scaledText - textHeightTwips);
  return Math.max(textHeightTwips, inlineObjTwips) + extraLeading;
}

/** Baseline offset (twips) from the top of an `exact` line box: `max(0, exact - descent)` (`280, 50 -> 230`). */
export function resolveWmlExactBaselineYTwips(exactTwips: number, descentTwips: number): number {
  return Math.max(0, exactTwips - descentTwips);
}

/** Empty-paragraph line box height (twips) from the paragraph-mark font size (half-points) and `line240` (`22, 240 -> 220`). */
export function resolveWmlEmptyParaHeightTwips(pMarkFontHalfPts: number, line240: number): number {
  return (pMarkFontHalfPts * 10 * line240) / 240;
}

/** PDF visual selection line height (pt) from `/Ascent`, `|/Descent|` (1/1000 em) and the font size (`750, 250, 12 -> 12`). */
export function pdfVisualLineHeightPt(ascentThousandths: number, descentAbsThousandths: number, fontSizePts: number): number {
  return ((ascentThousandths + descentAbsThousandths) * fontSizePts) / 1000;
}
