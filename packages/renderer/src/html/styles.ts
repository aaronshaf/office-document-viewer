import {
  mapTextVerticalAlignToCss,
  naturalFontLineFactor,
  snapLineHeightToGridPt,
  type FontDescriptor,
  type InlineNode,
  type PageSetup,
  type ParagraphBlock,
  type ParagraphPaginationHints,
  type ParagraphStyle,
  type RunStyle,
} from '@office-document-viewer/core';

import { resolveFontStack, resolveFontStackFromDescriptor } from '../fonts.js';
import type { RenderContext, RenderMode } from './context.js';
import { deriveDarkHighlightColor, ensureDarkHighlightForeground } from './color.js';
import {
  bordersToCss,
  borderSpacePt,
  hexRelativeLuminance,
  isDarkTheme,
  isLightHexColor,
  isPureWhitePageBackground,
  isVeryDarkHexColor,
  pt,
  roundPt,
  spacingToCssPadding,
  alignmentToCss,
} from './escape.js';

function findFontDescriptor(
  fonts: readonly FontDescriptor[] | undefined,
  family: string | undefined,
): FontDescriptor | undefined {
  if (family === undefined || fonts === undefined) {
    return undefined;
  }
  const lower = family.toLowerCase();
  return fonts.find(
    (f) =>
      f.name.toLowerCase() === lower ||
      f.altNames?.some((alt) => alt.toLowerCase() === lower),
  );
}

