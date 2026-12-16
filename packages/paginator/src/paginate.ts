import {
  formatNumber,
  type BlockNode,
  type DocumentSection,
  type FlowDocumentIR,
  type FootnoteEntry,
  type InlineNode,
  type PageSetup,
  type ParagraphBlock,
  type TableBlock,
  type TableRow,
} from '@office-document-viewer/core';
import type {
  LineHeightContext,
  MeasureAdapter,
  PaginatedDocumentIR,
  PaginatedPage,
  PaginatedSectionSlice,
  PaginateOptions,
} from './types.js';
import {
  adjacentParagraphSpacingReductionPt,
  resolveTableColumnWidths,
  splitParagraphAtPlainOffset,
  topOfPageSpaceBeforeReductionPt,
} from './heuristicMeasure.js';
import {
  isCaptionLabelParagraph,
  paragraphPlainText,
  splitParagraphAtLines,
  splitParagraphBeforeFirstInlineImage,
} from './splitParagraph.js';

/** Safety floor for the usable content height of a page (1 inch). */
export const MIN_CONTENT_HEIGHT_PT = 72;

/** Vertical space reserved for the footnote separator rule + gap above the first footnote on a page. */
export const FOOTNOTE_SEPARATOR_HEIGHT_PT = 12;

/**
 * Per-footnote reserve so heuristic pagination stays at or below Chromium line-wrap height (§17.11).
 */
export const FOOTNOTE_MEASURE_SAFETY_PT = 10;

function footnoteSeparatorOverhead(existingCount: number, addedCount: number): number {
  return existingCount === 0 && addedCount > 0 ? FOOTNOTE_SEPARATOR_HEIGHT_PT : 0;
}

function buildPerPageFootnoteMarkers(
  fnIds: readonly string[],
  pageSetup: PageSetup,
  customMarkedIds: ReadonlySet<string>,
): Readonly<Record<string, string>> | undefined {
  if (fnIds.length === 0 || pageSetup.footnoteRestart !== 'eachPage') return undefined;
  const start = pageSetup.footnoteStart ?? 1;
  const fmt = pageSetup.footnoteNumFmt ?? 'decimal';
  const markers: Record<string, string> = {};
  let seq = 0;
  for (const id of fnIds) {
    if (customMarkedIds.has(id)) continue;
    markers[id] = formatNumber(start + seq, fmt);
    seq++;
  }
  return Object.keys(markers).length > 0 ? markers : undefined;
}

export interface ContentBox {
  readonly widthPt: number;
  readonly heightPt: number;
}

/** Exact content box of a page: page size minus margins; height clamped to a safety floor. */
export function computeContentBox(setup: PageSetup): ContentBox {
  const widthPt = Math.max(
    1,
    sane(setup.widthPt) - sane(setup.marginsPt.left) - sane(setup.marginsPt.right),
  );
  const heightPt = Math.max(
    MIN_CONTENT_HEIGHT_PT,
    sane(setup.heightPt) - sane(setup.marginsPt.top) - sane(setup.marginsPt.bottom),
  );
  return { widthPt, heightPt };
}

/** Optional numeric ODF `fo:orphans` / `fo:widows` carried on pagination hints. */
export type ParagraphSplitHints = {
  readonly keepLines?: boolean | undefined;
  readonly widowControl?: boolean | undefined;
  readonly orphans?: number | undefined;
  readonly widows?: number | undefined;
};

/** ECMA-376 / Word practical line-count bounds for numeric `orphans` / `widows`. */
const MAX_ORPHAN_WIDOW_LINES = 16;

function finiteLineCount(n: number | undefined): number | undefined {
  if (n === undefined || !Number.isFinite(n)) return undefined;
  return Math.min(MAX_ORPHAN_WIDOW_LINES, Math.max(1, Math.floor(n)));
}

/** Resolves orphan/widow minima; unconstrained matches `widowControl === false` with no numeric counts. */
export function resolveOrphanWidowLimits(hints: ParagraphSplitHints): {
  readonly orphanMin: number;
  readonly widowMin: number;
  readonly unconstrained: boolean;
} {
  const orphans = finiteLineCount(hints.orphans);
  const widows = finiteLineCount(hints.widows);
  if (orphans === undefined && widows === undefined) {
    if (hints.widowControl === false) return { orphanMin: 1, widowMin: 1, unconstrained: true };
    return { orphanMin: 2, widowMin: 2, unconstrained: false };
  }
  return { orphanMin: orphans ?? 2, widowMin: widows ?? 2, unconstrained: false };
}

/**
 * Plans a line-level split of a paragraph that does not fit into `remainingPt`.
 * Returns how many leading lines stay on the current page: `0` means "move the whole
 * paragraph to the next page"; `lineHeightsPt.length` means "everything fits".
 * Honours `keepLines` and widow/orphan control (>= 2 lines on each side, or numeric
 * `orphans` / `widows` when present). A paragraph shorter than `orphans + widows`
 * is kept intact.
 */
export function planParagraphSplit(
  lineHeightsPt: readonly number[],
  remainingPt: number,
  hints: ParagraphSplitHints,
): number {
  const total = lineHeightsPt.reduce((a, b) => a + b, 0);
  if (total <= remainingPt) return lineHeightsPt.length;
  if (hints.keepLines === true) return 0;
  const { orphanMin, widowMin, unconstrained } = resolveOrphanWidowLimits(hints);
  const minTogether = unconstrained ? 4 : orphanMin + widowMin;
  if (lineHeightsPt.length < minTogether) return 0;
  let fit = 0;
  let acc = 0;
  for (const h of lineHeightsPt) {
    if (acc + h > remainingPt) break;
    acc += h;
    fit++;
  }
  if (unconstrained) return fit;
  const first = Math.min(fit, lineHeightsPt.length - widowMin);
  return first >= orphanMin ? first : 0;
}

type Item = { readonly kind: 'block'; readonly block: BlockNode } | { readonly kind: 'break' };

interface DraftPage {
  readonly pageNumber: number;
  readonly sectionId: string;
  readonly pageSetup: PageSetup;
  readonly blocks: readonly BlockNode[];
  readonly footnoteIds: readonly string[];
  readonly footnotePosition?: 'pageBottom' | 'beneathText';
  readonly footnoteMarkers?: Readonly<Record<string, string>>;
  readonly slices?: readonly PaginatedSectionSlice[];
  /**
   * How this page began. Soft wrap-continuation pages drop `w:spacing/@w:before`;
   * section-start and explicit page-break pages keep it (ECMA-376 Part 1 §17.3.1.33).
   */
  readonly pageStart?: 'soft' | 'hard';
  /** First content page of this section (`w:sectPr`), excluding odd/even blank verso sheets. */
  readonly sectionStart?: boolean;
  /** End-of-document endnotes (§17.11.6), emitted on dedicated page(s). */
  readonly endnotesAppendix?: boolean;
}

const PAGE_GEOMETRY_EPS_PT = 0.5;

/**
 * Whether two sections share one physical sheet. ECMA-376 Part 1 §17.6.22 (`w:type=continuous`)
 * says the section begins on the same page as the previous one with no geometry exception; only a
 * change of sheet (§17.6.13 `w:pgSz` width, height or orientation) forces a new physical page.
 * Margin-only changes (§17.6.11) take effect inside the continued page, so they do not split it.
 */
function sheetGeometryMatches(a: PageSetup, b: PageSetup): boolean {
  const m = (x: number, y: number) => Math.abs(x - y) <= PAGE_GEOMETRY_EPS_PT;
  return m(a.widthPt, b.widthPt) && m(a.heightPt, b.heightPt) && a.orientation === b.orientation;
}

interface ColumnLayout {
  readonly contentW: number;
  readonly cols: number;
  readonly colWidth: number;
  readonly verticalScale: number;
}

