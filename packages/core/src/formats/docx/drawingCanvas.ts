/**
 * Word 2010 drawing extensions (MS-ODRAWXML §2.13 / §2.16 / §2.17 / §2.18):
 * `wps:wsp` shapes, `wpg:wgp` groups, `wpc:wpc` canvases, and `wp14` anchor size/offset/ids.
 *
 * Pure functions over parsed {@link XmlElement} trees so they can be unit-tested without a package.
 */
import { DEFAULT_PAGE_SETUP } from '../../defaults.js';
import { NS } from '../../xml/namespaces.js';
import { firstChild, getAttr, getAttrLocal, textContent, type XmlElement } from '../../xml/parser.js';
import { dmlFixedPercentToRatio } from '../ooxml/units.js';

/** The four 2010-vintage Word drawing namespaces under schemas.microsoft.com. */
export const WML_DRAW_EXT_NAMESPACES = {
  /** `office/word/2010/wordprocessingShape` (`wps:wsp`). */
  wps: NS.wps,
  /** `office/word/2010/wordprocessingGroup` (`wpg:wgp`). */
  wpg: NS.wpg,
  /** `office/word/2010/wordprocessingCanvas` (`wpc:wpc`). */
  wpc: NS.wpc,
  /** `office/word/2010/wordprocessingDrawing` (`wp14` offsets, relative sizes, edit ids). */
  wp14: NS.wp14,
} as const;

const DRAW_EXT_URIS: ReadonlySet<string> = new Set(Object.values(WML_DRAW_EXT_NAMESPACES));

/** `true` when `uri` is one of the four namespaces in {@link WML_DRAW_EXT_NAMESPACES}. */
export function isWmlDrawExtNamespace(uri: string | null | undefined): boolean {
  return uri !== null && uri !== undefined && DRAW_EXT_URIS.has(uri);
}

const ST_EDIT_ID_MAX = 0x8000_0000;

export const ST_SIZE_REL_FROM_H = ['margin', 'page', 'leftMargin', 'rightMargin', 'insideMargin', 'outsideMargin'] as const;
export type STSizeRelFromH = (typeof ST_SIZE_REL_FROM_H)[number];

export const ST_SIZE_REL_FROM_V = ['margin', 'page', 'topMargin', 'bottomMargin', 'insideMargin', 'outsideMargin'] as const;
export type STSizeRelFromV = (typeof ST_SIZE_REL_FROM_V)[number];

export interface Wp14PageMetrics {
  readonly widthPt: number;
  readonly heightPt: number;
  readonly marginsPt: { readonly top: number; readonly right: number; readonly bottom: number; readonly left: number };
}

export const DEFAULT_WP14_PAGE: Wp14PageMetrics = {
  widthPt: DEFAULT_PAGE_SETUP.widthPt,
  heightPt: DEFAULT_PAGE_SETUP.heightPt,
  marginsPt: DEFAULT_PAGE_SETUP.marginsPt,
};

export interface NonVisualDrawingProps {
  readonly id?: string;
  readonly name?: string;
  readonly descr?: string;
}

export interface WordprocessingTextboxInfo {
  /** Document-wide story id (`txbx/@id`, default 0). */
  readonly id: number;
  /** `w:txbxContent` / `wne:txbxContent` payload, when present. */
  readonly content?: XmlElement;
}

export interface WordprocessingLinkedTextbox {
  readonly id: number;
  readonly seq: number;
}

export interface WordprocessingShape {
  readonly element: XmlElement;
  readonly cNvPr?: NonVisualDrawingProps;
  readonly cNvPrPresent: boolean;
  /** `cNvCnPr` marks a connector rather than a plain shape. */
  readonly isConnector: boolean;
  readonly spPr?: XmlElement;
  readonly style?: XmlElement;
  readonly txbx?: WordprocessingTextboxInfo;
  readonly linkedTxbx?: WordprocessingLinkedTextbox;
  readonly bodyPr?: XmlElement;
  /** `wps:wsp/@normalEastAsianFlow`; when true, bodyPr `@vert` is ignored and flow is `tbV`. */
  readonly normalEastAsianFlow: boolean;
  readonly bodyPrVert?: string;
  /** Effective vertical flow after applying {@link WordprocessingShape.normalEastAsianFlow}. */
  readonly effectiveVert?: string;
  /** Missing required `spPr` or `bodyPr`. */
  readonly malformed: boolean;
}