function runStyleCss(
  style: RunStyle,
  fonts: readonly FontDescriptor[] | undefined,
  ctx?: Pick<RenderContext, 'theme' | 'inlineContainerHasLightBg'>,
): string {
  const parts: string[] = [];
  if (style.fontFamily !== undefined) {
    const descriptor = findFontDescriptor(fonts, style.fontFamily);
    const stack =
      descriptor !== undefined
        ? resolveFontStackFromDescriptor(descriptor)
        : resolveFontStack(style.fontFamily);
    parts.push(`font-family: ${stack}`);
  }
  const isScript = style.verticalAlign === 'superscript' || style.verticalAlign === 'subscript';
  if (isScript) {
    const scaledSize =
      style.fontSizePt !== undefined
        ? pt(Math.round(style.fontSizePt * 0.65 * 100) / 100)
        : '0.65em';
    parts.push(`font-size: ${scaledSize}`);
  } else if (style.fontSizePt !== undefined) {
    parts.push(`font-size: ${pt(style.fontSizePt)}`);
  }
  if (style.bold === true) {
    parts.push('font-weight: bold');
  } else if (style.bold === false) {
    parts.push('font-weight: normal');
  }
  if (style.italic === true) {
    parts.push('font-style: italic');
  } else if (style.italic === false) {
    parts.push('font-style: normal');
  }
  const decoLines: string[] = [];
  let decoStyle: string | undefined;
  if (style.underline !== undefined && style.underline !== 'none') {
    decoLines.push('underline');
    if (style.underline === 'wave') {
      decoStyle = 'wavy';
    } else if (style.underline === 'single') {
      decoStyle = 'solid';
    } else {
      decoStyle = style.underline;
    }
  }
  if (style.strikethrough !== undefined && style.strikethrough !== 'none') {
    decoLines.push('line-through');
    if (decoStyle === undefined && style.strikethrough === 'double') {
      decoStyle = 'double';
    }
  }
  if (decoLines.length > 0) {
    parts.push(
      decoStyle !== undefined
        ? `text-decoration: ${decoLines.join(' ')} ${decoStyle}`
        : `text-decoration: ${decoLines.join(' ')}`,
    );
    if (style.underlineColor !== undefined && style.underline !== undefined && style.underline !== 'none') {
      parts.push(`text-decoration-color: ${style.underlineColor}`);
    }
  }
  if (style.letterSpacingPt !== undefined && style.letterSpacingPt !== 0) {
    parts.push(`letter-spacing: ${pt(style.letterSpacingPt)}`);
  }
  if (style.textScalePct !== undefined && style.textScalePct !== 100) {
    const scale = Math.round((style.textScalePct / 100) * 1000) / 1000;
    parts.push('display: inline-block');
    parts.push(`transform: scaleX(${scale})`);
    parts.push('transform-origin: left baseline');
  }
  if (style.textEffect === 'shadow') {
    parts.push('text-shadow: 0.75pt 0.75pt 1.5pt rgba(0, 0, 0, 0.35)');
  } else if (style.textEffect === 'outline') {
    // Solid `a:ln` sets `textEffect: outline`. Gradient/missing line paints stay off this branch
    // so we never emit `-webkit-text-stroke: currentColor` for them. Painting `textOutlineColor`
    // dropped poi-keyframes-shapes.pptx (0.816 → 0.800); keep the IR field until a stroke recipe
    // beats that SSIM.
    parts.push('-webkit-text-stroke: 0.4pt currentColor');
  } else if (style.textEffect === 'emboss') {
    parts.push('text-shadow: -0.5pt -0.5pt 0 rgba(255, 255, 255, 0.6), 0.5pt 0.5pt 0 rgba(0, 0, 0, 0.35)');
  } else if (style.textEffect === 'imprint') {
    parts.push('text-shadow: 0.5pt 0.5pt 0 rgba(255, 255, 255, 0.6), -0.5pt -0.5pt 0 rgba(0, 0, 0, 0.35)');
  }
  if (style.border !== undefined && style.border.style !== 'none') {
    const bStyle =
      style.border.style === 'single' || style.border.style === 'thick'
        ? 'solid'
        : style.border.style;
    const bColor = style.border.color ?? 'currentColor';
    parts.push(`border: ${pt(Math.max(style.border.widthPt, 0.5))} ${bStyle} ${bColor}`);
    parts.push('padding: 0 1pt');
  }
  if (style.verticalAlign === 'superscript') {
    parts.push('vertical-align: super', 'line-height: 0');
  } else if (style.verticalAlign === 'subscript') {
    parts.push('vertical-align: sub', 'line-height: 0');
  } else if (style.baselineShiftPt !== undefined && style.baselineShiftPt !== 0) {
    parts.push(`vertical-align: ${pt(style.baselineShiftPt)}`);
  }
  if (style.textTransform === 'small-caps') {
    parts.push('font-variant-caps: small-caps');
  } else if (style.textTransform !== undefined && style.textTransform !== 'none') {
    parts.push(`text-transform: ${style.textTransform}`);
  }
  const effectiveHighlight =
    style.highlight !== undefined && style.highlight !== 'none' ? style.highlight : undefined;
  // ECMA-376 §17.3.2.15: non-none w:highlight takes precedence over w:shd background.
  const bg = effectiveHighlight ?? style.backgroundColor;
  const darkHighlight =
    bg !== undefined &&
    isDarkTheme(ctx?.theme) &&
    ctx?.inlineContainerHasLightBg !== true
      ? deriveDarkHighlightColor(bg, ctx?.theme)
      : undefined;

  if (style.color !== undefined) {
    if (darkHighlight !== undefined) {
      const adaptedFg = ensureDarkHighlightForeground(style.color, darkHighlight.rgb, ctx?.theme);
      if (adaptedFg !== undefined) {
        parts.push(`color: ${adaptedFg}`);
      }
    } else {
      const omitDarkInk =
        isDarkTheme(ctx?.theme) &&
        isVeryDarkHexColor(style.color) &&
        bg === undefined &&
        ctx?.inlineContainerHasLightBg !== true;
      const luminance = hexRelativeLuminance(style.color);
      const omitLightInk =
        ctx?.theme === 'high-contrast-light' &&
        isLightHexColor(style.color) &&
        luminance !== undefined &&
        luminance > 0.7 &&
        bg === undefined &&
        ctx?.inlineContainerHasLightBg !== true;
      if (!omitDarkInk && !omitLightInk) {
        parts.push(`color: ${style.color}`);
      }
    }
  }
  if (bg !== undefined) {
    if (darkHighlight !== undefined) {
      parts.push(`--odv-hl-print: ${bg}`);
      parts.push(`background-color: ${darkHighlight.backgroundColor}`);
    } else {
      parts.push(`background-color: ${bg}`);
    }
  }
  if (style.direction !== undefined) {
    parts.push(`direction: ${style.direction}`);
    parts.push(style.bidiOverride ? 'unicode-bidi: bidi-override' : 'unicode-bidi: isolate');
  } else if (style.bidiOverride) {
    parts.push('unicode-bidi: bidi-override');
  }
  if (style.emphasisMark !== undefined) {
    switch (style.emphasisMark) {
      case 'dot':
        parts.push('text-emphasis-style: filled dot');
        break;
      case 'circle':
        parts.push('text-emphasis-style: filled circle');
        break;
      case 'comma':
        parts.push('text-emphasis-style: filled sesame');
        break;
      case 'underDot':
        parts.push('text-emphasis-style: filled dot', 'text-emphasis-position: under right');
        break;
      default: {
        const _exhaustive: never = style.emphasisMark;
        void _exhaustive;
      }
    }
  }
  if (style.kerningPt === 0) {
    parts.push('font-kerning: none');
  } else if (style.kerningPt !== undefined && style.kerningPt > 0) {
    // §17.3.2.19: kerning applies only when the run size meets the threshold.
    parts.push((style.fontSizePt ?? 11) >= style.kerningPt ? 'font-kerning: normal' : 'font-kerning: none');
  }
  return parts.join('; ');
}

