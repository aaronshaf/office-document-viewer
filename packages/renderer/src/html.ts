import type {
  BlockNode,
  BorderEdge,
  BoxBorders,
  BoxSpacingPt,
  DocumentSection,
  FlowDocumentIR,
  FontDescriptor,
  HeaderFooterSet,
  InlineNode,
  OfficeDocumentIR,
  PageSetup,
  ParagraphBlock,
  ParagraphStyle,
  PresentationIR,
  RunStyle,
  TabStop,
  TextAlignment,
} from '@office-document-viewer/core';
import { formatNumber } from '@office-document-viewer/core';
import type { PaginatedDocumentIR } from '@office-document-viewer/paginator';

import type { OdvTheme } from './css.js';
import { renderChartToSvg } from './chart.js';
import { getBaseStylesheet } from './css.js';
import { buildEmbeddedFontFaceCss, resolveFontStack, resolveFontStackFromDescriptor } from './fonts.js';

export type RenderMode = 'reflow' | 'page-sheet' | 'paginated';

export interface OutlineItem {
  readonly id: string;
  readonly level: 1 | 2 | 3 | 4 | 5 | 6;
  readonly text: string;
}

export interface RenderOptions {
  readonly mode?: RenderMode;
  readonly theme?: OdvTheme;
  readonly highContrast?: boolean;
  readonly showMarkup?: boolean;
  readonly assetUrls?: ReadonlyMap<string, string>;
  readonly paginated?: PaginatedDocumentIR;
  readonly fonts?: readonly FontDescriptor[];
  readonly measureMode?: 'auto' | 'dom' | 'heuristic';
  readonly embedFontFaceCss?: boolean;
}

