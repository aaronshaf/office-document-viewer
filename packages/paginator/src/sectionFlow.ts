import type {
  BlockNode,
  DocumentSection,
  FlowDocumentIR,
  InlineNode,
  PageSetup,
  ParagraphBlock,
} from '@office-document-viewer/core';
import type {
  LineHeightContext,
  MeasureAdapter,
  PaginatedSectionSlice,
} from './types.js';
import {
  adjacentParagraphSpacingReductionPt,
  splitParagraphAtPlainOffset,
} from './heuristicMeasure.js';
import {
  isCaptionLabelParagraph,
  paragraphPlainText,
  splitParagraphAtLines,
} from './splitParagraph.js';

/** Safety floor for the usable content height of a page (1 inch). */
export const MIN_CONTENT_HEIGHT_PT = 72;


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

export type Item = { readonly kind: 'block'; readonly block: BlockNode } | { readonly kind: 'break' };

export interface DraftPage {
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
export function sheetGeometryMatches(a: PageSetup, b: PageSetup): boolean {
  const m = (x: number, y: number) => Math.abs(x - y) <= PAGE_GEOMETRY_EPS_PT;
  return m(a.widthPt, b.widthPt) && m(a.heightPt, b.heightPt) && a.orientation === b.orientation;
}

export interface ColumnLayout {
  readonly contentW: number;
  readonly cols: number;
  readonly colWidth: number;
  readonly verticalScale: number;
}

export function columnLayout(setup: PageSetup, contentBox: ContentBox): ColumnLayout {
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
export function multiColumnFlowBudgetPt(contentH: number, fnUsed: number, cols: number): number {
  if (cols <= 1 || fnUsed <= 0) return contentH;
  return contentH + (fnUsed * (cols - 1)) / cols;
}

export function measureSliceFlowHeightPt(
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

export interface ContinuationState {
  readonly pageNumber: number;
  readonly sectionId: string;
  readonly pageSetup: PageSetup;
  readonly pageBlocks: BlockNode[];
  readonly slices: PaginatedSectionSlice[];
  readonly used: number;
  readonly fnUsed: number;
  readonly fnIds: string[];
}

export interface Numbering {
  next: number;
}

export function sane(n: number): number {
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function buildLineHeightCtx(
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
export function splitParagraphForPage(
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


function hasPageBreak(p: ParagraphBlock): boolean {
  return p.children.some((c) => c.kind === 'break' && c.breakType === 'page');
}

/** Paragraph with no visible text (Word/LibreOffice drop these after soft overflow at page tops). */
export function isOverflowAbsorbableEmptyParagraph(p: ParagraphBlock): boolean {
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
export function keepWithNextExclusiveEnd(blocks: readonly BlockNode[], start: number): number {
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

export function expandBlocks(blocks: readonly BlockNode[]): Item[] {
  const items: Item[] = [];
  for (const b of blocks) {
    if (b.kind === 'pageBreak') items.push({ kind: 'break' });
    else if (b.kind === 'paragraph' && hasPageBreak(b)) expandParagraph(b, items);
    else items.push({ kind: 'block', block: b });
  }
  return items;
}


export function applySectionBreakParity(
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


