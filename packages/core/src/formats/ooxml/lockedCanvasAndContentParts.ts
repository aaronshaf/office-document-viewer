/**
 * DrawingML Locked Canvases (ECMA-376 Part 1 §20.3) and Word 2010 `w14:contentPart`
 * (MS-ODRAWXML §2.15, §2.16.3.2, §2.17.3.1).
 *
 * Strictly dispatches by namespace (`dlckcnv` vs editable `a:grpSp`, and `w14` under
 * `a:graphicData`, `wpg:wgp`, or `wpc:wpc`).
 */
import { NS } from '../../xml/namespaces.js';
import { getAttr, getAttrLocal, type XmlElement } from '../../xml/parser.js';

export const DML_LOCKED_CANVAS_NAMESPACES = {
  dlckcnv: NS.dlckcnv,
  dlckcnvTransitional: NS.dlckcnvTransitional,
  w14: NS.w14,
} as const;

export function isLockedCanvasNamespace(uri: string | null | undefined): boolean {
  return uri === NS.dlckcnv || uri === NS.dlckcnvTransitional;
}

export function isGraphicDataLockedCanvas(graphicData: XmlElement): boolean {
  return isLockedCanvasNamespace(getAttr(graphicData, null, 'uri'));
}

export function isGraphicDataW14ContentPart(graphicData: XmlElement): boolean {
  return getAttr(graphicData, null, 'uri') === NS.w14;
}

export interface GvmlNonVisualGroupProps {
  readonly id?: string;
  readonly name?: string;
  readonly descr?: string;
  readonly hasCNvGrpSpPr: boolean;
}

export type GvmlChildKind = 'txSp' | 'sp' | 'cxnSp' | 'pic' | 'graphicFrame' | 'grpSp';

export interface GvmlLeafChild {
  readonly kind: Exclude<GvmlChildKind, 'grpSp'>;
  readonly element: XmlElement;
}

export interface GvmlGroupNode {
  readonly kind: 'grpSp';
  /** True on the lockedCanvas root (ECMA-376 §20.3.2.1 read-only artwork contract). */
  readonly readOnly: boolean;
  readonly nvGrpSpPr?: GvmlNonVisualGroupProps;
  readonly grpSpPr?: XmlElement;
  readonly children: readonly (GvmlLeafChild | GvmlGroupNode)[];
  readonly extLst?: XmlElement;
}

export interface LockedCanvasTree {
  /** Always true: distinguishes lockedCanvas from an editable `a:grpSp`. */
  readonly locked: true;
  readonly namespace: string;
  readonly root: GvmlGroupNode;
}

const GVML_LEAF_KINDS: ReadonlySet<string> = new Set(['txSp', 'sp', 'cxnSp', 'pic', 'graphicFrame']);

function childByLocal(el: XmlElement, local: string): XmlElement | undefined {
  for (const c of el.children) {
    if (c.type === 'element' && c.localName === local) return c;
  }
  return undefined;
}

function parseNvGrpSpPr(el: XmlElement | undefined): GvmlNonVisualGroupProps | undefined {
  if (el === undefined) return undefined;
  const cNvPr = childByLocal(el, 'cNvPr');
  const cNvGrpSpPr = childByLocal(el, 'cNvGrpSpPr');
  const id = cNvPr !== undefined ? getAttr(cNvPr, null, 'id') : undefined;
  const name = cNvPr !== undefined ? getAttr(cNvPr, null, 'name') : undefined;
  const descr = cNvPr !== undefined ? getAttr(cNvPr, null, 'descr') : undefined;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(descr !== undefined ? { descr } : {}),
    hasCNvGrpSpPr: cNvGrpSpPr !== undefined,
  };
}

function parseGvmlGroup(el: XmlElement, readOnly: boolean): GvmlGroupNode {
  const nvGrpSpPr = parseNvGrpSpPr(childByLocal(el, 'nvGrpSpPr'));
  const grpSpPr = childByLocal(el, 'grpSpPr');
  const extLst = childByLocal(el, 'extLst');
  const children: (GvmlLeafChild | GvmlGroupNode)[] = [];
  for (const c of el.children) {
    if (c.type !== 'element') continue;
    if (c.localName === 'grpSp') {
      children.push(parseGvmlGroup(c, readOnly));
    } else if (GVML_LEAF_KINDS.has(c.localName)) {
      children.push({ kind: c.localName as GvmlLeafChild['kind'], element: c });
    }
  }
  return {
    kind: 'grpSp',
    readOnly,
    ...(nvGrpSpPr !== undefined ? { nvGrpSpPr } : {}),
    ...(grpSpPr !== undefined ? { grpSpPr } : {}),
    children,
    ...(extLst !== undefined ? { extLst } : {}),
  };
}

/**
 * Parses a `dlckcnv:lockedCanvas` element (or `a:graphicData` wrapping one).
 * Rejects ordinary editable `a:grpSp` nodes even if their child sequence matches `CT_GvmlGroupShape`.
 */