export interface WordprocessingGraphicFrame {
  readonly element: XmlElement;
  readonly cNvPr?: NonVisualDrawingProps;
  readonly cNvFrPr?: XmlElement;
  readonly xfrm?: XmlElement;
  readonly graphic?: XmlElement;
}

export type WordprocessingDrawingChild =
  | { readonly kind: 'shape'; readonly shape: WordprocessingShape }
  | { readonly kind: 'group'; readonly group: WordprocessingGroup }
  | { readonly kind: 'picture'; readonly pic: XmlElement }
  | { readonly kind: 'graphicFrame'; readonly frame: WordprocessingGraphicFrame }
  | { readonly kind: 'contentPart'; readonly element: XmlElement };

export interface WordprocessingGroup {
  readonly element: XmlElement;
  readonly cNvPr?: NonVisualDrawingProps;
  readonly cNvPrPresent: boolean;
  readonly cNvGrpSpPr?: XmlElement;
  readonly grpSpPr?: XmlElement;
  readonly children: readonly WordprocessingDrawingChild[];
  readonly malformed: boolean;
}

export interface WordprocessingCanvas {
  readonly element: XmlElement;
  readonly bg?: XmlElement;
  readonly whole?: XmlElement;
  readonly children: readonly WordprocessingDrawingChild[];
}

export interface Wp14SizeRelH {
  readonly relativeFrom: STSizeRelFromH;
  readonly pctWidth: number;
}

export interface Wp14SizeRelV {
  readonly relativeFrom: STSizeRelFromV;
  readonly pctHeight: number;
}

export interface Wp14AnchorExtensions {
  /** Raw `ST_Percentage` (1/1000th of a percent) of `wp14:pctPosHOffset`. */
  readonly pctPosHOffset?: number;
  readonly pctPosVOffset?: number;
  readonly sizeRelH?: Wp14SizeRelH;
  readonly sizeRelV?: Wp14SizeRelV;
  readonly anchorId?: string;
  readonly editId?: string;
}

export interface LinkedTextBoxStory {
  readonly id: number;
  /** Shape that carries `txbx` (the story head). Absent when only linked frames exist. */
  readonly head?: WordprocessingShape;
  /** Linked frames in ascending `@seq` order. */
  readonly frames: readonly WordprocessingShape[];
}

function onOff(raw: string | undefined, dflt: boolean): boolean {
  if (raw === undefined) return dflt;
  const v = raw.trim().toLowerCase();
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return dflt;
}

function unsignedShort(raw: string | undefined, dflt?: number): number | undefined {
  if (raw === undefined || raw.trim() === '') return dflt;
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : dflt;
}

function childAny(el: XmlElement | undefined, localName: string, namespaces: readonly (string | null)[]): XmlElement | undefined {
  if (el === undefined) return undefined;
  for (const ns of namespaces) {
    const found = firstChild(el, ns, localName);
    if (found !== undefined) return found;
  }
  for (const c of el.children) {
    if (c.type === 'element' && c.localName === localName) return c;
  }
  return undefined;
}

function parseCNvPr(el: XmlElement | undefined): NonVisualDrawingProps | undefined {
  if (el === undefined) return undefined;
  const id = getAttr(el, null, 'id') ?? getAttrLocal(el, 'id');
  const name = getAttr(el, null, 'name') ?? getAttrLocal(el, 'name');
  const descr = getAttr(el, null, 'descr') ?? getAttrLocal(el, 'descr');
  if (id === undefined && name === undefined && descr === undefined) return {};
  return {
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(descr !== undefined ? { descr } : {}),
  };
}

function findTxbxContent(txbx: XmlElement): XmlElement | undefined {
  const w = firstChild(txbx, NS.w, 'txbxContent');
  if (w !== undefined) return w;
  for (const c of txbx.children) {
    if (c.type === 'element' && c.localName === 'txbxContent') return c;
  }
  return undefined;
}