function columnLayout(setup: PageSetup, contentBox: ContentBox): ColumnLayout {
  const cols = Math.max(1, Math.floor(setup.columns));
  const gap = setup.columnGapPt ?? 24;
  const colWidth = Math.max(72, (contentBox.widthPt - gap * (cols - 1)) / cols);
  return {
    contentW: contentBox.widthPt,
    cols,
    colWidth,
    verticalScale: cols > 1 ? 1 / cols : 1,
  };
}

/**
 * Usable scaled flow height on a page. In N>1 column sections, footnotes reserve space only in
 * column 1 (ECMA-376 §17.11.12); columns 2..N still use the full margin-box height, so the
 * scaled `used` budget gains back (fnUsed * (cols - 1)) / cols of the page height.
 */
function multiColumnFlowBudgetPt(contentH: number, fnUsed: number, cols: number): number {
  if (cols <= 1 || fnUsed <= 0) return contentH;
  return contentH + (fnUsed * (cols - 1)) / cols;
}

function measureSliceFlowHeightPt(
  slice: PaginatedSectionSlice,
  measure: MeasureAdapter,
  doc: FlowDocumentIR,
): number {
  const contentBox = computeContentBox(slice.pageSetup);
  const layout = columnLayout(slice.pageSetup, contentBox);
  const ctx = buildLineHeightCtx(slice.pageSetup, doc, false);
  let prevPara: ParagraphBlock | null = null;
  let used = 0;
  for (const b of slice.blocks) {
    let bh =
      b.kind === 'pageBreak'
        ? 0
        : sane(
            measure.measureBlockHeightPt(
              b,
              b.kind === 'paragraph' ? layout.colWidth : layout.contentW,
              ctx,
            ),
          );
    if (b.kind === 'paragraph' && layout.cols > 1) bh *= layout.verticalScale;
    if (b.kind === 'paragraph') {
      bh = Math.max(
        0,
        bh -
          adjacentParagraphSpacingReductionPt(prevPara, b, doc.format) *
            (layout.cols > 1 ? layout.verticalScale : 1),
      );
      prevPara = b;
    } else {
      prevPara = null;
    }
    used += bh;
  }
  return used;
}

interface ContinuationState {
  readonly pageNumber: number;
  readonly sectionId: string;
  readonly pageSetup: PageSetup;
  readonly pageBlocks: BlockNode[];
  readonly slices: PaginatedSectionSlice[];
  readonly used: number;
  readonly fnUsed: number;
  readonly fnIds: string[];
}

interface Numbering {
  next: number;
}