const HEADING_DEFAULT_FONT_PT = [20.9, 16.5, 14.3, 12.65, 11.55, 11] as const;

export interface ParagraphCssBits {
  readonly css: string;
  readonly classSuffix: string;
  readonly dataAttrs: string;
}

function defaultParagraphFontSizePt(headingLevel: ParagraphBlock['headingLevel']): number {
  if (headingLevel !== undefined && headingLevel >= 1 && headingLevel <= 6) {
    return HEADING_DEFAULT_FONT_PT[headingLevel - 1] ?? 11;
  }
  return 11;
}

function collectParagraphRunMetrics(nodes: readonly InlineNode[]): {
  dominantFontFamily: string | undefined;
  maxFontSizePt: number | undefined;
  minFontSizePt: number | undefined;
  allRunsSized: boolean;
} {
  let dominantFontFamily: string | undefined;
  let maxFontSizePt: number | undefined;
  let minFontSizePt: number | undefined;
  let sawTextRun = false;
  let allRunsSized = true;
  const walk = (list: readonly InlineNode[]): void => {
    for (const node of list) {
      if (node.kind === 'text' || node.kind === 'field') {
        const family = node.style.fontFamily;
        if (dominantFontFamily === undefined && family !== undefined && family.length > 0) {
          dominantFontFamily = family;
        }
        const isSuperOrSub =
          node.style.verticalAlign === 'superscript' || node.style.verticalAlign === 'subscript';
        const hasVisibleText = node.kind === 'field' || node.text.length > 0;
        if (hasVisibleText) {
          sawTextRun = true;
          if (node.style.fontSizePt === undefined) {
            allRunsSized = false;
          }
        }
        if (node.style.fontSizePt !== undefined && node.style.fontSizePt > 0) {
          maxFontSizePt =
            maxFontSizePt === undefined ? node.style.fontSizePt : Math.max(maxFontSizePt, node.style.fontSizePt);
          if (!isSuperOrSub) {
            minFontSizePt =
              minFontSizePt === undefined ? node.style.fontSizePt : Math.min(minFontSizePt, node.style.fontSizePt);
          }
        }
      } else if (node.kind === 'hyperlink') {
        walk(node.children);
      } else if (node.kind === 'ruby') {
        walk(node.base);
      }
    }
  };
  walk(nodes);
  return {
    dominantFontFamily,
    maxFontSizePt,
    minFontSizePt,
    allRunsSized: sawTextRun && allRunsSized && minFontSizePt !== undefined,
  };
}

function usesGridOrExtra(
  extraPt: number,
  gridPitchPt: number | undefined,
  snap: boolean | undefined,
): boolean {
  return extraPt > 0 || (gridPitchPt !== undefined && gridPitchPt > 0 && snap !== false);
}