/**
 * Parses a `wps:wsp` (`CT_WordprocessingShape`). `cNvPr` is required except when the shape sits
 * directly inside `a:graphicData`; `cNvSpPr` vs `cNvCnPr` decides connector vs plain shape.
 */
export function parseWordprocessingShape(wspEl: XmlElement): WordprocessingShape {
  const cNvPrEl = childAny(wspEl, 'cNvPr', [NS.wps, NS.a]);
  const cNvCnPr = childAny(wspEl, 'cNvCnPr', [NS.wps, NS.a]);
  const spPr = childAny(wspEl, 'spPr', [NS.wps, NS.a]);
  const style = childAny(wspEl, 'style', [NS.wps, NS.a]);
  const txbxEl = childAny(wspEl, 'txbx', [NS.wps]);
  const linkedEl = childAny(wspEl, 'linkedTxbx', [NS.wps]);
  const bodyPr = childAny(wspEl, 'bodyPr', [NS.wps, NS.a]);
  const normalEastAsianFlow = onOff(getAttr(wspEl, null, 'normalEastAsianFlow') ?? getAttrLocal(wspEl, 'normalEastAsianFlow'), false);
  const bodyPrVert = bodyPr === undefined ? undefined : (getAttr(bodyPr, null, 'vert') ?? getAttrLocal(bodyPr, 'vert'));
  const effectiveVert = normalEastAsianFlow ? 'tbV' : bodyPrVert;
  const txbx =
    txbxEl === undefined
      ? undefined
      : (() => {
          const content = findTxbxContent(txbxEl);
          const id = unsignedShort(getAttr(txbxEl, null, 'id') ?? getAttrLocal(txbxEl, 'id'), 0) ?? 0;
          return { id, ...(content !== undefined ? { content } : {}) };
        })();
  const linkedId = linkedEl === undefined ? undefined : unsignedShort(getAttr(linkedEl, null, 'id') ?? getAttrLocal(linkedEl, 'id'));
  const linkedSeq = linkedEl === undefined ? undefined : unsignedShort(getAttr(linkedEl, null, 'seq') ?? getAttrLocal(linkedEl, 'seq'));
  const linkedTxbx =
    linkedEl !== undefined && linkedId !== undefined && linkedSeq !== undefined && linkedSeq > 0
      ? { id: linkedId, seq: linkedSeq }
      : undefined;
  const cNvPr = parseCNvPr(cNvPrEl);
  return {
    element: wspEl,
    ...(cNvPr !== undefined ? { cNvPr } : {}),
    cNvPrPresent: cNvPrEl !== undefined,
    isConnector: cNvCnPr !== undefined,
    ...(spPr !== undefined ? { spPr } : {}),
    ...(style !== undefined ? { style } : {}),
    ...(txbx !== undefined ? { txbx } : {}),
    ...(linkedTxbx !== undefined ? { linkedTxbx } : {}),
    ...(bodyPr !== undefined ? { bodyPr } : {}),
    normalEastAsianFlow,
    ...(bodyPrVert !== undefined ? { bodyPrVert } : {}),
    ...(effectiveVert !== undefined ? { effectiveVert } : {}),
    malformed: spPr === undefined || bodyPr === undefined,
  };
}

function parseGraphicFrame(el: XmlElement): WordprocessingGraphicFrame {
  const cNvPrEl = childAny(el, 'cNvPr', [NS.wpg, NS.wpc, NS.a]);
  const cNvFrPr = childAny(el, 'cNvFrPr', [NS.wpg, NS.wpc, NS.a]);
  const xfrm = childAny(el, 'xfrm', [NS.wpg, NS.wpc, NS.a]);
  const graphic = childAny(el, 'graphic', [NS.a]);
  const cNvPr = parseCNvPr(cNvPrEl);
  return {
    element: el,
    ...(cNvPr !== undefined ? { cNvPr } : {}),
    ...(cNvFrPr !== undefined ? { cNvFrPr } : {}),
    ...(xfrm !== undefined ? { xfrm } : {}),
    ...(graphic !== undefined ? { graphic } : {}),
  };
}

