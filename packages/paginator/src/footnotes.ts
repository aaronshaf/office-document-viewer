import {
  formatNumber,
  type BlockNode,
  type FlowDocumentIR,
  type FootnoteEntry,
  type InlineNode,
  type PageSetup,
  type TableRow,
} from '@office-document-viewer/core';
import type { LineHeightContext, MeasureAdapter } from './types.js';
import {
  buildLineHeightCtx,
  computeContentBox,
  sane,
  splitParagraphForPage,
  type DraftPage,
  type Numbering,
} from './sectionFlow.js';

/** Vertical space reserved for the footnote separator rule + gap above the first footnote on a page. */
export const FOOTNOTE_SEPARATOR_HEIGHT_PT = 12;

/**
 * Per-footnote reserve so heuristic pagination stays at or below Chromium line-wrap height (§17.11).
 */
export const FOOTNOTE_MEASURE_SAFETY_PT = 10;

export function footnoteSeparatorOverhead(existingCount: number, addedCount: number): number {
  return existingCount === 0 && addedCount > 0 ? FOOTNOTE_SEPARATOR_HEIGHT_PT : 0;
}

export function buildPerPageFootnoteMarkers(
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

export function collectCustomMarkedFootnotes(doc: FlowDocumentIR): ReadonlySet<string> {
  const out = new Set<string>();
  for (const section of doc.sections) {
    collectCustomMarkedBlocks(section.blocks, out);
  }
  return out;
}

export const MAX_FOOTNOTE_CONTINUATION_PAGES = 64;

export interface PendingFootnoteContinuation {
  readonly id: string;
  readonly blocks: readonly BlockNode[];
  readonly isContinuation: boolean;
}


export function measureFootnoteBlocksHeight(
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

export function splitFootnoteBlocks(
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

export function collectBlockFootnotes(block: BlockNode, out: string[]): void {
  if (block.kind === 'paragraph') {
    collectInlineFootnotes(block.children, out);
  } else if (block.kind === 'table') {
    for (const row of block.rows) collectRowFootnotes(row, out);
  }
}

export function collectRowFootnotes(row: TableRow, out: string[]): void {
  for (const cell of row.cells) {
    for (const b of cell.blocks) collectBlockFootnotes(b, out);
  }
}


export function collectEndnoteEntries(doc: FlowDocumentIR): readonly FootnoteEntry[] {
  return Object.values(doc.footnotes)
    .filter((entry) => entry.kind === 'endnote')
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * ECMA-376 Part 1 §17.11.6: endnotes follow the document body on a new page (single-column flow).
 * No-op when the document has no endnotes.
 */
export function paginateEndnotesAppendix(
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