function paragraphLineHeightCss(
  style: ParagraphStyle,
  ctx: Pick<RenderContext, 'mode' | 'noLeading' | 'lineGridPitchPt' | 'inHeaderFooter' | 'tableCellDepth' | 'theme' | 'fonts'> | undefined,
  metricsSource: { readonly children: readonly InlineNode[]; readonly headingLevel?: ParagraphBlock['headingLevel'] },
): { lineHeightCss: string[]; classSuffix: string; dataAttrs: string } {
  const { dominantFontFamily, maxFontSizePt: runMax, minFontSizePt, allRunsSized } =
    collectParagraphRunMetrics(metricsSource.children);
  const maxFontSizePt = runMax ?? defaultParagraphFontSizePt(metricsSource.headingLevel);
  const naturalFactor = naturalFontLineFactor(dominantFontFamily, ctx?.noLeading);
  const gridPitchPt =
    ctx !== undefined && (ctx.inHeaderFooter || ctx.tableCellDepth > 0) ? undefined : ctx?.lineGridPitchPt;
  const snap = style.snapToGrid;
  const extraPt =
    style.lineSpacingExtraPt !== undefined && style.lineSpacingExtraPt > 0 ? style.lineSpacingExtraPt : 0;
  const lineHeightCss: string[] = [];
  let classSuffix = '';
  const dataParts: string[] = [];
  const isPageLayout = ctx !== undefined && ctx.mode !== 'reflow';

  if (style.lineHeightRule === 'exact' && style.lineHeightPt !== undefined) {
    const exactPt = roundPt(snapLineHeightToGridPt(style.lineHeightPt, gridPitchPt, snap));
    lineHeightCss.push(`line-height: ${pt(exactPt)}`, `--odv-exact-lh: ${pt(exactPt)}`);
    classSuffix = ' odv-lh-exact';
    dataParts.push(' data-line-height-rule="exact"');
  } else if (style.lineHeightRule === 'atLeast' && style.lineHeightPt !== undefined) {
    const naturalPt = maxFontSizePt * naturalFactor + extraPt;
    const resolvedPt = roundPt(
      snapLineHeightToGridPt(Math.max(style.lineHeightPt, naturalPt), gridPitchPt, snap),
    );
    lineHeightCss.push(`line-height: ${pt(resolvedPt)}`);
  } else if (style.lineHeight !== undefined) {
    if (!(style.lineHeight > 0)) {
      lineHeightCss.push('line-height: 1');
    } else {
      const scaled = Math.round(style.lineHeight * naturalFactor * 1000) / 1000;
      if (usesGridOrExtra(extraPt, gridPitchPt, snap)) {
        const resolvedPt = roundPt(snapLineHeightToGridPt(maxFontSizePt * scaled + extraPt, gridPitchPt, snap));
        lineHeightCss.push(`line-height: ${pt(resolvedPt)}`);
      } else {
        lineHeightCss.push(`line-height: ${scaled}`);
      }
    }
  } else if (style.lineHeightPt === undefined && usesGridOrExtra(extraPt, gridPitchPt, snap)) {
    const resolvedPt = roundPt(
      snapLineHeightToGridPt(maxFontSizePt * naturalFactor + extraPt, gridPitchPt, snap),
    );
    lineHeightCss.push(`line-height: ${pt(resolvedPt)}`);
  } else if (isPageLayout && style.lineHeightPt === undefined) {
    // ECMA-376 §17.3.1.33 / ODF 1.3 §20.204: omitted w:spacing/@w:line defaults to single
    // spacing (1.0 × natural font line factor), not the viewer's reflow 1.5× reading lead.
    const defaultSingle = Math.round(naturalFactor * 1000) / 1000;
    lineHeightCss.push(`line-height: ${defaultSingle}`);
  }

  // CSS 2.2 §10.8.1: a block container's inline-formatting-context strut inherits the root
  // font-size (~12pt) and sans-serif font-family unless the block itself sets them, inflating
  // 8pt–10pt paragraphs and serif lines (max(sansAscent, serifAscent) + max(sansDescent, serifDescent)).
  // Set <p>'s font-size (when every run is explicitly sized) and font-family (from the dominant run)
  // in page-layout modes so the strut matches the paragraph's own font metrics.
  if (isPageLayout && allRunsSized && minFontSizePt !== undefined && style.emptyLineFontSizePt === undefined) {
    lineHeightCss.push(`font-size: ${pt(minFontSizePt)}`);
  }
  if (isPageLayout && dominantFontFamily !== undefined && style.emptyLineFontFamily === undefined) {
    const desc = findFontDescriptor(ctx?.fonts, dominantFontFamily);
    const stack = desc !== undefined ? resolveFontStackFromDescriptor(desc) : resolveFontStack(dominantFontFamily);
    lineHeightCss.push(`font-family: ${stack}`);
  }

  const va = mapTextVerticalAlignToCss(style.textVerticalAlign);
  if (va !== undefined) {
    dataParts.push(` data-text-valign="${va}"`);
  }

  return { lineHeightCss, classSuffix, dataAttrs: dataParts.join('') };
}