export interface RenderHtmlResult {
  readonly html: string;
  readonly css: string;
  readonly outline: readonly OutlineItem[];
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeAttr(value: string): string {
  return escapeHtml(value);
}

function pt(value: number): string {
  return `${value}pt`;
}

function parseHexRgb(cssColor: string): [number, number, number] | undefined {
  const trimmed = cssColor.trim().toLowerCase();
  const short = /^#([0-9a-f]{3})$/.exec(trimmed);
  if (short !== null) {
    const s = short[1] as string;
    return [
      Number.parseInt(`${s[0]}${s[0]}`, 16),
      Number.parseInt(`${s[1]}${s[1]}`, 16),
      Number.parseInt(`${s[2]}${s[2]}`, 16),
    ];
  }
  const long = /^#([0-9a-f]{6})$/.exec(trimmed);
  if (long !== null) {
    const s = long[1] as string;
    return [
      Number.parseInt(s.slice(0, 2), 16),
      Number.parseInt(s.slice(2, 4), 16),
      Number.parseInt(s.slice(4, 6), 16),
    ];
  }
  return undefined;
}

function srgbRelativeLuminance(r: number, g: number, b: number): number {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** True for #rgb / #rrggbb colors whose sRGB relative luminance is below 0.08. */
export function isVeryDarkHexColor(cssColor: string): boolean {
  const rgb = parseHexRgb(cssColor);
  if (rgb === undefined) {
    return false;
  }
  return srgbRelativeLuminance(rgb[0], rgb[1], rgb[2]) < 0.08;
}

export function isDarkTheme(theme: OdvTheme | undefined): boolean {
  return theme === 'dark' || theme === 'high-contrast-dark' || theme === 'high-contrast';
}

function hexRelativeLuminance(cssColor: string): number | undefined {
  const rgb = parseHexRgb(cssColor);
  if (rgb === undefined) {
    return undefined;
  }
  return srgbRelativeLuminance(rgb[0], rgb[1], rgb[2]);
}

function isLightHexColor(cssColor: string): boolean {
  const rgb = parseHexRgb(cssColor);
  if (rgb === undefined) {
    return false;
  }
  return srgbRelativeLuminance(rgb[0], rgb[1], rgb[2]) > 0.5;
}

function isPureWhitePageBackground(backgroundColor: string | undefined): boolean {
  if (backgroundColor === undefined) {
    return false;
  }
  const trimmed = backgroundColor.trim().toLowerCase();
  return trimmed === '#ffffff' || trimmed === '#fff';
}

function alignmentToCss(alignment: TextAlignment | undefined): string | undefined {
  if (alignment === undefined) {
    return undefined;
  }
  switch (alignment) {
    case 'start':
      return 'start';
    case 'end':
      return 'end';
    default:
      return alignment;
  }
}

function borderEdgeCss(
  edge: NonNullable<BoxBorders['top']>,
): string {
  const style = edge.style === 'single' ? 'solid' : edge.style === 'thick' ? 'solid' : edge.style;
  const width = edge.style === 'thick' ? Math.max(edge.widthPt, 2) : edge.widthPt;
  const color = edge.color ?? 'currentColor';
  return `${pt(width)} ${style} ${color}`;
}

function diagonalCellGradient(edge: BorderEdge, kind: 'down' | 'up'): string {
  const color = edge.color ?? 'currentColor';
  const half = edge.widthPt / 2;
  const halfCss = pt(half);
  const direction = kind === 'down' ? 'to bottom right' : 'to top right';
  return `linear-gradient(${direction}, transparent calc(50% - ${halfCss}), ${color} calc(50% - ${halfCss}), ${color} calc(50% + ${halfCss}), transparent calc(50% + ${halfCss}))`;
}

function cellDiagonalBackground(cell: {
  readonly diagonalDown?: BorderEdge;
  readonly diagonalUp?: BorderEdge;
}): string | undefined {
  const layers: string[] = [];
  if (cell.diagonalDown !== undefined && cell.diagonalDown.style !== 'none') {
    layers.push(diagonalCellGradient(cell.diagonalDown, 'down'));
  }
  if (cell.diagonalUp !== undefined && cell.diagonalUp.style !== 'none') {
    layers.push(diagonalCellGradient(cell.diagonalUp, 'up'));
  }
  if (layers.length === 0) {
    return undefined;
  }
  return layers.join(', ');
}

function bordersToCss(borders: BoxBorders | undefined): string {
  if (borders === undefined) {
    return '';
  }
  const parts: string[] = [];
  if (borders.top !== undefined) {
    parts.push(`border-top: ${borderEdgeCss(borders.top)}`);
  }
  if (borders.right !== undefined) {
    parts.push(`border-right: ${borderEdgeCss(borders.right)}`);
  }
  if (borders.bottom !== undefined) {
    parts.push(`border-bottom: ${borderEdgeCss(borders.bottom)}`);
  }
  if (borders.left !== undefined) {
    parts.push(`border-left: ${borderEdgeCss(borders.left)}`);
  }
  return parts.join('; ');
}

function spacingToCssPadding(spacing: BoxSpacingPt): string {
  return `padding: ${pt(spacing.top)} ${pt(spacing.right)} ${pt(spacing.bottom)} ${pt(spacing.left)}`;
}

function styleAttr(styles: Record<string, string | undefined>): string {
  const entries = Object.entries(styles).filter(
    (entry): entry is [string, string] => entry[1] !== undefined && entry[1] !== '',
  );
  if (entries.length === 0) {
    return '';
  }
  const css = entries.map(([k, v]) => `${k}: ${v}`).join('; ');
  return ` style="${escapeAttr(css)}"`;
}

function cssDeclAttr(css: string): string {
  if (css.length === 0) {
    return '';
  }
  return ` style="${escapeAttr(css)}"`;
}

function splitStylePair(pair: string): [string, string] {
  const idx = pair.indexOf(':');
  if (idx < 0) {
    return ['', ''];
  }
  return [pair.slice(0, idx).trim(), pair.slice(idx + 1).trim()];
}

function cssDeclToRecord(css: string): Record<string, string | undefined> {
  if (css.length === 0) {
    return {};
  }
  return Object.fromEntries(css.split('; ').map(splitStylePair));
}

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
  if (style.fontSizePt !== undefined) {
    parts.push(`font-size: ${pt(style.fontSizePt)}`);
  }
  if (style.bold === true) {
    parts.push('font-weight: bold');
  }
  if (style.italic === true) {
    parts.push('font-style: italic');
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
    parts.push('vertical-align: super');
  } else if (style.verticalAlign === 'subscript') {
    parts.push('vertical-align: sub');
  } else if (style.baselineShiftPt !== undefined && style.baselineShiftPt !== 0) {
    parts.push(`vertical-align: ${pt(style.baselineShiftPt)}`);
  }
  if (style.textTransform !== undefined && style.textTransform !== 'none') {
    parts.push(`text-transform: ${style.textTransform === 'small-caps' ? 'small-caps' : style.textTransform}`);
  }
  if (style.color !== undefined) {
    const omitDarkInk =
      isDarkTheme(ctx?.theme) &&
      isVeryDarkHexColor(style.color) &&
      style.backgroundColor === undefined &&
      style.highlight === undefined &&
      ctx?.inlineContainerHasLightBg !== true;
    const luminance = hexRelativeLuminance(style.color);
    const omitLightInk =
      ctx?.theme === 'high-contrast-light' &&
      isLightHexColor(style.color) &&
      luminance !== undefined &&
      luminance > 0.7 &&
      style.backgroundColor === undefined &&
      style.highlight === undefined &&
      ctx?.inlineContainerHasLightBg !== true;
    if (!omitDarkInk && !omitLightInk) {
      parts.push(`color: ${style.color}`);
    }
  }
  const bg = style.backgroundColor ?? style.highlight;
  if (bg !== undefined) {
    parts.push(`background-color: ${bg}`);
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
  } else if (
    style.kerningPt !== undefined &&
    style.kerningPt > 0 &&
    (style.fontSizePt ?? 11) >= style.kerningPt
  ) {
    parts.push('font-kerning: normal');
  }
  return parts.join('; ');
}

function dirAttr(direction: 'ltr' | 'rtl' | undefined): string {
  if (direction === 'rtl') {
    return ' dir="rtl"';
  }
  if (direction === 'ltr') {
    return ' dir="ltr"';
  }
  return '';
}

function paragraphStyleCss(style: ParagraphStyle): string {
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
  if ((style.lineHeightRule === 'exact' || style.lineHeightRule === 'atLeast') && style.lineHeightPt !== undefined) {
    parts.push(`line-height: ${pt(style.lineHeightPt)}`);
  } else if (style.lineHeight !== undefined) {
    parts.push(`line-height: ${style.lineHeight}`);
  }
  if (style.suppressHyphens === true) {
    parts.push('hyphens: none');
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
  if (style.backgroundColor !== undefined) {
    parts.push(`background-color: ${style.backgroundColor}`);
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
  return parts.join('; ');
}

/** Border `w:space` padding in points; absent or non-positive values contribute nothing. */
function borderSpacePt(edge: BorderEdge | undefined): number {
  return edge?.spacePt !== undefined && edge.spacePt > 0 ? roundPt(edge.spacePt) : 0;
}

function roundPt(value: number): number {
  return Math.round(value * 100) / 100;
}

interface RenderContext {
  readonly assetUrls: ReadonlyMap<string, string>;
  readonly fonts: readonly FontDescriptor[];
  readonly theme: OdvTheme;
  readonly showMarkup: boolean;
  pageNumber?: number;
  totalPages?: number;
  /** §17.6.12 `pgNumType/@fmt` of the enclosing section, applied to PAGE / NUMPAGES field results. */
  pageNumberFormat?: string | undefined;
  outline: OutlineItem[];
  headingSlugCounts: Map<string, number>;
  seenCommentRefs: Set<string>;
  paragraphTabStops?: readonly TabStop[];
  paragraphTabIndex: number;
  /** Table cell (or other block) with explicit light fill — dark text stays legible in dark theme. */
  containerHasLightBg: boolean;
  inlineContainerHasLightBg: boolean;
  lineNumbering?: PageSetup['lineNumbering'];
  lineNumberCounter: number;
  lineNumbersEnabled: boolean;
  bodyLineNumbersActive: boolean;
  inHeaderFooter: boolean;
  tableCellDepth: number;
}

/** §17.3.2.20 `w:lang` values: a BCP-47 tag (language subtag plus optional script/region/variant subtags). */
const BCP47_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** Emits a validated `lang` attribute (WCAG 3.1.2, CSS `hyphens`), or nothing for absent/invalid tags. */
function langAttr(lang: string | undefined): string {
  if (lang === undefined || !BCP47_PATTERN.test(lang)) {
    return '';
  }
  return ` lang="${escapeAttr(lang)}"`;
}

function formatPageFieldNumber(value: number, format: string | undefined): string {
  return format ? formatNumber(value, format) : String(value);
}

function resolveFieldText(node: Extract<InlineNode, { kind: 'field' }>, ctx: RenderContext): string {
  const fmt = node.numberFormat ?? ctx.pageNumberFormat;
  if (node.fieldType === 'page' && ctx.pageNumber !== undefined) {
    return formatPageFieldNumber(ctx.pageNumber, fmt);
  }
  if (node.fieldType === 'numpages' && ctx.totalPages !== undefined) {
    return formatPageFieldNumber(ctx.totalPages, fmt);
  }
  return node.fallbackText;
}

function slugifyHeading(text: string): string {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base.length > 0 ? base : 'heading';
}

function allocateHeadingId(ctx: RenderContext, text: string, explicitId?: string): string {
  if (explicitId !== undefined && explicitId.length > 0) {
    return explicitId;
  }
  const slug = slugifyHeading(text);
  const count = ctx.headingSlugCounts.get(slug) ?? 0;
  ctx.headingSlugCounts.set(slug, count + 1);
  return count === 0 ? slug : `${slug}-${count + 1}`;
}

function extractPlainText(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    switch (node.kind) {
      case 'text':
        out += node.text;
        break;
      case 'hyperlink':
        out += extractPlainText(node.children);
        break;
      case 'field':
        out += node.fallbackText;
        break;
      case 'footnoteRef':
        out += node.marker;
        break;
      case 'math':
        out += node.fallbackText;
        break;
      case 'ruby':
        out += extractPlainText(node.base);
        break;
      case 'chart':
        out += node.title ?? node.alt;
        break;
      default:
        break;
    }
  }
  return out;
}

type TabLeaderKind = 'dot' | 'hyphen' | 'underscore';

function isTabLeaderKind(leader: TabStop['leader'] | undefined): leader is TabLeaderKind {
  return leader === 'dot' || leader === 'hyphen' || leader === 'underscore';
}

function tabNodeNeedsFlexLayout(tab: Extract<InlineNode, { kind: 'tab' }>): boolean {
  const leader = tab.leader;
  if (leader === 'dot' || leader === 'hyphen' || leader === 'underscore') {
    return true;
  }
  return tab.alignment === 'right' || tab.alignment === 'center';
}

function paragraphHasTabLeader(paragraph: ParagraphBlock): boolean {
  for (const child of paragraph.children) {
    if (child.kind === 'tab' && tabNodeNeedsFlexLayout(child)) {
      return true;
    }
  }
  const stops = paragraph.style.tabStops;
  if (stops === undefined || stops.length === 0) {
    return false;
  }
  let tabIndex = 0;
  for (const child of paragraph.children) {
    if (child.kind !== 'tab') {
      continue;
    }
    const stop = stops[tabIndex];
    if (isTabLeaderKind(stop?.leader)) {
      return true;
    }
    if (stop?.alignment === 'right' || stop?.alignment === 'center') {
      return true;
    }
    tabIndex += 1;
  }
  return false;
}

function beginParagraphInlineContext(paragraph: ParagraphBlock, ctx: RenderContext): void {
  if (paragraph.style.tabStops !== undefined) {
    ctx.paragraphTabStops = paragraph.style.tabStops;
  } else {
    delete ctx.paragraphTabStops;
  }
  ctx.paragraphTabIndex = 0;
  const paraBg = paragraph.style.backgroundColor;
  ctx.inlineContainerHasLightBg =
    ctx.containerHasLightBg || (paraBg !== undefined && isLightHexColor(paraBg));
}

function renderParagraphInlines(paragraph: ParagraphBlock, ctx: RenderContext): string {
  beginParagraphInlineContext(paragraph, ctx);
  return renderInlineNodes(paragraph.children, ctx);
}

function renderInlineNodes(nodes: readonly InlineNode[], ctx: RenderContext): string {
  return nodes.map((node) => renderInlineNode(node, ctx)).join('');
}

function renderInlineNode(node: InlineNode, ctx: RenderContext): string {
  switch (node.kind) {
    case 'text': {
      if (node.revision?.kind === 'del' && !ctx.showMarkup) {
        return '';
      }
      const css = runStyleCss(node.style, ctx.fonts, ctx);
      const dir = dirAttr(node.style.direction);
      const lang = langAttr(node.style.language);
      const webHiddenCls = node.style.webHidden === true ? ' class="odv-web-hidden"' : '';
      const escaped = escapeHtml(node.text);
      const inner =
        css.length > 0 || dir.length > 0 || lang.length > 0 || webHiddenCls.length > 0
          ? `<span${webHiddenCls}${dir}${lang}${cssDeclAttr(css)}>${escaped}</span>`
          : escaped;
      let output = inner;
      if (node.revision !== undefined && ctx.showMarkup) {
        const tag = node.revision.kind === 'del' ? 'del' : 'ins';
        const meta = [
          node.revision.kind === 'del' ? 'Deleted' : 'Inserted',
          node.revision.author ? `by ${node.revision.author}` : '',
          node.revision.date ? `(${node.revision.date})` : '',
        ]
          .filter(Boolean)
          .join(' ');
        output = `<${tag} class="odv-${tag}" title="${escapeAttr(meta)}">${inner}</${tag}>`;
      }
      if (
        ctx.showMarkup &&
        node.commentIds !== undefined &&
        node.commentIds.length > 0
      ) {
        let badges = '';
        for (const cid of node.commentIds) {
          if (!ctx.seenCommentRefs.has(cid)) {
            ctx.seenCommentRefs.add(cid);
            badges += `<sup class="odv-comment-ref-wrap"><a class="odv-comment-ref" id="odv-comment-ref-${escapeAttr(cid)}" href="#odv-comment-${escapeAttr(cid)}" aria-label="Jump to comment ${escapeAttr(cid)}">C${escapeHtml(cid)}</a></sup>`;
          }
        }
        output = `<mark class="odv-comment-anchor" data-comment-ids="${escapeAttr(node.commentIds.join(','))}">${output}${badges}</mark>`;
      }
      return output;
    }
    case 'chart':
      return renderChartToSvg(node);
    case 'break':
      if (node.breakType === 'column') {
        return '<span class="odv-column-break" aria-hidden="true"></span>';
      }
      if (node.breakType === 'line') {
        if (node.clear !== undefined) {
          const cssClear = node.clear === 'all' ? 'both' : node.clear;
          return `<br style="clear: ${cssClear}" />`;
        }
        return '<br />';
      }
      if (node.breakType === 'page') {
        return '<div class="odv-page-break" role="separator" aria-hidden="true"></div>';
      }
      return '<br />';
    case 'tab': {
      const stops = ctx.paragraphTabStops;
      const tabIndex = ctx.paragraphTabIndex;
      ctx.paragraphTabIndex += 1;
      const stop = stops?.[tabIndex];
      const nodeLeader = node.leader;
      const leader =
        nodeLeader === 'dot' || nodeLeader === 'hyphen' || nodeLeader === 'underscore'
          ? nodeLeader
          : nodeLeader === 'none'
            ? undefined
            : isTabLeaderKind(stop?.leader)
              ? stop.leader
              : undefined;
      const wh = node.webHidden === true ? ' odv-web-hidden' : '';
      if (leader !== undefined) {
        return `<span class="odv-inline-tab odv-tab-leader-${leader}${wh}" aria-hidden="true"></span>`;
      }
      const effectiveAlign = node.alignment ?? stop?.alignment;
      if (
        leader === undefined &&
        (effectiveAlign === 'right' || effectiveAlign === 'center')
      ) {
        return `<span class="odv-inline-tab odv-tab-spacer${wh}" aria-hidden="true"></span>`;
      }
      return `<span class="odv-inline-tab${wh}" aria-hidden="true"> </span>`;
    }
    case 'hyperlink': {
      const href = node.external
        ? node.href
        : node.href.startsWith('#')
          ? node.href
          : `#${node.href}`;
      const attrs = [
        `href="${escapeAttr(href)}"`,
        node.external ? 'target="_blank" rel="noopener noreferrer"' : '',
        node.tooltip !== undefined && node.tooltip.trim() !== '' ? `title="${escapeAttr(node.tooltip)}"` : '',
      ]
        .filter(Boolean)
        .join(' ');
      return `<a ${attrs}>${renderInlineNodes(node.children, ctx)}</a>`;
    }
    case 'image': {
      const src = ctx.assetUrls.get(node.assetId);
      const w = node.widthPt !== undefined ? pt(node.widthPt) : undefined;
      const h = node.heightPt !== undefined ? pt(node.heightPt) : undefined;
      const transformParts: string[] = [];
      if (node.rotationDeg !== undefined && node.rotationDeg !== 0) {
        transformParts.push(`rotate(${node.rotationDeg}deg)`);
      }
      if (node.flipH === true) {
        transformParts.push('scaleX(-1)');
      }
      if (node.flipV === true) {
        transformParts.push('scaleY(-1)');
      }
      const transform = transformParts.length > 0 ? transformParts.join(' ') : undefined;
      const clipPath =
        node.crop !== undefined
          ? `inset(${node.crop.topPct}% ${node.crop.rightPct}% ${node.crop.bottomPct}% ${node.crop.leftPct}%)`
          : undefined;
      const layoutClasses: string[] = ['odv-image'];
      if (node.layout?.wrap === 'topAndBottom') {
        layoutClasses.push('odv-image-block');
        if (node.layout.align === 'center') {
          layoutClasses.push('odv-image-align-center');
        } else if (node.layout.align === 'right') {
          layoutClasses.push('odv-image-align-right');
        }
      } else if (node.layout?.wrap === 'square') {
        layoutClasses.push(
          node.layout.align === 'right' ? 'odv-image-float-right' : 'odv-image-float-left',
        );
      }
      const imgClass = layoutClasses.join(' ');
      const titleAttr = node.title !== undefined ? ` title="${escapeAttr(node.title)}"` : '';
      if (src !== undefined) {
        return `<img class="${imgClass}" src="${escapeAttr(src)}" alt="${escapeAttr(node.alt)}"${titleAttr}${styleAttr({
          width: w,
          height: h,
          transform,
          'clip-path': clipPath,
        })} />`;
      }
      const pw = w ?? pt(48);
      const ph = h ?? pt(48);
      return `<span class="${imgClass} odv-image-placeholder"${styleAttr({
        width: pw,
        height: ph,
        'line-height': ph,
        transform,
      })} role="img" aria-label="${escapeAttr(node.alt || 'Missing image')}">[image]</span>`;
    }
    case 'field': {
      const css = runStyleCss(node.style, ctx.fonts, ctx);
      const dir = dirAttr(node.style.direction);
      const text = resolveFieldText(node, ctx);
      return `<span${dir}${cssDeclAttr(css)}>${escapeHtml(text)}</span>`;
    }
    case 'footnoteRef': {
      const safeId = escapeAttr(node.noteId);
      const safeKind = escapeAttr(node.noteKind);
      return `<a class="odv-fnref" href="#odv-fn-${safeId}" id="odv-fnref-${safeId}" data-note-id="${safeId}" data-note-kind="${safeKind}">${escapeHtml(node.marker)}</a>`;
    }
    case 'bookmark':
      return `<span class="odv-bookmark" id="${escapeAttr(node.name)}"></span>`;
    case 'math': {
      const cls = node.display === 'block' ? 'odv-math odv-math-block' : 'odv-math';
      return `<span class="${cls}" role="math" aria-label="${escapeAttr(node.fallbackText)}">${node.mathml}</span>`;
    }
    case 'ruby':
      return `<ruby class="odv-ruby">${renderInlineNodes(node.base, ctx)}<rp>(</rp><rt>${escapeHtml(node.annotation)}</rt><rp>)</rp></ruby>`;
    default: {
      const _exhaustive: never = node;
      return _exhaustive;
    }
  }
}

function paragraphClassAttr(paragraph: ParagraphBlock): string {
  const classes = ['odv-paragraph'];
  if (paragraphHasTabLeader(paragraph)) {
    classes.push('odv-has-tab-leader');
  }
  if (paragraph.style.dropCapLines !== undefined && paragraph.style.dropCapLines > 0) {
    classes.push('odv-drop-cap');
  }
  return classes.join(' ');
}

function shouldShowMarginLineNumber(ln: NonNullable<PageSetup['lineNumbering']>, n: number): boolean {
  return ln.countBy === 1 || (n > 0 && n % ln.countBy === 0);
}

function paragraphLineNumberAttrs(p: ParagraphBlock, ctx: RenderContext): { classSuffix: string; dataAttr: string } {
  if (
    !ctx.lineNumbersEnabled ||
    !ctx.bodyLineNumbersActive ||
    ctx.inHeaderFooter ||
    ctx.tableCellDepth > 0 ||
    ctx.lineNumbering === undefined ||
    p.style.suppressLineNumbers === true
  ) {
    return { classSuffix: '', dataAttr: '' };
  }
  const ln = ctx.lineNumbering;
  const n = ctx.lineNumberCounter;
  ctx.lineNumberCounter += 1;
  if (!shouldShowMarginLineNumber(ln, n)) {
    return { classSuffix: '', dataAttr: '' };
  }
  return {
    classSuffix: ' odv-line-numbered',
    dataAttr: ` data-line-number="${n}"`,
  };
}

function syncLineNumberingState(
  ctx: RenderContext,
  pageSetup: PageSetup,
  event: 'section' | 'page',
): void {
  const ln = pageSetup.lineNumbering;
  if (ln === undefined) {
    ctx.lineNumbering = undefined;
    ctx.lineNumbersEnabled = false;
    return;
  }
  const hadActiveLn = ctx.lineNumbering !== undefined;
  ctx.lineNumbering = ln;
  ctx.lineNumbersEnabled = true;
  const restart = ln.restart;
  if (event === 'page' && restart === 'newPage') {
    ctx.lineNumberCounter = ln.start;
    return;
  }
  if (event === 'section') {
    if (restart === 'continuous' && hadActiveLn) {
      return;
    }
    if (restart === 'newSection' || restart === 'newPage' || !hadActiveLn) {
      ctx.lineNumberCounter = ln.start;
    }
  }
}

function withBodyLineNumbers<T>(ctx: RenderContext, run: () => T): T {
  const prev = ctx.bodyLineNumbersActive;
  ctx.bodyLineNumbersActive = ctx.lineNumbersEnabled;
  const result = run();
  ctx.bodyLineNumbersActive = prev;
  return result;
}

function renderParagraph(p: ParagraphBlock, ctx: RenderContext): string {
  const inner = renderParagraphInlines(p, ctx);
  const body = inner.length === 0 ? '<br />' : inner;
  const className = paragraphClassAttr(p);
  const { classSuffix: lineClassSuffix, dataAttr: lineDataAttr } = paragraphLineNumberAttrs(p, ctx);
  const fullClassName = `${className}${lineClassSuffix}`;

  if (p.headingLevel !== undefined) {
    const plain = extractPlainText(p.children);
    const marker = p.list?.markerText?.trim();
    const outlineText =
      marker !== undefined && marker.length > 0 && plain.trim().length > 0
        ? `${marker} ${plain.trim()}`
        : plain.trim();
    const id = allocateHeadingId(ctx, outlineText || plain, p.id);
    if (outlineText.length > 0) {
      ctx.outline.push({ id, level: p.headingLevel, text: outlineText });
    }
    const level = p.headingLevel;
    const pCss = paragraphStyleCss(p.style);
    const markerHtml =
      marker !== undefined && marker.length > 0
        ? `<span class="odv-heading-marker" aria-hidden="true">${escapeHtml(marker)} </span>`
        : '';
    return `<h${level} id="${escapeAttr(id)}" class="${fullClassName}"${lineDataAttr}${dirAttr(p.style.direction)}${styleAttr(cssDeclToRecord(pCss))}>${markerHtml}${body}</h${level}>`;
  }

  const pCss = paragraphStyleCss(p.style);
  return `<p class="${fullClassName}"${lineDataAttr}${dirAttr(p.style.direction)}${styleAttr(cssDeclToRecord(pCss))}>${body}</p>`;
}

function cellHideMarkEmptyContent(cell: Extract<BlockNode, { kind: 'table' }>['rows'][number]['cells'][number]): boolean {
  if (cell.hideMark !== true) {
    return false;
  }
  if (cell.blocks.length !== 1) {
    return false;
  }
  const block = cell.blocks[0];
  if (block === undefined || block.kind !== 'paragraph') {
    return false;
  }
  if (block.children.length === 0) {
    return true;
  }
  return block.children.every((child) => child.kind === 'text' && child.text.length === 0);
}

function renderTable(table: Extract<BlockNode, { kind: 'table' }>, ctx: RenderContext): string {
  const hasExplicitCols = table.columnWidthsPt.some((w) => w > 0);
  const colgroup = hasExplicitCols
    ? `<colgroup>${table.columnWidthsPt
        .map((w) => (w > 0 ? `<col${styleAttr({ width: pt(w) })} />` : '<col />'))
        .join('')}</colgroup>`
    : '';

  const tableStyle: Record<string, string | undefined> = {};
  if (table.widthPct !== undefined) {
    tableStyle['width'] = `${table.widthPct}%`;
  } else if (table.widthPt !== undefined) {
    tableStyle['width'] = pt(table.widthPt);
  }
  if (table.alignment === 'center') {
    tableStyle['margin-left'] = 'auto';
    tableStyle['margin-right'] = 'auto';
  } else if (table.alignment === 'right') {
    tableStyle['margin-left'] = 'auto';
    tableStyle['margin-right'] = '0';
  } else if (table.indentPt !== undefined && table.indentPt > 0) {
    tableStyle['margin-left'] = pt(table.indentPt);
  }
  const borderCss = bordersToCss(table.borders);
  if (borderCss) {
    Object.assign(tableStyle, Object.fromEntries(borderCss.split('; ').map(splitStylePair)));
  }
  if (table.cellSpacingPt !== undefined && table.cellSpacingPt > 0) {
    tableStyle['border-collapse'] = 'separate';
    tableStyle['border-spacing'] = pt(table.cellSpacingPt);
  }
  if (table.layout === 'fixed') {
    tableStyle['table-layout'] = 'fixed';
  }

  // §17.13.5: a tracked-deleted row is dropped from the Final view and kept (marked) in Markup view.
  const rows = table.rows.filter((r) => !(r.revision?.kind === 'del' && !ctx.showMarkup));
  const headerRows = rows.filter((r) => r.isHeader);
  const bodyRows = rows.filter((r) => !r.isHeader);

  const renderRow = (row: (typeof rows)[number], cellTag: 'th' | 'td'): string => {
    const cells = row.cells
      .map((cell) => {
        const cellStyle: Record<string, string | undefined> = {};
        if (cell.backgroundColor !== undefined) {
          cellStyle['background-color'] = cell.backgroundColor;
        }
        if (cell.verticalAlign !== undefined) {
          cellStyle['vertical-align'] = cell.verticalAlign;
        }
        if (cell.paddingPt !== undefined) {
          cellStyle['padding'] = `${pt(cell.paddingPt.top)} ${pt(cell.paddingPt.right)} ${pt(cell.paddingPt.bottom)} ${pt(cell.paddingPt.left)}`;
        }
        if (cell.textDirection === 'tbRl') {
          cellStyle['writing-mode'] = 'vertical-rl';
          cellStyle['text-orientation'] = 'mixed';
        } else if (cell.textDirection === 'btLr') {
          cellStyle['writing-mode'] = 'sideways-lr';
        }
        const cellBorder = bordersToCss(cell.borders);
        if (cellBorder) {
          Object.assign(cellStyle, Object.fromEntries(cellBorder.split('; ').map(splitStylePair)));
        }
        const diagonalBg = cellDiagonalBackground(cell);
        if (diagonalBg !== undefined) {
          cellStyle['background-image'] = diagonalBg;
        }
        if (cell.noWrap === true) {
          cellStyle['white-space'] = 'nowrap';
        }
        const cellClasses: string[] = [];
        if (cell.textDirection === 'btLr') {
          cellClasses.push('odv-cell-btlr');
        }
        if (cell.hideMark === true) {
          cellClasses.push('odv-cell-hide-mark');
        }
        const cellClass = cellClasses.length > 0 ? ` class="${cellClasses.join(' ')}"` : '';
        const colspan = cell.colSpan > 1 ? ` colspan="${cell.colSpan}"` : '';
        const rowspan = cell.rowSpan > 1 ? ` rowspan="${cell.rowSpan}"` : '';
        const prevContainer = ctx.containerHasLightBg;
        const cellBg = cell.backgroundColor;
        if (cellBg !== undefined && isLightHexColor(cellBg)) {
          ctx.containerHasLightBg = true;
        }
        const prevCellDepth = ctx.tableCellDepth;
        ctx.tableCellDepth += 1;
        const content = cellHideMarkEmptyContent(cell) ? '' : renderBlocks(cell.blocks, ctx);
        ctx.tableCellDepth = prevCellDepth;
        ctx.containerHasLightBg = prevContainer;
        return `<${cellTag}${cellClass}${colspan}${rowspan}${styleAttr(cellStyle)}>${content}</${cellTag}>`;
      })
      .join('');
    const rowStyle: Record<string, string | undefined> = {};
    if (row.heightPt !== undefined && row.heightPt > 0) {
      if (row.heightRule === 'exact') {
        rowStyle['height'] = pt(row.heightPt);
        rowStyle['max-height'] = pt(row.heightPt);
      } else {
        rowStyle['height'] = pt(row.heightPt);
      }
    }
    const rowClass =
      ctx.showMarkup && row.revision?.kind === 'ins'
        ? ' class="odv-tr-ins"'
        : ctx.showMarkup && row.revision?.kind === 'del'
          ? ' class="odv-tr-del"'
          : '';
    return `<tr${rowClass}${styleAttr(rowStyle)}>${cells}</tr>`;
  };

  const thead =
    headerRows.length > 0
      ? `<thead>${headerRows.map((r) => renderRow(r, 'th')).join('')}</thead>`
      : '';
  const tbody = `<tbody>${bodyRows.map((r) => renderRow(r, 'td')).join('')}</tbody>`;

  const captionParts: string[] = [];
  if (table.caption !== undefined && table.caption.trim() !== '') {
    captionParts.push(table.caption.trim());
  }
  if (table.description !== undefined && table.description.trim() !== '') {
    captionParts.push(table.description.trim());
  }
  const captionHtml =
    captionParts.length > 0
      ? `<caption class="odv-visually-hidden">${escapeHtml(captionParts.join(' — '))}</caption>`
      : '';

  const tableDir = table.bidiVisual === true ? ' dir="rtl"' : '';
  return `<table class="odv-table"${tableDir}${styleAttr(tableStyle)}>${captionHtml}${colgroup}${thead}${tbody}</table>`;
}

function renderBlock(block: BlockNode, ctx: RenderContext): string {
  switch (block.kind) {
    case 'paragraph':
      return renderParagraph(block, ctx);
    case 'table':
      return renderTable(block, ctx);
    case 'pageBreak':
      return '<div class="odv-page-break" role="separator" aria-label="Page break"></div>';
    default: {
      const _exhaustive: never = block;
      return _exhaustive;
    }
  }
}

function renderBlocks(blocks: readonly BlockNode[], ctx: RenderContext): string {
  const parts: string[] = [];
  let i = 0;
  while (i < blocks.length) {
    const block = blocks[i];
    if (block === undefined) {
      i += 1;
      continue;
    }
    if (block.kind === 'paragraph' && block.list !== undefined && block.headingLevel === undefined) {
      const listHtml = renderListGroup(blocks, i, ctx);
      parts.push(listHtml.html);
      i = listHtml.nextIndex;
      continue;
    }
    parts.push(renderBlock(block, ctx));
    i += 1;
  }
  return parts.join('');
}

interface ListGroupResult {
  readonly html: string;
  readonly nextIndex: number;
}

function renderListGroup(
  blocks: readonly BlockNode[],
  start: number,
  ctx: RenderContext,
): ListGroupResult {
  const first = blocks[start];
  if (first === undefined || first.kind !== 'paragraph' || first.list === undefined) {
    return { html: '', nextIndex: start + 1 };
  }

  let end = start;
  while (end < blocks.length) {
    const b = blocks[end];
    if (
      b === undefined ||
      b.kind !== 'paragraph' ||
      b.list === undefined ||
      b.headingLevel !== undefined
    ) {
      break;
    }
    end += 1;
  }

  const slice = blocks.slice(start, end).filter(
    (b): b is ParagraphBlock => b.kind === 'paragraph' && b.list !== undefined,
  );

  const html = renderListForest(slice, ctx);
  return { html, nextIndex: end };
}

interface ListTreeNode {
  readonly paragraph: ParagraphBlock;
  readonly children: ListTreeNode[];
}

function buildListForest(paragraphs: readonly ParagraphBlock[]): ListTreeNode[] {
  const root: ListTreeNode[] = [];
  const stack: { level: number; node: ListTreeNode }[] = [];

  for (const paragraph of paragraphs) {
    const list = paragraph.list;
    if (list === undefined) {
      continue;
    }
    const node: ListTreeNode = { paragraph, children: [] };
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (top === undefined || top.level < list.level) {
        break;
      }
      stack.pop();
    }
    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      root.push(node);
    } else {
      parent.node.children.push(node);
    }
    stack.push({ level: list.level, node });
  }

