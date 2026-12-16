import type { InlineNode, ParagraphBlock, TabStop } from '@office-document-viewer/core';
import { formatNumber, mathMlToSpeech } from '@office-document-viewer/core';

import { renderChartToSvg } from '../chart.js';
import type { RenderContext } from './context.js';
import {
  cssDeclAttr,
  dirAttr,
  escapeAttr,
  escapeHtml,
  isLightHexColor,
  langAttr,
  pt,
  roundPt,
  styleAttr,
} from './escape.js';
import { runStyleCss } from './styles.js';

const BROWSER_DECODABLE_IMAGE_MIMES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'image/bmp',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

interface WrapPoint {
  readonly x: number;
  readonly y: number;
}

/**
 * Extra ODF frame offsets (`svg:x` / `svg:y`) are stored on `layout` without an `ImageLayout`
 * field in types.ts. Read them structurally so square-wrap CSS can honour ODF 1.3 §20.298 / §20.327.
 */
type FloatLayoutExt = {
  readonly wrap?: string;
  readonly align?: string;
  readonly wrapDistancePt?: number;
  readonly offsetXPt?: number;
  readonly offsetYPt?: number;
  readonly behindText?: boolean;
};

function floatLayoutExt(node: { layout?: unknown }): FloatLayoutExt | undefined {
  const layout = node.layout;
  if (layout === undefined || layout === null || typeof layout !== 'object') return undefined;
  return layout as FloatLayoutExt;
}

/** CSS margins for square/tight floats: spec wrap distance + from-left/from-top offsets. */
function floatBoxStyle(node: { layout?: unknown; widthPt?: number }): Record<string, string | undefined> {
  const layout = floatLayoutExt(node);
  if (layout === undefined) return {};
  const wrap = layout.wrap;
  if (wrap !== 'square' && wrap !== 'tight' && wrap !== 'through') return {};
  const dist = layout.wrapDistancePt;
  const specified = typeof dist === 'number';
  const ox = typeof layout.offsetXPt === 'number' ? layout.offsetXPt : undefined;
  const oy = typeof layout.offsetYPt === 'number' ? layout.offsetYPt : undefined;
  if (!specified && ox === undefined && oy === undefined && layout.align !== 'center') return {};

  const style: Record<string, string | undefined> = {};
  if (layout.behindText === true) {
    style.position = 'relative';
    style['z-index'] = '0';
  }
  const wrapGap = specified ? dist : 0;
  if (layout.align === 'center') {
    style['margin-left'] = pt(wrapGap);
    style['margin-right'] = pt(wrapGap);
    style['margin-top'] = pt(oy ?? 0);
    style['margin-bottom'] = pt(0);
    return style;
  }
  const isRight = layout.align === 'right';
  if (isRight) {
    style['margin-right'] = pt(ox ?? 0);
    style['margin-left'] = pt(wrapGap);
  } else {
    style['margin-left'] = pt(ox ?? 0);
    style['margin-right'] = pt(wrapGap);
  }
  style['margin-top'] = pt(oy ?? 0);
  style['margin-bottom'] = pt(0);
  return style;
}

/**
 * Tight/through float wrapping: when the IR carries a normalized (0..1 or 0..100) wrap polygon,
 * emit `shape-outside: polygon(...)` so text hugs the figure outline.
 */
function floatWrapShape(node: object): { shapeOutside: string; shapeMargin?: string } | undefined {
  const layout = (node as { layout?: { wrap?: string; wrapPolygon?: unknown; wrapDistancePt?: unknown } }).layout;
  if (layout === undefined || (layout.wrap !== 'tight' && layout.wrap !== 'through')) {
    return undefined;
  }
  const raw = layout.wrapPolygon;
  if (!Array.isArray(raw) || raw.length < 3) {
    return undefined;
  }
  const points: WrapPoint[] = [];
  for (const p of raw as unknown[]) {
    const pt0 = p as Partial<WrapPoint> | null;
    if (pt0 === null || typeof pt0 !== 'object' || !Number.isFinite(pt0.x) || !Number.isFinite(pt0.y)) {
      return undefined;
    }
    points.push({ x: pt0.x as number, y: pt0.y as number });
  }
  const scale = points.every((p) => p.x <= 1 && p.y <= 1) ? 100 : 1;
  const poly = points.map((p) => `${roundPt(p.x * scale)}% ${roundPt(p.y * scale)}%`).join(', ');
  const dist = layout.wrapDistancePt;
  return {
    shapeOutside: `polygon(${poly})`,
    ...(typeof dist === 'number' && dist > 0 ? { shapeMargin: pt(dist) } : {}),
  };
}


