import type {
  BlockNode,
  DocumentSection,
  HeaderFooterSet,
  InlineNode,
  ParagraphBlock,
  TableBlock,
} from '../../ir/types.js';
import type { XmlElement } from '../../xml/parser.js';
import { ODF_NS } from './ns.js';
import { buildPageSetup, type MasterPageDef } from './styles.js';
import { tb, tx, type OdtCtx, type ParseBlocksFn } from './odtTypes.js';

export function masterPageOf(el: XmlElement, ctx: OdtCtx): string | undefined {
  if (el.ns === ODF_NS.text && (el.localName === 'p' || el.localName === 'h')) {
    return ctx.styles.resolve('paragraph', tx(el, 'style-name'), 'content').masterPageName;
  }
  if (el.ns === ODF_NS.table && el.localName === 'table') {
    return ctx.styles.resolve('table', tb(el, 'style-name'), 'content').masterPageName;
  }
  return undefined;
}

function dropLeadingPageBreak(blocks: BlockNode[]): BlockNode[] {
  const first = blocks[0];
  if (first === undefined || first.kind !== 'paragraph' || first.pagination.pageBreakBefore !== true) return blocks;
  const { pageBreakBefore: _drop, ...rest } = first.pagination;
  return [{ ...first, pagination: rest }, ...blocks.slice(1)];
}

/**
 * ODF 1.3 §20.251 `style:contextual-spacing`: when two consecutive paragraphs in the same content
 * area both evaluate the attribute as true and share a resolved common paragraph style
 * (`style:parent-style-name` / named style), `fo:margin-top` and `fo:margin-bottom` between them
 * are ignored. Unlike OOXML, ODF otherwise *adds* adjacent margins rather than collapsing them.
 */
export function applyOdfContextualSpacingRange(blocks: BlockNode[], start: number, end: number, ctx: OdtCtx): void {
  const lo = Math.max(0, start);
  const hi = Math.min(blocks.length, end);
  for (let i = lo + 1; i < hi; i++) {
    const prev = blocks[i - 1];
    const curr = blocks[i];
    if (prev?.kind !== 'paragraph' || curr?.kind !== 'paragraph') continue;
    if (prev.style.contextualSpacing !== true || curr.style.contextualSpacing !== true) continue;
    const prevKey = ctx.styles.paragraphCommonStyleName(prev.styleId, ctx.scope);
    const currKey = ctx.styles.paragraphCommonStyleName(curr.styleId, ctx.scope);
    if (prevKey === '' || prevKey !== currKey) continue;
    blocks[i - 1] = { ...prev, style: { ...prev.style, spaceAfterPt: 0 } };
    blocks[i] = { ...curr, style: { ...curr.style, spaceBeforePt: 0 } };
  }
}

/** Natural line box of a proportional serif font as a multiple of its size (about 1.15 for common serif faces). */
const NATURAL_LINE_FACTOR = 1.15;
const DEFAULT_TEXT_PT = 12;

/**
 * Estimated height of one paragraph, used only to size header / footer content for dynamic spacing.
 *
 * ODF 1.3 §19.6 `text:anchor-type`: only `as-char` frames sit in the line box and so add to the
 * paragraph height. `char`, `paragraph`, `page` and `frame` anchors float (their `layout` is set by
 * `imageLayoutFromFrame`) and take no flow height, so they are excluded here.
 */
