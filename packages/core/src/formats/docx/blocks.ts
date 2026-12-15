import type { BlockNode, BorderEdge, BoxBorders, ParagraphBlock } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import type { XmlElement } from '../../xml/parser.js';
import { wAttr, wChild } from '../ooxml/wml.js';
import { isIgnorableNamespace, type DocxContext } from './context.js';
import { convertMathElement } from './math.js';
import { parseParagraph } from './paragraph.js';
import { pickAlternateContent } from './run.js';
import { parseTable } from './table.js';

const BLOCK_SKIP: ReadonlySet<string> = new Set([
  'sectPr',
  'bookmarkStart',
  'bookmarkEnd',
  'proofErr',
  'permStart',
  'permEnd',
  'tblPr',
  'tblGrid',
  'trPr',
  'tcPr',
  'del',
  'moveFrom',
  'sdtPr',
  'sdtEndPr',
  'moveFromRangeStart',
  'moveFromRangeEnd',
  'moveToRangeStart',
  'moveToRangeEnd',
]);

export interface BlockSink {
  readonly blocks: BlockNode[];
  /** Called for each paragraph that carries a `w:sectPr` (section boundary). */
  onSectionBreak?(sectPr: XmlElement): void;
}

/** Parses block-level child `el` (paragraph, table, sdt, ins, …), appending to `sink.blocks`. */
export function parseBlockElement(el: XmlElement, ctx: DocxContext, sink: BlockSink): void {
  if (el.ns === NS.mc && el.localName === 'AlternateContent') {
    const branch = pickAlternateContent(el);
    if (branch) parseBlockChildren(branch, ctx, sink);
    return;
  }
  if (el.ns === NS.m) {
    const maths = convertMathElement(el);
    if (maths.length > 0) {
      sink.blocks.push({ kind: 'paragraph', style: { spaceBeforePt: 0, spaceAfterPt: 0 }, pagination: { widowControl: true }, children: maths });
    }
    return;
  }
  if (el.ns !== NS.w) {
    if (!isIgnorableNamespace(ctx, el.ns)) {
      ctx.diagnostics.info('UNSUPPORTED_ELEMENT', ctx.partPath, 'Unsupported block element was skipped', el.qname);
    }
    return;
  }
  switch (el.localName) {
    case 'p': {
      const { block, sectPr, hoisted } = parseParagraph(el, ctx);
      // ECMA-376 §17.6.17: an empty paragraph carrying <w:pPr><w:sectPr> marks a section boundary
      // without adding an extra blank paragraph + spaceAfter when the section already has content.
      const isEmptySectBreakCarrier =
        sectPr !== undefined &&
        hoisted.length === 0 &&
        sink.blocks.length > 0 &&
        block.kind === 'paragraph' &&
        block.children.length === 0 &&
        block.list === undefined &&
        block.style.borders === undefined &&
        block.style.backgroundColor === undefined &&
        block.pagination.pageBreakBefore !== true;
      if (!isEmptySectBreakCarrier) {
        sink.blocks.push(block);
      }
      for (const h of hoisted) sink.blocks.push(h);
      if (sectPr !== undefined) sink.onSectionBreak?.(sectPr);
      return;
    }
    case 'tbl':
      sink.blocks.push(parseTable(el, ctx, parseCellBlocks));
      return;
    case 'commentRangeStart':
    case 'commentRangeEnd': {
      const id = wAttr(el, 'id');
      if (id !== undefined) {
        if (el.localName === 'commentRangeStart') ctx.activeCommentIds.add(id);
        else ctx.activeCommentIds.delete(id);
      }
      return;
    }
    case 'sdt': {
      const content = wChild(el, 'sdtContent');
      if (content) parseBlockChildren(content, ctx, sink);
      return;
    }
    case 'ins':
    case 'moveTo':
    case 'customXml':
    case 'smartTag':
      parseBlockChildren(el, ctx, sink);
      return;
    default:
      if (!BLOCK_SKIP.has(el.localName)) {
        ctx.diagnostics.info('UNSUPPORTED_ELEMENT', ctx.partPath, 'Unsupported block element was skipped', el.qname);
      }
  }
}

