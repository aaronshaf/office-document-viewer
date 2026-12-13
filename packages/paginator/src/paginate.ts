import type {
  BlockNode,
  DocumentSection,
  FlowDocumentIR,
  InlineNode,
  PageSetup,
  ParagraphBlock,
  TableBlock,
  TableRow,
} from '@office-document-viewer/core';
import type { MeasureAdapter, PaginatedDocumentIR, PaginatedPage } from './types.js';
import { splitParagraphAtLines } from './splitParagraph.js';

/** Safety floor for the usable content height of a page (1 inch). */
export const MIN_CONTENT_HEIGHT_PT = 72;

export interface ContentBox {
  readonly widthPt: number;
  readonly heightPt: number;
}

/** Exact content box of a page: page size minus margins; height clamped to a safety floor. */
export function computeContentBox(setup: PageSetup): ContentBox {
  const widthPt = Math.max(1, setup.widthPt - setup.marginsPt.left - setup.marginsPt.right);
  const heightPt = Math.max(
    MIN_CONTENT_HEIGHT_PT,
    setup.heightPt - setup.marginsPt.top - setup.marginsPt.bottom,
  );
  return { widthPt, heightPt };
}

/**
 * Plans a line-level split of a paragraph that does not fit into `remainingPt`.
 * Returns how many leading lines stay on the current page: `0` means "move the whole
 * paragraph to the next page"; `lineHeightsPt.length` means "everything fits".
 * Honours `keepLines` and widow/orphan control (>= 2 lines on each side).
 */
export function planParagraphSplit(
  lineHeightsPt: readonly number[],
  remainingPt: number,
  hints: { readonly keepLines?: boolean | undefined; readonly widowControl?: boolean | undefined },
): number {
  const total = lineHeightsPt.reduce((a, b) => a + b, 0);
  if (total <= remainingPt) return lineHeightsPt.length;
  if (hints.keepLines === true) return 0;
  if (lineHeightsPt.length < 4) return 0;
  let fit = 0;
  let acc = 0;
  for (const h of lineHeightsPt) {
    if (acc + h > remainingPt) break;
    acc += h;
    fit++;
  }
  if (hints.widowControl === false) return fit;
  const first = Math.min(fit, lineHeightsPt.length - 2);
  return first >= 2 ? first : 0;
}

type Item = { readonly kind: 'block'; readonly block: BlockNode } | { readonly kind: 'break' };

interface DraftPage {
  readonly pageNumber: number;
  readonly sectionId: string;
  readonly pageSetup: PageSetup;
  readonly blocks: readonly BlockNode[];
  readonly footnoteIds: readonly string[];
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
    }
  }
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