  return root;
}

function hasCustomMarkers(nodes: readonly ListTreeNode[]): boolean {
  return nodes.some((node) => {
    const list = node.paragraph.list;
    if (list === undefined) {
      return false;
    }
    if (list.markerText !== undefined && list.markerText.length > 0) {
      return true;
    }
    return list.markerStyle !== undefined && Object.keys(list.markerStyle).length > 0;
  });
}

function renderListContainer(nodes: readonly ListTreeNode[], ctx: RenderContext): string {
  if (nodes.length === 0) {
    return '';
  }
  const ordered = nodes[0]?.paragraph.list?.ordered ?? false;
  const tag = ordered ? 'ol' : 'ul';
  const cls = hasCustomMarkers(nodes) ? 'odv-list odv-list-custom' : 'odv-list';
  const startVal = nodes[0]?.paragraph.list?.start;
  const startAttr =
    ordered && startVal !== undefined && startVal > 1 ? ` start="${startVal}"` : '';
  return `<${tag} class="${cls}"${startAttr}>${nodes.map((node) => renderListItem(node, ctx)).join('')}</${tag}>`;
}

function renderListForest(paragraphs: readonly ParagraphBlock[], ctx: RenderContext): string {
  if (paragraphs.length === 0) {
    return '';
  }
  const forest = buildListForest(paragraphs);
  return renderListContainer(forest, ctx);
}