export function parseBlockChildren(parent: XmlElement, ctx: DocxContext, sink: BlockSink): void {
  for (const child of parent.children) {
    if (child.type === 'element') parseBlockElement(child, ctx, sink);
  }
}

/**
 * §17.3.1.9 `w:contextualSpacing`: between two adjacent paragraphs of the same style that both set it, the
 * space after the first and the space before the second are ignored. Replaces blocks in place (same length).
 */
export function applyContextualSpacing(blocks: BlockNode[]): BlockNode[] {
  for (let i = 1; i < blocks.length; i++) {
    const prev = blocks[i - 1];
    const curr = blocks[i];
    if (prev?.kind !== 'paragraph' || curr?.kind !== 'paragraph') continue;
    if (prev.styleId === undefined || prev.styleId !== curr.styleId) continue;
    if (prev.style.contextualSpacing !== true || curr.style.contextualSpacing !== true) continue;
    const prevCollapsed: ParagraphBlock = { ...prev, style: { ...prev.style, spaceAfterPt: 0 } };
    const currCollapsed: ParagraphBlock = { ...curr, style: { ...curr.style, spaceBeforePt: 0 } };
    blocks[i - 1] = prevCollapsed;
    blocks[i] = currCollapsed;
  }
  return blocks;
}

const BOX_SIDES = ['top', 'right', 'bottom', 'left'] as const;

function edgeKey(e: BorderEdge | undefined): string {
  return e === undefined ? '' : `${e.style}|${e.widthPt}|${e.color ?? ''}`;
}

/** Border frame + indents of a paragraph; paragraphs only join into one box when these match exactly. */
function frameKey(p: ParagraphBlock): string | undefined {
  const b = p.style.borders;
  if (b === undefined) return undefined;
  const frame = BOX_SIDES.map((s) => edgeKey(b[s])).join('/');
  return `${frame}#${p.style.indentLeftPt ?? 0}#${p.style.indentRightPt ?? 0}`;
}

/**
 * §17.3.1.5 `w:pBdr/w:between`: consecutive paragraphs with identical borders (and indents) form one box; the
 * `between` rule replaces the first paragraph's bottom edge and the second paragraph's top edge is dropped, so
 * the run reads as a single unified frame. A `between` of `none` merges the frame without a dividing rule.
 * Frames are compared against the original (unmodified) blocks, so chains of three or more merge consistently.
 */
export function applyBetweenBorders(blocks: BlockNode[]): BlockNode[] {
  const original = blocks.slice();
  for (let i = 1; i < blocks.length; i++) {
    const prev = original[i - 1];
    const curr = original[i];
    if (prev?.kind !== 'paragraph' || curr?.kind !== 'paragraph') continue;
    const between = prev.style.borderBetween;
    if (between === undefined || curr.style.borderBetween === undefined) continue;
    const key = frameKey(prev);
    if (key === undefined || key !== frameKey(curr)) continue;

    const prevNow = blocks[i - 1] as ParagraphBlock;
    const prevBorders: { -readonly [K in keyof BoxBorders]?: BorderEdge } = { ...(prevNow.style.borders ?? {}) };
    if (between.style === 'none') delete prevBorders.bottom;
    else prevBorders.bottom = between;
    const { top: _top, ...currBorders } = curr.style.borders as BoxBorders;
    blocks[i - 1] = { ...prevNow, style: { ...prevNow.style, borders: prevBorders } };
    blocks[i] = { ...curr, style: { ...curr.style, borders: currBorders } };
  }
  return blocks;
}

/** Parses the block content of any container (`w:tc`, `w:hdr`, `w:ftr`, `w:footnote`, …). */
export function parseCellBlocks(container: XmlElement, ctx: DocxContext): BlockNode[] {
  const sink: BlockSink = { blocks: [] };
  parseBlockChildren(container, ctx, sink);
  return applyBetweenBorders(applyContextualSpacing(sink.blocks));
}
