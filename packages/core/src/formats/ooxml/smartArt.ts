import type { AssetEntry } from '../../ir/types.js';
import type { RelationshipSet } from '../../archive/opc.js';
import type { Archive } from '../../archive/zip.js';
import { tryGetPartText } from '../../archive/zip.js';
import { NS } from '../../xml/namespaces.js';
import {
  childElements,
  findDescendant,
  firstChild,
  getAttr,
  parseXml,
  textContent,
  type XmlElement,
} from '../../xml/parser.js';
import { emuToPt } from './units.js';

const DSP_NS = 'http://schemas.microsoft.com/office/drawing/2010/diagram';
const DSP_DATA_MODEL_EXT =
  'http://schemas.microsoft.com/office/drawing/2010/diagram#dataModelExt';

export type SmartArtRenderSource = 'dsp' | 'dataModel' | 'none';

/** Matches Lean `smartArtRenderSource` / conformance `dml-guides-effects` vectors. */
export function resolveSmartArtRenderSource(hasDspDrawing: boolean, hasDataModel: boolean): string {
  if (hasDspDrawing) return 'dspDrawing';
  if (hasDataModel) return 'dataModelOutline';
  return 'none';
}

/** Semantic SmartArt `dgm:pt` types (`node` default when `@type` is omitted). */
export function isSemanticSmartArtPtType(ptType: string | undefined): boolean {
  const t = ptType === undefined || ptType === '' ? 'node' : ptType;
  return t === 'doc' || t === 'node' || t === 'asst';
}

export interface SmartArtDiagramResult {
  readonly source: 'dsp' | 'dataModel';
  readonly svg: string;
  readonly altList: readonly string[];
}