function renderListItem(node: ListTreeNode, ctx: RenderContext): string {
  const liBody = renderParagraphInlines(node.paragraph, ctx);
  const pCss = paragraphStyleCss(node.paragraph.style);
  const markerText = node.paragraph.list?.markerText;
  const children = renderListContainer(node.children, ctx);
  const className = paragraphClassAttr(node.paragraph);

  if (markerText !== undefined && markerText.length > 0) {
    const bodyHtml = pCss
      ? `<p class="${className}"${dirAttr(node.paragraph.style.direction)}${styleAttr(cssDeclToRecord(pCss))}>${liBody || '<br />'}</p>`
      : `<span class="odv-list-body">${liBody || '<br />'}</span>`;
    const markerStyle = node.paragraph.list?.markerStyle;
    const markerCss =
      markerStyle !== undefined && Object.keys(markerStyle).length > 0
        ? runStyleCss(markerStyle, ctx.fonts, ctx)
        : '';
    const markerHtml = `<span class="odv-list-marker" aria-hidden="true"${cssDeclAttr(markerCss)}>${escapeHtml(markerText)}</span>`;
    return `<li class="odv-list-item-custom"><div class="odv-list-row">${markerHtml}<div class="odv-list-content">${bodyHtml}</div></div>${children}</li>`;
  }

  const markerStyle = node.paragraph.list?.markerStyle;
  if (markerStyle !== undefined && Object.keys(markerStyle).length > 0) {
    const markerCss = runStyleCss(markerStyle, ctx.fonts, ctx);
    const markerHtml = `<span class="odv-list-marker" aria-hidden="true"${cssDeclAttr(markerCss)}></span>`;
    const bodyHtml = pCss
      ? `<p class="${className}"${dirAttr(node.paragraph.style.direction)}${styleAttr(cssDeclToRecord(pCss))}>${liBody || '<br />'}</p>`
      : `<span class="odv-list-body">${liBody || '<br />'}</span>`;
    return `<li class="odv-list-item-custom"><div class="odv-list-row">${markerHtml}<div class="odv-list-content">${bodyHtml}</div></div>${children}</li>`;
  }

  const pWrap = pCss
    ? `<p class="${className}"${dirAttr(node.paragraph.style.direction)}${styleAttr(cssDeclToRecord(pCss))}>${liBody || '<br />'}</p>`
    : liBody || '<br />';
  return `<li>${pWrap}${children}</li>`;
}