function parseGroupChildren(el: XmlElement, allowCanvas: boolean): WordprocessingDrawingChild[] {
  const out: WordprocessingDrawingChild[] = [];
  for (const child of el.children) {
    if (child.type !== 'element') continue;
    if (child.ns === NS.wps && child.localName === 'wsp') {
      out.push({ kind: 'shape', shape: parseWordprocessingShape(child) });
    } else if (child.ns === NS.wpg && (child.localName === 'wgp' || child.localName === 'grpSp')) {
      out.push({ kind: 'group', group: parseWordprocessingGroup(child) });
    } else if (child.ns === NS.pic && child.localName === 'pic') {
      out.push({ kind: 'picture', pic: child });
    } else if (child.localName === 'graphicFrame' && (child.ns === NS.wpg || child.ns === NS.wpc || child.ns === NS.a)) {
      out.push({ kind: 'graphicFrame', frame: parseGraphicFrame(child) });
    } else if (child.localName === 'contentPart' && (child.ns === NS.w14 || child.ns === NS.wpg || child.ns === NS.wpc)) {
      out.push({ kind: 'contentPart', element: child });
    } else if (allowCanvas && child.ns === NS.wpc && child.localName === 'wpc') {
      // A canvas is not a legal child of a group or shape; skip rather than guess.
      continue;
    }
  }
  return out;
}

/**
 * Parses a `wpg:wgp` / `wpg:grpSp` (`CT_WordprocessingGroup`). Child properties override `grpSpPr`.
 */
export function parseWordprocessingGroup(wgpEl: XmlElement): WordprocessingGroup {
  const cNvPrEl = childAny(wgpEl, 'cNvPr', [NS.wpg, NS.a]);
  const cNvGrpSpPr = childAny(wgpEl, 'cNvGrpSpPr', [NS.wpg, NS.a]);
  const grpSpPr = childAny(wgpEl, 'grpSpPr', [NS.wpg, NS.a]);
  const cNvPr = parseCNvPr(cNvPrEl);
  return {
    element: wgpEl,
    ...(cNvPr !== undefined ? { cNvPr } : {}),
    cNvPrPresent: cNvPrEl !== undefined,
    ...(cNvGrpSpPr !== undefined ? { cNvGrpSpPr } : {}),
    ...(grpSpPr !== undefined ? { grpSpPr } : {}),
    children: parseGroupChildren(wgpEl, false),
    malformed: cNvGrpSpPr === undefined || grpSpPr === undefined,
  };
}

/**
 * Parses a `wpc:wpc` (`CT_WordprocessingCanvas`): optional `bg` / `whole`, then shapes, pictures,
 * content parts, groups and graphic frames in document order.
 */
export function parseWordprocessingCanvas(wpcEl: XmlElement): WordprocessingCanvas {
  const bg = childAny(wpcEl, 'bg', [NS.wpc, NS.a]);
  const whole = childAny(wpcEl, 'whole', [NS.wpc, NS.a]);
  return {
    element: wpcEl,
    ...(bg !== undefined ? { bg } : {}),
    ...(whole !== undefined ? { whole } : {}),
    children: parseGroupChildren(wpcEl, true),
  };
}

/** Collects every `wps:wsp` under a parsed group or canvas (depth-first, document order). */
export function collectWordprocessingShapes(
  node: WordprocessingGroup | WordprocessingCanvas | readonly WordprocessingDrawingChild[],
): WordprocessingShape[] {
  const children: readonly WordprocessingDrawingChild[] = 'children' in node ? node.children : node;
  const out: WordprocessingShape[] = [];
  for (const child of children) {
    if (child.kind === 'shape') out.push(child.shape);
    else if (child.kind === 'group') out.push(...collectWordprocessingShapes(child.group));
  }
  return out;
}

/**
 * Orders linked text-box stories by `(@id, @seq)`. The head shape holds `txbx`; later frames hold
 * `linkedTxbx`. A linked shape with no matching head is kept as an empty frame.
 */
