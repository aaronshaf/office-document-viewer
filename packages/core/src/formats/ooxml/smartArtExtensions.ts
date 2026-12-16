/**
 * DrawingML SmartArt diagram extensions (MS-ODRAWXML §2.9, §2.10, §2.28, §2.32):
 * `dgm14` (2010 data-model point nv & recolorImg), `dsp` (2008 cached layout drawing part),
 * `dgm1611` (2016 auto-bullet transition rules), and `dgm1612` (2016 list style & spPr overlays).
 */
import { NS } from '../../xml/namespaces.js';
import { childElements, getAttr, getAttrLocal, type XmlElement } from '../../xml/parser.js';

export const DML_DGM_EXT_NAMESPACES = {
  dgm14: NS.dgm14,
  dsp: NS.dsp,
  dgm1611: NS.dgm1611,
  dgm1612: NS.dgm1612,
} as const;

const DGM_EXT_URIS: ReadonlySet<string> = new Set(Object.values(DML_DGM_EXT_NAMESPACES));

export function isDgmExtNamespace(uri: string | null | undefined): boolean {
  return uri !== null && uri !== undefined && DGM_EXT_URIS.has(uri);
}

/** Local `CT_Boolean` in `dgm14` (MS-ODRAWXML §2.9.3.1): absent `@val` defaults to `false`. */
export function parseDgm14Boolean(el: XmlElement | undefined): boolean {
  if (el === undefined) return false;
  const raw = getAttr(el, null, 'val') ?? getAttrLocal(el, 'val');
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true';
}

export interface Dgm14PointNonVisual {
  readonly id?: string;
  readonly name?: string;
  readonly descr?: string;
  readonly hidden?: boolean;
}

/** `dgm14:cNvPr` (MS-ODRAWXML §2.9.1.1): metadata-only non-visual drawing properties on a data point. */
export function parseDgm14PointNv(root: XmlElement): Dgm14PointNonVisual | undefined {
  const el = findFirstByNs(root, NS.dgm14, 'cNvPr');
  if (el === undefined) return undefined;
  const id = getAttr(el, null, 'id');
  const name = getAttr(el, null, 'name');
  const descr = getAttr(el, null, 'descr');
  const hiddenRaw = getAttr(el, null, 'hidden');
  const hidden = hiddenRaw === '1' || hiddenRaw === 'true' ? true : undefined;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(descr !== undefined ? { descr } : {}),
    ...(hidden !== undefined ? { hidden } : {}),
  };
}

/** `dgm14:recolorImg` (MS-ODRAWXML §2.9.1.2, §2.9.3.1): duotone treatment only when `@val` is true. */
export function parseDgm14RecolorImg(root: XmlElement): boolean {
  const el = findFirstByNs(root, NS.dgm14, 'recolorImg');
  return parseDgm14Boolean(el);
}

export interface DspDataModelExt {
  readonly relId?: string;
  readonly minVer?: string;
  readonly extensionUri?: string;
}

/** `dsp:dataModelExt` (MS-ODRAWXML §2.10.1.1, §2.10.3.1): links dataModel to cached layout drawing part. */
export function parseDspDataModelExt(dataModelRoot: XmlElement): DspDataModelExt | undefined {
  const extEl =
    findFirstByNs(dataModelRoot, NS.dsp, 'dataModelExt') ??
    findFirstByNs(dataModelRoot, NS.dgm14, 'dataModelExt');
  if (extEl === undefined) return undefined;
  const relId =
    getAttr(extEl, NS.dsp, 'relId') ??
    getAttr(extEl, NS.dgm14, 'relId') ??
    getAttr(extEl, null, 'relId') ??
    getAttrLocal(extEl, 'relId');
  const minVer =
    getAttr(extEl, NS.dsp, 'minVer') ??
    getAttr(extEl, NS.dgm14, 'minVer') ??
    getAttr(extEl, null, 'minVer') ??
    getAttrLocal(extEl, 'minVer');
  return {
    ...(relId !== undefined ? { relId } : {}),
    ...(minVer !== undefined ? { minVer } : {}),
    extensionUri: extEl.ns ?? NS.dsp,
  };
}

export interface DspShapeNode {
  readonly kind: 'sp';
  /** Required `modelId` tying this layout shape back to its `dgm:pt` node. */
  readonly modelId: string;
  readonly nvSpPr?: XmlElement;
  readonly spPr?: XmlElement;
  readonly style?: XmlElement;
  readonly txBody?: XmlElement;
  /** Optional text-only `CT_Transform2D` (`dsp:txXfrm`). */
  readonly txXfrm?: XmlElement;
}

export interface DspGroupNode {
  readonly kind: 'grpSp';
  readonly nvGrpSpPr?: XmlElement;
  readonly grpSpPr?: XmlElement;
  readonly children: readonly (DspShapeNode | DspGroupNode)[];
}

export interface DspDrawingTree {
  readonly spTree: DspGroupNode;
  /** Index of all laid-out `dsp:sp` nodes by required `modelId`. */
  readonly shapesByModelId: ReadonlyMap<string, DspShapeNode>;
}