export function selectHeaderFooterBlocks(
  set: HeaderFooterSet | undefined,
  pageSetup: PageSetup,
  pageIndexInSection: number,
  pageNumber: number,
): readonly BlockNode[] | undefined {
  if (set === undefined) {
    return undefined;
  }
  if (pageSetup.differentFirstPage && pageIndexInSection === 0) {
    return set.firstBlocks;
  }
  if (pageSetup.evenAndOddHeaders && pageNumber % 2 === 0) {
    return set.evenBlocks ?? set.defaultBlocks;
  }
  return set.defaultBlocks;
}

function renderHeaderFooter(
  blocks: readonly BlockNode[] | undefined,
  ctx: RenderContext,
  className: 'odv-header' | 'odv-footer',
): string {
  if (blocks === undefined || blocks.length === 0) {
    return '';
  }
  const tag = className === 'odv-header' ? 'header' : 'footer';
  const prev = ctx.inHeaderFooter;
  ctx.inHeaderFooter = true;
  const inner = renderBlocks(blocks, ctx);
  ctx.inHeaderFooter = prev;
  return `<${tag} class="${className}">${inner}</${tag}>`;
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
  if (pageSetup.backgroundColor !== undefined) {
    const skipWhiteInDark =
      isDarkTheme(ctx.theme) && isPureWhitePageBackground(pageSetup.backgroundColor);
    if (!skipWhiteInDark) {
      parts.push(`background-color: ${pageSetup.backgroundColor}`);
    }
  }
  const tabStopPt = pageSetup.defaultTabStopPt;
  if (tabStopPt !== undefined && Number.isFinite(tabStopPt) && tabStopPt > 0) {
    parts.push(`--odv-tab-size: ${tabStopPt}pt`);
  }
  const pageBorderCss = bordersToCss(pageSetup.pageBorders);
  if (pageBorderCss) {
    parts.push(pageBorderCss);
  }
  if (pageSetup.verticalAlign === 'center') {
    parts.push('display: flex', 'flex-direction: column', 'justify-content: center');
  } else if (pageSetup.verticalAlign === 'bottom') {
    parts.push('display: flex', 'flex-direction: column', 'justify-content: flex-end');
  } else if (pageSetup.verticalAlign === 'both') {
    parts.push('display: flex', 'flex-direction: column', 'justify-content: space-between');
  }
  return parts.join('; ');
}