export function resolveLinkedTextBoxChain(shapes: readonly WordprocessingShape[]): LinkedTextBoxStory[] {
  const byId = new Map<number, { head?: WordprocessingShape; frames: { seq: number; shape: WordprocessingShape }[] }>();
  const story = (id: number) => {
    let s = byId.get(id);
    if (s === undefined) {
      s = { frames: [] };
      byId.set(id, s);
    }
    return s;
  };
  for (const shape of shapes) {
    if (shape.txbx !== undefined) {
      const s = story(shape.txbx.id);
      if (s.head === undefined) s.head = shape;
    } else if (shape.linkedTxbx !== undefined) {
      story(shape.linkedTxbx.id).frames.push({ seq: shape.linkedTxbx.seq, shape });
    }
  }
  const ids = [...byId.keys()].sort((a, b) => a - b);
  return ids.map((id) => {
    const s = byId.get(id)!;
    s.frames.sort((a, b) => a.seq - b.seq);
    return {
      id,
      ...(s.head !== undefined ? { head: s.head } : {}),
      frames: s.frames.map((f) => f.shape),
    };
  });
}

/** Child fill/line/effect wins over the group's shared `grpSpPr` when both set the same property. */
export function resolveGroupChildProperty<T>(childValue: T | undefined, groupValue: T | undefined): T | undefined {
  return childValue !== undefined ? childValue : groupValue;
}

function walkElements(root: XmlElement, visit: (el: XmlElement) => void): void {
  visit(root);
  for (const c of root.children) {
    if (c.type === 'element') walkElements(c, visit);
  }
}

function parsePercentageValue(el: XmlElement | undefined): number | undefined {
  if (el === undefined) return undefined;
  const raw = textContent(el).trim() || (getAttr(el, null, 'val') ?? getAttrLocal(el, 'val') ?? '');
  if (raw === '') return undefined;
  const ratio = dmlFixedPercentToRatio(raw);
  if (ratio !== undefined) return ratio * 100_000;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined {
  if (value !== undefined && (allowed as readonly string[]).includes(value)) return value as T;
  return undefined;
}

/**
 * Parses `ST_EditId`: eight hexadecimal digits, numeric range `(0, 0x80000000)`.
 * Returns the original lexical form when valid.
 */
export function parseStEditId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const t = raw.trim();
  if (!/^[0-9a-fA-F]{8}$/.test(t)) return undefined;
  const n = Number.parseInt(t, 16);
  if (!(n > 0 && n < ST_EDIT_ID_MAX)) return undefined;
  return t;
}

/**
 * After a non-text edit of an anchored/inline object, `editId` must be rewritten or dropped.
 * Editing only nested `txbxContent` text does not require a change.
 */
export function editIdAfterObjectChange(
  current: string | undefined,
  objectEdited: boolean,
  textOnlyInTxbxContent: boolean,
): string | undefined {
  if (!objectEdited || textOnlyInTxbxContent) return current;
  return undefined;
}

function findPctOffset(root: XmlElement, localName: string): number | undefined {
  let found: number | undefined;
  walkElements(root, (el) => {
    if (found !== undefined) return;
    if (el.ns === NS.wp14 && el.localName === localName) found = parsePercentageValue(el);
  });
  return found;
}

function parseSizeRelH(el: XmlElement): Wp14SizeRelH | undefined {
  const relativeFrom = oneOf(getAttr(el, null, 'relativeFrom') ?? getAttrLocal(el, 'relativeFrom'), ST_SIZE_REL_FROM_H);
  const pctEl = childAny(el, 'pctWidth', [NS.wp14]);
  const pctWidth = parsePercentageValue(pctEl);
  if (relativeFrom === undefined || pctWidth === undefined) return undefined;
  return { relativeFrom, pctWidth };
}

function parseSizeRelV(el: XmlElement): Wp14SizeRelV | undefined {
  const relativeFrom = oneOf(getAttr(el, null, 'relativeFrom') ?? getAttrLocal(el, 'relativeFrom'), ST_SIZE_REL_FROM_V);
  const pctEl = childAny(el, 'pctHeight', [NS.wp14]);
  const pctHeight = parsePercentageValue(pctEl);
  if (relativeFrom === undefined || pctHeight === undefined) return undefined;
  return { relativeFrom, pctHeight };
}

/**
 * Parses `wp14:pctPosHOffset` / `pctPosVOffset`, `wp14:sizeRelH` / `sizeRelV`, and `wp14:anchorId` / `editId`
 * on a `wp:anchor` or `wp:inline` (including values nested in `mc:AlternateContent`).
 */