function dmlParagraphText(p: XmlElement): string {
  let out = '';
  for (const child of p.children) {
    if (child.type !== 'element' || child.ns !== NS.a) continue;
    if (child.localName === 'r' || child.localName === 'fld') {
      const t = childElements(child, NS.a, 't')[0];
      if (t !== undefined) out += textContent(t);
    } else if (child.localName === 'br') {
      out += ' ';
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

function textFromPt(pt: XmlElement): string {
  const t = childElements(pt, NS.dgm, 't')[0];
  if (t === undefined) return '';
  const parts: string[] = [];
  for (const p of childElements(t, NS.a, 'p')) {
    const line = dmlParagraphText(p);
    if (line !== '') parts.push(line);
  }
  return parts.join(' ');
}

function dspHasContent(root: XmlElement): boolean {
  const spTree = findDescendant(root, DSP_NS, 'spTree');
  if (spTree === undefined) return false;
  for (const child of spTree.children) {
    if (child.type === 'element' && child.ns === DSP_NS && (child.localName === 'sp' || child.localName === 'grpSp')) {
      return true;
    }
  }
  return false;
}

type LayoutBox = { x: number; y: number; w: number; h: number; label: string };

function layoutHierarchy(root: XmlElement, widthPt: number, heightPt: number): { boxes: LayoutBox[]; altList: string[] } {
  const ptLst = findDescendant(root, NS.dgm, 'ptLst');
  const cxnLst = findDescendant(root, NS.dgm, 'cxnLst');
  const pts = ptLst === undefined ? [] : childElements(ptLst, NS.dgm, 'pt');
  const byId = new Map<string, XmlElement>();
  for (const pt of pts) {
    const id = getAttr(pt, null, 'modelId');
    if (id !== undefined) byId.set(id, pt);
  }

  const children = new Map<string, Array<{ ord: number; id: string }>>();
  if (cxnLst !== undefined) {
    for (const cxn of childElements(cxnLst, NS.dgm, 'cxn')) {
      const type = getAttr(cxn, null, 'type') ?? 'parOf';
      if (type !== 'parOf') continue;
      const src = getAttr(cxn, null, 'srcId');
      const dest = getAttr(cxn, null, 'destId');
      if (src === undefined || dest === undefined) continue;
      const ord = Number(getAttr(cxn, null, 'srcOrd'));
      const list = children.get(src) ?? [];
      list.push({ ord: Number.isFinite(ord) ? ord : 0, id: dest });
      children.set(src, list);
    }
  }
  for (const list of children.values()) list.sort((a, b) => a.ord - b.ord);

  let rootId: string | undefined;
  for (const pt of pts) {
    if (getAttr(pt, null, 'type') === 'doc') {
      rootId = getAttr(pt, null, 'modelId');
      break;
    }
  }
  if (rootId === undefined && pts.length > 0) rootId = getAttr(pts[0], null, 'modelId');

  const altList: string[] = [];
  const boxes: LayoutBox[] = [];
  const pad = 8;
  const boxH = 28;
  const boxW = Math.max(80, widthPt - pad * 2);
  let row = 0;

  const walk = (id: string | undefined, depth: number): void => {
    if (id === undefined) return;
    const pt = byId.get(id);
    if (pt === undefined) return;
    const ptType = getAttr(pt, null, 'type');
    if (isSemanticSmartArtPtType(ptType)) {
      const label = textFromPt(pt);
      if (label !== '') {
        altList.push(label);
        boxes.push({
          x: pad + depth * 24,
          y: pad + row * (boxH + 6),
          w: Math.max(40, boxW - depth * 24),
          h: boxH,
          label,
        });
        row += 1;
      }
    }
    const kids = children.get(id) ?? [];
    for (const k of kids) walk(k.id, depth + 1);
  };
  if (rootId !== undefined && (children.get(rootId)?.length ?? 0) > 0) {
    walk(rootId, 0);
  } else {
    for (const pt of pts) {
      if (!isSemanticSmartArtPtType(getAttr(pt, null, 'type'))) continue;
      const label = textFromPt(pt);
      if (label === '') continue;
      altList.push(label);
      boxes.push({
        x: pad,
        y: pad + row * (boxH + 6),
        w: boxW,
        h: boxH,
        label,
      });
      row += 1;
    }
  }

  return { boxes, altList };
}

function layoutFromDsp(root: XmlElement, widthPt: number, heightPt: number, dataRoot: XmlElement | undefined): {
  boxes: LayoutBox[];
  altList: string[];
} {
  const spTree = findDescendant(root, DSP_NS, 'spTree');
  const altList: string[] = [];
  const boxes: LayoutBox[] = [];
  if (spTree === undefined) return { boxes, altList };

  const ptText = new Map<string, string>();
  if (dataRoot !== undefined) {
    const ptLst = findDescendant(dataRoot, NS.dgm, 'ptLst');
    if (ptLst !== undefined) {
      for (const pt of childElements(ptLst, NS.dgm, 'pt')) {
        if (!isSemanticSmartArtPtType(getAttr(pt, null, 'type'))) continue;
        const id = getAttr(pt, null, 'modelId');
        const text = textFromPt(pt);
        if (id !== undefined && text !== '') ptText.set(id, text);
      }
    }
  }

  for (const sp of childElements(spTree, DSP_NS, 'sp')) {
    const modelId = getAttr(sp, null, 'modelId');
    const spPr = childElements(sp, DSP_NS, 'spPr')[0];
    const xfrm = spPr === undefined ? undefined : firstChild(spPr, NS.a, 'xfrm');
    const off = xfrm === undefined ? undefined : firstChild(xfrm, NS.a, 'off');
    const ext = xfrm === undefined ? undefined : firstChild(xfrm, NS.a, 'ext');
    const xEmu = Number(getAttr(off, null, 'x'));
    const yEmu = Number(getAttr(off, null, 'y'));
    const cx = Number(getAttr(ext, null, 'cx'));
    const cy = Number(getAttr(ext, null, 'cy'));
    let label = '';
    const txBody = childElements(sp, DSP_NS, 'txBody')[0];
    if (txBody !== undefined) {
      for (const p of childElements(txBody, NS.a, 'p')) {
        label = dmlParagraphText(p);
        if (label !== '') break;
      }
    }
    if (label === '' && modelId !== undefined) label = ptText.get(modelId) ?? '';
    if (label === '') continue;
    altList.push(label);
    const x = Number.isFinite(xEmu) ? emuToPt(xEmu) : 0;
    const y = Number.isFinite(yEmu) ? emuToPt(yEmu) : 0;
    const w = Number.isFinite(cx) && cx > 0 ? emuToPt(cx) : Math.min(120, widthPt * 0.35);
    const h = Number.isFinite(cy) && cy > 0 ? emuToPt(cy) : 28;
    boxes.push({ x, y, w, h, label });
  }

  if (boxes.length === 0 && dataRoot !== undefined) return layoutHierarchy(dataRoot, widthPt, heightPt);
  return { boxes, altList };
}

function escapeXml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderSvg(boxes: LayoutBox[], widthPt: number, heightPt: number): string {
  const w = Math.max(1, Math.round(widthPt * 100) / 100);
  const h = Math.max(1, Math.round(heightPt * 100) / 100);
  const lines: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">`,
    `<rect width="100%" height="100%" fill="#f8f9fa" stroke="#dee2e6"/>`,
  ];
  for (const b of boxes) {
    lines.push(
      `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="3" fill="#ffffff" stroke="#4472c4" stroke-width="1"/>`,
    );
    const tx = b.x + 6;
    const ty = b.y + b.h / 2;
    lines.push(
      `<text x="${tx}" y="${ty}" dominant-baseline="middle" font-family="Segoe UI, sans-serif" font-size="11" fill="#1a1a1a">${escapeXml(b.label)}</text>`,
    );
  }
  lines.push('</svg>');
  return lines.join('');
}

function parseRoot(xml: string, path: string): XmlElement | undefined {
  try {
    return parseXml(xml, path);
  } catch {
    return undefined;
  }
}

/**
 * Parses SmartArt diagram parts into an accessible SVG and ordered semantic label list.
 * Prefers non-empty cached `dsp:drawing` over laying out `dgm:dataModel`.
 */
export function parseSmartArtDiagram(parts: {
  drawingXml?: string;
  dataXml?: string;
  widthPt: number;
  heightPt: number;
}): SmartArtDiagramResult | undefined {
  const widthPt = parts.widthPt > 0 ? parts.widthPt : 400;
  const heightPt = parts.heightPt > 0 ? parts.heightPt : 300;
  const dataRoot =
    parts.dataXml === undefined ? undefined : parseRoot(parts.dataXml, 'diagrams/data.xml');
  const drawingRoot =
    parts.drawingXml === undefined ? undefined : parseRoot(parts.drawingXml, 'diagrams/drawing.xml');

  const useDsp = drawingRoot !== undefined && dspHasContent(drawingRoot);
  if (useDsp) {
    const { boxes, altList } = layoutFromDsp(drawingRoot, widthPt, heightPt, dataRoot);
    if (boxes.length === 0 && dataRoot === undefined) return undefined;
    return { source: 'dsp', svg: renderSvg(boxes, widthPt, heightPt), altList };
  }
  if (dataRoot === undefined) return undefined;
  const { boxes, altList } = layoutHierarchy(dataRoot, widthPt, heightPt);
  return { source: 'dataModel', svg: renderSvg(boxes, widthPt, heightPt), altList };
}

function drawingRelFromDataModel(dataRoot: XmlElement, hostRels: RelationshipSet, dataPartPath: string): string | undefined {
  const extLst = findDescendant(dataRoot, NS.dgm, 'extLst');
  if (extLst === undefined) return undefined;
  for (const ext of childElements(extLst, NS.a, 'ext')) {
    const uri = getAttr(ext, null, 'uri');
    if (uri !== undefined && uri !== DSP_DATA_MODEL_EXT) continue;
    const dmExt = firstChild(ext, DSP_NS, 'dataModelExt') ?? findDescendant(ext, DSP_NS, 'dataModelExt');
    const rid = getAttr(dmExt, DSP_NS, 'relId') ?? getAttr(dmExt, null, 'relId');
    if (rid !== undefined) {
      const rel = hostRels.byId.get(rid);
      if (rel?.partPath !== undefined) return rel.partPath;
    }
  }
  return undefined;
}

export interface SmartArtRelLoader {
  readonly archive: Archive;
  readonly rels: RelationshipSet;
  readonly partPath: string;
}

/** Resolves `dgm:relIds` diagram data and optional cached drawing part XML. */
export function loadSmartArtPartsFromGraphicData(
  graphicData: XmlElement,
  loader: SmartArtRelLoader,
): { dataXml?: string; drawingXml?: string } {
  const relIds = findDescendant(graphicData, NS.dgm, 'relIds');
  const dmRid = getAttr(relIds, NS.r, 'dm');
  if (dmRid === undefined) return {};
  const dmRel = loader.rels.byId.get(dmRid);
  if (dmRel?.partPath === undefined || dmRel.targetMode === 'External') return {};
  const dataXml = tryGetPartText(loader.archive, dmRel.partPath);
  if (dataXml === undefined) return {};
  let drawingXml: string | undefined;
  const dataRoot = parseRoot(dataXml, dmRel.partPath);
  if (dataRoot !== undefined) {
    const drawPath = drawingRelFromDataModel(dataRoot, loader.rels, dmRel.partPath);
    if (drawPath !== undefined) drawingXml = tryGetPartText(loader.archive, drawPath);
  }
  if (drawingXml !== undefined) return { dataXml, drawingXml };
  return { dataXml };
}

function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function registerSmartArtSvgAsset(assets: Record<string, AssetEntry>, svg: string): string {
  const id = `smartart:${shortHash(svg)}`;
  if (assets[id] === undefined) {
    assets[id] = {
      id,
      mimeType: 'image/svg+xml',
      bytes: new TextEncoder().encode(svg),
      fileName: `${id.slice(9)}.svg`,
    };
  }
  return id;
}