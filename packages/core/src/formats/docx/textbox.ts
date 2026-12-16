import type { BlockNode, BorderEdge, BoxBorders, BoxSpacingPt, ImageNode, ParagraphBlock, TextboxFrameStyle } from '../../ir/types.js';
import { sanitizeCssColor } from '../../security/sanitize.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, firstChild, getAttr, type XmlElement } from '../../xml/parser.js';
import { emuToPt } from '../ooxml/units.js';
import { wChild } from '../ooxml/wml.js';
import { parseColorChild, parseLineStroke, parseLineStyle, parseSolidFill } from '../pptx/shapes.js';
import type { DocxContext } from './context.js';
import { blipEmbedId, parseAnchorLayout, parseSrcRectCrop, resolveVmlShapePathAttribute } from './drawing.js';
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
  /** Visual frame metadata attached to every hoisted paragraph (without its `id`, assigned at hoist time). */
  readonly frame?: Omit<TextboxFrameStyle, 'id'>;
}

/** Deterministic per-document text box ids (`tb-1`, `tb-2`, …), keyed by the document-wide counters object. */
const TEXTBOX_COUNTERS = new WeakMap<object, number>();

function nextTextboxId(ctx: DocxContext): string {
  const n = (TEXTBOX_COUNTERS.get(ctx.counters) ?? 0) + 1;
  TEXTBOX_COUNTERS.set(ctx.counters, n);
  return `tb-${n}`;
}

/** Attaches one shared `textboxFrame` to the top-level paragraphs of a hoisted text box (nested boxes keep their own). */
function attachFrame(blocks: readonly BlockNode[], frame: Omit<TextboxFrameStyle, 'id'>, ctx: DocxContext): BlockNode[] {
  if (!blocks.some((b) => b.kind === 'paragraph' && b.textboxFrame === undefined)) return [...blocks];
  const textboxFrame: TextboxFrameStyle = { id: nextTextboxId(ctx), ...frame };
  return blocks.map((b): BlockNode => (b.kind === 'paragraph' && b.textboxFrame === undefined ? { ...b, textboxFrame } : b));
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
    const painted = box === undefined ? blocks : applyShapeBox(blocks, box);
    target.push(...(box?.frame === undefined ? painted : attachFrame(painted, box.frame, ctx)));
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
  const frame = parseDrawingFrame(wsp, ctx);
  return { ...(fill !== undefined ? { fill } : {}), ...(edge !== undefined ? { edge } : {}), ...(frame !== undefined ? { frame } : {}) };
}

const DEFAULT_FRAME_STROKE = '#64748b';
const ROUND_RECT_RADIUS_PT = 6;

type FrameProps = Omit<TextboxFrameStyle, 'id'>;

function allSides(edge: BorderEdge): BoxBorders {
  return { top: edge, right: edge, bottom: edge, left: edge };
}

/** Visual frame (fill, outline, corner radius, width, insets) of a `wps:wsp`, or `undefined` when it has none. */
function parseDrawingFrame(wsp: XmlElement, ctx: DocxContext): FrameProps | undefined {
  const spPr = firstChild(wsp, NS.wps, 'spPr');
  const bodyPr = firstChild(wsp, NS.wps, 'bodyPr');
  const frame: { -readonly [K in keyof FrameProps]: FrameProps[K] } = {};

  if (spPr !== undefined) {
    const fill = hexOf(parseSolidFill(spPr, ctx.theme));
    if (fill !== undefined) frame.backgroundColor = fill;

    const ln = childElements(spPr, NS.a, 'ln')[0];
    if (ln !== undefined && childElements(ln, NS.a, 'noFill').length === 0) {
      const w = Number(getAttr(ln, null, 'w'));
      const color = hexOf(parseSolidFill(ln, ctx.theme)) ?? DEFAULT_FRAME_STROKE;
      const dash = parseLineStyle(spPr).strokeDash;
      frame.borders = allSides({
        style: dash === 'dashed' ? 'dashed' : dash === 'dotted' ? 'dotted' : 'single',
        widthPt: Number.isFinite(w) && w > 0 ? emuToPt(w) : 0.75,
        color,
      });
    }

    if (getAttr(childElements(spPr, NS.a, 'prstGeom')[0], null, 'prst') === 'roundRect') frame.borderRadiusPt = ROUND_RECT_RADIUS_PT;

    const ext = childElements(childElements(spPr, NS.a, 'xfrm')[0] ?? spPr, NS.a, 'ext')[0];
    const cx = Number(getAttr(ext, null, 'cx'));
    if (Number.isFinite(cx) && cx > 0) frame.widthPt = emuToPt(cx);
  }

  if (bodyPr !== undefined) {
    const inset = (attr: string, fallbackEmu: number): number | undefined => {
      const raw = getAttr(bodyPr, null, attr);
      if (raw === undefined) return undefined;
      const n = Number(raw);
      return Number.isFinite(n) && n >= 0 ? emuToPt(n) : emuToPt(fallbackEmu);
    };
    const l = inset('lIns', 91440);
    const t = inset('tIns', 45720);
    const r = inset('rIns', 91440);
    const b = inset('bIns', 45720);
    if (l !== undefined || t !== undefined || r !== undefined || b !== undefined) {
      const padding: BoxSpacingPt = {
        top: t ?? emuToPt(45720),
        right: r ?? emuToPt(91440),
        bottom: b ?? emuToPt(45720),
        left: l ?? emuToPt(91440),
      };
      frame.paddingPt = padding;
    }
  }
  return Object.keys(frame).length > 0 ? frame : undefined;
}

