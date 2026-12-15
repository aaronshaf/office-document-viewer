import type {
  BlockNode,
  InlineNode,
  PdfAnnotation,
  PdfDocumentIR,
  PdfPage,
  PdfPathOp,
  PdfTextSpan,
} from '@office-document-viewer/core';

import { resolveFontStack } from './fonts.js';
import { renderBlocks } from './html/blocks.js';
import { createContext, type RenderOptions } from './html/context.js';
import {
  escapeAttr,
  escapeHtml,
  hexRelativeLuminance,
  isDarkTheme,
  isVeryDarkHexColor,
  pt,
} from './html/escape.js';
import { orderPdfSpansForSelection, type OrderedPdfSpan } from './pdfReadingOrder.js';

export type RenderHtmlOptions = RenderOptions;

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

function spanTopPt(span: PdfTextSpan): number {
  // PdfTextSpan.yPt is the baseline in top-down page points (ISO 32000 user space, flipped).
  return span.yPt - span.fontSizePt;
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

function renderPath(path: PdfPathOp): string | undefined {
  const d = sanitizeSvgPathD(path.d);
  if (d === undefined) {
    return undefined;
  }
  const fill = safePaintColor(path.fill);
  const stroke = safePaintColor(path.stroke);
  const attrs: string[] = [`d="${escapeAttr(d)}"`];
  if (fill !== undefined) {
    attrs.push(`fill="${escapeAttr(fill)}"`);
  } else {
    attrs.push('fill="none"');
  }
  if (stroke !== undefined) {
    attrs.push(`stroke="${escapeAttr(stroke)}"`);
  }
  const strokeWidth = finiteNumber(path.strokeWidthPt);
  if (strokeWidth !== undefined) {
    attrs.push(`stroke-width="${escapeAttr(String(strokeWidth))}"`);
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
  return `<path ${attrs.join(' ')}${style}/>`;
}

function renderSvgLayer(page: PdfPage, visibility: ReadonlyMap<string, boolean>): string {
  const paths = page.paths.filter((p) => isOcgVisible(visibility, p.ocgId));
  if (paths.length === 0) {
    return '';
  }
  const inner = paths.map(renderPath).filter((p): p is string => p !== undefined).join('');
  if (inner === '') {
    return '';
  }
  return `<svg class="odv-pdf-svg" viewBox="0 0 ${page.widthPt} ${page.heightPt}" width="${pt(page.widthPt)}" height="${pt(page.heightPt)}" aria-hidden="true">${inner}</svg>`;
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
    const src = assetUrls.get(img.assetId);
    if (src === undefined) {
      continue;
    }
    const opacity = finiteNumber(img.opacity);
    const style = [
      `left: ${pt(img.xPt)}`,
      `top: ${pt(img.yPt)}`,
      `width: ${pt(img.widthPt)}`,
      `height: ${pt(img.heightPt)}`,
      opacity !== undefined && opacity < 1 ? `opacity: ${opacity}` : undefined,
    ]
      .filter((part): part is string => part !== undefined)
      .join('; ');
    parts.push(
      `<img class="odv-pdf-image" src="${escapeAttr(src)}" alt="${escapeAttr(img.alt ?? '')}" style="${escapeAttr(style)}" />`,
    );
  }
  return parts.join('');
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function renderTextSpan(
  item: OrderedPdfSpan,
  pageNumber: number,
  options: RenderHtmlOptions,
  fonts: PdfDocumentIR['fonts'],
): string {
  const span = item.span;
  const topPt = spanTopPt(span);
  const decls: string[] = [
    `left: ${pt(span.xPt)}`,
    `top: ${pt(topPt)}`,
    `font-size: ${pt(span.fontSizePt)}`,
  ];
  if (span.fontFamily !== undefined && span.fontFamily.trim() !== '') {
    const descriptor = fonts.find((f) => f.name === span.fontFamily);
    decls.push(
      `font-family: ${descriptor !== undefined ? resolveFontStackFromName(span.fontFamily, descriptor) : resolveFontStack(span.fontFamily)}`,
    );
  }
  if (span.bold === true) {
    decls.push('font-weight: 700');
  }
  if (span.italic === true) {
    decls.push('font-style: italic');
  }
  const color = spanColor(span.color, options.theme);
  if (color !== undefined) {
    decls.push(`color: ${color}`);
  }
  const opacity = finiteNumber(span.opacity);
  if (opacity !== undefined && opacity < 1) {
    decls.push(`opacity: ${opacity}`);
  }
  if (span.widthPt !== undefined && Number.isFinite(span.widthPt) && span.widthPt > 0) {
    decls.push(`width: ${pt(span.widthPt)}`);
  }
  const rot = finiteNumber(span.rotationDeg);
  if (rot !== undefined && rot !== 0) {
    decls.push(`transform: rotate(${rot}deg)`);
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
  ].join(' ');
  return `<span class="odv-pdf-span${rotatedClass}" ${dataAttrs} style="${escapeAttr(decls.join('; '))}">${escapeHtml(span.text)}</span>`;
}

function resolveFontStackFromName(
  name: string,
  descriptor: PdfDocumentIR['fonts'][number],
): string {
  return resolveFontStack(
    name,
    descriptor.genericFamily,
    descriptor.pitch,
    descriptor.panose1,
    descriptor.altNames,
  );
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
  const ordered = orderPdfSpansForSelection(visibleSpans, page.widthPt);
  const horizontal: string[] = [];
  const rotated: string[] = [];
  for (const item of ordered) {
    const html = renderTextSpan(item, page.pageNumber, options, doc.fonts);
    if (item.isRotated) {
      rotated.push(html);
    } else {
      horizontal.push(html);
    }
  }
  const rotatedLayer =
    rotated.length === 0
      ? ''
      : `<div class="odv-pdf-rotated-layer">${rotated.join('')}</div>`;
  return `<div class="odv-pdf-text-layer">${horizontal.join('')}${rotatedLayer}</div>`;
}

function annotBoxStyle(annot: PdfAnnotation): string {
  const left = annot.rect.x0;
  const top = annot.rect.y0;
  const width = Math.max(0, annot.rect.x1 - annot.rect.x0);
  const height = Math.max(0, annot.rect.y1 - annot.rect.y0);
  return `left: ${pt(left)}; top: ${pt(top)}; width: ${pt(width)}; height: ${pt(height)};`;
}

function renderAnnotation(annot: PdfAnnotation): string {
  if (annot.hidden === true || annot.noView === true) {
    return '';
  }
  const box = annotBoxStyle(annot);
  if (annot.kind === 'link') {
    if (annot.href !== undefined) {
      const href = safeHref(annot.href);
      if (href === undefined) {
        return '';
      }
      const label = annot.contents ?? annot.href;
      return `<a class="odv-pdf-annot odv-pdf-annot-link" href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer" style="${escapeAttr(box)}" aria-label="${escapeAttr(label)}"></a>`;
    }
    if (annot.targetPage !== undefined) {
      return `<a class="odv-pdf-annot odv-pdf-annot-link" href="#odv-pdf-page-${annot.targetPage}" style="${escapeAttr(box)}" aria-label="Go to page ${annot.targetPage}"></a>`;
    }
    return '';
  }
  if (annot.kind === 'widget') {
    const nameAttr =
      annot.fieldName !== undefined ? ` data-field-name="${escapeAttr(annot.fieldName)}"` : '';
    const typeAttr =
      annot.fieldType !== undefined ? ` data-field-type="${escapeAttr(annot.fieldType)}"` : '';
    return `<span class="odv-pdf-annot odv-pdf-annot-widget"${nameAttr}${typeAttr} style="${escapeAttr(box)}">${escapeHtml(annot.fieldValue ?? '')}</span>`;
  }
  if (annot.kind === 'text' || annot.kind === 'freetext' || annot.kind === 'highlight') {
    const noteClass =
      annot.kind === 'highlight' ? 'odv-pdf-annot-highlight' : 'odv-pdf-annot-note';
    return `<span class="odv-pdf-annot ${noteClass}" title="${escapeAttr(annot.contents ?? '')}" style="${escapeAttr(box)}"></span>`;
  }
  return '';
}

function renderAnnotsLayer(page: PdfPage): string {
  const inner = page.annotations.map(renderAnnotation).filter((html) => html.length > 0).join('');
  if (inner === '') {
    return '';
  }
  return `<div class="odv-pdf-annots">${inner}</div>`;
}

function pageSectionOpen(page: PdfPage): string {
  const labelAttr =
    page.label !== undefined && page.label !== ''
      ? ` data-page-label="${escapeAttr(page.label)}"`
      : '';
  return `<section class="odv-page odv-pdf-page" id="odv-pdf-page-${page.pageNumber}" data-page="${page.pageNumber}" data-page-number="${page.pageNumber}"${labelAttr} style="width: ${pt(page.widthPt)}; height: ${pt(page.heightPt)};">`;
}

function renderFixedPage(
  page: PdfPage,
  doc: PdfDocumentIR,
  options: RenderHtmlOptions,
  assetUrls: ReadonlyMap<string, string>,
  visibility: ReadonlyMap<string, boolean>,
): string {
  return (
    pageSectionOpen(page) +
    renderSvgLayer(page, visibility) +
    renderImagesLayer(page, assetUrls, visibility) +
    renderAnnotsLayer(page) +
    renderTextLayer(page, options, doc, visibility) +
    '</section>'
  );
}

function renderReflowFallback(
  page: PdfPage,
  assetUrls: ReadonlyMap<string, string>,
  visibility: ReadonlyMap<string, boolean>,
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
  parts.push(renderReflowImages(page, assetUrls, visibility));
  return parts.join('');
}

function renderReflowImages(
  page: PdfPage,
  assetUrls: ReadonlyMap<string, string>,
  visibility: ReadonlyMap<string, boolean>,
): string {
  const parts: string[] = [];
  for (const img of page.images) {
    if (!isOcgVisible(visibility, img.ocgId)) {
      continue;
    }
    const src = assetUrls.get(img.assetId);
    if (src === undefined) {
      continue;
    }
    parts.push(
      `<img class="odv-image" src="${escapeAttr(src)}" alt="${escapeAttr(img.alt ?? '')}" />`,
    );
  }
  return parts.join('');
}

function stripUnreadableLightInkInline(node: InlineNode): InlineNode {
  if (node.kind === 'text' && node.style.color !== undefined) {
    const lum = hexRelativeLuminance(node.style.color);
    // In Reflow mode, vector background banners/shapes are omitted; drop white/pale ink
    // on light surfaces so banner titles and subtitles fall back to readable dark theme ink.
    if (lum !== undefined && lum > 0.55) {
      const { color: _dropped, ...restStyle } = node.style;
      void _dropped;
      return { ...node, style: restStyle };
    }
    return node;
  }
  if (node.kind === 'hyperlink') {
    return { ...node, children: node.children.map(stripUnreadableLightInkInline) };
  }
  return node;
}

function stripUnreadableLightInkBlocks(blocks: readonly BlockNode[]): readonly BlockNode[] {
  return blocks.map((block) => {
    if (block.kind === 'paragraph') {
      return { ...block, children: block.children.map(stripUnreadableLightInkInline) };
    }
    return block;
  });
}

function renderReflowPage(
  page: PdfPage,
  doc: PdfDocumentIR,
  options: RenderHtmlOptions,
  assetUrls: ReadonlyMap<string, string>,
  visibility: ReadonlyMap<string, boolean>,
): string {
  const theme = options.theme ?? (options.highContrast ? 'high-contrast' : 'light');
  const ctx = createContext(doc, { ...options, assetUrls }, theme);
  let inner: string;
  if (page.blocks.length > 0) {
    const blocks = isDarkTheme(theme) ? page.blocks : stripUnreadableLightInkBlocks(page.blocks);
    inner = renderBlocks(blocks, ctx) + renderReflowImages(page, assetUrls, visibility);
  } else {
    inner = renderReflowFallback(page, assetUrls, visibility);
  }
  return `<div class="odv-pdf-reflow-page" id="odv-pdf-page-${page.pageNumber}" data-page="${page.pageNumber}">${inner}</div>`;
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
  const mode = options.mode ?? 'reflow';
  const visibility = ocgVisibility(doc);
  const wrapperOpen = `<div class="${modeClass(mode)}">`;
  if (doc.pages.length === 0) {
    return `${wrapperOpen}${emptyState()}</div>`;
  }
  if (mode === 'reflow') {
    const pages = doc.pages
      .map((page) => renderReflowPage(page, doc, options, assetUrls, visibility))
      .join('');
    return `${wrapperOpen}${pages}</div>`;
  }
  const pages = doc.pages
    .map((page) => renderFixedPage(page, doc, options, assetUrls, visibility))
    .join('');
  return `${wrapperOpen}${pages}</div>`;
}
