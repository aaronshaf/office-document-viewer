import type {
  BlockNode,
  BoxSpacingPt,
  DocumentSection,
  FlowDocumentIR,
  HeaderFooterSet,
  OfficeDocumentIR,
  PageSetup,
} from '@office-document-viewer/core';
import type { PaginatedDocumentIR, PaginatedPage } from '@office-document-viewer/paginator';

import { getBaseStylesheet } from './css.js';
import { buildEmbeddedFontFaceCss } from './fonts.js';
import { renderPdfDocumentToHtml } from './pdfHtml.js';

export type {
  OutlineItem,
  RenderHtmlResult,
  RenderMode,
  RenderOptions,
} from './html/context.js';
export {
  escapeHtml,
  isDarkTheme,
  isVeryDarkHexColor,
} from './html/escape.js';

import {
  createContext,
  type RenderContext,
  type RenderHtmlResult,
  type RenderMode,
  type RenderOptions,
  withSectionPageNumberFormat,
} from './html/context.js';
import { escapeAttr, escapeHtml, langAttr, styleAttr, cssDeclToRecord } from './html/escape.js';
import { renderBlocks, syncLineNumberingState, withBodyLineNumbers } from './html/blocks.js';
import { startAnchoredLayerCollection } from './html/inlines.js';
import { renderPresentation } from './html/slides.js';
import { sectionColumnsStyle, sectionPageBoxStyle } from './html/styles.js';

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

function headerFooterHasVisibleContent(blocks: readonly BlockNode[]): boolean {
  for (const block of blocks) {
    if (block.kind === 'table') return true;
    if (block.kind === 'paragraph') {
      if (block.style.backgroundColor !== undefined) return true;
      if (block.style.borders !== undefined && Object.values(block.style.borders).some((e) => e !== undefined && e.style !== 'none')) {
        return true;
      }
      for (const child of block.children) {
        if (child.kind === 'text' && child.text.trim().length > 0) return true;
        if (
          child.kind === 'field' ||
          child.kind === 'image' ||
          child.kind === 'math' ||
          child.kind === 'chart' ||
          child.kind === 'ruby' ||
          child.kind === 'footnoteRef'
        ) {
          return true;
        }
        if (child.kind === 'hyperlink' && child.children.length > 0) return true;
      }
    }
  }
  return false;
}

function headerFooterParagraphSimple(block: Extract<BlockNode, { kind: 'paragraph' }>): 'empty' | 'simple' | 'complex' {
  let hasContent = false;
  for (const child of block.children) {
    // ODF 1.3 §19.6 / ECMA-376 §20.4.2.3: floating anchored images (layout !== undefined) take
    // zero flow height inside the header/footer band; only inline images or charts grow it.
    if ((child.kind === 'image' && child.layout === undefined) || child.kind === 'chart') {
      return 'complex';
    }
    if (child.kind === 'text') {
      if (child.text.trim() !== '') {
        hasContent = true;
      }
    } else {
      hasContent = true;
    }
  }
  return hasContent ? 'simple' : 'empty';
}

function estimateHeaderFooterParagraphHeightPt(
  block: Extract<BlockNode, { kind: 'paragraph' }>,
  defaultFontPt: number,
): number {
  let maxFont: number | undefined;
  for (const child of block.children) {
    if ((child.kind === 'text' || child.kind === 'field') && child.style.fontSizePt !== undefined) {
      maxFont = maxFont === undefined ? child.style.fontSizePt : Math.max(maxFont, child.style.fontSizePt);
    }
  }
  const fontPt = maxFont ?? block.style.emptyLineFontSizePt ?? defaultFontPt;
  const lineH =
    block.style.lineHeightRule === 'exact' && block.style.lineHeightPt !== undefined
      ? block.style.lineHeightPt
      : fontPt * 1.15 * (block.style.lineHeight ?? 1);
  return (block.style.spaceBeforePt ?? 0) + lineH + (block.style.spaceAfterPt ?? 0);
}

function estimateCompactHeaderFooterHeightPt(
  blocks: readonly BlockNode[] | undefined,
  defaultFontPt: number,
): number {
  if (blocks === undefined || blocks.length === 0) return 0;
  // ECMA-376 §17.4.38: a header/footer ending with a table must be followed by a trailing empty
  // paragraph marker, which contributes no visual overflow push after the table.
  let end = blocks.length;
  if (
    end > 1 &&
    blocks[end - 2]!.kind === 'table' &&
    blocks[end - 1]!.kind === 'paragraph' &&
    headerFooterParagraphSimple(blocks[end - 1]! as Extract<BlockNode, { kind: 'paragraph' }>) === 'empty'
  ) {
    end -= 1;
  }
  let total = 0;
  for (let i = 0; i < end; i += 1) {
    const block = blocks[i]!;
    if (block.kind === 'paragraph') {
      total += estimateHeaderFooterParagraphHeightPt(block, defaultFontPt);
    } else if (block.kind === 'table') {
      for (const row of block.rows) {
        let rowH = row.heightPt ?? 0;
        for (const cell of row.cells) {
          let cellH = (cell.paddingPt?.top ?? 0) + (cell.paddingPt?.bottom ?? 0);
          for (const cb of cell.blocks) {
            if (cb.kind === 'paragraph') {
              cellH += estimateHeaderFooterParagraphHeightPt(cb, defaultFontPt);
            }
          }
          rowH = Math.max(rowH, cellH);
        }
        total += rowH;
      }
    }
  }
  return total;
}