function sectionColumnsStyle(pageSetup: PageSetup): string {
  const parts: string[] = [];
  if (pageSetup.columns > 1) {
    parts.push(
      `column-count: ${pageSetup.columns}`,
      `column-gap: ${pt(pageSetup.columnGapPt ?? 24)}`,
    );
    if (pageSetup.columnRule) {
      parts.push('column-rule: 1pt solid var(--odv-border-color)');
    }
  }
  if (pageSetup.autoHyphenation === true) {
    parts.push('hyphens: auto');
  }
  return parts.join('; ');
}

function marginsPtMatch(a: BoxSpacingPt, b: BoxSpacingPt, epsilonPt = 0.5): boolean {
  return (
    Math.abs(a.top - b.top) <= epsilonPt &&
    Math.abs(a.right - b.right) <= epsilonPt &&
    Math.abs(a.bottom - b.bottom) <= epsilonPt &&
    Math.abs(a.left - b.left) <= epsilonPt
  );
}

function pageSetupsMatchForContinuous(prev: PageSetup, next: PageSetup): boolean {
  const epsilonPt = 0.5;
  return (
    Math.abs(prev.widthPt - next.widthPt) <= epsilonPt &&
    Math.abs(prev.heightPt - next.heightPt) <= epsilonPt &&
    prev.orientation === next.orientation &&
    marginsPtMatch(prev.marginsPt, next.marginsPt)
  );
}

function groupContinuousSections(sections: readonly DocumentSection[]): DocumentSection[][] {
  const groups: DocumentSection[][] = [];
  let index = 0;
  while (index < sections.length) {
    const group: DocumentSection[] = [sections[index]!];
    let next = index + 1;
    while (
      next < sections.length &&
      sections[next]!.pageSetup.continuous === true &&
      pageSetupsMatchForContinuous(sections[next - 1]!.pageSetup, sections[next]!.pageSetup)
    ) {
      group.push(sections[next]!);
      next += 1;
    }
    groups.push(group);
    index = next;
  }
  return groups;
}