function paginateSection(
  doc: FlowDocumentIR,
  section: DocumentSection,
  measure: MeasureAdapter,
  out: DraftPage[],
  numbering: Numbering,
): void {
  const { widthPt: contentW, heightPt: contentH } = computeContentBox(section.pageSetup);
  if (section.pageSetup.pageNumberStart !== undefined) {
    numbering.next = section.pageSetup.pageNumberStart;
  }

  const heightCache = new Map<BlockNode, number>();
  const blockH = (b: BlockNode): number => {
    let h = heightCache.get(b);
    if (h === undefined) {
      h = b.kind === 'pageBreak' ? 0 : sane(measure.measureBlockHeightPt(b, contentW));
      heightCache.set(b, h);
    }
    return h;
  };
  const fnCache = new Map<string, number>();
  const fnH = (id: string): number => {
    let h = fnCache.get(id);
    if (h === undefined) {
      const entry = doc.footnotes[id];
      h = entry === undefined ? 0 : entry.blocks.reduce((acc, b) => acc + blockH(b), 0);
      fnCache.set(id, h);
    }
    return h;
  };

  let blocks: BlockNode[] = [];
  let used = 0;
  let fnUsed = 0;
  let fnIds: string[] = [];
  let pending = false;

  const flush = (): void => {
    pending = false;
    if (blocks.length === 0) return;
    out.push({
      pageNumber: numbering.next++,
      sectionId: section.id,
      pageSetup: section.pageSetup,
      blocks,
      footnoteIds: fnIds,
    });
    blocks = [];
    used = 0;
    fnUsed = 0;
    fnIds = [];
  };

  /** Footnote ids (known to the document, not yet on the page) with their reserved height. */
  const freshFootnotes = (refs: readonly string[], known: ReadonlySet<string>): { ids: string[]; height: number } => {
    const ids: string[] = [];
    let height = 0;
    for (const id of refs) {
      if (known.has(id) || ids.includes(id) || doc.footnotes[id] === undefined) continue;
      ids.push(id);
      height += fnH(id);
    }
    return { ids, height };
  };

  const commit = (block: BlockNode, h: number, ids: readonly string[], idsHeight: number): void => {
    blocks.push(block);
    used += h;
    fnUsed += idsHeight;
    fnIds = fnIds.concat(ids);
  };

  const MAX_PARAGRAPH_SPLITS = 512;

  const placeAtomic = (block: BlockNode, h: number): void => {
    const refs: string[] = [];
    collectBlockFootnotes(block, refs);
    if (pending) flush();
    let fresh = freshFootnotes(refs, new Set(fnIds));
    if (blocks.length > 0 && used + fnUsed + h + fresh.height > contentH) {
      flush();
      fresh = freshFootnotes(refs, new Set(fnIds));
    }
    commit(block, h, fresh.ids, fresh.height);
  };

  const paragraphFits = (paragraph: ParagraphBlock, h: number): boolean => {
    const refs: string[] = [];
    collectBlockFootnotes(paragraph, refs);
    const fresh = freshFootnotes(refs, new Set(fnIds));
    return used + fnUsed + h + fresh.height <= contentH;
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
      if (pending) flush();
      const h = blockH(work);
      if (paragraphFits(work, h)) {
        commitParagraph(work, h);
        return;
      }

      const wasEmpty = blocks.length === 0;
      if (work.pagination.keepLines === true) {
        if (wasEmpty) {
          placeAtomic(work, h);
          return;
        }
        flush();
        continue;
      }

      const lineHeights = measure.measureParagraphLineHeightsPt(work, contentW);
      const spaceBefore = work.style.spaceBeforePt ?? 0;
      const remainingForLines = contentH - used - fnUsed - spaceBefore;
      const k = planParagraphSplit(lineHeights, remainingForLines, work.pagination);

      if (k <= 0 || k >= lineHeights.length) {
        if (wasEmpty) {
          placeAtomic(work, h);
          return;
        }
        flush();
        continue;
      }

      const minLines = work.pagination.widowControl === false ? 1 : 2;
      let placed: { readonly head: ParagraphBlock; readonly tail: ParagraphBlock } | null = null;
      for (let tryK = k; tryK >= minLines; tryK--) {
        const pieces = splitParagraphAtLines(work, tryK, lineHeights.length);
        if (pieces === null) continue;
        const [head, tail] = pieces;
        const headH = blockH(head);
        if (paragraphFits(head, headH)) {
          placed = { head, tail };
          break;
        }
      }
      if (placed === null) {
        if (wasEmpty) {
          placeAtomic(work, h);
          return;
        }
        flush();
        continue;
      }

      splits++;
      if (splits > MAX_PARAGRAPH_SPLITS) {
        placeAtomic(work, h);
        return;
      }

      commitParagraph(placed.head, blockH(placed.head));
      flush();
      work = placed.tail;
    }
  };

  const placeTable = (table: TableBlock): void => {
    const rows = table.rows;
    let headerCount = 0;
    while (headerCount < rows.length && rows[headerCount]!.isHeader) headerCount++;
    const headers = rows.slice(0, headerCount);
    const body = rows.slice(headerCount);
    const rowH = rows.map((r) => sane(measure.measureTableRowHeightPt(r, table.columnWidthsPt)));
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
      if (pending) flush();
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
      sliceFnH += headDry.height;
      let sliceH = headerH;
      let taken = 0;
      for (let r = idx; r < body.length; r++) {
        const dry = { ids: [] as string[], height: 0 };
        addRefs(rowRefs[headerCount + r]!, dry);
        const h = sliceH + rowH[headerCount + r]!;
        if (used + fnUsed + h + sliceFnH + dry.height > contentH) break;
        sliceH = h;
        sliceFnH += dry.height;
        sliceIds.push(...dry.ids);
        taken++;
      }
      if (taken === 0) {
        if (blocks.length > 0) {
          flush();
          continue;
        }
        // Oversized atomic row on an empty page: take exactly one row (guarantees progress).
        const dry = { ids: [] as string[], height: 0 };
        addRefs(rowRefs[headerCount + idx]!, dry);
        sliceH += rowH[headerCount + idx]!;
        sliceFnH += dry.height;
        sliceIds.push(...dry.ids);
        taken = 1;
      }
      const whole = idx === 0 && taken === body.length;
      const slice: TableBlock = whole
        ? table
        : { ...table, rows: [...headers, ...body.slice(idx, idx + taken)] };
      commit(slice, sliceH, sliceIds, sliceFnH);
      idx += taken;
      if (idx < body.length) flush();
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
    if (block.kind !== 'table') return blockH(block);
    let hc = 0;
    while (hc < block.rows.length && block.rows[hc]!.isHeader) hc++;
    const n = Math.min(block.rows.length, hc + 1);
    let h = 0;
    for (let i = 0; i < n; i++) {
      h += sane(measure.measureTableRowHeightPt(block.rows[i]!, block.columnWidthsPt));
    }
    return h;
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
        let h = 0;
        chain.forEach((b, n) => {
          h += n === chain.length - 1 ? anchorHeight(b) : blockH(b);
          collectBlockFootnotes(b, refs);
        });
        const onFresh = h + freshFootnotes(refs, new Set()).height;
        const here = h + freshFootnotes(refs, new Set(fnIds)).height;
        if (onFresh <= contentH && blocks.length > 0 && !pending && used + fnUsed + here > contentH) {
          pending = true;
        }
      }
      for (const b of chain) placeBlock(b);
      i = k;
      continue;
    }
    placeBlock(first);
    i++;
  }
  flush();
}

/**
 * Splits a flow document into physical pages. Pure and DOM-free: all geometry comes from the
 * injected {@link MeasureAdapter}. Paragraphs split at line boundaries (keepLines, widowControl)
 * and at inline page breaks; tables
 * split between rows (rows are never divided, so `cantSplit` always holds) and repeat their
 * leading `isHeader` rows on every continuation page.
 */
export function paginateDocument(doc: FlowDocumentIR, measure: MeasureAdapter): PaginatedDocumentIR {
  const drafts: DraftPage[] = [];
  const numbering: Numbering = { next: 1 };
  for (const section of doc.sections) {
    paginateSection(doc, section, measure, drafts, numbering);
  }
  const totalPages = drafts.length;
  const pages: PaginatedPage[] = drafts.map((d) => ({ ...d, totalPages }));
  return { source: doc, pages };
}
