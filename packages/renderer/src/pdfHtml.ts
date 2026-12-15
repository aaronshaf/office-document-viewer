import {
  clampHairlineWidthMilliPt,
  type BlockNode,
  type InlineNode,
  type PdfAnnotation,
  type PdfDocumentIR,
  type PdfPage,
  type PdfPathOp,
  type PdfTextSpan,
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

/**
 * Distance from the top of a CSS `line-height: 1` inline box to its typographic baseline
 * as a fraction of `font-size`. With `line-height: 1`, browsers vertically center the font's
 * `(ascent + descent)` box inside `1em`, placing the baseline at `0.5 + (ascent - descent)/2`
 * (~0.845em for Helvetica/Arimo, Times/Tinos, and DejaVu), rather than at `1.0em`.
 */
const PDF_BASELINE_FROM_TOP_RATIO = 0.845;

function spanTopPt(span: PdfTextSpan): number {
  // PdfTextSpan.yPt is the baseline in top-down page points (ISO 32000 §9.4.4, flipped).
  return span.yPt - span.fontSizePt * PDF_BASELINE_FROM_TOP_RATIO;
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

function renderPath(path: PdfPathOp, clipId?: string): string | undefined {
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

function renderSvgLayer(page: PdfPage, visibility: ReadonlyMap<string, boolean>): string {
  const paths = page.paths.filter((p) => isOcgVisible(visibility, p.ocgId));
  if (paths.length === 0) {
    return '';
  }
  const clipIdByKey = new Map<string, string>();
  const defsParts: string[] = [];
  let clipIndex = 0;
  for (const p of paths) {
    if (!isValidClipRect(p.clipRect)) continue;
    const key = p.clipRect.join(',');
    if (clipIdByKey.has(key)) continue;
    const id = `odv-pc-${page.pageNumber}-${clipIndex}`;
    clipIndex += 1;
    clipIdByKey.set(key, id);
    const [x0, y0, x1, y1] = p.clipRect;
    defsParts.push(
      `<clipPath id="${escapeAttr(id)}"><rect x="${escapeAttr(String(x0))}" y="${escapeAttr(String(y0))}" width="${escapeAttr(String(x1 - x0))}" height="${escapeAttr(String(y1 - y0))}"/></clipPath>`,
    );
  }
  const inner = paths
    .map((p) => {
      const key = isValidClipRect(p.clipRect) ? p.clipRect.join(',') : undefined;
      const clipId = key !== undefined ? clipIdByKey.get(key) : undefined;
      return renderPath(p, clipId);
    })
    .filter((fragment): fragment is string => fragment !== undefined)
    .join('');
  if (inner === '') {
    return '';
  }
  const defs = defsParts.length > 0 ? `<defs>${defsParts.join('')}</defs>` : '';
  return `<svg class="odv-pdf-svg" viewBox="0 0 ${page.widthPt} ${page.heightPt}" width="${pt(page.widthPt)}" height="${pt(page.heightPt)}" aria-hidden="true">${defs}${inner}</svg>`;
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
    decls.push(`font-family: ${resolvePdfFontStack(span.fontFamily, descriptor)}`);
    if (span.bold === true) {
      const weight = resolvePdfBoldWeight(descriptor);
      decls.push(`font-weight: ${weight}`);
      if (isCondensedOnlyFont(descriptor)) {
        decls.push('font-stretch: condensed');
      }
    }
  } else if (span.bold === true) {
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
    ...(span.widthPt !== undefined && Number.isFinite(span.widthPt) && span.widthPt > 0
      ? [`data-pdf-target-w="${round2(span.widthPt)}"`]
      : []),
    ...(rot !== undefined && rot !== 0 ? [`data-pdf-rot="${rot}"`] : []),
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

function resolvePdfFontStack(
  name: string,
  descriptor: PdfDocumentIR['fonts'][number] | undefined,
): string {
  const base = descriptor !== undefined ? resolveFontStackFromName(name, descriptor) : resolveFontStack(name);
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

function resolvePdfBoldWeight(descriptor: PdfDocumentIR['fonts'][number] | undefined): number {
  const alts = descriptor?.altNames;
  if (alts === undefined || alts.length === 0) {
    return 700;
  }
  const hasHeavy = alts.some((a) => /(?:heavy|black|[-,]blk(?:cn|cond)?\b)/i.test(a));
  const hasStdBold = alts.some((a) => /(?:bold|[-,]bd(?:it)?\b)/i.test(a) && !/semibold|demibold|extrabold|ultrabold/i.test(a));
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
  return alts.every((a) => /(?:condensed|[-,]blkcn\b|[-,]cn\b)/i.test(a));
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
  const endOfContent = '<div class="odv-pdf-end-of-content" aria-hidden="true"></div>';
  return `<div class="odv-pdf-text-layer">${horizontal.join('')}${endOfContent}${rotatedLayer}</div>`;
}

function annotBoxStyle(annot: PdfAnnotation): string {
  const left = annot.rect.x0;
  const top = annot.rect.y0;
  const width = Math.max(0, annot.rect.x1 - annot.rect.x0);
  const height = Math.max(0, annot.rect.y1 - annot.rect.y0);
  return `left: ${pt(left)}; top: ${pt(top)}; width: ${pt(width)}; height: ${pt(height)};`;
}

function fieldAccessibleLabel(annot: PdfAnnotation): string {
  const contents = annot.contents?.trim();
  if (contents !== undefined && contents !== '') {
    return contents;
  }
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
  const label = fieldAccessibleLabel(annot);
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
    return `<button type="button" role="${annot.fieldType}" aria-checked="${checked ? 'true' : 'false'}" aria-label="${escapeAttr(label)}" class="odv-pdf-annot odv-pdf-annot-widget odv-pdf-annot-checkbox odv-pdf-field-control" data-field-editable="true"${keyAttr}${nameAttr}${typeAttr} data-field-on-value="${escapeAttr(onValue)}" data-field-checked="${checked ? 'true' : 'false'}" style="${escapeAttr(widgetStyle)}">${glyph}</button>`;
  }

  if (annot.comb === true && annot.maxLen !== undefined && annot.maxLen > 0) {
    const chars = Array.from(rawValue).slice(0, annot.maxLen);
    const cells = Array.from({ length: annot.maxLen }, (_, idx) => {
      const ch = chars[idx] ?? '';
      return `<span class="odv-pdf-comb-cell" aria-hidden="true">${escapeHtml(ch)}</span>`;
    }).join('');
    const combStyle = `${widgetStyle} grid-template-columns: repeat(${annot.maxLen}, minmax(0, 1fr));`;
    return `<div class="odv-pdf-annot odv-pdf-annot-widget odv-pdf-annot-comb odv-pdf-field-control" data-field-editable="true" data-field-comb="true" data-field-maxlen="${annot.maxLen}"${keyAttr}${nameAttr}${typeAttr} style="${escapeAttr(combStyle)}">${cells}<input type="text" class="odv-pdf-comb-input" value="${escapeAttr(rawValue)}" maxlength="${annot.maxLen}" aria-label="${escapeAttr(label)}" autocomplete="off" spellcheck="false" /></div>`;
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
    return `<select class="odv-pdf-annot odv-pdf-annot-widget odv-pdf-field-control odv-pdf-field-select" data-field-editable="true"${keyAttr}${nameAttr}${typeAttr} aria-label="${escapeAttr(label)}" style="${escapeAttr(widgetStyle)}">${optHtml}</select>`;
  }

  const maxLenAttr =
    annot.maxLen !== undefined && annot.maxLen > 0 ? ` maxlength="${annot.maxLen}"` : '';
  if (annot.multiline === true) {
    return `<textarea class="odv-pdf-annot odv-pdf-annot-widget odv-pdf-annot-multiline odv-pdf-field-control odv-pdf-field-textarea" data-field-editable="true"${keyAttr}${nameAttr}${typeAttr}${maxLenAttr} aria-label="${escapeAttr(label)}" style="${escapeAttr(widgetStyle)}">${escapeHtml(rawValue.replace(/\r\n?/g, '\n'))}</textarea>`;
  }
  const inputType = annot.password === true ? 'password' : 'text';
  const passwordAttr = annot.password === true ? ' data-field-password="true"' : '';
  return `<input type="${inputType}" class="odv-pdf-annot odv-pdf-annot-widget odv-pdf-field-control odv-pdf-field-input" data-field-editable="true"${keyAttr}${nameAttr}${typeAttr}${passwordAttr}${maxLenAttr} value="${escapeAttr(rawValue)}" aria-label="${escapeAttr(label)}" autocomplete="off" style="${escapeAttr(widgetStyle)}" />`;
}

function renderAnnotation(annot: PdfAnnotation): string {
  if (annot.hidden === true || annot.noView === true || isEditableWidget(annot)) {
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

function pageSectionOpen(page: PdfPage, totalPages: number): string {
  const labelAttr =
    page.label !== undefined && page.label !== ''
      ? ` data-page-label="${escapeAttr(page.label)}"`
      : '';
  const ariaLabel = escapeAttr(pdfPageAriaLabel(page, totalPages));
  return `<section class="odv-page odv-pdf-page" id="odv-pdf-page-${page.pageNumber}" data-page="${page.pageNumber}" data-page-number="${page.pageNumber}"${labelAttr} aria-label="${ariaLabel}" style="width: ${pt(page.widthPt)}; height: ${pt(page.heightPt)};">`;
}

function renderFixedPage(
  page: PdfPage,
  doc: PdfDocumentIR,
  options: RenderHtmlOptions,
  assetUrls: ReadonlyMap<string, string>,
  visibility: ReadonlyMap<string, boolean>,
): string {
  return (
    pageSectionOpen(page, doc.pages.length) +
    renderSvgLayer(page, visibility) +
    renderImagesLayer(page, assetUrls, visibility) +
    renderAnnotsLayer(page) +
    renderTextLayer(page, options, doc, visibility) +
    renderFormLayer(page) +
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
  let inner: string;
  if (page.blocks.length > 0) {
    const blocks = normalizeReflowBlocks(page.blocks, fontScale, !isDarkTheme(theme));
    inner = renderBlocks(blocks, ctx) + renderReflowImages(page, assetUrls, visibility);
  } else {
    inner = renderReflowFallback(page, assetUrls, visibility);
  }
  const ariaLabel = escapeAttr(pdfPageAriaLabel(page, doc.pages.length));
  return `<section class="odv-pdf-reflow-page" id="odv-pdf-page-${page.pageNumber}" data-page="${page.pageNumber}" aria-label="${ariaLabel}">${inner}</section>`;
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
        el.style.transform = '';
        delete el.dataset.pdfScaled;
      }
    }

    const queued: Array<{ el: HTMLElement; transform: string }> = [];
    for (const el of spans) {
      if (el.dataset.pdfRot !== undefined && el.dataset.pdfRot !== '') {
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
      const naturalPx = el.getBoundingClientRect().width / pageScale;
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
  const mode = options.mode ?? 'reflow';
  const visibility = ocgVisibility(doc);
  const wrapperOpen = `<div class="${modeClass(mode)}">`;
  if (doc.pages.length === 0) {
    return `${wrapperOpen}${emptyState()}</div>`;
  }
  if (mode === 'reflow') {
    const fontScale = computePdfReflowFontScale(doc);
    const pages = doc.pages
      .map((page) => renderReflowPage(page, doc, options, assetUrls, visibility, fontScale))
      .join('');
    return `${wrapperOpen}${pages}</div>`;
  }
  const pages = doc.pages
    .map((page) => renderFixedPage(page, doc, options, assetUrls, visibility))
    .join('');
  return `${wrapperOpen}${pages}</div>`;
}