function inlineTextStats(nodes: readonly InlineNode[]): { chars: number; lineBreaks: number; tabGroups: number; maxFontPt: number | undefined; maxImageH: number } {
  let chars = 0;
  let lineBreaks = 0;
  let tabGroups = 0;
  let inTab = false;
  let maxFontPt: number | undefined;
  let maxImageH = 0;
  for (const c of nodes) {
    if (c.kind === 'tab') {
      if (!inTab) {
        tabGroups += 1;
        inTab = true;
      }
      continue;
    }
    inTab = false;
    if (c.kind === 'text') {
      chars += c.text.length;
      if (c.style.fontSizePt !== undefined) maxFontPt = Math.max(maxFontPt ?? 0, c.style.fontSizePt);
    } else if (c.kind === 'field') {
      chars += c.fallbackText.length || 2;
      if (c.style.fontSizePt !== undefined) maxFontPt = Math.max(maxFontPt ?? 0, c.style.fontSizePt);
    } else if (c.kind === 'hyperlink') {
      const sub = inlineTextStats(c.children);
      chars += sub.chars;
      lineBreaks += sub.lineBreaks;
      tabGroups += sub.tabGroups;
      if (sub.maxFontPt !== undefined) maxFontPt = Math.max(maxFontPt ?? 0, sub.maxFontPt);
      maxImageH = Math.max(maxImageH, sub.maxImageH);
    } else if (c.kind === 'break' && c.breakType === 'line') {
      lineBreaks += 1;
    } else if (c.kind === 'image' && c.layout === undefined) {
      maxImageH = Math.max(maxImageH, c.heightPt ?? 0);
    }
  }
  return { chars, lineBreaks, tabGroups, maxFontPt, maxImageH };
}

function paragraphHeightPt(p: ParagraphBlock, contentWidthPt?: number): number {
  const stats = inlineTextStats(p.children);
  const fontPt = stats.maxFontPt ?? p.style.emptyLineFontSizePt ?? DEFAULT_TEXT_PT;
  const natural = fontPt * NATURAL_LINE_FACTOR;
  const rule = p.style.lineHeightRule ?? 'auto';
  let line: number;
  if (rule === 'exact' && p.style.lineHeightPt !== undefined) line = p.style.lineHeightPt;
  else if (rule === 'atLeast' && p.style.lineHeightPt !== undefined) line = Math.max(p.style.lineHeightPt, natural);
  else line = natural * (p.style.lineHeight ?? 1);

  let lines = 1 + stats.lineBreaks;
  if (contentWidthPt !== undefined && contentWidthPt > 0 && stats.chars > 0) {
    const effectiveWidth = Math.max(
      36,
      contentWidthPt - (p.style.indentLeftPt ?? 0) - (p.style.indentRightPt ?? 0),
    );
    const estWidthPt = stats.chars * fontPt * 0.52 + stats.tabGroups * 18;
    lines = Math.max(lines, Math.ceil(estWidthPt / effectiveWidth) + stats.lineBreaks);
  }
  const borderPad =
    (p.style.borders?.top !== undefined ? (p.style.borders.top.widthPt ?? 0.5) + 2 : 0) +
    (p.style.borders?.bottom !== undefined ? (p.style.borders.bottom.widthPt ?? 0.5) + 2 : 0);
  const textH = lines === 1 ? Math.max(line, stats.maxImageH) : line * lines;
  return (p.style.spaceBeforePt ?? 0) + textH + borderPad + (p.style.spaceAfterPt ?? 0);
}

function tableHeightPt(t: TableBlock, contentWidthPt?: number): number {
  let total = 0;
  for (const row of t.rows) {
    let rowH = 0;
    const cellW = contentWidthPt !== undefined && row.cells.length > 0 ? contentWidthPt / row.cells.length : undefined;
    for (const cell of row.cells) {
      const pad = (cell.paddingPt?.top ?? 0) + (cell.paddingPt?.bottom ?? 0);
      rowH = Math.max(rowH, blocksHeightPt(cell.blocks, cellW) + pad);
    }
    total += row.heightRule === 'exact' && row.heightPt !== undefined ? row.heightPt : Math.max(rowH, row.heightPt ?? 0);
  }
  return total;
}

function isCarrierEmptyParagraph(block: BlockNode): boolean {
  if (block.kind !== 'paragraph') return false;
  if ((block.style.spaceBeforePt ?? 0) > 0 || (block.style.spaceAfterPt ?? 0) > 0) return false;
  if (block.children.length === 0) return true;
  return block.children.every((c) => c.kind === 'text' && c.text.length === 0);
}

/**
 * ODF master-page headers/footers always end with an empty `text:p` after a `table:table`
 * (the same schema carrier as ECMA-376 §17.4.38 / §17.10.4). That paragraph is 0pt of
 * header flow height and must not inflate `style:dynamic-spacing` or paint into the body.
 */