export function parseWp14AnchorExtensions(anchorEl: XmlElement): Wp14AnchorExtensions {
  const pctPosHOffset = findPctOffset(anchorEl, 'pctPosHOffset');
  const pctPosVOffset = findPctOffset(anchorEl, 'pctPosVOffset');
  let sizeRelH: Wp14SizeRelH | undefined;
  let sizeRelV: Wp14SizeRelV | undefined;
  walkElements(anchorEl, (el) => {
    if (el.ns !== NS.wp14) return;
    if (el.localName === 'sizeRelH' && sizeRelH === undefined) sizeRelH = parseSizeRelH(el);
    if (el.localName === 'sizeRelV' && sizeRelV === undefined) sizeRelV = parseSizeRelV(el);
  });
  const anchorId = parseStEditId(getAttr(anchorEl, NS.wp14, 'anchorId') ?? getAttrLocal(anchorEl, 'anchorId'));
  const editId = parseStEditId(getAttr(anchorEl, NS.wp14, 'editId') ?? getAttrLocal(anchorEl, 'editId'));
  return {
    ...(pctPosHOffset !== undefined ? { pctPosHOffset } : {}),
    ...(pctPosVOffset !== undefined ? { pctPosVOffset } : {}),
    ...(sizeRelH !== undefined ? { sizeRelH } : {}),
    ...(sizeRelV !== undefined ? { sizeRelV } : {}),
    ...(anchorId !== undefined ? { anchorId } : {}),
    ...(editId !== undefined ? { editId } : {}),
  };
}

/** `ST_Percentage` (1/1000th of a percent) → fraction of the reference box (`100000` = 1.0). */
export function resolveWp14PctOffsetFraction(pct: number | string): number {
  const ratio = dmlFixedPercentToRatio(pct);
  return ratio ?? 0;
}

function referenceSpanPt(relativeFrom: string, page: Wp14PageMetrics, axis: 'H' | 'V'): number {
  const { widthPt, heightPt, marginsPt } = page;
  if (axis === 'H') {
    switch (relativeFrom) {
      case 'page':
        return widthPt;
      case 'margin':
        return Math.max(0, widthPt - marginsPt.left - marginsPt.right);
      case 'leftMargin':
      case 'insideMargin':
        return marginsPt.left;
      case 'rightMargin':
      case 'outsideMargin':
        return marginsPt.right;
      default:
        return widthPt;
    }
  }
  switch (relativeFrom) {
    case 'page':
      return heightPt;
    case 'margin':
      return Math.max(0, heightPt - marginsPt.top - marginsPt.bottom);
    case 'topMargin':
    case 'insideMargin':
      return marginsPt.top;
    case 'bottomMargin':
    case 'outsideMargin':
      return marginsPt.bottom;
    default:
      return heightPt;
  }
}

/**
 * Resolves `wp14:sizeRelH/@relativeFrom` + `pctWidth` (or the vertical pair) against a page box.
 * `pct` is the raw `ST_PositivePercentage` (1/1000th of a percent).
 */
export function resolveWp14RelativeSizePt(
  pct: number | string,
  relativeFrom: string,
  axis: 'H' | 'V',
  page: Wp14PageMetrics = DEFAULT_WP14_PAGE,
): number {
  return referenceSpanPt(relativeFrom, page, axis) * resolveWp14PctOffsetFraction(pct);
}

/** Containment allowed by MS-ODRAWXML: canvases nest groups, not the other way around. */
export function canvasAcceptsChild(kind: WordprocessingDrawingChild['kind']): boolean {
  return kind === 'shape' || kind === 'picture' || kind === 'contentPart' || kind === 'group' || kind === 'graphicFrame';
}

export function groupAcceptsChild(kind: WordprocessingDrawingChild['kind']): boolean {
  return kind === 'shape' || kind === 'group' || kind === 'graphicFrame' || kind === 'picture' || kind === 'contentPart';
}

/** Shapes are leaves; they do not nest drawing children. */
export function shapeAcceptsDrawingChild(): boolean {
  return false;
}