function renderGroupedFlowSections(
  sections: readonly DocumentSection[],
  mode: RenderMode,
  outerCtx: RenderContext,
): string {
  if (sections.length === 1) {
    return renderFlowSection(sections[0]!, mode, outerCtx);
  }
  const primary = sections[0]!;
  const ctx = withSectionPageNumberFormat(outerCtx, primary.pageSetup);
  const pageBoxStyle = sectionPageBoxStyle(mode, primary.pageSetup, ctx);
  const firstPageNumber = primary.pageSetup.pageNumberStart ?? 1;
  const header =
    mode === 'page-sheet'
      ? renderHeaderFooter(
          selectHeaderFooterBlocks(primary.header, primary.pageSetup, 0, firstPageNumber),
          ctx,
          'odv-header',
        )
      : '';
  const footer =
    mode === 'page-sheet'
      ? renderHeaderFooter(
          selectHeaderFooterBlocks(primary.footer, primary.pageSetup, 0, firstPageNumber),
          ctx,
          'odv-footer',
        )
      : '';
  const bodies = sections
    .map((section) => {
      syncLineNumberingState(ctx, section.pageSetup, 'section');
      const columnsStyle = sectionColumnsStyle(section.pageSetup);
      const body = withBodyLineNumbers(ctx, () => renderBlocks(section.blocks, ctx));
      return `<div class="odv-section-body"${styleAttr(cssDeclToRecord(columnsStyle))}>${body}</div>`;
    })
    .join('');
  if (mode === 'page-sheet' || mode === 'paginated') {
    return `<section class="odv-section" data-section-id="${escapeAttr(primary.id)}"><div class="odv-page"${styleAttr(
      cssDeclToRecord(pageBoxStyle),
    )}>${header}${bodies}${footer}</div></section>`;
  }
  return `<section class="odv-section" data-section-id="${escapeAttr(primary.id)}">${header}${bodies}${footer}</section>`;
}

/** Scopes a context to one section so its §17.6.12 page-number format applies to PAGE / NUMPAGES fields. */
function withSectionPageNumberFormat(outerCtx: RenderContext, pageSetup: PageSetup): RenderContext {
  return { ...outerCtx, pageNumberFormat: pageSetup.pageNumberFormat };
}

function renderFlowSection(
  section: FlowDocumentIR['sections'][number],
  mode: RenderMode,
  outerCtx: RenderContext,
): string {
  const ctx = withSectionPageNumberFormat(outerCtx, section.pageSetup);
  const pageBoxStyle = sectionPageBoxStyle(mode, section.pageSetup, ctx);
  const columnsStyle = sectionColumnsStyle(section.pageSetup);
  const firstPageNumber = section.pageSetup.pageNumberStart ?? 1;
  const header =
    mode === 'page-sheet'
      ? renderHeaderFooter(
          selectHeaderFooterBlocks(section.header, section.pageSetup, 0, firstPageNumber),
          ctx,
          'odv-header',
        )
      : '';
  const footer =
    mode === 'page-sheet'
      ? renderHeaderFooter(
          selectHeaderFooterBlocks(section.footer, section.pageSetup, 0, firstPageNumber),
          ctx,
          'odv-footer',
        )
      : '';

  syncLineNumberingState(ctx, section.pageSetup, 'section');
  const body = withBodyLineNumbers(ctx, () => renderBlocks(section.blocks, ctx));
  const bodyWrapper = `<div class="odv-section-body"${styleAttr(cssDeclToRecord(columnsStyle))}>${body}</div>`;

  if (mode === 'page-sheet' || mode === 'paginated') {
    return `<section class="odv-section" data-section-id="${escapeAttr(section.id)}"><div class="odv-page"${styleAttr(
      cssDeclToRecord(pageBoxStyle),
    )}>${header}${bodyWrapper}${footer}</div></section>`;
  }

  return `<section class="odv-section" data-section-id="${escapeAttr(section.id)}">${header}${bodyWrapper}${footer}</section>`;
}

function renderComments(doc: FlowDocumentIR, ctx: RenderContext): string {
  if (!ctx.showMarkup || doc.comments === undefined) {
    return '';
  }
  const entries = Object.values(doc.comments);
  if (entries.length === 0) {
    return '';
  }
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const childrenByParent = new Map<string, FlowDocumentIR['comments'] extends Readonly<Record<string, infer T>> | undefined ? T[] : never>();
  const roots: typeof entries = [];
  for (const entry of entries) {
    if (entry.parentId !== undefined && entry.parentId !== entry.id && byId.has(entry.parentId)) {
      const list = childrenByParent.get(entry.parentId) ?? [];
      list.push(entry);
      childrenByParent.set(entry.parentId, list);
    } else {
      roots.push(entry);
    }
  }
  const visited = new Set<string>();
  const renderEntry = (entry: (typeof entries)[number], isReply: boolean): string => {
    if (visited.has(entry.id)) {
      return '';
    }
    visited.add(entry.id);
    const authorPart =
      entry.author !== undefined && entry.author.length > 0
        ? `<strong>${escapeHtml(entry.author)}</strong>`
        : '';
    const datePart =
      entry.date !== undefined && entry.date.length > 0
        ? ` <time datetime="${escapeAttr(entry.date)}">${escapeHtml(entry.date)}</time>`
        : '';
    const resolvedPart = entry.resolved === true ? ' <span class="odv-comment-resolved">Resolved</span>' : '';
    const lead = authorPart.length > 0 || datePart.length > 0 ? `${authorPart}${datePart}${resolvedPart}: ` : resolvedPart.length > 0 ? `${resolvedPart} ` : '';
    const back = isReply
      ? ''
      : `<a class="odv-comment-back" href="#odv-comment-ref-${escapeAttr(entry.id)}" aria-label="Back to commented text">↩</a> `;
    const replies = childrenByParent.get(entry.id) ?? [];
    const repliesHtml =
      replies.length > 0
        ? `<ol class="odv-comment-replies">${replies.map((reply) => renderEntry(reply, true)).join('')}</ol>`
        : '';
    const resolvedAttr = entry.resolved === true ? ' data-resolved="true"' : '';
    return `<li id="odv-comment-${escapeAttr(entry.id)}"${resolvedAttr}>${back}${lead}<span>${escapeHtml(entry.text)}</span>${repliesHtml}</li>`;
  };
  const items = [
    ...roots.map((entry) => renderEntry(entry, false)),
    ...entries.filter((entry) => !visited.has(entry.id)).map((entry) => renderEntry(entry, false)),
  ].join('');
  return `<section class="odv-comments" aria-label="Comments"><h2>Comments</h2><ol>${items}</ol></section>`;
}

function renderFootnoteListItems(
  entries: FlowDocumentIR['footnotes'][string][],
  ctx: RenderContext,
): string {
  return entries
    .map((entry) => {
      const content = renderBlocks(entry.blocks, ctx);
      return `<li id="odv-fn-${escapeAttr(entry.id)}"><a href="#odv-fnref-${escapeAttr(entry.id)}" aria-label="Back to reference">↩</a> ${content}</li>`;
    })
    .join('');
}

function renderFootnotes(doc: FlowDocumentIR, ctx: RenderContext): string {
  const entries = Object.values(doc.footnotes);
  if (entries.length === 0) {
    return '';
  }
  const footnotes = entries.filter((entry) => entry.kind === 'footnote');
  const endnotes = entries.filter((entry) => entry.kind === 'endnote');
  const parts: string[] = [];
  if (footnotes.length > 0) {
    parts.push(
      `<aside class="odv-footnotes" aria-label="Footnotes"><h2 class="odv-notes-heading">Footnotes</h2><ol>${renderFootnoteListItems(footnotes, ctx)}</ol></aside>`,
    );
  }
  if (endnotes.length > 0) {
    parts.push(
      `<aside class="odv-endnotes" aria-label="Endnotes"><h2 class="odv-notes-heading">Endnotes</h2><ol>${renderFootnoteListItems(endnotes, ctx)}</ol></aside>`,
    );
  }
  return parts.join('');
}

function renderPageFootnotes(
  footnoteIds: readonly string[],
  footnotes: FlowDocumentIR['footnotes'],
  ctx: RenderContext,
): string {
  if (footnoteIds.length === 0) {
    return '';
  }
  const items = footnoteIds
    .map((id) => {
      const entry = footnotes[id];
      if (entry === undefined) {
        return '';
      }
      const content = renderBlocks(entry.blocks, ctx);
      return `<li id="odv-fn-${escapeAttr(entry.id)}"><a href="#odv-fnref-${escapeAttr(entry.id)}" aria-label="Back to reference">↩</a> ${content}</li>`;
    })
    .filter((item) => item.length > 0)
    .join('');
  if (items.length === 0) {
    return '';
  }
  return `<aside class="odv-footnotes odv-page-footnotes"><h3 class="odv-visually-hidden">Footnotes</h3><ol>${items}</ol></aside>`;
}