function stripTrailingEmptyAfterTable(blocks: readonly BlockNode[]): BlockNode[] {
  if (blocks.length < 2) return [...blocks];
  const last = blocks[blocks.length - 1]!;
  const prev = blocks[blocks.length - 2]!;
  if (prev.kind === 'table' && isCarrierEmptyParagraph(last)) return blocks.slice(0, -1);
  return [...blocks];
}

function blocksHeightPt(blocks: readonly BlockNode[], contentWidthPt?: number): number {
  const measured = stripTrailingEmptyAfterTable(blocks);
  let total = 0;
  for (const b of measured) {
    if (b.kind === 'paragraph') total += paragraphHeightPt(b, contentWidthPt);
    else if (b.kind === 'table') total += tableHeightPt(b, contentWidthPt);
  }
  return total;
}

export function buildSections(blocks: BlockNode[], breakpoints: Array<{ index: number; master: string }>, ctx: OdtCtx, parseBlocks: ParseBlocksFn): DocumentSection[] {
  const sheet = ctx.styles;
  const slices: Array<{ master: MasterPageDef | undefined; blocks: BlockNode[] }> = [];
  let current = sheet.defaultMasterPage;
  let start = 0;
  for (const bp of breakpoints) {
    const next = sheet.masterPages.get(bp.master);
    if (next === undefined || next === current) continue;
    if (bp.index > start) {
      slices.push({ master: current, blocks: blocks.slice(start, bp.index) });
      start = bp.index;
    }
    current = next;
  }
  slices.push({ master: current, blocks: blocks.slice(start) });

  const hfCache = new Map<MasterPageDef, { header?: HeaderFooterSet; footer?: HeaderFooterSet }>();
  const loadHf = (master: MasterPageDef): { header?: HeaderFooterSet; footer?: HeaderFooterSet } => {
    const cached = hfCache.get(master);
    if (cached !== undefined) return cached;
    const build = (def: Record<'defaultBlocks' | 'firstBlocks' | 'evenBlocks', XmlElement | undefined>): HeaderFooterSet | undefined => {
      const out: { defaultBlocks?: BlockNode[]; firstBlocks?: BlockNode[]; evenBlocks?: BlockNode[] } = {};
      for (const k of ['defaultBlocks', 'firstBlocks', 'evenBlocks'] as const) {
        const el = def[k];
        if (el === undefined) continue;
        const list: BlockNode[] = [];
        parseBlocks(el, ctx, list, undefined);
        const cleaned = stripTrailingEmptyAfterTable(list);
        if (cleaned.length > 0) out[k] = cleaned;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };
    const prevPart = ctx.part;
    const prevScope = ctx.scope;
    ctx.part = 'styles.xml';
    ctx.scope = 'styles';
    const header = build({ defaultBlocks: master.header, firstBlocks: master.headerFirst, evenBlocks: master.headerLeft });
    const footer = build({ defaultBlocks: master.footer, firstBlocks: master.footerFirst, evenBlocks: master.footerLeft });
    ctx.part = prevPart;
    ctx.scope = prevScope;
    const result = { ...(header !== undefined ? { header } : {}), ...(footer !== undefined ? { footer } : {}) };
    hfCache.set(master, result);
    return result;
  };

  return slices.map((slice, i) => {
    const layout = slice.master?.layoutName === undefined ? undefined : sheet.pageLayouts.get(slice.master.layoutName);
    const hf = slice.master === undefined ? {} : loadHf(slice.master);
    const contentWidthPt =
      (layout?.widthPt ?? 595.28) - (layout?.margins.left ?? 56.7) - (layout?.margins.right ?? 56.7);
    const contentPt = {
      ...(hf.header?.defaultBlocks !== undefined ? { header: blocksHeightPt(hf.header.defaultBlocks, contentWidthPt) } : {}),
      ...(hf.footer?.defaultBlocks !== undefined ? { footer: blocksHeightPt(hf.footer.defaultBlocks, contentWidthPt) } : {}),
    };
    return {
      id: `section-${i + 1}`,
      pageSetup: buildPageSetup(layout, slice.master, sheet.defaultTabStopPt, contentPt),
      blocks: dropLeadingPageBreak(slice.blocks),
      ...hf,
    };
  });
}

// ---------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------