function sane(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function collectInlineFootnotes(nodes: readonly InlineNode[], out: string[]): void {
  for (const n of nodes) {
    if (n.kind === 'footnoteRef') {
      if (n.noteKind === 'footnote') out.push(n.noteId);
    } else if (n.kind === 'hyperlink') {
      collectInlineFootnotes(n.children, out);
    } else if (n.kind === 'ruby') {
      collectInlineFootnotes(n.base, out);
    }
  }
}

function collectCustomMarkedInlines(nodes: readonly InlineNode[], out: Set<string>): void {
  for (const n of nodes) {
    if (n.kind === 'footnoteRef') {
      if (n.noteKind === 'footnote' && (n.customMark === true || n.marker === '')) {
        out.add(n.noteId);
      }
    } else if (n.kind === 'hyperlink') {
      collectCustomMarkedInlines(n.children, out);
    } else if (n.kind === 'ruby') {
      collectCustomMarkedInlines(n.base, out);
    }
  }
}

function collectCustomMarkedBlocks(blocks: readonly BlockNode[], out: Set<string>): void {
  for (const block of blocks) {
    if (block.kind === 'paragraph') {
      collectCustomMarkedInlines(block.children, out);
    } else if (block.kind === 'table') {
      for (const row of block.rows) {
        for (const cell of row.cells) {
          collectCustomMarkedBlocks(cell.blocks, out);
        }
      }
    }
  }
}

function collectCustomMarkedFootnotes(doc: FlowDocumentIR): ReadonlySet<string> {
  const out = new Set<string>();
  for (const section of doc.sections) {
    collectCustomMarkedBlocks(section.blocks, out);
  }
  return out;
}

const MAX_FOOTNOTE_CONTINUATION_PAGES = 64;

interface PendingFootnoteContinuation {
  readonly id: string;
  readonly blocks: readonly BlockNode[];
  readonly isContinuation: boolean;
}

function buildLineHeightCtx(
  pageSetup: PageSetup,
  doc: FlowDocumentIR,
  atPageTop: boolean,
): LineHeightContext {
  const suppressCompat =
    doc.compat?.suppressTopSpacing === true || doc.compat?.suppressTopSpacingWP === true;
  return {
    suppressTopAutoLeading: atPageTop && suppressCompat,
    documentFormat: doc.format,
    columns: Math.max(1, Math.floor(pageSetup.columns)),
    ...(pageSetup.lineGridPitchPt !== undefined
      ? { lineGridPitchPt: pageSetup.lineGridPitchPt }
      : {}),
    ...(doc.compat?.noLeading === true ? { noLeading: true } : {}),
  };
}

/** Prefer a wrap-accurate split; fall back to the proportional character guess. */
function splitParagraphForPage(
  paragraph: ParagraphBlock,
  linesToKeep: number,
  totalLines: number,
  measure: MeasureAdapter,
  widthPt: number,
  ctx?: LineHeightContext,
): [ParagraphBlock, ParagraphBlock] | null {
  const offsets = measure.measureParagraphWrapOffsets?.(paragraph, widthPt, ctx);
  if (offsets !== undefined && linesToKeep > 0 && linesToKeep < offsets.length - 1) {
    const cut = offsets[linesToKeep];
    if (cut !== undefined && cut > 0) {
      const parts = splitParagraphAtPlainOffset(paragraph, cut);
      if (parts !== null) return parts;
    }
  }
  return splitParagraphAtLines(paragraph, linesToKeep, totalLines);
}

function measureFootnoteBlocksHeight(
  blocks: readonly BlockNode[],
  measure: MeasureAdapter,
  widthPt: number,
  lineHeightCtx: LineHeightContext,
): number {
  let total = 0;
  let blockCount = 0;
  for (const b of blocks) {
    if (b.kind !== 'pageBreak') {
      total += sane(measure.measureBlockHeightPt(b, widthPt, lineHeightCtx));
      blockCount += 1;
    }
  }
  if (blockCount === 0) {
    return total;
  }
  return total + FOOTNOTE_MEASURE_SAFETY_PT;
}

function splitFootnoteBlocks(
  blocks: readonly BlockNode[],
  budgetPt: number,
  measure: MeasureAdapter,
  widthPt: number,
  mustMakeProgress: boolean,
  lineHeightCtx: LineHeightContext,
): { head: readonly BlockNode[]; tail: readonly BlockNode[] } {
  const head: BlockNode[] = [];
  let accH = 0;
  let idx = 0;
  while (idx < blocks.length) {
    const b = blocks[idx]!;
    const bH = b.kind === 'pageBreak' ? 0 : sane(measure.measureBlockHeightPt(b, widthPt, lineHeightCtx));
    if (accH + bH > budgetPt) break;
    head.push(b);
    accH += bH;
    idx++;
  }

  if (idx >= blocks.length) {
    return { head: blocks, tail: [] };
  }

  const nextBlock = blocks[idx]!;
  const remaining = Math.max(0, budgetPt - accH);
  if (nextBlock.kind === 'paragraph') {
    const lineHeights = measure.measureParagraphLineHeightsPt(nextBlock, widthPt, lineHeightCtx).map(sane);
    if (lineHeights.length >= 2) {
      let k = 0;
      let lineAcc = 0;
      for (const lh of lineHeights) {
        if (lineAcc + lh > remaining) break;
        lineAcc += lh;
        k++;
      }
      if (k < 2 && head.length === 0 && mustMakeProgress) {
        k = Math.min(2, lineHeights.length - 1);
      }
      if (k >= 2 && k < lineHeights.length) {
        const pieces = splitParagraphForPage(
          nextBlock,
          k,
          lineHeights.length,
          measure,
          widthPt,
          lineHeightCtx,
        );
        if (pieces !== null) {
          return {
            head: [...head, pieces[0]],
            tail: [pieces[1], ...blocks.slice(idx + 1)],
          };
        }
      }
    }
  }

  if (head.length === 0 && mustMakeProgress) {
    return {
      head: [nextBlock],
      tail: blocks.slice(idx + 1),
    };
  }

  return {
    head,
    tail: blocks.slice(idx),
  };
}

function collectBlockFootnotes(block: BlockNode, out: string[]): void {
  if (block.kind === 'paragraph') {
    collectInlineFootnotes(block.children, out);
  } else if (block.kind === 'table') {
    for (const row of block.rows) collectRowFootnotes(row, out);
  }
}

function collectRowFootnotes(row: TableRow, out: string[]): void {
  for (const cell of row.cells) {
    for (const b of cell.blocks) collectBlockFootnotes(b, out);
  }
}

function hasPageBreak(p: ParagraphBlock): boolean {
  return p.children.some((c) => c.kind === 'break' && c.breakType === 'page');
}

/** Paragraph with no visible text (Word/LibreOffice drop these after soft overflow at page tops). */
function isOverflowAbsorbableEmptyParagraph(p: ParagraphBlock): boolean {
  if (p.pagination.pageBreakBefore === true) return false;
  if ((p.style.spaceBeforePt ?? 0) > 0 || (p.style.spaceAfterPt ?? 0) > 0) return false;
  if (p.children.length === 0) return true;
  return p.children.every((c) => {
    if (c.kind === 'text') return c.text.length === 0;
    if (c.kind === 'bookmark') return true;
    return false;
  });
}

function paragraphHasFigureImage(p: ParagraphBlock): boolean {
  return p.children.some((c) => {
    if (c.kind === 'image') return true;
    if (c.kind === 'hyperlink') return c.children.some((child) => child.kind === 'image');
    return false;
  });
}

function isCaptionClusterSpacer(p: ParagraphBlock): boolean {
  if (p.headingLevel !== undefined || p.list !== undefined) return false;
  if (p.pagination.pageBreakBefore === true) return false;
  if (paragraphHasFigureImage(p)) return false;
  const t = paragraphPlainText(p).replace(/\s+/g, ' ').trim();
  if (t.length === 0) return true;
  return p.style.alignment === 'center' && t.length <= 160;
}

/**
 * Exclusive end index of a keepNext chain or a caption→table/figure cluster starting at `start`.
 * ECMA-376 §17.3.1.14 `w:keepNext` glues a caption to the following table; IEEE-style
 * `TABLE I` labels without keepNext still stay with the following table or figure image.
 */
function keepWithNextExclusiveEnd(blocks: readonly BlockNode[], start: number): number {
  const first = blocks[start];
  if (first === undefined || first.kind !== 'paragraph') return start + 1;

  if (first.pagination.keepNext === true) {
    let end = start + 1;
    let cur: BlockNode = first;
    while (cur.kind === 'paragraph' && cur.pagination.keepNext === true && end < blocks.length) {
      const next = blocks[end];
      if (next === undefined) break;
      if (next.kind === 'pageBreak') break;
      if (next.kind === 'paragraph' && next.pagination.pageBreakBefore === true) break;
      end += 1;
      cur = next;
    }
    return end;
  }

  if (!isCaptionLabelParagraph(first)) return start + 1;
  let j = start + 1;
  while (j < blocks.length && j - start <= 8) {
    const n = blocks[j];
    if (n === undefined || n.kind === 'pageBreak') break;
    if (n.kind === 'paragraph' && n.pagination.pageBreakBefore === true) break;
    if (n.kind === 'table' || (n.kind === 'paragraph' && paragraphHasFigureImage(n))) {
      return j + 1;
    }
    if (n.kind === 'paragraph' && isCaptionClusterSpacer(n)) {
      j += 1;
      continue;
    }
    break;
  }
  return start + 1;
}

/** Splits a paragraph at its inline page breaks into pieces separated by `break` items. */
function expandParagraph(p: ParagraphBlock, out: Item[]): void {
  const segments: InlineNode[][] = [[]];
  for (const child of p.children) {
    if (child.kind === 'break' && child.breakType === 'page') segments.push([]);
    else segments[segments.length - 1]!.push(child);
  }
  const nonEmptyCount = segments.filter((s) => s.length > 0).length;
  const { pageBreakBefore, keepNext, ...restHints } = p.pagination;
  let emitted = 0;
  segments.forEach((children, segIdx) => {
    if (segIdx > 0) out.push({ kind: 'break' });
    if (children.length === 0) return;
    const first = emitted === 0;
    const last = emitted === nonEmptyCount - 1;
    const piece: ParagraphBlock = {
      ...p,
      ...(p.id !== undefined && !first ? { id: `${p.id}#${emitted}` } : {}),
      children,
      pagination: {
        ...restHints,
        ...(first && pageBreakBefore !== undefined ? { pageBreakBefore } : {}),
        ...(last && keepNext !== undefined ? { keepNext } : {}),
      },
    };
    emitted++;
    out.push({ kind: 'block', block: piece });
  });
}

function expandBlocks(blocks: readonly BlockNode[]): Item[] {
  const items: Item[] = [];
  for (const b of blocks) {
    if (b.kind === 'pageBreak') items.push({ kind: 'break' });
    else if (b.kind === 'paragraph' && hasPageBreak(b)) expandParagraph(b, items);
    else items.push({ kind: 'block', block: b });
  }
  return items;
}

function measureUsedOnPage(
  blocks: readonly BlockNode[],
  setup: PageSetup,
  measure: MeasureAdapter,
  doc: FlowDocumentIR,
): { used: number; fnUsed: number; fnIds: string[] } {
  const { heightPt: contentH } = computeContentBox(setup);
  const layout = columnLayout(setup, computeContentBox(setup));
  const fnLineHeightCtx = buildLineHeightCtx(setup, doc, false);
  const heightCache = new Map<BlockNode, number>();
  const blockHLocal = (b: BlockNode, atTop: boolean): number => {
    const cacheKey = atTop ? null : b;
    let h = cacheKey !== null ? heightCache.get(cacheKey) : undefined;
    if (h === undefined) {
      if (b.kind === 'pageBreak') h = 0;
      else {
        const w = b.kind === 'paragraph' ? layout.colWidth : layout.contentW;
        const ctx = buildLineHeightCtx(setup, doc, atTop);
        h = sane(measure.measureBlockHeightPt(b, w, ctx));
        if (b.kind === 'paragraph' && layout.cols > 1) h *= layout.verticalScale;
      }
      if (cacheKey !== null) heightCache.set(cacheKey, h);
    }
    return h;
  };
  const fnCache = new Map<string, number>();
  const fnWidth = layout.cols > 1 ? layout.colWidth : layout.contentW;
  const fnScale = layout.cols > 1 ? layout.verticalScale : 1;
  const fnH = (id: string): number => {
    let h = fnCache.get(id);
    if (h === undefined) {
      const entry = doc.footnotes[id];
      // Multi-column sections lay out footnotes at column width (occupying 1/cols of total column flow).
      h =
        entry === undefined
          ? 0
          : measureFootnoteBlocksHeight(
              entry.blocks,
              measure,
              fnWidth,
              fnLineHeightCtx,
            ) * fnScale;
      fnCache.set(id, h);
    }
    return h;
  };
  let used = 0;
  const fnIds: string[] = [];
  let fnUsed = 0;
  let prevPara: ParagraphBlock | null = null;
  let simAtTop = true;
  for (const block of blocks) {
    const refs: string[] = [];
    collectBlockFootnotes(block, refs);
    for (const id of refs) {
      if (fnIds.includes(id) || doc.footnotes[id] === undefined) continue;
      if (fnIds.length === 0) fnUsed += FOOTNOTE_SEPARATOR_HEIGHT_PT * fnScale;
      fnIds.push(id);
      fnUsed += fnH(id);
    }
    let h = blockHLocal(block, simAtTop);
    if (block.kind === 'paragraph') {
      h = Math.max(0, h - adjacentParagraphSpacingReductionPt(prevPara, block, doc.format) * layout.verticalScale);
      prevPara = block;
    } else {
      prevPara = null;
    }
    used += h;
    simAtTop = false;
  }
  void contentH;
  return { used, fnUsed, fnIds };
}

function canContinuousContinue(
  last: DraftPage | undefined,
  section: DocumentSection,
): last is DraftPage {
  if (section.pageSetup.continuous !== true || last === undefined) return false;
  if (
    section.pageSetup.pageNumberStart !== undefined &&
    section.pageSetup.pageNumberStart !== last.pageNumber
  ) {
    return false;
  }
  return sheetGeometryMatches(last.pageSetup, section.pageSetup);
}

function tryContinuousContinuation(
  out: DraftPage[],
  section: DocumentSection,
  measure: MeasureAdapter,
  doc: FlowDocumentIR,
): ContinuationState | null {
  const last = out[out.length - 1];
  if (!canContinuousContinue(last, section)) return null;
  out.pop();
  const { used, fnUsed, fnIds } = measureUsedOnPage(last.blocks, last.pageSetup, measure, doc);
  const slices: PaginatedSectionSlice[] =
    last.slices !== undefined && last.slices.length > 0
      ? [...last.slices]
      : [{ sectionId: last.sectionId, pageSetup: last.pageSetup, blocks: [...last.blocks] }];
  return {
    pageNumber: last.pageNumber,
    sectionId: last.sectionId,
    pageSetup: last.pageSetup,
    pageBlocks: [...last.blocks],
    slices,
    used,
    fnUsed,
    fnIds: [...fnIds],
  };
}

/**
 * ECMA-376 Part 1 §17.6.22: pad with blank pages so the section begins on odd/even.
 *
 * LibreOffice Writer's PDF export omits these automatic verso/recto sheets unless
 * `ExportPlaceholders` (print/duplex) is on, so a 33-content-page thesis becomes 38
 * exported PDF pages while the paginated view still carries the spec-required blanks
 * (UCL: 14 `oddPage` pads). Blank sheets still increment `pageNumber`.
 *
 * When `insertDuplexBlankPages` is false (screen / LO PDF without ExportPlaceholders),
 * skip the physical verso sheet but still advance `pageNumber` so PAGE fields and
 * running headers keep odd/even parity.
 */
function applySectionBreakParity(
  sectionIndex: number,
  section: DocumentSection,
  numbering: Numbering,
  out: DraftPage[],
  continuedFromPrevious: boolean,
  onDraftPushed?: () => void,
  insertDuplexBlankPages = true,
): void {
  if (continuedFromPrevious || sectionIndex === 0) return;
  if (section.pageSetup.pageNumberStart !== undefined) return;
  const sectionType = section.pageSetup.sectionType;
  if (sectionType !== 'oddPage' && sectionType !== 'evenPage') return;

  let target = numbering.next;
  if (sectionType === 'oddPage' && target % 2 === 0) target += 1;
  if (sectionType === 'evenPage' && target % 2 === 1) target += 1;

  while (numbering.next < target) {
    if (insertDuplexBlankPages) {
      const pageNumber = numbering.next++;
      out.push({
        pageNumber,
        sectionId: section.id,
        pageSetup: section.pageSetup,
        blocks: [],
        footnoteIds: [],
        pageStart: 'hard',
      });
      onDraftPushed?.();
    } else {
      numbering.next++;
    }
  }
}

function paginateSection(
  doc: FlowDocumentIR,
  section: DocumentSection,
  measure: MeasureAdapter,
  out: DraftPage[],
  numbering: Numbering,
  continuation: ContinuationState | null = null,
  onDraftPushed?: () => void,
  customMarkedIds: ReadonlySet<string> = new Set(),
): void {
  const contentBox = computeContentBox(section.pageSetup);
  const { heightPt: contentH } = contentBox;
  const layout = columnLayout(section.pageSetup, contentBox);
  const flowBudgetPt = (): number => multiColumnFlowBudgetPt(contentH, fnUsed, layout.cols);
  if (continuation === null && section.pageSetup.pageNumberStart !== undefined) {
    numbering.next = section.pageSetup.pageNumberStart;
  }

  const suppressTopSpacingCompat =
    doc.compat?.suppressTopSpacing === true || doc.compat?.suppressTopSpacingWP === true;
  const fnLineHeightCtx = buildLineHeightCtx(section.pageSetup, doc, false);
  const heightCache = new Map<BlockNode, number>();
  const blockH = (b: BlockNode): number => {
    const atTop = !pageHasBlocks();
    const cacheable = !(suppressTopSpacingCompat && b.kind === 'paragraph' && atTop);
    let h = cacheable ? heightCache.get(b) : undefined;
    if (h === undefined) {
      if (b.kind === 'pageBreak') h = 0;
      else {
        const w = b.kind === 'paragraph' ? layout.colWidth : layout.contentW;
        const ctx = buildLineHeightCtx(section.pageSetup, doc, atTop);
        h = sane(measure.measureBlockHeightPt(b, w, ctx));
        if (b.kind === 'paragraph' && layout.cols > 1) h *= layout.verticalScale;
      }
      if (cacheable) heightCache.set(b, h);
    }
    return h;
  };
  const fnCache = new Map<string, number>();
  const fnWidth = layout.cols > 1 ? layout.colWidth : layout.contentW;
  const fnScale = layout.cols > 1 ? layout.verticalScale : 1;
  const fnH = (id: string): number => {
    let h = fnCache.get(id);
    if (h === undefined) {
      const entry = doc.footnotes[id];
      // Multi-column sections lay out footnotes at column width (occupying 1/cols of column flow height).
      h =
        entry === undefined
          ? 0
          : measureFootnoteBlocksHeight(
              entry.blocks,
              measure,
              fnWidth,
              fnLineHeightCtx,
            ) * fnScale;
      fnCache.set(id, h);
    }
    return h;
  };

  let blocks: BlockNode[] = [];
  let used = continuation?.used ?? 0;
  let fnUsed = continuation?.fnUsed ?? 0;
  let fnIds: string[] = continuation ? [...continuation.fnIds] : [];
  let fnSlicesMap = new Map<string, readonly BlockNode[]>();
  let fnContinuedSet = new Set<string>();
  let pendingContinuedFootnotes: PendingFootnoteContinuation[] = [];
  let continuationPages = 0;
  let pending = false;
  let mergedSlices: PaginatedSectionSlice[] = continuation ? [...continuation.slices] : [];
  let pageBlocks: BlockNode[] = continuation ? [...continuation.pageBlocks] : [];
  let sharedPageNumber: number | undefined = continuation?.pageNumber;
  let primarySectionId = continuation?.sectionId ?? section.id;
  let primaryPageSetup = continuation?.pageSetup ?? section.pageSetup;
  let prevPara: ParagraphBlock | null = null;
  let suppressTopSpaceBefore = false;
  let emittedSectionContent = pageBlocks.length > 0;
  if (pageBlocks.length > 0) {
    const tailBlock = pageBlocks[pageBlocks.length - 1];
    if (tailBlock?.kind === 'paragraph') prevPara = tailBlock;
  }

  const pageHasBlocks = (): boolean => blocks.length > 0 || pageBlocks.length > 0;

  const finalizeSlice = (): void => {
    if (blocks.length === 0) return;
    mergedSlices.push({
      sectionId: section.id,
      pageSetup: section.pageSetup,
      blocks: [...blocks],
    });
    pageBlocks.push(...blocks);
    blocks = [];
  };

  const flush = (reason: 'overflow' | 'explicit' | 'end' = 'end'): void => {
    pending = false;
    if (blocks.length > 0) finalizeSlice();
    if (pageBlocks.length === 0 && fnIds.length === 0) {
      suppressTopSpaceBefore = reason === 'overflow';
      prevPara = null;
      return;
    }

    let emittedFnIds: string[] = fnIds;
    let emittedSlices = fnSlicesMap;
    let emittedContinued = fnContinuedSet;

    if (
      used + fnUsed > flowBudgetPt() &&
      fnIds.length > 0 &&
      continuationPages < MAX_FOOTNOTE_CONTINUATION_PAGES
    ) {
      let remainingBudget = Math.max(
        0,
        (contentH - used) / fnScale - FOOTNOTE_SEPARATOR_HEIGHT_PT,
      );
      const keptIds: string[] = [];
      const nextSlices = new Map<string, readonly BlockNode[]>();
      const nextContinuedSet = new Set<string>();
      const overflowQueue: PendingFootnoteContinuation[] = [];
      let overflowed = false;

      for (const id of fnIds) {
        const noteBlocks = fnSlicesMap.get(id) ?? doc.footnotes[id]?.blocks ?? [];
        if (noteBlocks.length === 0) {
          keptIds.push(id);
          continue;
        }
        if (overflowed) {
          overflowQueue.push({
            id,
            blocks: noteBlocks,
            isContinuation: fnContinuedSet.has(id),
          });
          continue;
        }
        const fullH = measureFootnoteBlocksHeight(
          noteBlocks,
          measure,
          fnWidth,
          fnLineHeightCtx,
        );
        if (fullH <= remainingBudget) {
          keptIds.push(id);
          remainingBudget -= fullH;
          if (fnSlicesMap.has(id)) nextSlices.set(id, noteBlocks);
          if (fnContinuedSet.has(id)) nextContinuedSet.add(id);
        } else {
          overflowed = true;
          const mustMakeProgress = keptIds.length === 0;
          const { head, tail } = splitFootnoteBlocks(
            noteBlocks,
            remainingBudget,
            measure,
            fnWidth,
            mustMakeProgress,
            fnLineHeightCtx,
          );
          if (head.length > 0) {
            keptIds.push(id);
            if (tail.length > 0) {
              nextSlices.set(id, head);
              overflowQueue.push({ id, blocks: tail, isContinuation: true });
            } else if (fnSlicesMap.has(id)) {
              nextSlices.set(id, head);
            }
            if (fnContinuedSet.has(id)) nextContinuedSet.add(id);
          } else {
            overflowQueue.push({
              id,
              blocks: noteBlocks,
              isContinuation: fnContinuedSet.has(id),
            });
          }
        }
      }

      if (overflowQueue.length > 0) {
        continuationPages++;
        pendingContinuedFootnotes = overflowQueue;
        emittedFnIds = keptIds;
        emittedSlices = nextSlices;
        emittedContinued = nextContinuedSet;
      }
    }

    // Compute Column-1 footnote split boundary for multi-column slices owning footnotes.
    if (layout.cols > 1 && emittedFnIds.length > 0 && mergedSlices.length > 0) {
      const lastIdx = mergedSlices.length - 1;
      const lastSlice = mergedSlices[lastIdx]!;
      if (lastSlice.pageSetup.columns > 1 && lastSlice.blocks.length > 1) {
        let rawColFnH = FOOTNOTE_SEPARATOR_HEIGHT_PT;
        for (const id of emittedFnIds) {
          const noteBlocks = emittedSlices.get(id) ?? doc.footnotes[id]?.blocks ?? [];
          rawColFnH += measureFootnoteBlocksHeight(
            noteBlocks,
            measure,
            layout.colWidth,
            fnLineHeightCtx,
          );
        }
        let bandTopOffsetPt = 0;
        for (let si = 0; si < mergedSlices.length - 1; si++) {
          const prior = mergedSlices[si]!;
          if (Math.max(1, Math.floor(prior.pageSetup.columns)) === 1) {
            bandTopOffsetPt += measureSliceFlowHeightPt(prior, measure, doc);
          }
        }
        const remainingColH = Math.max(MIN_CONTENT_HEIGHT_PT, contentH - bandTopOffsetPt);
        const col1Budget = Math.max(0, remainingColH - rawColFnH);
        let col1Used = 0;
        let colPrevPara: ParagraphBlock | null = null;
        let splitIdx = 0;
        const colBlocks: BlockNode[] = [...lastSlice.blocks];
        const blockColHeights: number[] = [];
        for (let i = 0; i < colBlocks.length; i++) {
          const b = colBlocks[i]!;
          let bh =
            b.kind === 'pageBreak'
              ? 0
              : sane(measure.measureBlockHeightPt(b, layout.colWidth, fnLineHeightCtx));
          if (b.kind === 'paragraph') {
            let red = adjacentParagraphSpacingReductionPt(colPrevPara, b, doc.format);
            if (i === 0 && bandTopOffsetPt > 0) {
              red += topOfPageSpaceBeforeReductionPt(b, true);
            }
            bh = Math.max(0, bh - red);
            colPrevPara = b;
          } else {
            colPrevPara = null;
          }
          blockColHeights.push(bh);
        }
        colPrevPara = null;
        for (let i = 0; i < colBlocks.length; i++) {
          const b = colBlocks[i]!;
          // Honor keepNext and caption→table/figure clusters at the Column 1 / Column 2 boundary.
          let chainH = blockColHeights[i]!;
          let chainEndExcl = i + 1;
          if (b.kind === 'paragraph') {
            chainEndExcl = keepWithNextExclusiveEnd(colBlocks, i);
            chainH = 0;
            for (let c = i; c < chainEndExcl; c++) chainH += blockColHeights[c]!;
          }
          if (col1Used + chainH <= col1Budget + 0.5) {
            col1Used += blockColHeights[i]!;
            splitIdx = i + 1;
            colPrevPara = b.kind === 'paragraph' ? b : null;
          } else {
            // Non-keepLines paragraphs may split at a line boundary so column 1
            // fills down to the footnote band instead of shoving a multi-line
            // paragraph wholly into column 2 (leaving a large void above the notes).
            if (
              b.kind === 'paragraph' &&
              b.pagination.keepLines !== true &&
              chainEndExcl === i + 1
            ) {
              const lineHeights = measure
                .measureParagraphLineHeightsPt(b, layout.colWidth, fnLineHeightCtx)
                .map(sane);
              let before = b.style.spaceBeforePt ?? 0;
              before -= adjacentParagraphSpacingReductionPt(colPrevPara, b, doc.format);
              if (i === 0 && bandTopOffsetPt > 0) {
                before -= topOfPageSpaceBeforeReductionPt(b, true);
              }
              before = Math.max(0, before);
              const k = planParagraphSplit(lineHeights, col1Budget - col1Used - before, b.pagination);
              if (k > 0 && k < lineHeights.length) {
                const pieces = splitParagraphForPage(
                  b,
                  k,
                  lineHeights.length,
                  measure,
                  layout.colWidth,
                  fnLineHeightCtx,
                );
                if (pieces !== null) {
                  colBlocks.splice(i, 1, pieces[0], pieces[1]);
                  splitIdx = i + 1;
                }
              }
            }
            break;
          }
        }
        if (splitIdx > 0 && splitIdx < colBlocks.length) {
          let restStart = splitIdx;
          while (restStart < colBlocks.length) {
            const tail = colBlocks[restStart]!;
            if (
              tail.kind === 'paragraph' &&
              isOverflowAbsorbableEmptyParagraph(tail)
            ) {
              restStart++;
              continue;
            }
            break;
          }
          const trimmedBlocks =
            restStart > splitIdx
              ? [...colBlocks.slice(0, splitIdx), ...colBlocks.slice(restStart)]
              : colBlocks;
          if (splitIdx < trimmedBlocks.length) {
            mergedSlices[lastIdx] = {
              ...lastSlice,
              blocks: trimmedBlocks,
              columnFootnoteSplitIndex: splitIdx,
            };
          }
        }
      }
    }

    const pageNumber = sharedPageNumber ?? numbering.next++;
    if (sharedPageNumber !== undefined) {
      numbering.next = Math.max(numbering.next, pageNumber + 1);
      sharedPageNumber = undefined;
    }
    const slicesOut: PaginatedSectionSlice[] | undefined =
      mergedSlices.length > 1 || mergedSlices.some((s) => s.columnFootnoteSplitIndex !== undefined)
        ? mergedSlices
        : undefined;
    const fnPos = primaryPageSetup.footnotePosition ?? section.pageSetup.footnotePosition;
    const fnMarkers = buildPerPageFootnoteMarkers(emittedFnIds, primaryPageSetup, customMarkedIds);
    const footnoteSlicesOut =
      emittedSlices.size > 0 ? Object.fromEntries(emittedSlices) : undefined;
    const footnoteContinuedIdsOut =
      emittedContinued.size > 0 ? [...emittedContinued] : undefined;
    const pageStart: 'soft' | 'hard' = suppressTopSpaceBefore ? 'soft' : 'hard';
    const isSectionStart = pageBlocks.length > 0 && !emittedSectionContent;
    if (pageBlocks.length > 0) emittedSectionContent = true;
    out.push({
      pageNumber,
      sectionId: primarySectionId,
      pageSetup: primaryPageSetup,
      blocks: pageBlocks,
      footnoteIds: emittedFnIds,
      pageStart,
      sectionStart: isSectionStart,
      ...(fnPos !== undefined ? { footnotePosition: fnPos } : {}),
      ...(fnMarkers !== undefined ? { footnoteMarkers: fnMarkers } : {}),
      ...(footnoteSlicesOut !== undefined ? { footnoteSlices: footnoteSlicesOut } : {}),
      ...(footnoteContinuedIdsOut !== undefined
        ? { footnoteContinuedIds: footnoteContinuedIdsOut }
        : {}),
      ...(slicesOut !== undefined ? { slices: slicesOut } : {}),
    });
    onDraftPushed?.();
    pageBlocks = [];
    mergedSlices = [];
    blocks = [];
    used = 0;
    fnUsed = 0;
    fnIds = [];
    fnSlicesMap = new Map();
    fnContinuedSet = new Set();
    if (pendingContinuedFootnotes.length > 0) {
      for (const item of pendingContinuedFootnotes) {
        fnIds.push(item.id);
        fnSlicesMap.set(item.id, item.blocks);
        if (item.isContinuation) fnContinuedSet.add(item.id);
        fnUsed +=
          measureFootnoteBlocksHeight(
            item.blocks,
            measure,
            fnWidth,
            fnLineHeightCtx,
          ) * fnScale;
      }
      if (fnIds.length > 0) fnUsed += FOOTNOTE_SEPARATOR_HEIGHT_PT * fnScale;
      pendingContinuedFootnotes = [];
    }
    primarySectionId = section.id;
    primaryPageSetup = section.pageSetup;
    prevPara = null;
    suppressTopSpaceBefore = reason === 'overflow';
  };

  /** Footnote ids (known to the document, not yet on the page) with their reserved height (including separator rule when first on page). */
  const freshFootnotes = (refs: readonly string[], known: ReadonlySet<string>): { ids: string[]; height: number } => {
    const ids: string[] = [];
    let height = 0;
    for (const id of refs) {
      if (known.has(id) || ids.includes(id) || doc.footnotes[id] === undefined) continue;
      ids.push(id);
      height += fnH(id);
    }
    height += footnoteSeparatorOverhead(known.size, ids.length) * fnScale;
    return { ids, height };
  };

  const atColumnFlowTop = (block: BlockNode): boolean =>
    layout.cols > 1 &&
    blocks.length === 0 &&
    pageBlocks.length > 0 &&
    block.kind === 'paragraph';

  const spacingReduction = (
    block: BlockNode,
    prev: ParagraphBlock | null,
    atTop: boolean,
    suppressTop: boolean,
  ): number => {
    if (block.kind !== 'paragraph') return 0;
    if (atColumnFlowTop(block)) {
      return topOfPageSpaceBeforeReductionPt(block, true) * layout.verticalScale;
    }
    // Document page 1 drops spaceBefore (`wml.pPr.spacingBeforeTopOfPage`); later
    // section-start / explicit-break pages keep it (`suppressTop` is false there).
    const red =
      atTop && out.length === 0 && continuation === null
        ? (block.style.spaceBeforePt ?? 0)
        : atTop && suppressTop
          ? topOfPageSpaceBeforeReductionPt(block, true)
          : adjacentParagraphSpacingReductionPt(prev, block, doc.format);
    return red * layout.verticalScale;
  };

  const blockReduction = (block: BlockNode, prev: ParagraphBlock | null): number =>
    spacingReduction(block, prev, !pageHasBlocks(), suppressTopSpaceBefore);

  const effectiveLeadingPt = (paragraph: ParagraphBlock, prev: ParagraphBlock | null): number => {
    const before = (paragraph.style.spaceBeforePt ?? 0) * layout.verticalScale;
    return Math.max(0, before - blockReduction(paragraph, prev));
  };

  const commit = (block: BlockNode, h: number, ids: readonly string[], idsHeight: number): void => {
    blocks.push(block);
    used += h;
    fnUsed += idsHeight;
    fnIds = fnIds.concat(ids);
    prevPara = block.kind === 'paragraph' ? block : null;
  };

  const MAX_PARAGRAPH_SPLITS = 512;

  const placeAtomic = (block: BlockNode, rawH: number): void => {
    const refs: string[] = [];
    collectBlockFootnotes(block, refs);
    if (pending) flush('explicit');
    let h = Math.max(0, rawH - blockReduction(block, prevPara));
    let fresh = freshFootnotes(refs, new Set(fnIds));
    if (pageHasBlocks() && used + fnUsed + h + fresh.height > flowBudgetPt()) {
      flush('overflow');
      h = Math.max(0, rawH - blockReduction(block, prevPara));
      fresh = freshFootnotes(refs, new Set(fnIds));
    }
    commit(block, h, fresh.ids, fresh.height);
  };

  const paragraphFits = (paragraph: ParagraphBlock, h: number): boolean => {
    const refs: string[] = [];
    collectBlockFootnotes(paragraph, refs);
    const fresh = freshFootnotes(refs, new Set(fnIds));
    return used + fnUsed + h + fresh.height <= flowBudgetPt();
  };

  const commitParagraph = (paragraph: ParagraphBlock, h: number): void => {
    const refs: string[] = [];
    collectBlockFootnotes(paragraph, refs);
    const fresh = freshFootnotes(refs, new Set(fnIds));
    commit(paragraph, h, fresh.ids, fresh.height);
  };

  const placeParagraph = (paragraph: ParagraphBlock): void => {
    if (paragraph.pagination.pageBreakBefore === true) pending = true;
    let work = paragraph;
    let splits = 0;

    while (true) {
      if (pending) flush('explicit');
      if (
        isOverflowAbsorbableEmptyParagraph(work) &&
        !pageHasBlocks() &&
        suppressTopSpaceBefore
      ) {
        return;
      }
      const rawH = blockH(work);
      const h = Math.max(0, rawH - blockReduction(work, prevPara));
      if (paragraphFits(work, h)) {
        commitParagraph(work, h);
        return;
      }

      if (doc.format === 'docx') {
        const earlyImageSplit = splitParagraphBeforeFirstInlineImage(work);
        if (earlyImageSplit !== null) {
          const [head, tail] = earlyImageSplit;
          const headH = Math.max(0, blockH(head) - blockReduction(head, prevPara));
          if (paragraphFits(head, headH)) {
            commitParagraph(head, headH);
            work = tail;
            splits++;
            if (splits > MAX_PARAGRAPH_SPLITS) {
              placeAtomic(work, blockH(work));
              return;
            }
            continue;
          }
        }
      }

      const wasEmpty = !pageHasBlocks();
      if (wasEmpty && isOverflowAbsorbableEmptyParagraph(work)) {
        return;
      }
      if (work.pagination.keepLines === true) {
        if (wasEmpty) {
          placeAtomic(work, rawH);
          return;
        }
        flush('overflow');
        continue;
      }

      const lineHeights = measure.measureParagraphLineHeightsPt(
        work,
        layout.colWidth,
        buildLineHeightCtx(section.pageSetup, doc, !pageHasBlocks()),
      );
      const spaceBefore = effectiveLeadingPt(work, prevPara);
      const remainingForLines = flowBudgetPt() - used - fnUsed - spaceBefore;
      const scaledLineHeights = lineHeights.map((lh) => lh * layout.verticalScale);
      const k = planParagraphSplit(scaledLineHeights, remainingForLines, work.pagination);

      if (k <= 0 || k >= lineHeights.length) {
        if (wasEmpty) {
          placeAtomic(work, rawH);
          return;
        }
        flush('overflow');
        continue;
      }

      const { orphanMin, unconstrained } = resolveOrphanWidowLimits(work.pagination);
      const minLines = unconstrained ? 1 : orphanMin;
      let placed: { readonly head: ParagraphBlock; readonly tail: ParagraphBlock } | null = null;
      const tryImageSplit = (): { readonly head: ParagraphBlock; readonly tail: ParagraphBlock } | null => {
        if (doc.format !== 'docx') return null;
        const pieces = splitParagraphBeforeFirstInlineImage(work);
        if (pieces === null) return null;
        const [head, tail] = pieces;
        const headH = Math.max(0, blockH(head) - blockReduction(head, prevPara));
        return paragraphFits(head, headH) ? { head, tail } : null;
      };
      for (let tryK = k; tryK >= minLines; tryK--) {
        let pieces = splitParagraphForPage(
          work,
          tryK,
          lineHeights.length,
          measure,
          layout.colWidth,
          buildLineHeightCtx(section.pageSetup, doc, !pageHasBlocks()),
        );
        if (pieces === null && doc.format === 'docx') {
          pieces = splitParagraphBeforeFirstInlineImage(work);
        }
        if (pieces === null) continue;
        const [head, tail] = pieces;
        const headH = Math.max(0, blockH(head) - blockReduction(head, prevPara));
        if (paragraphFits(head, headH)) {
          placed = { head, tail };
          break;
        }
      }
      if (placed === null) {
        placed = tryImageSplit();
      }
      if (placed === null) {
        if (wasEmpty) {
          placeAtomic(work, rawH);
          return;
        }
        flush('overflow');
        continue;
      }

      splits++;
      if (splits > MAX_PARAGRAPH_SPLITS) {
        placeAtomic(work, rawH);
        return;
      }

      commitParagraph(placed.head, Math.max(0, blockH(placed.head) - blockReduction(placed.head, prevPara)));
      flush('overflow');
      work = placed.tail;
    }
  };

  const placeTable = (table: TableBlock): void => {
    const colWidths = resolveTableColumnWidths(table, layout.contentW);
    const rows = table.rows;
    let headerCount = 0;
    while (headerCount < rows.length && rows[headerCount]!.isHeader) headerCount++;
    const headers = rows.slice(0, headerCount);
    const body = rows.slice(headerCount);
    const rowH = rows.map((r) => sane(measure.measureTableRowHeightPt(r, colWidths, fnLineHeightCtx)));
    const rowRefs = rows.map((r) => {
      const refs: string[] = [];
      collectRowFootnotes(r, refs);
      return refs;
    });
    if (body.length === 0) {
      placeAtomic(table, rowH.reduce((a, b) => a + b, 0));
      return;
    }
    const headerH = rowH.slice(0, headerCount).reduce((a, b) => a + b, 0);
    const headerRefs = rowRefs.slice(0, headerCount).flat();
    let idx = 0;
    while (idx < body.length) {
      if (pending) flush('explicit');
      const known = new Set(fnIds);
      const sliceIds: string[] = [];
      let sliceFnH = 0;
      const addRefs = (refs: readonly string[], dry: { ids: string[]; height: number }): void => {
        for (const id of refs) {
          if (known.has(id) || sliceIds.includes(id) || dry.ids.includes(id) || doc.footnotes[id] === undefined) continue;
          dry.ids.push(id);
          dry.height += fnH(id);
        }
      };
      const headDry = { ids: [] as string[], height: 0 };
      addRefs(headerRefs, headDry);
      sliceIds.push(...headDry.ids);
      sliceFnH += headDry.height + footnoteSeparatorOverhead(known.size, headDry.ids.length);
      let sliceH = headerH;
      let taken = 0;
      for (let r = idx; r < body.length; r++) {
        const dry = { ids: [] as string[], height: 0 };
        addRefs(rowRefs[headerCount + r]!, dry);
        const sepExtra = footnoteSeparatorOverhead(known.size + sliceIds.length, dry.ids.length);
        const h = sliceH + rowH[headerCount + r]!;
        if (used + fnUsed + h + sliceFnH + dry.height + sepExtra > flowBudgetPt()) break;
        sliceH = h;
        sliceFnH += dry.height + sepExtra;
        sliceIds.push(...dry.ids);
        taken++;
      }
      if (taken === 0) {
        if (pageHasBlocks()) {
          flush('overflow');
          continue;
        }
        // Oversized atomic row on an empty page: take exactly one row (guarantees progress).
        const dry = { ids: [] as string[], height: 0 };
        addRefs(rowRefs[headerCount + idx]!, dry);
        const sepExtra = footnoteSeparatorOverhead(known.size + sliceIds.length, dry.ids.length);
        sliceH += rowH[headerCount + idx]!;
        sliceFnH += dry.height + sepExtra;
        sliceIds.push(...dry.ids);
        taken = 1;
      }
      const whole = idx === 0 && taken === body.length;
      const slice: TableBlock = whole
        ? table
        : { ...table, rows: [...headers, ...body.slice(idx, idx + taken)] };
      commit(slice, sliceH, sliceIds, sliceFnH);
      idx += taken;
      if (idx < body.length) flush('overflow');
    }
  };

  const placeBlock = (block: BlockNode): void => {
    if (block.kind === 'pageBreak') {
      pending = true;
    } else if (block.kind === 'table') {
      placeTable(block);
    } else if (block.kind === 'paragraph') {
      placeParagraph(block);
    } else {
      placeAtomic(block, blockH(block));
    }
  };

  const anchorHeight = (block: BlockNode): number => {
    if (block.kind === 'table') {
      const colWidths = resolveTableColumnWidths(block, layout.contentW);
      let hc = 0;
      while (hc < block.rows.length && block.rows[hc]!.isHeader) hc++;
      const n = Math.min(block.rows.length, hc + 1);
      let h = 0;
      for (let i = 0; i < n; i++) {
        h += sane(measure.measureTableRowHeightPt(block.rows[i]!, colWidths, fnLineHeightCtx));
      }
      return h;
    }
    if (block.kind === 'paragraph' && block.pagination.keepLines !== true) {
      const lineHeights = measure.measureParagraphLineHeightsPt(
        block,
        layout.colWidth,
        buildLineHeightCtx(section.pageSetup, doc, !pageHasBlocks()),
      );
      const { orphanMin, widowMin, unconstrained } = resolveOrphanWidowLimits(block.pagination);
      const minLines = unconstrained ? 1 : orphanMin;
      const canSplit = unconstrained
        ? lineHeights.length >= 2
        : lineHeights.length >= orphanMin + widowMin;
      if (canSplit) {
        let h = block.style.spaceBeforePt ?? 0;
        for (let li = 0; li < minLines; li++) h += sane(lineHeights[li]!);
        return h * layout.verticalScale;
      }
    }
    return blockH(block);
  };

  const items = expandBlocks(section.blocks);
  let i = 0;
  while (i < items.length) {
    const item = items[i]!;
    if (item.kind === 'break') {
      pending = true;
      i++;
      continue;
    }
    const first = item.block;
    if (first.kind === 'paragraph' && first.pagination.keepNext === true) {
      const chain: BlockNode[] = [first];
      let k = i + 1;
      let cur: BlockNode = first;
      while (cur.kind === 'paragraph' && cur.pagination.keepNext === true) {
        const next = items[k];
        if (next === undefined || next.kind === 'break') break;
        if (next.block.kind === 'paragraph' && next.block.pagination.pageBreakBefore === true) break;
        chain.push(next.block);
        cur = next.block;
        k++;
      }
      if (first.pagination.pageBreakBefore === true) pending = true;
      if (chain.length > 1) {
        const refs: string[] = [];
        let hereH = 0;
        let freshH = 0;
        let simHerePrev = prevPara;
        let simFreshPrev: ParagraphBlock | null = null;
        const hereAtTop = !pageHasBlocks();
        chain.forEach((b, n) => {
          // A table following keepNext is kept in full (caption glued to TABLE I), not just row 1.
          const raw = n === chain.length - 1 && b.kind !== 'table' ? anchorHeight(b) : blockH(b);
          const hereTop = n === 0 ? hereAtTop : simHerePrev === null;
          const freshTop = simFreshPrev === null;
          hereH += Math.max(
            0,
            raw - spacingReduction(b, simHerePrev, hereTop, hereTop && suppressTopSpaceBefore),
          );
          freshH += Math.max(0, raw - spacingReduction(b, simFreshPrev, freshTop, true));
          simHerePrev = b.kind === 'paragraph' ? b : null;
          simFreshPrev = b.kind === 'paragraph' ? b : null;
          collectBlockFootnotes(b, refs);
        });
        const onFresh = freshH + freshFootnotes(refs, new Set()).height;
        const here = hereH + freshFootnotes(refs, new Set(fnIds)).height;
        if (
          onFresh <= flowBudgetPt() &&
          pageHasBlocks() &&
          !pending &&
          used + fnUsed + here > flowBudgetPt()
        ) {
          flush('overflow');
        }
      }
      for (const b of chain) placeBlock(b);
      i = k;
      continue;
    }
    placeBlock(first);
    i++;
  }
  flush('end');
  while (fnIds.length > 0) {
    flush('overflow');
  }
}

function collectEndnoteEntries(doc: FlowDocumentIR): readonly FootnoteEntry[] {
  return Object.values(doc.footnotes)
    .filter((entry) => entry.kind === 'endnote')
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * ECMA-376 Part 1 §17.11.6: endnotes follow the document body on a new page (single-column flow).
 * No-op when the document has no endnotes.
 */
function paginateEndnotesAppendix(
  doc: FlowDocumentIR,
  measure: MeasureAdapter,
  out: DraftPage[],
  numbering: Numbering,
  onDraftPushed?: () => void,
): void {
  const entries = collectEndnoteEntries(doc);
  if (entries.length === 0) return;

  const lastSection = doc.sections[doc.sections.length - 1];
  if (lastSection === undefined) return;

  const pageSetup: PageSetup = {
    ...lastSection.pageSetup,
    columns: 1,
    continuous: false,
  };
  const contentBox = computeContentBox(pageSetup);
  const contentH = contentBox.heightPt;
  const widthPt = contentBox.widthPt;
  const lineCtx = buildLineHeightCtx(pageSetup, doc, false);
  const blocks: BlockNode[] = entries.flatMap((entry) => [...entry.blocks]);
  if (blocks.length === 0) return;

  const blockHeight = (block: BlockNode): number => {
    if (block.kind === 'pageBreak') return 0;
    return sane(measure.measureBlockHeightPt(block, widthPt, lineCtx));
  };

  let pageBlocks: BlockNode[] = [];
  let used = 0;

  const pushPage = (): void => {
    if (pageBlocks.length === 0) return;
    const pageNumber = numbering.next++;
    out.push({
      pageNumber,
      sectionId: lastSection.id,
      pageSetup,
      blocks: [...pageBlocks],
      footnoteIds: [],
      pageStart: 'hard',
      endnotesAppendix: true,
    });
    onDraftPushed?.();
    pageBlocks = [];
    used = 0;
  };

  for (const block of blocks) {
    const h = blockHeight(block);
    if (pageBlocks.length > 0 && used + h > contentH) {
      pushPage();
    }
    pageBlocks.push(block);
    used += h;
  }
  pushPage();
}

function runPaginate(
  doc: FlowDocumentIR,
  measure: MeasureAdapter,
  options?: PaginateOptions,
): PaginatedDocumentIR {
  const customMarkedIds = collectCustomMarkedFootnotes(doc);
  const drafts: DraftPage[] = [];
  const numbering: Numbering = { next: 1 };
  const onPage = options?.onPage;
  let emittedCount = 0;

  const emitUpTo = (limit: number): void => {
    if (onPage === undefined) return;
    while (emittedCount < limit) {
      const draft = drafts[emittedCount]!;
      onPage({ ...draft, totalPages: drafts.length });
      emittedCount++;
    }
  };
  const onDraftPushed = (): void => {
    emitUpTo(Math.max(0, drafts.length - 1));
  };

  for (let sectionIndex = 0; sectionIndex < doc.sections.length; sectionIndex++) {
    const section = doc.sections[sectionIndex]!;
    const continuation = tryContinuousContinuation(drafts, section, measure, doc);
    applySectionBreakParity(
      sectionIndex,
      section,
      numbering,
      drafts,
      continuation !== null,
      onDraftPushed,
      options?.insertDuplexBlankPages !== false,
    );
    paginateSection(
      doc,
      section,
      measure,
      drafts,
      numbering,
      continuation,
      onDraftPushed,
      customMarkedIds,
    );

    const nextSection = doc.sections[sectionIndex + 1];
    if (nextSection === undefined || !canContinuousContinue(drafts[drafts.length - 1], nextSection)) {
      emitUpTo(drafts.length);
    }
  }
  paginateEndnotesAppendix(doc, measure, drafts, numbering, onDraftPushed);
  emitUpTo(drafts.length);

  const totalPages = drafts.length;
  const pages: PaginatedPage[] = drafts.map((d) => ({ ...d, totalPages }));
  const contentPageCount = pages.filter((p) => p.blocks.length > 0).length;
  return { source: doc, pages, contentPageCount };
}

/**
 * Splits a flow document into physical pages. Pure and DOM-free: all geometry comes from the
 * injected {@link MeasureAdapter}. Paragraphs split at line boundaries (keepLines, widowControl)
 * and at inline page breaks; tables
 * split between rows (rows are never divided, so `cantSplit` always holds) and repeat their
 * leading `isHeader` rows on every continuation page.
 */
export function paginateDocument(
  doc: FlowDocumentIR,
  measure: MeasureAdapter,
  options?: PaginateOptions,
): PaginatedDocumentIR {
  return runPaginate(doc, measure, options);
}

/**
 * Incremental / streaming variant of {@link paginateDocument} that invokes `options.onPage` as each
 * page is finalized while returning the exact same deterministic {@link PaginatedDocumentIR}.
 */
export function paginateDocumentIncremental(
  doc: FlowDocumentIR,
  measure: MeasureAdapter,
  options?: PaginateOptions & { readonly onPage?: (page: PaginatedPage) => void },
): PaginatedDocumentIR {
  return runPaginate(doc, measure, options);
}