function isDspLikeNs(ns: string | null): boolean {
  return ns === NS.dsp || ns === NS.dgm14;
}

function childByDspOrLocal(el: XmlElement, local: string): XmlElement | undefined {
  for (const c of el.children) {
    if (c.type === 'element' && c.localName === local && (isDspLikeNs(c.ns) || c.ns === NS.a || c.ns === null)) {
      return c;
    }
  }
  return undefined;
}

function parseDspShape(el: XmlElement, index: Map<string, DspShapeNode>): DspShapeNode | undefined {
  const modelId = getAttr(el, null, 'modelId') ?? getAttrLocal(el, 'modelId');
  if (modelId === undefined || modelId === '') return undefined;
  const nvSpPr = childByDspOrLocal(el, 'nvSpPr');
  const spPr = childByDspOrLocal(el, 'spPr');
  const style = childByDspOrLocal(el, 'style');
  const txBody = childByDspOrLocal(el, 'txBody');
  const txXfrm = childByDspOrLocal(el, 'txXfrm');
  const node: DspShapeNode = {
    kind: 'sp',
    modelId,
    ...(nvSpPr !== undefined ? { nvSpPr } : {}),
    ...(spPr !== undefined ? { spPr } : {}),
    ...(style !== undefined ? { style } : {}),
    ...(txBody !== undefined ? { txBody } : {}),
    ...(txXfrm !== undefined ? { txXfrm } : {}),
  };
  if (!index.has(modelId)) index.set(modelId, node);
  return node;
}

function parseDspGroup(el: XmlElement, index: Map<string, DspShapeNode>): DspGroupNode {
  const nvGrpSpPr = childByDspOrLocal(el, 'nvGrpSpPr');
  const grpSpPr = childByDspOrLocal(el, 'grpSpPr');
  const children: (DspShapeNode | DspGroupNode)[] = [];
  for (const c of el.children) {
    if (c.type !== 'element' || !isDspLikeNs(c.ns)) continue;
    if (c.localName === 'sp') {
      const sp = parseDspShape(c, index);
      if (sp !== undefined) children.push(sp);
    } else if (c.localName === 'grpSp') {
      children.push(parseDspGroup(c, index));
    }
  }
  return {
    kind: 'grpSp',
    ...(nvGrpSpPr !== undefined ? { nvGrpSpPr } : {}),
    ...(grpSpPr !== undefined ? { grpSpPr } : {}),
    children,
  };
}

/** `dsp:drawing` / `dsp:spTree` (MS-ODRAWXML §2.10.1.2, §2.10.3.2–§2.10.3.6). */
export function parseDspDrawing(drawingRoot: XmlElement): DspDrawingTree | undefined {
  const spTreeEl =
    findFirstByNs(drawingRoot, NS.dsp, 'spTree') ??
    findFirstByNs(drawingRoot, NS.dgm14, 'spTree');
  if (spTreeEl === undefined) return undefined;
  const shapesByModelId = new Map<string, DspShapeNode>();
  const spTree = parseDspGroup(spTreeEl, shapesByModelId);
  return { spTree, shapesByModelId };
}

export type Dgm1611StorageType = 'sibTrans' | 'parTrans';
export type Dgm1611BulletKind = 'buNone' | 'buAutoNum' | 'buChar' | 'buBlip';

export interface Dgm1611DiagramAutoBullet {
  readonly kind: Dgm1611BulletKind;
  readonly autoNumType?: string;
  readonly startAt?: number;
  readonly char?: string;
  readonly prefix?: string;
  readonly leadZeros: boolean;
}

export interface Dgm1611NumberDiagramInfo {
  readonly lvl: number;
  readonly ptType: Dgm1611StorageType;
  readonly buPr: Dgm1611DiagramAutoBullet;
}