/**
 * ECMA-376 Part 1 §17.6.11 (`w:pgMar`): headers and footers live inside the top/bottom margin
 * band (measured from physical page edges) when their content fits within
 * `marginPt - edgeDistancePt`. Supports both simple paragraphs and compact 1-2 row text-only
 * header/footer layout tables (standard page-number + rule headers). Multi-row / image
 * letterheads stay in flow so they grow the margin downward rather than colliding with body text.
 */
function headerFooterFitsMarginBand(blocks: readonly BlockNode[] | undefined, availablePt: number): boolean {
  if (blocks === undefined || blocks.length === 0 || availablePt < 16) {
    return false;
  }
  let nonEmptyUnits = 0;
  for (const block of blocks) {
    if (block.kind === 'paragraph') {
      const kind = headerFooterParagraphSimple(block);
      if (kind === 'complex') return false;
      if (kind === 'simple') {
        nonEmptyUnits += 1;
        if (nonEmptyUnits > 2) return false;
      }
    } else if (block.kind === 'table') {
      if (block.rows.length === 0 || block.rows.length > 2) return false;
      let maxCellUnits = 0;
      for (const row of block.rows) {
        let rowUnits = 0;
        for (const cell of row.cells) {
          let cellUnits = 0;
          for (const cb of cell.blocks) {
            if (cb.kind !== 'paragraph') return false;
            const kind = headerFooterParagraphSimple(cb);
            if (kind === 'complex') return false;
            if (kind === 'simple') cellUnits += 1;
          }
          rowUnits = Math.max(rowUnits, Math.max(1, cellUnits));
        }
        maxCellUnits += rowUnits;
      }
      nonEmptyUnits += maxCellUnits;
      if (nonEmptyUnits > 2) return false;
    } else {
      return false;
    }
  }
  return nonEmptyUnits > 0;
}

function renderHeaderFooter(
  blocks: readonly BlockNode[] | undefined,
  ctx: RenderContext,
  className: 'odv-header' | 'odv-footer',
): string {
  if (blocks === undefined || blocks.length === 0 || !headerFooterHasVisibleContent(blocks)) {
    return '';
  }
  const tag = className === 'odv-header' ? 'header' : 'footer';
  const prev = ctx.inHeaderFooter;
  ctx.inHeaderFooter = true;
  const inner = renderBlocks(blocks, ctx);
  ctx.inHeaderFooter = prev;
  return `<${tag} class="${className}">${inner}</${tag}>`;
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

/**
 * `w:pgMar` / `w:pgSz` of the physical page as CSS custom properties: page- and margin-relative anchored shapes and
 * watermarks (`wp:positionH/@relativeFrom`, ECMA-376 §20.4.2.1) resolve against them.
 */
function pageMarginVars(pageSetup: PageSetup): string {
  const m = pageSetup.marginsPt;
  const v = (n: number): string => `${Number(Math.max(0, n).toFixed(2))}pt`;
  return `--odv-pgmar-top: ${v(m.top)}; --odv-pgmar-right: ${v(m.right)}; --odv-pgmar-bottom: ${v(m.bottom)}; --odv-pgmar-left: ${v(m.left)}; --odv-pgw: ${v(pageSetup.widthPt)}; --odv-pgh: ${v(pageSetup.heightPt)}`;
}

function withPageMarginVars(pageBoxStyle: string, pageSetup: PageSetup): string {
  return pageBoxStyle === '' ? pageBoxStyle : `${pageBoxStyle}; ${pageMarginVars(pageSetup)}`;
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
  sectionIndex: number,
  mode: RenderMode,
  outerCtx: RenderContext,
  pageFootnotesHtml = '',
): string {
  if (sections.length === 1) {
    return renderFlowSection(sections[0]!, sectionIndex, mode, outerCtx, pageFootnotesHtml);
  }
  const primary = sections[0]!;
  const ctx = withSectionPageNumberFormat(outerCtx, primary.pageSetup);
  const pageBoxStyle = withPageMarginVars(sectionPageBoxStyle(mode, primary.pageSetup, ctx), primary.pageSetup);
  const finishAnchoredLayers = startAnchoredLayerCollection();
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
      if (section.pageSetup.lineGridPitchPt !== undefined) {
        ctx.lineGridPitchPt = section.pageSetup.lineGridPitchPt;
      } else {
        delete ctx.lineGridPitchPt;
      }
      const columnsStyle = sectionColumnsStyle(section.pageSetup, mode);
      const body = withBodyLineNumbers(ctx, () => renderBlocks(section.blocks, ctx));
      return `<div class="odv-section-body"${styleAttr(cssDeclToRecord(columnsStyle))}>${body}</div>`;
    })
    .join('');
  const anchoredLayers = finishAnchoredLayers();
  if (mode === 'page-sheet' || mode === 'paginated') {
    return `<section class="odv-section" data-section-index="${sectionIndex}" data-section-id="${escapeAttr(primary.id)}"><div class="odv-page" data-section-index="${sectionIndex}"${styleAttr(
      cssDeclToRecord(pageBoxStyle),
    )}>${header}${bodies}${pageFootnotesHtml}${footer}${anchoredLayers}</div></section>`;
  }
  return `<section class="odv-section" data-section-index="${sectionIndex}" data-section-id="${escapeAttr(primary.id)}">${header}${bodies}${footer}</section>`;
}