// ---------------------------------------------------------------------------
// Out-of-flow anchored shapes / watermarks (`ImageNode.anchor`)
// ---------------------------------------------------------------------------

/**
 * Anchored layers of the page being rendered. A watermark or full-page backdrop is positioned against the page box
 * (ECMA-376 §20.4.2.1 `wp:positionH/@relativeFrom="page"`), so its markup is collected here and emitted by the page
 * assembly as a direct child of `.odv-page` (a header/footer band is itself positioned and would be the wrong
 * containing block). Outside of page collection (reflow mode) anchored shapes are not painted.
 */
let anchoredLayerSink: string[] | undefined;

/**
 * Starts collecting anchored layers; call the returned function once the page's header, body and footer are rendered
 * to stop collecting and get the layer markup (append it to the `.odv-page` element).
 */
export function startAnchoredLayerCollection(): () => string {
  const previous = anchoredLayerSink;
  const sink: string[] = [];
  anchoredLayerSink = sink;
  return () => {
    anchoredLayerSink = previous;
    return sink.join('');
  };
}

const ANCHOR_MARGIN_VAR = { h: ['--odv-pgmar-left', '--odv-pgmar-right'], v: ['--odv-pgmar-top', '--odv-pgmar-bottom'] } as const;
/** Physical page size (`w:pgSz`) custom properties: the page box, unlike `100%`, does not grow when content overflows. */
const ANCHOR_PAGE_SIZE_VAR = { h: '--odv-pgw', v: '--odv-pgh' } as const;

/** CSS `left` / `top` for one {@link AnchoredPlacement} axis (all lengths relative to the `.odv-page` padding box). */
function anchorAxisCss(
  axis: { readonly relativeFrom: 'page' | 'margin'; readonly align?: 'start' | 'center' | 'end'; readonly offsetPt?: number; readonly offsetFraction?: number },
  sizePt: number,
  dim: 'h' | 'v',
): string {
  const [startVar, endVar] = ANCHOR_MARGIN_VAR[dim];
  const start = axis.relativeFrom === 'margin' ? `var(${startVar}, 72pt)` : '0pt';
  const pageExtent = `var(${ANCHOR_PAGE_SIZE_VAR[dim]}, 100%)`;
  const extent = axis.relativeFrom === 'margin' ? `(${pageExtent} - var(${startVar}, 72pt) - var(${endVar}, 72pt))` : pageExtent;
  const size = pt(sizePt);
  if (axis.align === 'center') return `calc(${start} + (${extent} - ${size}) / 2)`;
  if (axis.align === 'end') return `calc(${start} + ${extent} - ${size})`;
  if (axis.offsetFraction !== undefined) return `calc(${start} + ${extent} * ${roundPt(axis.offsetFraction)})`;
  return `calc(${start} + ${pt(axis.offsetPt ?? 0)})`;
}

function renderAnchoredImage(
  node: Extract<InlineNode, { kind: 'image' }>,
  src: string | undefined,
  ctx: RenderContext,
): string {
  const anchor = node.anchor;
  if (anchor === undefined || src === undefined || anchoredLayerSink === undefined) return '';
  const behind = anchor.behindText;
  // Header/footer layers sit beneath body layers (Word paints header/footer objects under the main-document layer).
  const zIndex = behind ? (ctx.inHeaderFooter ? '-2' : '-1') : ctx.inHeaderFooter ? '0' : '1';
  anchoredLayerSink.push(
    `<img class="odv-anchored" src="${escapeAttr(src)}" alt="" aria-hidden="true"${styleAttr({
      position: 'absolute',
      left: anchorAxisCss(anchor.horizontal, anchor.widthPt, 'h'),
      top: anchorAxisCss(anchor.vertical, anchor.heightPt, 'v'),
      width: pt(anchor.widthPt),
      height: pt(anchor.heightPt),
      'z-index': zIndex,
      transform:
        node.rotationDeg !== undefined && node.rotationDeg !== 0 ? `rotate(${roundPt(node.rotationDeg)}deg)` : undefined,
    })} />`,
  );
  return '';
}

function isBrowserDecodableMime(mime: string | undefined): boolean {
  if (mime === undefined) return true;
  return BROWSER_DECODABLE_IMAGE_MIMES.has(mime.trim().toLowerCase());
}

