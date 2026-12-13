import type { BlockNode } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import type { XmlElement } from '../../xml/parser.js';
import { wAttr, wChild } from '../ooxml/wml.js';
import type { DocxContext } from './context.js';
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
    ctx.diagnostics.info('UNSUPPORTED_ELEMENT', ctx.partPath, 'Unsupported block element was skipped', el.qname);
    return;
  }
  switch (el.localName) {
    case 'p': {
      const { block, sectPr, hoisted } = parseParagraph(el, ctx);
      sink.blocks.push(block);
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

/** Parses the block content of any container (`w:tc`, `w:hdr`, `w:ftr`, `w:footnote`, …). */
export function parseCellBlocks(container: XmlElement, ctx: DocxContext): BlockNode[] {
  const sink: BlockSink = { blocks: [] };
  parseBlockChildren(container, ctx, sink);
  return sink.blocks;
}