function paragraphStyleCss(
  style: ParagraphStyle,
  pagination: ParagraphPaginationHints | undefined,
  ctx: Pick<RenderContext, 'mode' | 'noLeading' | 'lineGridPitchPt' | 'inHeaderFooter' | 'tableCellDepth' | 'theme' | 'fonts'> | undefined,
  metricsSource: { readonly children: readonly InlineNode[]; readonly headingLevel?: ParagraphBlock['headingLevel'] },
): ParagraphCssBits {
  const parts: string[] = [];
  const align = alignmentToCss(style.alignment);
  if (align !== undefined) {
    parts.push(`text-align: ${align}`);
  }
  if (style.spaceBeforePt !== undefined) {
    parts.push(`margin-top: ${pt(style.spaceBeforePt)}`);
  }
  if (style.spaceAfterPt !== undefined) {
    parts.push(`margin-bottom: ${pt(style.spaceAfterPt)}`);
  }
  const { lineHeightCss, classSuffix, dataAttrs } = paragraphLineHeightCss(style, ctx, metricsSource);
  parts.push(...lineHeightCss);
  if (style.suppressHyphens === true) {
    parts.push('-webkit-hyphens: none', 'hyphens: none');
  }
  // §17.3.1.2 `w:space`: the gap between text and its border. Left/right gaps are added onto the
  // indent so the paragraph's indentation is not overwritten by the border padding.
  const borders = style.borders;
  const spaceTop = borderSpacePt(borders?.top);
  const spaceRight = borderSpacePt(borders?.right);
  const spaceBottom = borderSpacePt(borders?.bottom);
  const spaceLeft = borderSpacePt(borders?.left);
  if (spaceTop > 0) {
    parts.push(`padding-top: ${pt(spaceTop)}`);
  }
  if (style.indentLeftPt !== undefined || spaceLeft > 0) {
    parts.push(`padding-left: ${pt(roundPt((style.indentLeftPt ?? 0) + spaceLeft))}`);
  }
  if (style.indentRightPt !== undefined || spaceRight > 0) {
    parts.push(`padding-right: ${pt(roundPt((style.indentRightPt ?? 0) + spaceRight))}`);
  }
  if (spaceBottom > 0) {
    parts.push(`padding-bottom: ${pt(spaceBottom)}`);
  }
  if (style.firstLineIndentPt !== undefined) {
    parts.push(`text-indent: ${pt(style.firstLineIndentPt)}`);
  }
  if (metricsSource.children.length === 0 && style.emptyLineFontSizePt !== undefined) {
    parts.push(`font-size: ${pt(style.emptyLineFontSizePt)}`);
  }
  if (
    metricsSource.children.length === 0 &&
    style.emptyLineFontFamily !== undefined &&
    style.emptyLineFontFamily.length > 0
  ) {
    const desc = findFontDescriptor(ctx?.fonts, style.emptyLineFontFamily);
    const stack = desc !== undefined ? resolveFontStackFromDescriptor(desc) : resolveFontStack(style.emptyLineFontFamily);
    parts.push(`font-family: ${stack}`);
  }
  if (style.backgroundColor !== undefined) {
    parts.push(`background-color: ${style.backgroundColor}`);
    if (isDarkTheme(ctx?.theme) && isLightHexColor(style.backgroundColor)) {
      parts.push('color: #111827');
    }
  }
  const borderCss = bordersToCss(borders);
  if (borderCss) {
    parts.push(borderCss);
  }
  if (borders !== undefined && Object.values(borders).some((edge) => edge?.shadow === true)) {
    parts.push('box-shadow: 2pt 2pt 0 rgba(0, 0, 0, 0.25)');
  }
  if (style.direction !== undefined) {
    parts.push(`direction: ${style.direction}`);
  }
  if (style.wordWrap === false) {
    parts.push('word-break: break-all');
  }
  if (pagination?.pageBreakBefore === true) {
    parts.push('break-before: page');
  }
  if (pagination?.keepNext === true) {
    parts.push('break-after: avoid');
  }
  if (pagination?.keepLines === true) {
    parts.push('break-inside: avoid');
  }
  return { css: parts.join('; '), classSuffix, dataAttrs };
}
function sectionPageBoxStyle(mode: RenderMode, pageSetup: PageSetup, ctx: RenderContext): string {
  if (mode === 'reflow') {
    return '';
  }
  const parts = [
    `width: ${pt(pageSetup.widthPt)}`,
    `min-height: ${pt(pageSetup.heightPt)}`,
    spacingToCssPadding(pageSetup.marginsPt),
  ];
  const bgImgUrl =
    pageSetup.backgroundImageAssetId !== undefined
      ? ctx.assetUrls.get(pageSetup.backgroundImageAssetId)
      : undefined;
  const bgImage =
    bgImgUrl !== undefined && bgImgUrl !== ''
      ? `url("${bgImgUrl.replace(/"/g, '%22')}")`
      : pageSetup.backgroundGradient;
  if (bgImage !== undefined) {
    parts.push(`background-image: ${bgImage}`);
    parts.push('background-size: cover', 'background-position: center', 'background-repeat: no-repeat');
  }
  if (pageSetup.backgroundColor !== undefined) {
    const skipWhiteInDark =
      isDarkTheme(ctx.theme) && isPureWhitePageBackground(pageSetup.backgroundColor);
    if (!skipWhiteInDark) {
      parts.push(`background-color: ${pageSetup.backgroundColor}`);
    }
  }
  if (mode === 'paginated') {
    parts.push(
      `--odv-hdr-top: ${pt(Math.max(0, pageSetup.headerDistancePt))}`,
      `--odv-ftr-bottom: ${pt(Math.max(0, pageSetup.footerDistancePt))}`,
      `--odv-margin-left: ${pt(Math.max(0, pageSetup.marginsPt.left))}`,
      `--odv-margin-right: ${pt(Math.max(0, pageSetup.marginsPt.right))}`,
    );
  }
  const tabStopPt = pageSetup.defaultTabStopPt;
  if (tabStopPt !== undefined && Number.isFinite(tabStopPt) && tabStopPt > 0) {
    parts.push(`--odv-tab-size: ${tabStopPt}pt`);
  }
  const pageBorderCss = bordersToCss(pageSetup.pageBorders);
  if (pageBorderCss) {
    parts.push(pageBorderCss);
  }
  if (mode !== 'paginated') {
    if (pageSetup.verticalAlign === 'center') {
      parts.push('display: flex', 'flex-direction: column', 'justify-content: center');
    } else if (pageSetup.verticalAlign === 'bottom') {
      parts.push('display: flex', 'flex-direction: column', 'justify-content: flex-end');
    } else if (pageSetup.verticalAlign === 'both') {
      parts.push('display: flex', 'flex-direction: column', 'justify-content: space-between');
    }
  }
  return parts.join('; ');
}

function sectionColumnsStyle(pageSetup: PageSetup, mode: RenderMode = 'reflow'): string {
  const parts: string[] = [];
  if (mode !== 'reflow' && pageSetup.columns > 1) {
    parts.push(
      `column-count: ${pageSetup.columns}`,
      `column-gap: ${pt(pageSetup.columnGapPt ?? 36)}`,
    );
    if (pageSetup.columnRule) {
      parts.push('column-rule: 1pt solid var(--odv-border-color)');
    }
  }
  if (pageSetup.autoHyphenation === true) {
    parts.push('-webkit-hyphens: auto', 'hyphens: auto');
  }
  return parts.join('; ');
}

export {
  findFontDescriptor,
  runStyleCss,
  paragraphStyleCss,
  sectionPageBoxStyle,
  sectionColumnsStyle,
};