/** `dgm1611:autoBuNodeInfoLst` (MS-ODRAWXML §2.28.1.1, §2.28.3.1–§2.28.3.3, §2.28.4.1). */
export function parseDgm1611AutoBulletList(root: XmlElement): readonly Dgm1611NumberDiagramInfo[] {
  const lst = findFirstByNs(root, NS.dgm1611, 'autoBuNodeInfoLst');
  if (lst === undefined) return [];
  const out: Dgm1611NumberDiagramInfo[] = [];
  for (const info of childElements(lst, NS.dgm1611, 'autoBuNodeInfo')) {
    const lvlRaw = getAttr(info, null, 'lvl') ?? getAttrLocal(info, 'lvl');
    const ptTypeRaw = getAttr(info, null, 'ptType') ?? getAttrLocal(info, 'ptType');
    const lvl = lvlRaw !== undefined ? Number.parseInt(lvlRaw, 10) : Number.NaN;
    if (!Number.isFinite(lvl) || lvl < 0) continue;
    if (ptTypeRaw !== 'sibTrans' && ptTypeRaw !== 'parTrans') continue;
    const buPrEl = childElements(info, NS.dgm1611, 'buPr')[0];
    if (buPrEl === undefined) continue;
    const prefix = getAttr(buPrEl, null, 'prefix') ?? getAttrLocal(buPrEl, 'prefix');
    const leadZerosRaw = getAttr(buPrEl, null, 'leadZeros') ?? getAttrLocal(buPrEl, 'leadZeros');
    const leadZeros = leadZerosRaw === '1' || leadZerosRaw === 'true';

    let bullet: Dgm1611DiagramAutoBullet | undefined;
    for (const c of buPrEl.children) {
      if (c.type !== 'element') continue;
      if (c.localName === 'buNone') {
        bullet = { kind: 'buNone', leadZeros: false };
        break;
      }
      if (c.localName === 'buAutoNum') {
        const autoNumType = getAttr(c, null, 'type');
        const startAtRaw = getAttr(c, null, 'startAt');
        const startAt = startAtRaw !== undefined ? Number.parseInt(startAtRaw, 10) : undefined;
        bullet = {
          kind: 'buAutoNum',
          ...(autoNumType !== undefined ? { autoNumType } : {}),
          ...(startAt !== undefined && Number.isFinite(startAt) ? { startAt } : {}),
          ...(prefix !== undefined ? { prefix } : {}),
          leadZeros,
        };
        break;
      }
      if (c.localName === 'buChar') {
        const ch = getAttr(c, null, 'char');
        bullet = {
          kind: 'buChar',
          ...(ch !== undefined ? { char: ch } : {}),
          leadZeros: false,
        };
        break;
      }
      if (c.localName === 'buBlip') {
        bullet = { kind: 'buBlip', leadZeros: false };
        break;
      }
    }
    if (bullet !== undefined) {
      out.push({ lvl, ptType: ptTypeRaw, buPr: bullet });
    }
  }
  return out;
}

/** Formats a `dgm1611:buPr` marker (prefix and `leadZeros` apply only to `buAutoNum`). */
export function formatDgm1611AutoBullet(buPr: Dgm1611DiagramAutoBullet, ordinal1Based: number): string {
  if (buPr.kind === 'buNone' || buPr.kind === 'buBlip') return '';
  if (buPr.kind === 'buChar') return buPr.char ?? '•';
  const n = (buPr.startAt ?? 1) + Math.max(0, ordinal1Based - 1);
  const digits = buPr.leadZeros && n >= 0 && n < 10 ? `0${n}` : String(n);
  return `${buPr.prefix ?? ''}${digits}`;
}

export interface Dgm1612TextListStyle {
  readonly defPPr?: XmlElement;
  /** Levels 0..8 (`a:lvl1pPr`..`a:lvl9pPr`) mapped to 0-based depth. */
  readonly levels: ReadonlyMap<number, XmlElement>;
}

/** `dgm1612:lstStyle` (MS-ODRAWXML §2.32.1.1): decodes levels 0–8 and default paragraph properties. */
export function parseDgm1612LstStyle(root: XmlElement): Dgm1612TextListStyle | undefined {
  const el = findFirstByNs(root, NS.dgm1612, 'lstStyle');
  if (el === undefined) return undefined;
  let defPPr: XmlElement | undefined;
  const levels = new Map<number, XmlElement>();
  for (const c of el.children) {
    if (c.type !== 'element') continue;
    if (c.localName === 'defPPr') {
      defPPr = c;
    } else {
      const m = /^lvl([1-9])pPr$/.exec(c.localName);
      if (m !== null) {
        levels.set(Number.parseInt(m[1]!, 10) - 1, c);
      }
    }
  }
  return { ...(defPPr !== undefined ? { defPPr } : {}), levels };
}

/**
 * Resolves diagram paragraph properties for depth `0..8` following MS-ODRAWXML §2.32.1.1 precedence:
 * closer-to-text `localPPr` overrides `lstStyle` `lvl(n+1)pPr`, which overrides `defPPr`.
 */
export function resolveDgm1612ParagraphProps(
  lstStyle: Dgm1612TextListStyle | undefined,
  depth: number,
  localPPr?: XmlElement,
): readonly XmlElement[] {
  const clamped = Math.max(0, Math.min(8, Math.trunc(depth)));
  const chain: XmlElement[] = [];
  if (lstStyle?.defPPr !== undefined) chain.push(lstStyle.defPPr);
  const lvl = lstStyle?.levels.get(clamped);
  if (lvl !== undefined) chain.push(lvl);
  if (localPPr !== undefined) chain.push(localPPr);
  return chain;
}

/** `dgm1612:spPr` (MS-ODRAWXML §2.32.1.2): optional shape format overlay on top of core `spPr`. */
export function parseDgm1612ShapePropertiesExt(root: XmlElement): XmlElement | undefined {
  return findFirstByNs(root, NS.dgm1612, 'spPr');
}

function findFirstByNs(root: XmlElement, ns: string, localName: string): XmlElement | undefined {
  if (root.ns === ns && root.localName === localName) return root;
  for (const c of root.children) {
    if (c.type !== 'element') continue;
    const hit = findFirstByNs(c, ns, localName);
    if (hit !== undefined) return hit;
  }
  return undefined;
}