function renderPaginated(doc: PaginatedDocumentIR, ctx: RenderContext): string {
  const footnotes = doc.source.footnotes;
  const sectionMap = new Map<string, DocumentSection>();
  for (const section of doc.source.sections) {
    sectionMap.set(section.id, section);
  }
  const sectionPageCounts = new Map<string, number>();

  const pages = doc.pages
    .map((page) => {
      const pageIndexInSection = sectionPageCounts.get(page.sectionId) ?? 0;
      sectionPageCounts.set(page.sectionId, pageIndexInSection + 1);

      const sourceSection = sectionMap.get(page.sectionId);
      if (pageIndexInSection === 0) {
        syncLineNumberingState(ctx, sourceSection?.pageSetup ?? page.pageSetup, 'section');
      }
      syncLineNumberingState(ctx, page.pageSetup, 'page');

      const savedPageNumber = ctx.pageNumber;
      const savedTotalPages = ctx.totalPages;
      const savedPageNumberFormat = ctx.pageNumberFormat;
      ctx.pageNumber = page.pageNumber;
      ctx.totalPages = page.totalPages;
      ctx.pageNumberFormat =
        sourceSection?.pageSetup.pageNumberFormat ?? page.pageSetup.pageNumberFormat;

      const pageCtx: RenderContext = ctx;
      const header = renderHeaderFooter(
        selectHeaderFooterBlocks(
          sourceSection?.header,
          page.pageSetup,
          pageIndexInSection,
          page.pageNumber,
        ),
        pageCtx,
        'odv-header',
      );
      const footer = renderHeaderFooter(
        selectHeaderFooterBlocks(
          sourceSection?.footer,
          page.pageSetup,
          pageIndexInSection,
          page.pageNumber,
        ),
        pageCtx,
        'odv-footer',
      );

      const pageBoxStyle = sectionPageBoxStyle('paginated', page.pageSetup, ctx);
      const bodyWrapper = withBodyLineNumbers(ctx, () =>
        page.slices !== undefined && page.slices.length > 0
          ? page.slices
              .map((slice) => {
                const sliceColumns = sectionColumnsStyle(slice.pageSetup);
                const sliceBody = renderBlocks(slice.blocks, pageCtx);
                return `<div class="odv-section-body"${styleAttr(cssDeclToRecord(sliceColumns))}>${sliceBody}</div>`;
              })
              .join('')
          : (() => {
              const columnsStyle = sectionColumnsStyle(page.pageSetup);
              const bodyContent = renderBlocks(page.blocks, pageCtx);
              return `<div class="odv-section-body"${styleAttr(cssDeclToRecord(columnsStyle))}>${bodyContent}</div>`;
            })(),
      );
      const footnotesHtml = renderPageFootnotes(page.footnoteIds, footnotes, pageCtx);
      const pageHtml = `<div class="odv-page" data-page-number="${page.pageNumber}" data-total-pages="${page.totalPages}" aria-label="Page ${page.pageNumber} of ${page.totalPages}"${styleAttr(
        cssDeclToRecord(pageBoxStyle),
      )}>${header}${bodyWrapper}${footnotesHtml}${footer}</div>`;
      if (savedPageNumber === undefined) {
        delete ctx.pageNumber;
      } else {
        ctx.pageNumber = savedPageNumber;
      }
      if (savedTotalPages === undefined) {
        delete ctx.totalPages;
      } else {
        ctx.totalPages = savedTotalPages;
      }
      if (savedPageNumberFormat === undefined) {
        delete ctx.pageNumberFormat;
      } else {
        ctx.pageNumberFormat = savedPageNumberFormat;
      }
      return pageHtml;
    })
    .join('');
  return `<div class="odv-mode-paginated"${langAttr(doc.source.metadata.language)}>${pages}</div>`;
}

function renderFlowDocument(
  doc: FlowDocumentIR,
  options: RenderOptions,
  ctx: RenderContext,
): string {
  const mode = options.mode ?? 'reflow';

  if (mode === 'paginated' && options.paginated !== undefined) {
    const paginatedHtml = renderPaginated(options.paginated, ctx);
    const comments = renderComments(doc, ctx);
    return comments ? `${paginatedHtml}${comments}` : paginatedHtml;
  }

  const modeClass =
    mode === 'page-sheet'
      ? 'odv-mode-page-sheet'
      : mode === 'paginated'
        ? 'odv-mode-paginated'
        : 'odv-mode-reflow';

  const sections =
    mode === 'page-sheet'
      ? groupContinuousSections(doc.sections)
          .map((group) => renderGroupedFlowSections(group, mode, ctx))
          .join('')
      : doc.sections.map((s) => renderFlowSection(s, mode, ctx)).join('');
  const footnotes = renderFootnotes(doc, ctx);
  const comments = renderComments(doc, ctx);
  return `<div class="${modeClass}"${langAttr(doc.metadata.language)}>${sections}${footnotes}${comments}</div>`;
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

function createContext(
  doc: OfficeDocumentIR,
  options: RenderOptions,
  theme: OdvTheme,
): RenderContext {
  return {
    assetUrls: options.assetUrls ?? new Map(),
    fonts: options.fonts ?? doc.fonts,
    theme,
    showMarkup: options.showMarkup ?? false,
    outline: [],
    headingSlugCounts: new Map(),
    seenCommentRefs: new Set(),
    paragraphTabIndex: 0,
    containerHasLightBg: false,
    inlineContainerHasLightBg: false,
    lineNumberCounter: 0,
    lineNumbersEnabled: false,
    bodyLineNumbersActive: false,
    inHeaderFooter: false,
    tableCellDepth: 0,
  };
}

function hasEmbeddedFontAssetUrls(doc: OfficeDocumentIR, assetUrls: ReadonlyMap<string, string>): boolean {
  for (const font of doc.fonts) {
    const embedded = font.embedded;
    if (embedded === undefined) {
      continue;
    }
    const ids = [
      embedded.regularAssetId,
      embedded.boldAssetId,
      embedded.italicAssetId,
      embedded.boldItalicAssetId,
    ];
    for (const id of ids) {
      if (id !== undefined && assetUrls.has(id)) {
        return true;
      }
    }
  }
  return false;
}

function shouldEmbedFontFaceCss(doc: OfficeDocumentIR, options: RenderOptions): boolean {
  if (options.embedFontFaceCss === false) {
    return false;
  }
  if (options.embedFontFaceCss === true) {
    return true;
  }
  const assetUrls = options.assetUrls;
  return assetUrls !== undefined && hasEmbeddedFontAssetUrls(doc, assetUrls);
}

export function renderDocumentToHtml(
  doc: OfficeDocumentIR,
  options: RenderOptions = {},
): RenderHtmlResult {
  const theme = options.theme ?? (options.highContrast ? 'high-contrast' : 'light');
  const css = getBaseStylesheet(theme);
  const ctx = createContext(doc, options, theme);

  let html =
    doc.kind === 'flow'
      ? renderFlowDocument(doc, options, ctx)
      : renderPresentation(doc, ctx);

  if (shouldEmbedFontFaceCss(doc, options)) {
    const assetUrls = options.assetUrls ?? new Map<string, string>();
    const fontFaceCss = buildEmbeddedFontFaceCss(doc, assetUrls);
    if (fontFaceCss.length > 0) {
      html = `<style data-odv-fonts="true">${fontFaceCss}</style>${html}`;
    }
  }

  return {
    html,
    css,
    outline: [...ctx.outline],
  };
}