function unsupportedImageLabel(mime: string | undefined, alt: string): string {
  const cleanAlt = alt.trim();
  if (cleanAlt !== '') return cleanAlt;
  const lower = (mime ?? '').toLowerCase();
  if (lower.includes('wmf')) return '[WMF figure]';
  if (lower.includes('emf')) return '[EMF figure]';
  if (lower.includes('tiff')) return '[TIFF figure]';
  if (lower.includes('svm')) return '[SVM figure]';
  return '[image]';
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

function collectTabsInNodes(
  nodes: readonly InlineNode[],
  out: Array<Extract<InlineNode, { kind: 'tab' }>> = [],
): Array<Extract<InlineNode, { kind: 'tab' }>> {
  for (const child of nodes) {
    if (child.kind === 'tab') {
      out.push(child);
    } else if (child.kind === 'hyperlink') {
      collectTabsInNodes(child.children, out);
    }
  }
  return out;
}

/** Hanging-indent paragraphs whose first tab lands on the implicit w:left stop (§17.3.1.38), with or without dot leaders. */
function paragraphUsesHangingTabSlot(paragraph: ParagraphBlock): boolean {
  const firstPt = paragraph.style.firstLineIndentPt;
  const hangingPt = firstPt !== undefined && firstPt < 0 ? -firstPt : 0;
  if (hangingPt <= 0) {
    return false;
  }
  const tabs = collectTabsInNodes(paragraph.children);
  if (tabs.length === 0) {
    return false;
  }
  const indentLeftPt = paragraph.style.indentLeftPt ?? 0;
  return firstTabIsHangingStop(tabs[0]!, paragraph.style.tabStops?.[0], indentLeftPt, hangingPt);
}

function paragraphHasTabLeader(paragraph: ParagraphBlock): boolean {
  const tabs = collectTabsInNodes(paragraph.children);
  if (tabs.length === 0) {
    return false;
  }
  for (const tab of tabs) {
    if (tabNodeNeedsFlexLayout(tab)) {
      return true;
    }
  }
  const stops = paragraph.style.tabStops;
  if (stops === undefined || stops.length === 0) {
    return false;
  }
  for (let i = 0; i < tabs.length; i += 1) {
    const stop = stops[i];
    if (isTabLeaderKind(stop?.leader)) {
      return true;
    }
    if (stop?.alignment === 'right' || stop?.alignment === 'center') {
      return true;
    }
  }
  return false;
}

function hyperlinkHasTabLeader(
  children: readonly InlineNode[],
  ctx: RenderContext,
): boolean {
  const tabs = collectTabsInNodes(children);
  if (tabs.length === 0) {
    return false;
  }
  const stops = ctx.paragraphTabStops;
  let idx = ctx.paragraphTabIndex;
  for (const tab of tabs) {
    if (tabNodeNeedsFlexLayout(tab)) {
      return true;
    }
    const stop = stops?.[idx];
    if (isTabLeaderKind(stop?.leader) || stop?.alignment === 'right' || stop?.alignment === 'center') {
      return true;
    }
    idx += 1;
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

function resolveTabLeaderKind(
  tab: Extract<InlineNode, { kind: 'tab' }>,
  stop: TabStop | undefined,
): TabLeaderKind | undefined {
  const nodeLeader = tab.leader;
  if (nodeLeader === 'dot' || nodeLeader === 'hyphen' || nodeLeader === 'underscore') {
    return nodeLeader;
  }
  if (nodeLeader === 'none') {
    return undefined;
  }
  return isTabLeaderKind(stop?.leader) ? stop.leader : undefined;
}

function firstTabIsHangingStop(
  tab: Extract<InlineNode, { kind: 'tab' }>,
  stop: TabStop | undefined,
  indentLeftPt: number,
  hangingPt: number,
): boolean {
  const effectiveAlign = tab.alignment ?? stop?.alignment;
  const leader = resolveTabLeaderKind(tab, stop);
  if (
    effectiveAlign === 'left' &&
    stop !== undefined &&
    Math.abs(stop.positionPt - indentLeftPt) <= 2
  ) {
    return true;
  }
  if (
    indentLeftPt >= hangingPt &&
    !isTabLeaderKind(leader) &&
    effectiveAlign !== 'right' &&
    effectiveAlign !== 'center'
  ) {
    return true;
  }
  return false;
}

function findLeaderTabIndex(
  tabs: readonly Extract<InlineNode, { kind: 'tab' }>[],
  stops: readonly TabStop[] | undefined,
): number {
  for (let i = 0; i < tabs.length; i += 1) {
    const tab = tabs[i]!;
    const stop = stops?.[i];
    if (tabNodeNeedsFlexLayout(tab)) {
      return i;
    }
    if (
      isTabLeaderKind(stop?.leader) ||
      stop?.alignment === 'right' ||
      stop?.alignment === 'center'
    ) {
      return i;
    }
  }
  return Math.max(0, tabs.length - 1);
}

function resolveTabLeaderHangingLayout(paragraph: ParagraphBlock): {
  readonly paragraphStyle: ParagraphBlock['style'];
  readonly hangingTabLeaderPt?: number;
} {
  const hasTabLeader = paragraphHasTabLeader(paragraph);
  const hasHangingSlot = paragraphUsesHangingTabSlot(paragraph);
  if (!hasTabLeader && !hasHangingSlot) {
    return { paragraphStyle: paragraph.style };
  }
  const firstPt = paragraph.style.firstLineIndentPt;
  const hangingPt = firstPt !== undefined && firstPt < 0 ? -firstPt : 0;
  const tabs = collectTabsInNodes(paragraph.children);
  const stops = paragraph.style.tabStops;
  if (hangingPt <= 0 || tabs.length < 1) {
    return { paragraphStyle: paragraph.style };
  }
  const indentLeftPt = paragraph.style.indentLeftPt ?? 0;
  if (!firstTabIsHangingStop(tabs[0]!, stops?.[0], indentLeftPt, hangingPt)) {
    return { paragraphStyle: paragraph.style };
  }
  const leaderIdx = findLeaderTabIndex(tabs, stops);
  if (hasTabLeader && leaderIdx <= 0) {
    return { paragraphStyle: paragraph.style };
  }

  const rowStartPt = Math.max(0, indentLeftPt - hangingPt);
  const {
    indentLeftPt: _dropLeft,
    firstLineIndentPt: _dropFirst,
    ...restStyle
  } = paragraph.style;
  const paragraphStyle: ParagraphBlock['style'] = {
    ...restStyle,
    ...(rowStartPt > 0 || paragraph.style.indentLeftPt !== undefined
      ? { indentLeftPt: roundPt(rowStartPt) }
      : {}),
  };
  return { paragraphStyle, hangingTabLeaderPt: hangingPt };
}

function skipHangingTabNode(ctx: RenderContext): void {
  ctx.paragraphTabIndex += 1;
}

function assembleHangingTabLeaderBody(
  nodes: readonly InlineNode[],
  ctx: RenderContext,
  hangingPt: number,
): string {
  const tabs = collectTabsInNodes(nodes);
  const stops = ctx.paragraphTabStops;
  const leaderIdx = findLeaderTabIndex(tabs, stops);
  let prefix = '';
  let text = '';
  let leaderHtml = '';
  let tail = '';
  let tabOrdinal = 0;
  let phase: 'prefix' | 'text' | 'tail' = 'prefix';

  const appendHtml = (html: string): void => {
    if (phase === 'prefix') {
      prefix += html;
    } else if (phase === 'text') {
      text += html;
    } else {
      tail += html;
    }
  };

  const walk = (children: readonly InlineNode[]): void => {
    for (const node of children) {
      if (node.kind === 'tab') {
        const thisIdx = tabOrdinal;
        tabOrdinal += 1;
        if (thisIdx === 0) {
          skipHangingTabNode(ctx);
          phase = 'text';
          continue;
        }
        if (thisIdx === leaderIdx) {
          leaderHtml = renderInlineNode(node, ctx);
          phase = 'tail';
          continue;
        }
        skipHangingTabNode(ctx);
        continue;
      }
      if (node.kind === 'hyperlink') {
        walk(node.children);
        continue;
      }
      appendHtml(renderInlineNode(node, ctx));
    }
  };

  walk(nodes);

  const prefixWrapped = `<span class="odv-tab-hanging-prefix"${styleAttr({
    'min-width': pt(hangingPt),
  })}>${prefix.length > 0 ? prefix : ''}</span>`;
  const textWrapped = `<span class="odv-tab-leader-text">${text}</span>`;
  const tailWrapped = tail.length > 0 ? `<span class="odv-tab-leader-tail">${tail}</span>` : '';
  return `${prefixWrapped}${textWrapped}${leaderHtml}${tailWrapped}`;
}

function renderHangingTabLeaderInlines(
  nodes: readonly InlineNode[],
  ctx: RenderContext,
  hangingPt: number,
): string {
  if (
    nodes.length === 1 &&
    nodes[0]!.kind === 'hyperlink' &&
    hyperlinkHasTabLeader(nodes[0]!.children, ctx)
  ) {
    const link = nodes[0]!;
    const href = link.external
      ? link.href
      : link.href.startsWith('#')
        ? link.href
        : `#${link.href}`;
    const visibleText = extractPlainText(link.children).trim();
    const hasImageChild = link.children.some((c) => c.kind === 'image');
    const ariaFallback =
      visibleText === '' && !hasImageChild ? link.tooltip?.trim() || href : undefined;
    const linkPresentation = hyperlinkPresentation(link.children, true);
    const attrs = [
      linkPresentation.classAttr,
      `href="${escapeAttr(href)}"`,
      link.external ? 'target="_blank" rel="noopener noreferrer"' : '',
      link.tooltip !== undefined && link.tooltip.trim() !== ''
        ? `title="${escapeAttr(link.tooltip)}"`
        : '',
      ariaFallback !== undefined ? `aria-label="${escapeAttr(ariaFallback)}"` : '',
    ]
      .filter(Boolean)
      .join(' ');
    return `<a ${attrs}>${assembleHangingTabLeaderBody(link.children, ctx, hangingPt)}</a>`;
  }
  return assembleHangingTabLeaderBody(nodes, ctx, hangingPt);
}

function isExplicitLeftTabStop(stop: TabStop | undefined): boolean {
  if (stop === undefined) {
    return false;
  }
  const align = stop.alignment;
  if (align === 'right' || align === 'center' || align === 'decimal') {
    return false;
  }
  if (isTabLeaderKind(stop.leader)) {
    return false;
  }
  return Number.isFinite(stop.positionPt) && stop.positionPt > 0;
}

function paragraphUsesExplicitLeftTabPositions(paragraph: ParagraphBlock): boolean {
  if (paragraphHasTabLeader(paragraph) || paragraphUsesHangingTabSlot(paragraph)) {
    return false;
  }
  const stops = paragraph.style.tabStops;
  if (stops === undefined || stops.length === 0) {
    return false;
  }
  const tabs = collectTabsInNodes(paragraph.children);
  for (let i = 0; i < tabs.length; i += 1) {
    if (isExplicitLeftTabStop(stops[i])) {
      return true;
    }
  }
  return false;
}

function splitNodesAtLineBreaks(nodes: readonly InlineNode[]): InlineNode[][] {
  const lines: InlineNode[][] = [[]];
  for (const node of nodes) {
    if (node.kind === 'break' && node.breakType === 'line') {
      lines.push([]);
      continue;
    }
    lines[lines.length - 1]!.push(node);
  }
  return lines;
}

function renderExplicitLeftTabLineNodes(
  nodes: readonly InlineNode[],
  ctx: RenderContext,
  tabIndexRef: { value: number },
): string {
  const stops = ctx.paragraphTabStops;
  const parts: string[] = [];
  let pending: InlineNode[] = [];
  let lastAnchorPt = 0;

  const flushPendingPlain = (): void => {
    if (pending.length > 0) {
      parts.push(renderInlineNodes(pending, ctx));
      pending = [];
    }
  };

  const flushPendingAsLeftLead = (minWidthPt: number): void => {
    const html = pending.length > 0 ? renderInlineNodes(pending, ctx) : '';
    pending = [];
    parts.push(
      `<span class="odv-tab-left-lead"${styleAttr({ 'min-width': pt(roundPt(minWidthPt)) })}>${html}</span>`,
    );
  };

  const walk = (children: readonly InlineNode[]): void => {
    for (const node of children) {
      if (node.kind === 'tab') {
        const tabIdx = tabIndexRef.value;
        tabIndexRef.value += 1;
        const stop = stops?.[tabIdx];
        if (isExplicitLeftTabStop(stop)) {
          const targetPt = roundPt(stop!.positionPt);
          const minW = Math.max(0, targetPt - lastAnchorPt);
          flushPendingAsLeftLead(minW);
          lastAnchorPt = targetPt;
          const wh = node.webHidden === true ? ' odv-web-hidden' : '';
          parts.push(`<span class="odv-inline-tab odv-tab-left-anchor${wh}" aria-hidden="true"></span>`);
          continue;
        }
        flushPendingPlain();
        parts.push(renderInlineNode(node, ctx));
        continue;
      }
      if (node.kind === 'hyperlink') {
        flushPendingPlain();
        parts.push(renderInlineNode(node, ctx));
        continue;
      }
      if (node.kind === 'break' && node.breakType === 'line') {
        flushPendingPlain();
        parts.push(renderInlineNode(node, ctx));
        continue;
      }
      pending.push(node);
    }
  };

  walk(nodes);
  flushPendingPlain();
  return parts.join('');
}

function renderExplicitLeftTabInlines(
  nodes: readonly InlineNode[],
  ctx: RenderContext,
): string {
  const lines = splitNodesAtLineBreaks(nodes);
  return lines
    .map((line, lineIdx) => {
      const lineHtml = renderExplicitLeftTabLineNodes(line, ctx, { value: 0 });
      return lineIdx > 0 ? `<br />${lineHtml}` : lineHtml;
    })
    .join('');
}

function renderParagraphInlines(
  paragraph: ParagraphBlock,
  ctx: RenderContext,
  hangingTabLeaderPt?: number,
): string {
  beginParagraphInlineContext(paragraph, ctx);
  if (hangingTabLeaderPt !== undefined && hangingTabLeaderPt > 0) {
    return renderHangingTabLeaderInlines(paragraph.children, ctx, hangingTabLeaderPt);
  }
  const nodes = paragraph.children;
  // Classic Writer/Word header/footer pattern: `Left<tab/><tab/>Right` where the middle
  // center-tab slot is empty. Collapse consecutive spacer tabs and keep a short leading
  // label flush-left on one line instead of starving it into two right-aligned lines.
  const firstTabIdx = nodes.findIndex((n) => n.kind === 'tab');
  if (firstTabIdx > 0 && paragraphHasTabLeader(paragraph)) {
    let tabRunEnd = firstTabIdx;
    while (tabRunEnd < nodes.length && nodes[tabRunEnd]!.kind === 'tab') {
      tabRunEnd += 1;
    }
    const tabRunLen = tabRunEnd - firstTabIdx;
    if (tabRunLen >= 2 && tabRunEnd < nodes.length) {
      const leadNodes = nodes.slice(0, firstTabIdx);
      const leadText = extractPlainText(leadNodes).trim();
      const tailNodes = nodes.slice(tabRunEnd);
      if (leadText.length > 0 && leadText.length <= 32) {
        const leadHtml = renderInlineNodes(leadNodes, ctx);
        // Advance tab stops across the skipped empty center tabs so the final tab uses the right stop.
        for (let k = 0; k < tabRunLen - 1; k += 1) {
          ctx.paragraphTabIndex += 1;
        }
        const spacerHtml = renderInlineNode(nodes[tabRunEnd - 1]!, ctx);
        const tailHtml = renderInlineNodes(tailNodes, ctx);
        return `<span class="odv-tab-spacer-lead">${leadHtml}</span>${spacerHtml}<span class="odv-tab-leader-text">${tailHtml}</span>`;
      }
    }
  }
  if (paragraphUsesExplicitLeftTabPositions(paragraph)) {
    return renderExplicitLeftTabInlines(nodes, ctx);
  }
  return renderInlineNodes(nodes, ctx);
}

function collectHyperlinkTextRuns(
  nodes: readonly InlineNode[],
  out: Array<Extract<InlineNode, { kind: 'text' }>> = [],
): Array<Extract<InlineNode, { kind: 'text' }>> {
  for (const node of nodes) {
    if (node.kind === 'text') {
      out.push(node);
    } else if (node.kind === 'hyperlink') {
      collectHyperlinkTextRuns(node.children, out);
    }
  }
  return out;
}

function textRunUnderlineOff(style: { readonly underline?: string | boolean }): boolean {
  return style.underline === false || style.underline === 'none';
}

function hyperlinkPresentation(
  children: readonly InlineNode[],
  isTabFlexLink: boolean,
): { classAttr: string } {
  if (isTabFlexLink) {
    return { classAttr: 'class="odv-link-tab-leader"' };
  }
  const textRuns = collectHyperlinkTextRuns(children);
  const allUnderlineOff =
    textRuns.length > 0 && textRuns.every((run) => textRunUnderlineOff(run.style));
  const customInk = textRuns.some((run) => run.style.color !== undefined);
  const classes = ['odv-link'];
  if (allUnderlineOff) {
    classes.push('odv-link-no-underline');
  }
  if (customInk) {
    classes.push('odv-link-custom-ink');
  }
  return {
    classAttr: `class="${classes.join(' ')}"`,
  };
}

function renderInlineNodes(nodes: readonly InlineNode[], ctx: RenderContext): string {
  return nodes.map((node) => renderInlineNode(node, ctx)).join('');
}

function renderInlineNode(node: InlineNode, ctx: RenderContext): string {
  switch (node.kind) {
    case 'text': {
      if (node.revision?.kind === 'del' && ctx.revisionMode === 'final') {
        return '';
      }
      if (node.revision?.kind === 'ins' && ctx.revisionMode === 'original') {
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
            badges += `<sup class="odv-comment-ref-wrap"><a class="odv-comment-ref" id="odv-comment-ref-${escapeAttr(cid)}" href="#odv-comment-${escapeAttr(cid)}" aria-label="C${escapeAttr(cid)} — jump to comment">C${escapeHtml(cid)}</a></sup>`;
          }
        }
        output = `<mark class="odv-comment-anchor" data-comment-ids="${escapeAttr(node.commentIds.join(','))}">${output}${badges}</mark>`;
      }
      return output;
    }
    case 'chart':
      return renderChartToSvg(node, { resolveAssetUrl: (id) => ctx.assetUrls.get(id) });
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
      const visibleText = extractPlainText(node.children).trim();
      const hasImageChild = node.children.some((c) => c.kind === 'image');
      const ariaFallback =
        visibleText === '' && !hasImageChild
          ? node.tooltip?.trim() || href
          : undefined;
      const isTabFlexLink = hyperlinkHasTabLeader(node.children, ctx);
      const linkPresentation = hyperlinkPresentation(node.children, isTabFlexLink);
      const attrs = [
        linkPresentation.classAttr,
        `href="${escapeAttr(href)}"`,
        node.external ? 'target="_blank" rel="noopener noreferrer"' : '',
        node.tooltip !== undefined && node.tooltip.trim() !== '' ? `title="${escapeAttr(node.tooltip)}"` : '',
        ariaFallback !== undefined ? `aria-label="${escapeAttr(ariaFallback)}"` : '',
      ]
        .filter(Boolean)
        .join(' ');
      return `<a ${attrs}>${renderInlineNodes(node.children, ctx)}</a>`;
    }
    case 'image': {
      const assetMime = ctx.assets[node.assetId]?.mimeType;
      const src = isBrowserDecodableMime(assetMime) ? ctx.assetUrls.get(node.assetId) : undefined;
      if (node.anchor !== undefined) return renderAnchoredImage(node, src, ctx);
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
      const imageOpacity =
        node.opacity !== undefined && node.opacity < 1 ? { opacity: String(node.opacity) } : undefined;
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
      } else if (node.layout?.wrap === 'square' || node.layout?.wrap === 'tight') {
        if (node.layout.align === 'right') {
          layoutClasses.push('odv-image-float-right');
        } else if (node.layout.align === 'center') {
          layoutClasses.push('odv-image-float-center');
        } else {
          layoutClasses.push('odv-image-float-left');
        }
        if (node.layout.wrap === 'tight') {
          layoutClasses.push('odv-image-tight');
        }
      }
      const imgClass = layoutClasses.join(' ');
      const wrapShape = floatWrapShape(node);
      const shapeOutside = wrapShape?.shapeOutside;
      const shapeMargin = wrapShape?.shapeMargin;
      const floatStyle = floatBoxStyle(node);
      const titleAttr = node.title !== undefined ? ` title="${escapeAttr(node.title)}"` : '';
      if (src !== undefined) {
        const crop = node.crop;
        if (
          crop !== undefined &&
          node.widthPt !== undefined &&
          node.heightPt !== undefined &&
          crop.leftPct + crop.rightPct < 100 &&
          crop.topPct + crop.bottomPct < 100
        ) {
          const visibleW = 100 - crop.leftPct - crop.rightPct;
          const visibleH = 100 - crop.topPct - crop.bottomPct;
          const imgWidthPct = `${roundPt(10000 / visibleW)}%`;
          const imgHeightPct = `${roundPt(10000 / visibleH)}%`;
          const marginLeft =
            crop.leftPct !== 0 ? pt(-roundPt((crop.leftPct / visibleW) * node.widthPt)) : '0';
          const marginTop =
            crop.topPct !== 0 ? pt(-roundPt((crop.topPct / visibleH) * node.heightPt)) : '0';
          const wrapperClasses = ['odv-image-crop', ...layoutClasses.slice(1)].join(' ');
          return `<span class="${wrapperClasses}"${styleAttr({
            display: node.layout?.wrap === 'topAndBottom' ? 'block' : 'inline-block',
            overflow: 'hidden',
            width: w,
            height: h,
            position: floatStyle.position ?? 'relative',
            'vertical-align': 'bottom',
            transform,
            ...imageOpacity,
            'shape-outside': shapeOutside,
            'shape-margin': shapeMargin,
            'z-index': floatStyle['z-index'],
            'margin-left': floatStyle['margin-left'],
            'margin-right': floatStyle['margin-right'],
            'margin-top': floatStyle['margin-top'],
            'margin-bottom': floatStyle['margin-bottom'],
          })}><img class="odv-image" src="${escapeAttr(src)}" alt="${escapeAttr(node.alt)}"${titleAttr}${styleAttr({
            display: 'block',
            'max-width': 'none',
            width: imgWidthPct,
            height: imgHeightPct,
            'margin-left': marginLeft,
            'margin-top': marginTop,
          })} /></span>`;
        }
        return `<img class="${imgClass}" src="${escapeAttr(src)}" alt="${escapeAttr(node.alt)}"${titleAttr}${styleAttr({
          width: w,
          height: h,
          transform,
          'clip-path': clipPath,
          ...imageOpacity,
          'shape-outside': shapeOutside,
          'shape-margin': shapeMargin,
          ...floatStyle,
        })} />`;
      }
      const pw = w ?? pt(48);
      const ph = h ?? pt(48);
      const placeholderText = !isBrowserDecodableMime(assetMime)
        ? unsupportedImageLabel(assetMime, node.alt)
        : '[image]';
      return `<span class="${imgClass} odv-image-placeholder"${styleAttr({
        width: pw,
        height: ph,
        'line-height': ph,
        transform,
        'shape-outside': shapeOutside,
        'shape-margin': shapeMargin,
        ...floatStyle,
      })} role="img" aria-label="${escapeAttr(node.alt || placeholderText)}">${escapeHtml(placeholderText)}</span>`;
    }
    case 'field': {
      const dir = dirAttr(node.style.direction);
      const text = resolveFieldText(node, ctx);
      const css = runStyleCss(node.style, ctx.fonts, ctx);
      return `<span${dir}${cssDeclAttr(css)}>${escapeHtml(text)}</span>`;
    }
    case 'footnoteRef': {
      const safeId = escapeAttr(node.noteId);
      const safeKind = escapeAttr(node.noteKind);
      const marker =
        (node.noteKind === 'footnote' ? ctx.pageFootnoteMarkers?.[node.noteId] : undefined) ??
        node.marker;
      if (ctx.knownNoteIds !== undefined && !ctx.knownNoteIds.has(node.noteId)) {
        return `<sup class="odv-fnref odv-fnref-dangling" data-note-id="${safeId}" data-note-kind="${safeKind}">${escapeHtml(marker)}</sup>`;
      }
      const seen = ctx.seenNoteRefCounts;
      const occurrence = (seen?.get(node.noteId) ?? 0) + 1;
      seen?.set(node.noteId, occurrence);
      const refIdAttr = occurrence === 1 ? `odv-fnref-${safeId}` : `odv-fnref-${safeId}-${occurrence}`;
      if (node.marker === '') {
        return `<span class="odv-fnref odv-fnref-empty" id="${refIdAttr}" data-note-id="${safeId}" data-note-kind="${safeKind}" aria-hidden="true"></span>`;
      }
      const refLabel = `${node.noteKind === 'endnote' ? 'Endnote' : 'Footnote'} ${marker}`;
      const endnoteCls = node.noteKind === 'endnote' ? ' odv-endnote-ref' : '';
      return `<a class="odv-fnref${endnoteCls}" href="#odv-fn-${safeId}" role="doc-noteref" aria-label="${escapeAttr(refLabel)}" id="${refIdAttr}" data-note-id="${safeId}" data-note-kind="${safeKind}">${escapeHtml(marker)}</a>`;
    }
    case 'bookmark':
      return `<span class="odv-bookmark" id="${escapeAttr(node.name)}"></span>`;
    case 'math': {
      let cls = node.display === 'block' ? 'odv-math odv-math-block' : 'odv-math';
      if (node.display === 'block' && node.justification !== undefined) {
        const align = node.justification === 'centerGroup' ? 'center' : node.justification;
        if (align === 'left' || align === 'right' || align === 'center') {
          cls += ` odv-math-${align}`;
        }
      }
      const speech = mathMlToSpeech(node.mathml).trim();
      return `<span class="${cls}" role="math" aria-label="${escapeAttr(speech || node.fallbackText)}">${node.mathml}</span>`;
    }
    case 'ruby':
      return `<ruby class="odv-ruby">${renderInlineNodes(node.base, ctx)}<rp>(</rp><rt>${escapeHtml(node.annotation)}</rt><rp>)</rp></ruby>`;
    default: {
      const _exhaustive: never = node;
      return _exhaustive;
    }
  }
}

export {
  extractPlainText,
  paragraphHasTabLeader,
  paragraphUsesHangingTabSlot,
  resolveFieldText,
  resolveTabLeaderHangingLayout,
  renderInlineNode,
  renderInlineNodes,
  renderParagraphInlines,
  allocateHeadingId,
};