const VML_NAMED_COLORS: Readonly<Record<string, string>> = {
  black: '#000000',
  white: '#ffffff',
  red: '#ff0000',
  green: '#008000',
  blue: '#0000ff',
  yellow: '#ffff00',
  gray: '#808080',
  grey: '#808080',
  silver: '#c0c0c0',
  lime: '#00ff00',
  aqua: '#00ffff',
  cyan: '#00ffff',
  fuchsia: '#ff00ff',
  magenta: '#ff00ff',
  maroon: '#800000',
  navy: '#000080',
  olive: '#808000',
  purple: '#800080',
  teal: '#008080',
  orange: '#ffa500',
};

/** `#rrggbb` from a VML color (`#rgb`, `#rrggbb`, optionally followed by a ` [fill]` suffix, or `rgb(…)`), else a few named colors. */
function vmlColor(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const head = raw.trim().split(/\s+/)[0] ?? '';
  const named = Object.hasOwn(VML_NAMED_COLORS, head.toLowerCase()) ? VML_NAMED_COLORS[head.toLowerCase()] : undefined;
  return named ?? hexOf(head.startsWith('#') ? head : /^[0-9a-f]{6}$/i.test(head) ? head : raw.trim());
}

/** VML length (`1.5pt`, `2px`, `0.02in`, `1mm`, `1cm`) in points; a bare number is points. */
function vmlLengthPt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const m = /^\s*(\d*\.?\d+)\s*(pt|px|in|mm|cm|pc)?\s*$/i.exec(raw);
  if (m === null) return undefined;
  const n = Number(m[1]);
  const factor = { pt: 1, px: 0.75, in: 72, mm: 72 / 25.4, cm: 72 / 2.54, pc: 12 }[(m[2] ?? 'pt').toLowerCase()] ?? 1;
  return n * factor;
}

const vmlOff = (v: string | undefined): boolean => v !== undefined && ['f', 'false', '0'].includes(v.trim().toLowerCase());

/** Visual frame of the VML shape (`v:shape`, `v:rect`, `v:roundrect`, `v:oval`, `v:group`, `v:line`, …) that hosts a `v:textbox`. */
function parseVmlFrame(shape: XmlElement, textbox?: XmlElement): FrameProps | undefined {
  void resolveVmlShapePathAttribute(shape); // keeps formula/adj resolution wired for path-based shape hosts (Wave 10B)
  const frame: { -readonly [K in keyof FrameProps]: FrameProps[K] } = {};
  if (!vmlOff(getAttr(shape, null, 'filled'))) {
    const fill = vmlColor(getAttr(shape, null, 'fillcolor'));
    if (fill !== undefined) frame.backgroundColor = fill;
  }
  if (!vmlOff(getAttr(shape, null, 'stroked'))) {
    const rawColor = getAttr(shape, null, 'strokecolor');
    const rawWeight = getAttr(shape, null, 'strokeweight');
    if (rawColor !== undefined || rawWeight !== undefined) {
      frame.borders = allSides({ style: 'single', widthPt: vmlLengthPt(rawWeight) ?? 0.75, color: vmlColor(rawColor) ?? '#000000' });
    }
  }
  if (shape.localName === 'roundrect') frame.borderRadiusPt = ROUND_RECT_RADIUS_PT;
  const insetRaw = textbox === undefined ? undefined : getAttr(textbox, null, 'inset');
  if (insetRaw !== undefined) {
    const parts = insetRaw.split(',');
    const l = vmlLengthPt(parts[0]);
    const t = vmlLengthPt(parts[1]);
    const r = vmlLengthPt(parts[2]);
    const b = vmlLengthPt(parts[3]);
    if (l !== undefined || t !== undefined || r !== undefined || b !== undefined) {
      frame.paddingPt = {
        top: t ?? 3.6,
        right: r ?? 7.2,
        bottom: b ?? 3.6,
        left: l ?? 7.2,
      };
    }
  }
  return Object.keys(frame).length > 0 ? frame : undefined;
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

function hoistGroupPicture(pic: XmlElement, ctx: DocxContext, scale: GroupScale, layout?: ImageNode['layout']): boolean {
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
    ...(layout !== undefined ? { layout } : {}),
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
  const hostAnchor = findDescendant(drawing, NS.wp, 'anchor');
  const drawingLayout = hostAnchor === undefined ? undefined : parseAnchorLayout(hostAnchor);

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
        if (hoistGroupPicture(child, ctx, scale, drawingLayout)) found = true;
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

/** Hoists every `v:textbox/w:txbxContent` inside `pict` (across all VML shapes/groups); returns whether any text box content was found. */
export function hoistVmlTextboxFromPict(pict: XmlElement, ctx: DocxContext): boolean {
  let found = false;

  const walk = (el: XmlElement, host: XmlElement | undefined): void => {
    for (const child of el.children) {
      if (child.type !== 'element') continue;
      if (child.ns === NS.mc && child.localName === 'AlternateContent') {
        const branch = pickAlternateContent(child);
        if (branch !== undefined) walk(branch, host);
        continue;
      }
      if (child.ns === NS.v && child.localName === 'textbox') {
        const content = firstChild(child, NS.w, 'txbxContent');
        if (content !== undefined) {
          found = true;
          const frame = host === undefined ? undefined : parseVmlFrame(host, child);
          hoistTxbxContent(content, ctx, frame === undefined ? undefined : { frame });
        }
        continue;
      }
      const nextHost = child.ns === NS.v ? child : host;
      walk(child, nextHost);
    }
  };

  walk(pict, undefined);
  return found;
}