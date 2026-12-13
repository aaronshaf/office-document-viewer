import type { BlockNode } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { findDescendant, firstChild, getAttr, type XmlElement } from '../../xml/parser.js';
import { wChild } from '../ooxml/wml.js';
import type { DocxContext } from './context.js';
import { parseParagraph } from './paragraph.js';
import { parseTable } from './table.js';

const MAX_TEXTBOX_DEPTH = 16;

const BLOCK_SKIP: ReadonlySet<string> = new Set([
  'sectPr',
  'bookmarkStart',
  'bookmarkEnd',
  'proofErr',
  'permStart',
  'permEnd',
  'commentRangeStart',
  'commentRangeEnd',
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

/** Picks `mc:Choice` for text-box extraction (mirrors run.ts but allows `wps`). */
function pickTxbxAlternateContent(el: XmlElement): XmlElement | undefined {
  const choices: XmlElement[] = [];
  let fallback: XmlElement | undefined;
  for (const child of el.children) {
    if (child.type !== 'element' || child.ns !== NS.mc) continue;
    if (child.localName === 'Choice') choices.push(child);
    else if (child.localName === 'Fallback') fallback = child;
  }
  const hardUnsupported = /\b(wpg|wpc|wpi|cx\d?|c14)\b/;
  for (const choice of choices) {
    const requires = getAttr(choice, null, 'Requires') ?? '';
    if (hardUnsupported.test(requires)) continue;
    if (/\bwps\b/.test(requires) && findDescendant(choice, NS.wps, 'txbx') === undefined) continue;
    return choice;
  }
  return fallback ?? choices[0];
}

interface TxbxSink {
  readonly blocks: BlockNode[];
}

function parseTxbxBlockElement(el: XmlElement, ctx: DocxContext, sink: TxbxSink): void {
  if (el.ns === NS.mc && el.localName === 'AlternateContent') {
    const branch = pickTxbxAlternateContent(el);
    if (branch) parseTxbxBlockChildren(branch, ctx, sink);
    return;
  }
  if (el.ns !== NS.w) return;
  switch (el.localName) {
    case 'p': {
      const { block, hoisted } = parseParagraph(el, ctx);
      sink.blocks.push(block);
      for (const h of hoisted) sink.blocks.push(h);
      return;
    }
    case 'tbl':
      sink.blocks.push(parseTable(el, ctx, parseTxbxBlocks));
      return;
    case 'sdt': {
      const content = wChild(el, 'sdtContent');
      if (content) parseTxbxBlockChildren(content, ctx, sink);
      return;
    }
    case 'ins':
    case 'moveTo':
    case 'customXml':
    case 'smartTag':
      parseTxbxBlockChildren(el, ctx, sink);
      return;
    default:
      if (!BLOCK_SKIP.has(el.localName)) {
        ctx.diagnostics.info('UNSUPPORTED_ELEMENT', ctx.partPath, 'Unsupported block element was skipped', el.qname);
      }
  }
}

function parseTxbxBlockChildren(parent: XmlElement, ctx: DocxContext, sink: TxbxSink): void {
  for (const child of parent.children) {
    if (child.type === 'element') parseTxbxBlockElement(child, ctx, sink);
  }
}

/** Parses block content inside `w:txbxContent`. */
export function parseTxbxBlocks(container: XmlElement, ctx: DocxContext): BlockNode[] {
  const sink: TxbxSink = { blocks: [] };
  parseTxbxBlockChildren(container, ctx, sink);
  return sink.blocks;
}

/** Appends paragraphs/tables from `w:txbxContent` onto `ctx.hoist` after the host paragraph. */
export function hoistTxbxContent(txbxContent: XmlElement, ctx: DocxContext): void {
  const target = ctx.hoist;
  if (target === undefined) return;
  const depth = ctx.textboxDepth ?? 0;
  if (depth >= MAX_TEXTBOX_DEPTH) {
    ctx.diagnostics.warn('TEXTBOX_DEPTH', ctx.partPath, 'Nested text box depth limit reached', 'w:txbxContent');
    return;
  }
  ctx.textboxDepth = depth + 1;
  try {
    target.push(...parseTxbxBlocks(txbxContent, ctx));
  } finally {
    ctx.textboxDepth = depth;
  }
}

/** Hoists `w:txbxContent` found under a `wps:txbx` anywhere in `drawing`. */
export function hoistWpsTextboxFromDrawing(drawing: XmlElement, ctx: DocxContext): boolean {
  const txbx = findDescendant(drawing, NS.wps, 'txbx');
  if (txbx === undefined) return false;
  const content = firstChild(txbx, NS.w, 'txbxContent');
  if (content === undefined) return false;
  hoistTxbxContent(content, ctx);
  return true;
}

/** Hoists `v:textbox/w:txbxContent` if present; returns whether any text box content was found. */
export function hoistVmlTextboxFromPict(pict: XmlElement, ctx: DocxContext): boolean {
  const textbox = findDescendant(pict, NS.v, 'textbox');
  if (textbox === undefined) return false;
  const content = firstChild(textbox, NS.w, 'txbxContent');
  if (content === undefined) return false;
  hoistTxbxContent(content, ctx);
  return true;
}