function renderFlowSection(
  section: FlowDocumentIR['sections'][number],
  sectionIndex: number,
  mode: RenderMode,
  outerCtx: RenderContext,
  pageFootnotesHtml = '',
): string {
  const ctx = withSectionPageNumberFormat(outerCtx, section.pageSetup);
  const pageBoxStyle = withPageMarginVars(sectionPageBoxStyle(mode, section.pageSetup, ctx), section.pageSetup);
  const finishAnchoredLayers = startAnchoredLayerCollection();
  const columnsStyle = sectionColumnsStyle(section.pageSetup, mode);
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
  const anchoredLayers = finishAnchoredLayers();

  if (mode === 'page-sheet' || mode === 'paginated') {
    return `<section class="odv-section" data-section-index="${sectionIndex}" data-section-id="${escapeAttr(section.id)}"><div class="odv-page" data-section-index="${sectionIndex}"${styleAttr(
      cssDeclToRecord(pageBoxStyle),
    )}>${header}${bodyWrapper}${pageFootnotesHtml}${footer}${anchoredLayers}</div></section>`;
  }

  return `<section class="odv-section" data-section-index="${sectionIndex}" data-section-id="${escapeAttr(section.id)}">${header}${bodyWrapper}${footer}</section>`;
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

function isEmptyFootnoteParagraphInner(inner: string): boolean {
  const trimmed = inner.trim();
  return trimmed === '' || /^<br\s*\/?>$/.test(trimmed);
}

function injectInlineFootnoteMarker(content: string, markerHtml: string): string {
  if (markerHtml === '') {
    return `<div class="odv-fn-body">${content}</div>`;
  }
  const openPRe = /^<p\b[^>]*>/;
  let offset = 0;
  while (offset < content.length) {
    const rest = content.slice(offset);
    const openP = openPRe.exec(rest);
    if (openP === null) {
      break;
    }
    const closeIdx = rest.indexOf('</p>');
    if (closeIdx === -1) {
      break;
    }
    const inner = rest.slice(openP[0].length, closeIdx);
    if (isEmptyFootnoteParagraphInner(inner)) {
      offset += closeIdx + '</p>'.length;
      continue;
    }
    // Spacing after the marker comes from CSS (margin-inline-end), so drop any
    // literal leading whitespace in the note text (bare or inside the first span).
    const afterOpen = content
      .slice(offset + openP[0].length)
      .replace(/^\s+/, '')
      .replace(/^(<span\b[^>]*>)\s+/, '$1');
    return `<div class="odv-fn-body">${content.slice(0, offset)}${openP[0]}${markerHtml}${afterOpen}</div>`;
  }
  return `<span class="odv-fn-lead">${markerHtml}</span><div class="odv-fn-body">${content}</div>`;
}

function firstNoteTextFontSizePt(blocks: readonly BlockNode[]): number | undefined {
  for (const block of blocks) {
    if (block.kind !== 'paragraph') {
      continue;
    }
    for (const child of block.children) {
      if (child.kind === 'text' && child.text.trim() !== '' && child.style.fontSizePt !== undefined) {
        return child.style.fontSizePt;
      }
    }
  }
  return undefined;
}

function footnoteMarkerAnchorHtml(
  safeId: string,
  marker: string,
  baseFontSizePt?: number,
): string {
  if (marker === '') {
    return '';
  }
  const safeMarkerAttr = escapeAttr(marker);
  // ECMA-376 §17.3.2.42 w:vertAlign="superscript": scale marker to 65% of the note's run size so
  // small-print footnotes (e.g. 8pt) don't inherit an oversized 11pt paragraph-strut superscript.
  const styleAttr =
    baseFontSizePt !== undefined && Number.isFinite(baseFontSizePt) && baseFontSizePt > 0
      ? ` style="font-size: ${Math.round(baseFontSizePt * 0.65 * 100) / 100}pt"`
      : '';
  return `<a class="odv-fn-marker odv-fn-backref" href="#odv-fnref-${safeId}" role="doc-backlink" aria-label="Back to reference ${safeMarkerAttr}"${styleAttr}>${escapeHtml(marker)}</a>`;
}

function resolvedNoteMarker(
  id: string,
  index: number,
  documentMarkers: ReadonlyMap<string, string>,
  pageMarkers?: Readonly<Record<string, string>>,
): string {
  const fromPage = pageMarkers?.[id];
  if (fromPage !== undefined) {
    return fromPage;
  }
  const fromDoc = documentMarkers.get(id);
  if (fromDoc !== undefined) {
    return fromDoc;
  }
  return String(index + 1);
}

function renderFootnoteListItems(
  entries: FlowDocumentIR['footnotes'][string][],
  ctx: RenderContext,
  documentMarkers: ReadonlyMap<string, string>,
): string {
  return entries
    .map((entry, index) => {
      const marker = resolvedNoteMarker(entry.id, index, documentMarkers);
      const content = renderBlocks(entry.blocks, ctx);
      const safeId = escapeAttr(entry.id);
      const safeMarkerAttr = escapeAttr(marker);
      const markerHtml = footnoteMarkerAnchorHtml(safeId, marker, firstNoteTextFontSizePt(entry.blocks));
      return `<li id="odv-fn-${safeId}" data-footnote-marker="${safeMarkerAttr}">${injectInlineFootnoteMarker(content, markerHtml)}</li>`;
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
  const documentMarkers = collectDocumentNoteMarkers(doc);
  const parts: string[] = [];
  if (footnotes.length > 0) {
    parts.push(
      `<aside class="odv-footnotes" aria-label="Footnotes"><h2 class="odv-notes-heading">Footnotes</h2><ol>${renderFootnoteListItems(footnotes, ctx, documentMarkers)}</ol></aside>`,
    );
  }
  if (endnotes.length > 0) {
    parts.push(
      `<aside class="odv-endnotes" aria-label="Endnotes"><h2 class="odv-notes-heading">Endnotes</h2><ol>${renderFootnoteListItems(endnotes, ctx, documentMarkers)}</ol></aside>`,
    );
  }
  return parts.join('');
}

function collectNoteMarkersFromBlocks(
  blocks: readonly BlockNode[],
  out: Map<string, string>,
): void {
  const walkInlines = (nodes: readonly import('@office-document-viewer/core').InlineNode[]): void => {
    for (const node of nodes) {
      if (node.kind === 'footnoteRef') {
        if (!out.has(node.noteId)) {
          out.set(node.noteId, node.marker);
        }
      } else if (node.kind === 'hyperlink') {
        walkInlines(node.children);
      }
    }
  };
  for (const block of blocks) {
    if (block.kind === 'paragraph') {
      walkInlines(block.children);
    } else if (block.kind === 'table') {
      for (const row of block.rows) {
        for (const cell of row.cells) {
          collectNoteMarkersFromBlocks(cell.blocks, out);
        }
      }
    }
  }
}

function collectDocumentNoteMarkers(doc: FlowDocumentIR): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const section of doc.sections) {
    collectNoteMarkersFromBlocks(section.blocks, out);
  }
  return out;
}

function renderPageFootnotes(
  footnoteIds: readonly string[],
  footnotes: FlowDocumentIR['footnotes'],
  ctx: RenderContext,
  options: {
    readonly position: 'pageBottom' | 'beneathText';
    readonly documentMarkers: ReadonlyMap<string, string>;
    readonly pageMarkers?: Readonly<Record<string, string>> | undefined;
    readonly page: { readonly pageNumber: number };
    readonly footnoteColumns?: number | undefined;
    readonly columnGapPt?: number | undefined;
  },
): string {
  if (footnoteIds.length === 0) {
    return '';
  }
  // Structural extras from the paginator (may land before that package's types rebuild).
  const pageExtras = options.page as {
    readonly pageNumber: number;
    readonly footnoteSlices?: Readonly<Record<string, readonly BlockNode[]>>;
    readonly footnoteContinuedIds?: readonly string[];
  };
  const pageSlices = pageExtras.footnoteSlices;
  const continuedSet = new Set(pageExtras.footnoteContinuedIds ?? []);
  const items = footnoteIds
    .map((id, index) => {
      const entry = footnotes[id];
      if (entry === undefined) {
        return '';
      }
      const isContinued = continuedSet.has(id);
      const blocksToRender = pageSlices?.[id] ?? entry.blocks;
      const marker = resolvedNoteMarker(id, index, options.documentMarkers, options.pageMarkers);
      const content = renderBlocks(blocksToRender, ctx);
      const safeId = escapeAttr(entry.id);
      const safeMarkerAttr = escapeAttr(marker);
      const markerHtml = isContinued
        ? ''
        : footnoteMarkerAnchorHtml(safeId, marker, firstNoteTextFontSizePt(blocksToRender));
      const body = injectInlineFootnoteMarker(content, markerHtml);
      const liId = isContinued
        ? `odv-fn-${safeId}-cont-${options.page.pageNumber}`
        : `odv-fn-${safeId}`;
      const continuedAttr = isContinued ? ' data-footnote-continued="true"' : '';
      return `<li id="${liId}" data-footnote-marker="${safeMarkerAttr}"${continuedAttr}>${body}</li>`;
    })
    .filter((item) => item.length > 0)
    .join('');
  if (items.length === 0) {
    return '';
  }
  const posClass =
    options.position === 'beneathText'
      ? 'odv-page-footnotes-beneath'
      : 'odv-page-footnotes-bottom';
  const continuedClass = continuedSet.size > 0 ? ' odv-page-footnotes-continued' : '';
  const fnCols = options.footnoteColumns !== undefined && options.footnoteColumns > 0 ? Math.floor(options.footnoteColumns) : undefined;
  const fnColsAttr = fnCols !== undefined ? ` data-footnote-columns="${fnCols}"` : '';
  const fnListStyle =
    fnCols !== undefined && fnCols > 1
      ? styleAttr({
          'column-count': String(fnCols),
          'column-gap': `${Number((options.columnGapPt ?? 18).toFixed(2))}pt`,
        })
      : '';
  return `<aside class="odv-footnotes odv-page-footnotes ${posClass}${continuedClass}" data-footnote-position="${options.position}"${fnColsAttr} aria-label="Footnotes"><h3 class="odv-visually-hidden">Footnotes</h3><ol${fnListStyle}>${items}</ol></aside>`;
}

type PageStartKind = 'soft' | 'hard';

function readPageStart(page: PaginatedPage): PageStartKind | undefined {
  if (!('pageStart' in page)) return undefined;
  const value = (page as PaginatedPage & { readonly pageStart?: unknown }).pageStart;
  return value === 'soft' || value === 'hard' ? value : undefined;
}

function readEndnotesAppendix(page: PaginatedPage): boolean {
  if (!('endnotesAppendix' in page)) return false;
  return (page as PaginatedPage & { readonly endnotesAppendix?: unknown }).endnotesAppendix === true;
}

function firstBodyBlock(page: PaginatedPage): BlockNode | undefined {
  if (page.slices !== undefined) {
    for (const slice of page.slices) {
      const block = slice.blocks[0];
      if (block !== undefined) return block;
    }
  }
  return page.blocks[0];
}

function blockHasPageBreakBefore(block: BlockNode | undefined): boolean {
  return block?.kind === 'paragraph' && block.pagination.pageBreakBefore === true;
}

function readSectionStart(page: PaginatedPage): boolean | undefined {
  if (!('sectionStart' in page)) return undefined;
  const value = (page as PaginatedPage & { readonly sectionStart?: unknown }).sectionStart;
  return typeof value === 'boolean' ? value : undefined;
}

/** ECMA-376 §17.3.1.33: suppress spaceBefore only on soft wrap-continuation pages. */
function pageStartDataAttrs(page: PaginatedPage, isFirstContentOfSection: boolean): string {
  const recorded = readPageStart(page);
  const recordedSection = readSectionStart(page);
  const isSectionStart =
    recordedSection === true ||
    (recordedSection === undefined && recorded === undefined && isFirstContentOfSection);
  const hardFromBlock = blockHasPageBreakBefore(firstBodyBlock(page));
  const isSoft =
    recorded === 'soft' ||
    (recorded === undefined && !isSectionStart && !hardFromBlock && page.pageNumber !== 1);
  const isHard = !isSoft;
  return (
    (isSectionStart ? ' data-section-start="true"' : '') +
    (isHard && (isSectionStart || hardFromBlock || recorded === 'hard')
      ? ' data-hard-page-start="true"'
      : '') +
    (isSoft ? ' data-soft-continuation="true"' : '')
  );
}

function renderPaginated(doc: PaginatedDocumentIR, ctx: RenderContext): string {
  const footnotes = doc.source.footnotes;
  const documentMarkers = collectDocumentNoteMarkers(doc.source);
  const sectionMap = new Map<string, DocumentSection>();
  const sectionIndexMap = new Map<string, number>();
  doc.source.sections.forEach((section, idx) => {
    sectionMap.set(section.id, section);
    sectionIndexMap.set(section.id, idx);
  });
  const sectionPageCounts = new Map<string, number>();
  const sectionHasContent = new Set<string>();

  const pages = doc.pages
    .map((page) => {
      const pageIndexInSection = sectionPageCounts.get(page.sectionId) ?? 0;
      sectionPageCounts.set(page.sectionId, pageIndexInSection + 1);
      const isFirstContentOfSection = page.blocks.length > 0 && !sectionHasContent.has(page.sectionId);
      if (page.blocks.length > 0) sectionHasContent.add(page.sectionId);

      const sourceSection = sectionMap.get(page.sectionId);
      if (pageIndexInSection === 0) {
        syncLineNumberingState(ctx, sourceSection?.pageSetup ?? page.pageSetup, 'section');
      }
      syncLineNumberingState(ctx, page.pageSetup, 'page');

      const savedPageNumber = ctx.pageNumber;
      const savedTotalPages = ctx.totalPages;
      const savedPageNumberFormat = ctx.pageNumberFormat;
      const savedPageFootnoteMarkers = ctx.pageFootnoteMarkers;
      const savedLineGridPitchPt = ctx.lineGridPitchPt;
      ctx.pageNumber = page.pageNumber;
      ctx.totalPages = page.totalPages;
      ctx.pageNumberFormat =
        sourceSection?.pageSetup.pageNumberFormat ?? page.pageSetup.pageNumberFormat;
      ctx.pageFootnoteMarkers = page.footnoteMarkers;
      const nextLineGridPitchPt = sourceSection?.pageSetup.lineGridPitchPt ?? page.pageSetup.lineGridPitchPt;
      if (nextLineGridPitchPt !== undefined) {
        ctx.lineGridPitchPt = nextLineGridPitchPt;
      } else {
        delete ctx.lineGridPitchPt;
      }

      const pageCtx: RenderContext = ctx;
      const finishAnchoredLayers = startAnchoredLayerCollection();
      const headerBlocks = selectHeaderFooterBlocks(
        sourceSection?.header,
        page.pageSetup,
        pageIndexInSection,
        page.pageNumber,
      );
      const footerBlocks = selectHeaderFooterBlocks(
        sourceSection?.footer,
        page.pageSetup,
        pageIndexInSection,
        page.pageNumber,
      );
      const header = renderHeaderFooter(headerBlocks, pageCtx, 'odv-header');
      const footer = renderHeaderFooter(footerBlocks, pageCtx, 'odv-footer');
      const hdrBand =
        header !== '' &&
        headerFooterFitsMarginBand(
          headerBlocks,
          page.pageSetup.marginsPt.top - page.pageSetup.headerDistancePt,
        );
      const ftrBand =
        footer !== '' &&
        headerFooterFitsMarginBand(
          footerBlocks,
          page.pageSetup.marginsPt.bottom - page.pageSetup.footerDistancePt,
        );

      // ECMA-376 Part 1 §17.6.11 (`wml-sections-pages.json`): compact DOCX headers/footers live
      // inside the margin band when they fit, and push the body margin inward when actual header
      // or footer height exceeds `margin - edgeDistance` (ODF already folds this into marginsPt).
      let effectivePageSetup = page.pageSetup;
      if (doc.source.format === 'docx') {
        const defaultHfFontPt = 10;
        let nextTop = page.pageSetup.marginsPt.top;
        let nextBottom = page.pageSetup.marginsPt.bottom;
        if (hdrBand) {
          const estHdr = estimateCompactHeaderFooterHeightPt(headerBlocks, defaultHfFontPt);
          const neededTop = page.pageSetup.headerDistancePt + estHdr;
          if (neededTop > nextTop) {
            nextTop = Math.round(neededTop * 100) / 100;
          }
        }
        if (ftrBand) {
          const estFtr = estimateCompactHeaderFooterHeightPt(footerBlocks, defaultHfFontPt);
          const neededBottom = page.pageSetup.footerDistancePt + estFtr;
          if (neededBottom > nextBottom) {
            nextBottom = Math.round(neededBottom * 100) / 100;
          }
        }
        if (nextTop !== page.pageSetup.marginsPt.top || nextBottom !== page.pageSetup.marginsPt.bottom) {
          effectivePageSetup = {
            ...page.pageSetup,
            marginsPt: {
              ...page.pageSetup.marginsPt,
              top: nextTop,
              bottom: nextBottom,
            },
          };
        }
      }

      const pageBoxStyle = withPageMarginVars(sectionPageBoxStyle('paginated', effectivePageSetup, ctx), page.pageSetup);
      const bodyAlignCss =
        page.pageSetup.verticalAlign === 'center'
          ? 'display: flex; flex-direction: column; justify-content: center; flex: 1 0 auto'
          : page.pageSetup.verticalAlign === 'bottom'
            ? 'display: flex; flex-direction: column; justify-content: flex-end; flex: 1 0 auto'
            : page.pageSetup.verticalAlign === 'both'
              ? 'display: flex; flex-direction: column; justify-content: space-between; flex: 1 0 auto'
              : '';
      const footnotePosition: 'pageBottom' | 'beneathText' =
        page.footnotePosition ??
        page.pageSetup.footnotePosition ??
        sourceSection?.pageSetup.footnotePosition ??
        'pageBottom';
      const explicitFootnoteColumns =
        page.pageSetup.footnoteColumns ?? sourceSection?.pageSetup.footnoteColumns;
      const footnotesHtml = renderPageFootnotes(page.footnoteIds, footnotes, pageCtx, {
        position: footnotePosition,
        documentMarkers,
        pageMarkers: page.footnoteMarkers,
        page,
        footnoteColumns: explicitFootnoteColumns,
        columnGapPt: page.pageSetup.columnGapPt ?? sourceSection?.pageSetup.columnGapPt,
      });
      const colFnSliceIdx =
        footnotesHtml !== '' &&
        (explicitFootnoteColumns === undefined || explicitFootnoteColumns <= 0) &&
        page.slices !== undefined
          ? page.slices.findIndex(
              (s) => s.columnFootnoteSplitIndex !== undefined && s.pageSetup.columns > 1,
            )
          : -1;
      const endnoteAppendixEntries = readEndnotesAppendix(page)
        ? Object.values(footnotes).filter((entry) => entry.kind === 'endnote')
        : [];
      const bodyContentHtml = withBodyLineNumbers(ctx, () =>
        endnoteAppendixEntries.length > 0
          ? `<aside class="odv-endnotes" aria-label="Endnotes"><h2 class="odv-notes-heading">Endnotes</h2><ol>${renderFootnoteListItems(endnoteAppendixEntries, pageCtx, documentMarkers)}</ol></aside>`
          : page.slices !== undefined && page.slices.length > 0
          ? page.slices
              .map((slice, idx) => {
                if (idx === colFnSliceIdx && slice.columnFootnoteSplitIndex !== undefined) {
                  const cols = Math.max(2, Math.floor(slice.pageSetup.columns));
                  const gapPt = slice.pageSetup.columnGapPt ?? 24;
                  const splitAt = slice.columnFootnoteSplitIndex;
                  const col1Body = renderBlocks(slice.blocks.slice(0, splitAt), pageCtx);
                  const restBody = renderBlocks(slice.blocks.slice(splitAt), pageCtx);
                  const gapStr = `${Number(gapPt.toFixed(2))}pt`;
                  const gridStyle = `grid-template-columns: repeat(${cols}, minmax(0, 1fr)); column-gap: ${gapStr}`;
                  const restStyle =
                    cols > 2
                      ? ` style="grid-column: 2 / -1; column-count: ${cols - 1}; column-gap: ${gapStr}"`
                      : '';
                  const colFootnotes = footnotesHtml.replace(
                    'class="odv-footnotes"',
                    'class="odv-footnotes odv-footnotes-col"',
                  );
                  return `<div class="odv-section-body odv-multicol-fn-grid"${styleAttr(cssDeclToRecord(gridStyle))}><div class="odv-multicol-fn-col1"><div class="odv-multicol-fn-col1-body">${col1Body}</div>${colFootnotes}</div><div class="odv-multicol-fn-rest"${restStyle}>${restBody}</div></div>`;
                }
                const sliceColumns = sectionColumnsStyle(slice.pageSetup, 'paginated');
                const sliceBody = renderBlocks(slice.blocks, pageCtx);
                return `<div class="odv-section-body"${styleAttr(cssDeclToRecord(sliceColumns))}>${sliceBody}</div>`;
              })
              .join('')
          : (() => {
              const columnsStyle = sectionColumnsStyle(page.pageSetup, 'paginated');
              const bodyContent = renderBlocks(page.blocks, pageCtx);
              return `<div class="odv-section-body"${styleAttr(cssDeclToRecord(columnsStyle))}>${bodyContent}</div>`;
            })(),
      );
      const bodyWrapper = `<div class="odv-page-body"${bodyAlignCss ? styleAttr(cssDeclToRecord(bodyAlignCss)) : ''}>${bodyContentHtml}</div>`;
      const pageFootnotesHtml = colFnSliceIdx >= 0 ? '' : footnotesHtml;
      const sectionIndex = sectionIndexMap.get(page.sectionId);
      const sectionIndexAttr = sectionIndex !== undefined ? ` data-section-index="${sectionIndex}"` : '';
      const startAttrs = pageStartDataAttrs(page, isFirstContentOfSection);
      const bandAttrs =
        (hdrBand ? ' data-hdr-band="true"' : '') + (ftrBand ? ' data-ftr-band="true"' : '');
      const anchoredLayers = finishAnchoredLayers();
      const pageHtml = `<div class="odv-page" role="region" data-page-number="${page.pageNumber}" data-total-pages="${page.totalPages}"${sectionIndexAttr}${bandAttrs}${startAttrs} aria-label="Page ${page.pageNumber} of ${page.totalPages}"${styleAttr(
        cssDeclToRecord(pageBoxStyle),
      )}>${header}${bodyWrapper}${pageFootnotesHtml}${footer}${anchoredLayers}</div>`;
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
      if (savedPageFootnoteMarkers === undefined) {
        delete ctx.pageFootnoteMarkers;
      } else {
        ctx.pageFootnoteMarkers = savedPageFootnoteMarkers;
      }
      if (savedLineGridPitchPt === undefined) {
        delete ctx.lineGridPitchPt;
      } else {
        ctx.lineGridPitchPt = savedLineGridPitchPt;
      }
      return pageHtml;
    })
    .join('');

  const endnotes = Object.values(footnotes).filter((entry) => entry.kind === 'endnote');
  const endnotesPaginatedOnPages = doc.pages.some((page) => readEndnotesAppendix(page));
  const endnotesHtml =
    endnotes.length > 0 && !endnotesPaginatedOnPages
      ? `<aside class="odv-endnotes" aria-label="Endnotes"><h2 class="odv-notes-heading">Endnotes</h2><ol>${renderFootnoteListItems(endnotes, ctx, documentMarkers)}</ol></aside>`
      : '';
  const collapsePage1TopAttr =
    doc.source.format === 'odt' && doc.source.compat?.addParaTableSpacingAtStart === false
      ? ' data-collapse-page1-top="true"'
      : '';
  return `<div class="odv-mode-paginated"${collapsePage1TopAttr}${langAttr(doc.source.metadata.language)}>${pages}${endnotesHtml}</div>`;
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

  const sectionIndexMap = new Map<string, number>();
  doc.sections.forEach((s, idx) => sectionIndexMap.set(s.id, idx));

  if (mode === 'page-sheet') {
    const groups = groupContinuousSections(doc.sections);
    const documentMarkers = collectDocumentNoteMarkers(doc);
    const allFootnotes = Object.values(doc.footnotes).filter((entry) => entry.kind === 'footnote');
    const allEndnotes = Object.values(doc.footnotes).filter((entry) => entry.kind === 'endnote');
    const emittedFootnoteIds = new Set<string>();

    const sections = groups
      .map((group, groupIndex) => {
        const primary = group[0]!;
        const groupMarkers = new Map<string, string>();
        for (const section of group) {
          collectNoteMarkersFromBlocks(section.blocks, groupMarkers);
        }
        const groupFootnoteIds: string[] = [];
        for (const noteId of groupMarkers.keys()) {
          const entry = doc.footnotes[noteId];
          if (entry !== undefined && entry.kind === 'footnote' && !emittedFootnoteIds.has(noteId)) {
            emittedFootnoteIds.add(noteId);
            groupFootnoteIds.push(noteId);
          }
        }
        const isLastGroup = groupIndex === groups.length - 1;
        if (isLastGroup) {
          for (const entry of allFootnotes) {
            if (!emittedFootnoteIds.has(entry.id)) {
              emittedFootnoteIds.add(entry.id);
              groupFootnoteIds.push(entry.id);
            }
          }
        }
        const footnotePosition = primary.pageSetup.footnotePosition ?? 'pageBottom';
        const sectionFootnotesHtml = renderPageFootnotes(groupFootnoteIds, doc.footnotes, ctx, {
          position: footnotePosition,
          documentMarkers,
          page: { pageNumber: groupIndex + 1 },
        });
        const sectionEndnotesHtml =
          isLastGroup && allEndnotes.length > 0
            ? `<aside class="odv-endnotes" aria-label="Endnotes"><h2 class="odv-notes-heading">Endnotes</h2><ol>${renderFootnoteListItems(allEndnotes, ctx, documentMarkers)}</ol></aside>`
            : '';
        return renderGroupedFlowSections(
          group,
          sectionIndexMap.get(primary.id) ?? 0,
          mode,
          ctx,
          `${sectionFootnotesHtml}${sectionEndnotesHtml}`,
        );
      })
      .join('');
    const comments = renderComments(doc, ctx);
    return `<div class="${modeClass}"${langAttr(doc.metadata.language)}>${sections}${comments}</div>`;
  }

  const sections = doc.sections.map((s, idx) => renderFlowSection(s, idx, mode, ctx)).join('');
  const footnotes = renderFootnotes(doc, ctx);
  const comments = renderComments(doc, ctx);
  return `<div class="${modeClass}"${langAttr(doc.metadata.language)}>${sections}${footnotes}${comments}</div>`;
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

function formatPrintPt(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0pt';
  return `${Number(value.toFixed(2))}pt`;
}

/**
 * Generates dynamic `@media print` `@page` rules for flow sections (preserving per-section portrait/landscape
 * dimensions and margins via named `@page odv-sec-<idx>` rules) and presentation slide dimensions.
 */
export function buildPrintPageCss(doc: OfficeDocumentIR): string {
  if (doc.kind === 'presentation') {
    const w = formatPrintPt(doc.slideWidthPt);
    const h = formatPrintPt(doc.slideHeightPt);
    return `@media print {\n  @page { size: ${w} ${h}; margin: 0; }\n}`;
  }
  if (doc.kind === 'pdf') {
    const first = doc.pages[0];
    if (first === undefined) {
      return '';
    }
    const w = formatPrintPt(first.widthPt);
    const h = formatPrintPt(first.heightPt);
    return `@media print {\n  @page { size: ${w} ${h}; margin: 0; }\n}`;
  }
  if (doc.sections.length === 0) {
    return '';
  }
  const rules: string[] = [];
  const seen = new Map<string, number>();

  doc.sections.forEach((section, idx) => {
    const ps = section.pageSetup;
    const w = formatPrintPt(ps.widthPt);
    const h = formatPrintPt(ps.heightPt);
    const m = ps.marginsPt;
    const margin = `${formatPrintPt(m.top)} ${formatPrintPt(m.right)} ${formatPrintPt(m.bottom)} ${formatPrintPt(m.left)}`;
    const key = `${w}|${h}|${margin}`;
    let pageIdx = seen.get(key);
    if (pageIdx === undefined) {
      pageIdx = idx;
      seen.set(key, pageIdx);
      if (idx === 0) {
        rules.push(`  @page { size: ${w} ${h}; margin: ${margin}; }`);
      }
      rules.push(`  @page odv-sec-${pageIdx} { size: ${w} ${h}; margin: ${margin}; }`);
    }
    rules.push(`  .odv-section[data-section-index="${idx}"], .odv-page[data-section-index="${idx}"] { page: odv-sec-${pageIdx}; }`);
  });

  return `@media print {\n${rules.join('\n')}\n}`;
}

export function renderDocumentToHtml(
  doc: OfficeDocumentIR,
  options: RenderOptions = {},
): RenderHtmlResult {
  const theme = options.theme ?? (options.highContrast ? 'high-contrast' : 'light');
  const printPageCss = buildPrintPageCss(doc);
  const baseCss = getBaseStylesheet(theme);
  const css = printPageCss.length > 0 ? `${baseCss}\n${printPageCss}` : baseCss;
  const ctx = createContext(doc, options, theme);
  if (doc.kind === 'flow') {
    ctx.knownNoteIds = new Set(Object.keys(doc.footnotes));
    ctx.seenNoteRefCounts = new Map();
  }

  const dyslexia = (options as RenderOptions & { readonly dyslexia?: boolean }).dyslexia === true;
  const mode = options.mode ?? 'reflow';
  let html: string;
  if (doc.kind === 'flow') {
    html = renderFlowDocument(doc, options, ctx);
  } else if (doc.kind === 'pdf') {
    const inner = renderPdfDocumentToHtml(doc, options, ctx.assetUrls);
    html = `<div class="odv-root" data-mode="${escapeAttr(mode)}" data-theme="${escapeAttr(theme)}" data-dyslexia="${dyslexia ? 'true' : 'false'}" data-format="pdf">${inner}</div>`;
  } else {
    html = renderPresentation(doc, ctx);
  }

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