export function parseLockedCanvas(el: XmlElement): LockedCanvasTree | undefined {
  let canvasEl: XmlElement | undefined;
  if (el.localName === 'lockedCanvas' && isLockedCanvasNamespace(el.ns)) {
    canvasEl = el;
  } else if (el.localName === 'graphicData' && isGraphicDataLockedCanvas(el)) {
    for (const c of el.children) {
      if (c.type === 'element' && c.localName === 'lockedCanvas' && isLockedCanvasNamespace(c.ns)) {
        canvasEl = c;
        break;
      }
    }
  }
  if (canvasEl === undefined || canvasEl.ns === null) return undefined;
  return {
    locked: true,
    namespace: canvasEl.ns,
    root: parseGvmlGroup(canvasEl, true),
  };
}

export interface W14ContentPartNonVisual {
  readonly id?: string;
  readonly name?: string;
  readonly descr?: string;
  readonly hasInkProps: boolean;
}

export interface W14WordContentPart {
  readonly rId: string;
  /** Optional `a:ST_BlackWhiteMode` (display-only; defaults to `auto` when absent). */
  readonly bwMode: string;
  readonly nvContentPartPr?: W14ContentPartNonVisual;
  readonly xfrm?: XmlElement;
  readonly extLst?: XmlElement;
}

/** Parses `w14:contentPart` (`CT_WordContentPart`, MS-ODRAWXML §2.15.1.1, §2.15.3.1, §2.15.3.2). */
export function parseW14ContentPart(el: XmlElement): W14WordContentPart | undefined {
  if (el.ns !== NS.w14 || el.localName !== 'contentPart') return undefined;
  const rId = getAttr(el, NS.r, 'id') ?? getAttrLocal(el, 'id');
  if (rId === undefined || rId === '') return undefined;
  const bwMode = getAttr(el, null, 'bwMode') ?? 'auto';
  const nvEl = childByLocal(el, 'nvContentPartPr');
  let nvContentPartPr: W14ContentPartNonVisual | undefined;
  if (nvEl !== undefined) {
    const cNvPr = childByLocal(nvEl, 'cNvPr');
    const cNvCpPr = childByLocal(nvEl, 'cNvContentPartPr');
    const id = cNvPr !== undefined ? getAttr(cNvPr, null, 'id') : undefined;
    const name = cNvPr !== undefined ? getAttr(cNvPr, null, 'name') : undefined;
    const descr = cNvPr !== undefined ? getAttr(cNvPr, null, 'descr') : undefined;
    nvContentPartPr = {
      ...(id !== undefined ? { id } : {}),
      ...(name !== undefined ? { name } : {}),
      ...(descr !== undefined ? { descr } : {}),
      hasInkProps: cNvCpPr !== undefined,
    };
  }
  const xfrm = childByLocal(el, 'xfrm');
  const extLst = childByLocal(el, 'extLst');
  return {
    rId,
    bwMode,
    ...(nvContentPartPr !== undefined ? { nvContentPartPr } : {}),
    ...(xfrm !== undefined ? { xfrm } : {}),
    ...(extLst !== undefined ? { extLst } : {}),
  };
}

export interface W14ContentPartHostResult {
  readonly hostKind: 'graphicData' | 'wpg' | 'wpc';
  readonly hasCanvasBackground: boolean;
  readonly contentParts: readonly W14WordContentPart[];
}

/**
 * Extracts `w14:contentPart` embeds from `a:graphicData`, `wpg:wgp`, or `wpc:wpc` hosts
 * (MS-ODRAWXML §2.2.7.6, §2.15, §2.16.3.2, §2.17.3.1).
 */
export function extractW14ContentPartsFromHost(host: XmlElement): W14ContentPartHostResult | undefined {
  let hostKind: W14ContentPartHostResult['hostKind'] | undefined;
  if (host.localName === 'graphicData' && isGraphicDataW14ContentPart(host)) {
    hostKind = 'graphicData';
  } else if (host.ns === NS.wpg && host.localName === 'wgp') {
    hostKind = 'wpg';
  } else if (host.ns === NS.wpc && host.localName === 'wpc') {
    hostKind = 'wpc';
  }
  if (hostKind === undefined) return undefined;

  const hasCanvasBackground =
    hostKind === 'wpc' && (childByLocal(host, 'bg') !== undefined || childByLocal(host, 'whole') !== undefined);
  const contentParts: W14WordContentPart[] = [];
  for (const c of host.children) {
    if (c.type !== 'element') continue;
    if (c.ns === NS.w14 && c.localName === 'contentPart') {
      const parsed = parseW14ContentPart(c);
      if (parsed !== undefined) contentParts.push(parsed);
    }
  }
  return { hostKind, hasCanvasBackground, contentParts };
}
