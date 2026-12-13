import type { BlockNode, BorderEdge, BoxBorders, ImageNode, ParagraphBlock } from '../../ir/types.js';
import { sanitizeCssColor } from '../../security/sanitize.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, firstChild, getAttr, type XmlElement } from '../../xml/parser.js';
import { emuToPt } from '../ooxml/units.js';
import { wChild } from '../ooxml/wml.js';
import { parseColorChild, parseLineStroke, parseLineStyle, parseSolidFill } from '../pptx/shapes.js';
import type { DocxContext } from './context.js';
import { blipEmbedId, parseSrcRectCrop } from './drawing.js';
import { parseParagraph } from './paragraph.js';
import { pickAlternateContent } from './run.js';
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

interface TxbxSink {
  readonly blocks: BlockNode[];
}

function parseTxbxBlockElement(el: XmlElement, ctx: DocxContext, sink: TxbxSink): void {
  if (el.ns === NS.mc && el.localName === 'AlternateContent') {
    const branch = pickAlternateContent(el);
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

/** Fill and outline of the shape that hosts a text box (`wps:spPr`), applied to hoisted paragraphs. */
interface ShapeBox {
  readonly fill?: string;
  readonly edge?: BorderEdge;
}

/** Appends paragraphs/tables from `w:txbxContent` onto `ctx.hoist` after the host paragraph. */
export function hoistTxbxContent(txbxContent: XmlElement, ctx: DocxContext, box?: ShapeBox): void {
  const target = ctx.hoist;
  if (target === undefined) return;
  const depth = ctx.textboxDepth ?? 0;
  if (depth >= MAX_TEXTBOX_DEPTH) {
    ctx.diagnostics.warn('TEXTBOX_DEPTH', ctx.partPath, 'Nested text box depth limit reached', 'w:txbxContent');
    return;
  }
  ctx.textboxDepth = depth + 1;
  try {
    const blocks = parseTxbxBlocks(txbxContent, ctx);
    target.push(...(box === undefined ? blocks : applyShapeBox(blocks, box)));
  } finally {
    ctx.textboxDepth = depth;
  }
}

/**
 * Paints the shape's fill and outline onto top-level paragraphs that do not carry their own.
 * Borders emulate one box: left/right on every paragraph, top on the first, bottom on the last.
 */
function applyShapeBox(blocks: readonly BlockNode[], box: ShapeBox): BlockNode[] {
  if (box.fill === undefined && box.edge === undefined) return [...blocks];
  let first = -1;
  let last = -1;
  blocks.forEach((b, i) => {
    if (b.kind !== 'paragraph') return;
    if (first === -1) first = i;
    last = i;
  });
  return blocks.map((b, i): BlockNode => {
    if (b.kind !== 'paragraph') return b;
    const style = { ...b.style };
    if (box.fill !== undefined && style.backgroundColor === undefined) style.backgroundColor = box.fill;
    if (box.edge !== undefined && style.borders === undefined) {
      const e = box.edge;
      const borders: BoxBorders = {
        left: e,
        right: e,
        ...(i === first ? { top: e } : {}),
        ...(i === last ? { bottom: e } : {}),
      };
      style.borders = borders;
    }
    return { ...b, style };
  });
}

function hexOf(css: string | undefined): string | undefined {
  return css === undefined ? undefined : sanitizeCssColor(css);
}

/** Fill / outline of a `wps:wsp`, from `wps:spPr` with `wps:style` (`fillRef`/`lnRef`) as the fallback. */
function parseShapeBox(wsp: XmlElement, ctx: DocxContext): ShapeBox {
  const spPr = firstChild(wsp, NS.wps, 'spPr');
  const style = firstChild(wsp, NS.wps, 'style');
  let fill: string | undefined;
  const hasExplicitFill =
    spPr !== undefined && ['solidFill', 'noFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill'].some((n) => childElements(spPr, NS.a, n).length > 0);
  if (spPr !== undefined) fill = hexOf(parseSolidFill(spPr, ctx.theme));
  if (!hasExplicitFill && style !== undefined) {
    const fillRef = childElements(style, NS.a, 'fillRef')[0];
    if (fillRef !== undefined && getAttr(fillRef, null, 'idx') !== '0') fill = hexOf(parseColorChild(fillRef, ctx.theme));
  }

  const ln = spPr === undefined ? undefined : childElements(spPr, NS.a, 'ln')[0];
  const lnHasPaint = ln !== undefined && ['solidFill', 'noFill', 'gradFill', 'pattFill'].some((n) => childElements(ln, NS.a, n).length > 0);
  let stroke: string | undefined;
  if (spPr !== undefined) stroke = hexOf(parseLineStroke(spPr, ctx.theme));
  if (!lnHasPaint && style !== undefined) {
    const lnRef = childElements(style, NS.a, 'lnRef')[0];
    if (lnRef !== undefined && getAttr(lnRef, null, 'idx') !== '0') stroke = hexOf(parseColorChild(lnRef, ctx.theme));
  }
  let edge: BorderEdge | undefined;
  if (stroke !== undefined) {
    const { strokeWidthPt, strokeDash } = parseLineStyle(spPr);
    edge = {
      style: strokeDash === 'dashed' ? 'dashed' : strokeDash === 'dotted' ? 'dotted' : 'single',
      widthPt: strokeWidthPt ?? 0.75,
      color: stroke,
    };
  }
  return { ...(fill !== undefined ? { fill } : {}), ...(edge !== undefined ? { edge } : {}) };
}

interface GroupScale {
  readonly x: number;
  readonly y: number;
}

/** Scale from a group's child coordinate space (`a:chExt`) to its own extent (`a:ext`), accumulated over nesting. */
function childScale(group: XmlElement, parent: GroupScale): GroupScale {
  const xfrm = childElements(firstChild(group, NS.wpg, 'grpSpPr') ?? group, NS.a, 'xfrm')[0];
  const ext = childElements(xfrm ?? group, NS.a, 'ext')[0];
  const chExt = childElements(xfrm ?? group, NS.a, 'chExt')[0];
  const ratio = (a: XmlElement | undefined, b: XmlElement | undefined, attr: string): number => {
    const num = Number(getAttr(a, null, attr));
    const den = Number(getAttr(b, null, attr));
    return Number.isFinite(num) && Number.isFinite(den) && num > 0 && den > 0 ? num / den : 1;
  };
  return { x: parent.x * ratio(ext, chExt, 'cx'), y: parent.y * ratio(ext, chExt, 'cy') };
}

function hoistGroupPicture(pic: XmlElement, ctx: DocxContext, scale: GroupScale): boolean {
  const target = ctx.hoist;
  if (target === undefined) return false;
  const blipFill = firstChild(pic, NS.pic, 'blipFill');
  const blip = blipFill === undefined ? undefined : firstChild(blipFill, NS.a, 'blip');
  const assetId = blipEmbedId(blip, ctx);
  if (assetId === undefined) return false;
  const cNvPr = firstChild(firstChild(pic, NS.pic, 'nvPicPr'), NS.pic, 'cNvPr');
  const descr = getAttr(cNvPr, null, 'descr');
  const name = getAttr(cNvPr, null, 'name');
  const alt = descr !== undefined && descr !== '' ? descr : (name ?? '');
  const ext = childElements(childElements(firstChild(pic, NS.pic, 'spPr') ?? pic, NS.a, 'xfrm')[0] ?? pic, NS.a, 'ext')[0];
  const cx = Number(getAttr(ext, null, 'cx'));
  const cy = Number(getAttr(ext, null, 'cy'));
  const crop = parseSrcRectCrop(blipFill);
  const image: ImageNode = {
    kind: 'image',
    assetId,
    alt,
    ...(Number.isFinite(cx) && cx > 0 ? { widthPt: emuToPt(cx * scale.x) } : {}),
    ...(Number.isFinite(cy) && cy > 0 ? { heightPt: emuToPt(cy * scale.y) } : {}),
    ...(crop !== undefined ? { crop } : {}),
  };
  const paragraph: ParagraphBlock = {
    kind: 'paragraph',
    style: { spaceBeforePt: 0, spaceAfterPt: 0 },
    pagination: { widowControl: true },
    children: [image],
  };
  target.push(paragraph);
  return true;
}

/**
 * Walks a drawing for shapes and hoists their content after the host paragraph:
 * `wps:wsp` text boxes (with the shape's fill/outline), `pic:pic` pictures and nested `wpg:wgp` groups
 * (depth-capped). Returns true when any text box or picture content was found.
 */
export function hoistWpsShapesFromDrawing(drawing: XmlElement, ctx: DocxContext): boolean {
  let found = false;

  const walk = (el: XmlElement, groupDepth: number, scale: GroupScale): void => {
    for (const child of el.children) {
      if (child.type !== 'element') continue;
      if (child.ns === NS.mc && child.localName === 'AlternateContent') {
        const branch = pickAlternateContent(child);
        if (branch !== undefined) walk(branch, groupDepth, scale);
      } else if (child.ns === NS.wps && child.localName === 'wsp') {
        const content = firstChild(firstChild(child, NS.wps, 'txbx'), NS.w, 'txbxContent');
        if (content === undefined) continue;
        found = true;
        hoistTxbxContent(content, ctx, parseShapeBox(child, ctx));
      } else if (child.ns === NS.wpg && child.localName === 'wgp') {
        if (groupDepth >= MAX_TEXTBOX_DEPTH) {
          ctx.diagnostics.warn('TEXTBOX_DEPTH', ctx.partPath, 'Nested group shape depth limit reached', 'wpg:wgp');
          continue;
        }
        walk(child, groupDepth + 1, childScale(child, scale));
      } else if (child.ns === NS.pic && child.localName === 'pic' && groupDepth > 0) {
        if (hoistGroupPicture(child, ctx, scale)) found = true;
      } else if (child.ns === NS.w && child.localName === 'txbxContent') {
        continue; // owned by its wps:wsp; nested drawings are handled when its paragraphs are parsed
      } else {
        walk(child, groupDepth, scale);
      }
    }
  };
  walk(drawing, 0, { x: 1, y: 1 });
  return found;
}

/** Hoists the `w:txbxContent` of every `wps:wsp` in `drawing` (kept for API compatibility). */
export function hoistWpsTextboxFromDrawing(drawing: XmlElement, ctx: DocxContext): boolean {
  return hoistWpsShapesFromDrawing(drawing, ctx);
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