import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, getAttr, type XmlElement } from '../../xml/parser.js';
import { emuToPt } from '../ooxml/units.js';
import { applyShade, applyTint, normalizeHex, type Theme } from '../ooxml/theme.js';
import { sanitizeCssColor } from '../../security/sanitize.js';

export const PML_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';

export interface ShapeAppearance {
  readonly fill?: string;
  readonly stroke?: string;
  readonly svgPath?: string;
}

function drawingMlFactor(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(0, Math.min(1, n / 100_000));
}

/** Resolves DrawingML `a:solidFill` on `parent` to a CSS color. */
export function parseSolidFill(parent: XmlElement | undefined, theme: Theme | undefined): string | undefined {
  const solid = parent === undefined ? undefined : findDescendant(parent, NS.a, 'solidFill');
  if (solid === undefined) return undefined;
  const srgb = childElements(solid, NS.a, 'srgbClr')[0];
  if (srgb !== undefined) {
    const hex = normalizeHex(getAttr(srgb, null, 'val'));
    return hex !== undefined ? sanitizeCssColor(hex) : undefined;
  }
  const scheme = childElements(solid, NS.a, 'schemeClr')[0];
  if (scheme !== undefined) {
    let hex = resolveSchemeHex(getAttr(scheme, null, 'val'), theme);
    if (hex === undefined) return undefined;
    for (const mod of childElements(scheme, NS.a)) {
      if (mod.localName === 'tint') {
        const t = drawingMlFactor(getAttr(mod, null, 'val'));
        if (t !== undefined) hex = applyTint(hex, Math.round(t * 255));
      } else if (mod.localName === 'shade') {
        const s = drawingMlFactor(getAttr(mod, null, 'val'));
        if (s !== undefined) hex = applyShade(hex, Math.round(s * 255));
      }
    }
    return sanitizeCssColor(hex);
  }
  return undefined;
}

function resolveSchemeHex(name: string | undefined, theme: Theme | undefined): string | undefined {
  if (name === undefined || theme === undefined) return undefined;
  const aliases: Readonly<Record<string, string>> = {
    bg1: 'lt1',
    tx1: 'dk1',
    bg2: 'lt2',
    tx2: 'dk2',
  };
  return theme.colors[name] ?? theme.colors[aliases[name] ?? ''];
}

export function parseLineStroke(spPr: XmlElement | undefined, theme: Theme | undefined): string | undefined {
  const ln = spPr === undefined ? undefined : findDescendant(spPr, NS.a, 'ln');
  if (ln === undefined) return undefined;
  const noFill = childElements(ln, NS.a, 'noFill')[0];
  if (noFill !== undefined) return undefined;
  return parseSolidFill(ln, theme);
}

function adjustValue(prstGeom: XmlElement | undefined, name: string, fallback: number): number {
  const av = prstGeom === undefined ? undefined : childElements(prstGeom, NS.a, 'avLst')[0];
  if (av === undefined) return fallback;
  for (const gd of childElements(av, NS.a, 'gd')) {
    if (getAttr(gd, null, 'name') === name) {
      const fmla = getAttr(gd, null, 'fmla') ?? '';
      const m = /val\s+(\d+)/.exec(fmla);
      if (m) return Number(m[1]) / 100_000;
    }
  }
  return fallback;
}

/** Preset geometry → SVG `d` path in slide-local coordinates (0..widthPt, 0..heightPt). */
export function presetGeomToPath(prst: string, widthPt: number, heightPt: number, prstGeom: XmlElement | undefined): string | undefined {
  const w = widthPt;
  const h = heightPt;
  const cx = w / 2;
  const cy = h / 2;
  switch (prst) {
    case 'rect':
      return `M 0 0 L ${w} 0 L ${w} ${h} L 0 ${h} Z`;
    case 'roundRect': {
      const adj = adjustValue(prstGeom, 'adj', 0.16667);
      const r = Math.min(w, h) * adj;
      return `M ${r} 0 L ${w - r} 0 Q ${w} 0 ${w} ${r} L ${w} ${h - r} Q ${w} ${h} ${w - r} ${h} L ${r} ${h} Q 0 ${h} 0 ${h - r} L 0 ${r} Q 0 0 ${r} 0 Z`;
    }
    case 'ellipse':
      return `M ${cx} 0 A ${w / 2} ${h / 2} 0 1 1 ${cx - 0.01} 0 Z`;
    case 'triangle':
      return `M ${cx} 0 L ${w} ${h} L 0 ${h} Z`;
    case 'rtTriangle':
      return `M 0 0 L ${w} 0 L 0 ${h} Z`;
    case 'diamond':
      return `M ${cx} 0 L ${w} ${cy} L ${cx} ${h} L 0 ${cy} Z`;
    case 'line':
      return `M 0 ${cy} L ${w} ${cy}`;
    case 'rightArrow': {
      const aw = w * 0.4;
      const ah = h * 0.5;
      return `M 0 ${cy - ah / 2} L ${w - aw} ${cy - ah / 2} L ${w - aw} 0 L ${w} ${cy} L ${w - aw} ${h} L ${w - aw} ${cy + ah / 2} L 0 ${cy + ah / 2} Z`;
    }
    case 'leftArrow': {
      const aw = w * 0.4;
      const ah = h * 0.5;
      return `M ${w} ${cy - ah / 2} L ${aw} ${cy - ah / 2} L ${aw} 0 L 0 ${cy} L ${aw} ${h} L ${aw} ${cy + ah / 2} L ${w} ${cy + ah / 2} Z`;
    }
    case 'upArrow': {
      const aw = w * 0.5;
      const ah = h * 0.4;
      return `M ${cx - aw / 2} ${h} L ${cx - aw / 2} ${ah} L 0 ${ah} L ${cx} 0 L ${w} ${ah} L ${cx + aw / 2} ${ah} L ${cx + aw / 2} ${h} Z`;
    }
    case 'downArrow': {
      const aw = w * 0.5;
      const ah = h * 0.4;
      return `M ${cx - aw / 2} 0 L ${cx - aw / 2} ${h - ah} L 0 ${h - ah} L ${cx} ${h} L ${w} ${h - ah} L ${cx + aw / 2} ${h - ah} L ${cx + aw / 2} 0 Z`;
    }
    case 'star5': {
      const outer = Math.min(w, h) / 2;
      const inner = outer * 0.382;
      const pts: string[] = [];
      for (let i = 0; i < 10; i++) {
        const angle = (Math.PI / 2) * -1 + (i * Math.PI) / 5;
        const r = i % 2 === 0 ? outer : inner;
        pts.push(`${cx + r * Math.cos(angle)} ${cy + r * Math.sin(angle)}`);
      }
      return `M ${pts.join(' L ')} Z`;
    }
    default:
      return undefined;
  }
}

export function parseShapeAppearance(spPr: XmlElement | undefined, theme: Theme | undefined): ShapeAppearance {
  if (spPr === undefined) return {};
  const prstGeom = findDescendant(spPr, NS.a, 'prstGeom');
  const prst = getAttr(prstGeom, null, 'prst');
  const fill = parseSolidFill(spPr, theme);
  const stroke = parseLineStroke(spPr, theme);
  const ext = findDescendant(spPr, NS.a, 'ext');
  const cx = Number(getAttr(ext, null, 'cx'));
  const cy = Number(getAttr(ext, null, 'cy'));
  const w = Number.isFinite(cx) && cx > 0 ? emuToPt(cx) : 1;
  const h = Number.isFinite(cy) && cy > 0 ? emuToPt(cy) : 1;
  const svgPath = prst !== undefined ? presetGeomToPath(prst, w, h, prstGeom) : undefined;
  return {
    ...(fill !== undefined ? { fill } : {}),
    ...(stroke !== undefined ? { stroke } : {}),
    ...(svgPath !== undefined ? { svgPath } : {}),
  };
}

export function readXfrm(
  spPr: XmlElement | undefined,
): { xPt: number; yPt: number; widthPt: number; heightPt: number; rotationDeg?: number } {
  const xfrm = spPr === undefined ? undefined : findDescendant(spPr, NS.a, 'xfrm');
  const off = xfrm === undefined ? undefined : findDescendant(xfrm, NS.a, 'off');
  const ext = xfrm === undefined ? undefined : findDescendant(xfrm, NS.a, 'ext');
  const x = Number(getAttr(off, null, 'x'));
  const y = Number(getAttr(off, null, 'y'));
  const cx = Number(getAttr(ext, null, 'cx'));
  const cy = Number(getAttr(ext, null, 'cy'));
  const rot = Number(getAttr(xfrm, null, 'rot'));
  return {
    xPt: Number.isFinite(x) ? emuToPt(x) : 0,
    yPt: Number.isFinite(y) ? emuToPt(y) : 0,
    widthPt: Number.isFinite(cx) && cx > 0 ? emuToPt(cx) : 0,
    heightPt: Number.isFinite(cy) && cy > 0 ? emuToPt(cy) : 0,
    ...(Number.isFinite(rot) && rot !== 0 ? { rotationDeg: rot / 60_000 } : {}),
  };
}

/** Group transform fields in EMUs (DrawingML child space → slide space). */
export interface GroupTransformEmu {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly chX: number;
  readonly chY: number;
  readonly chW: number;
  readonly chH: number;
}

export function transformRectEmu(
  x: number,
  y: number,
  cx: number,
  cy: number,
  group: GroupTransformEmu,
): { x: number; y: number; cx: number; cy: number } {
  if (group.chW <= 0 || group.chH <= 0) {
    return { x: group.x + x, y: group.y + y, cx, cy };
  }
  const sx = group.w / group.chW;
  const sy = group.h / group.chH;
  return {
    x: group.x + (x - group.chX) * sx,
    y: group.y + (y - group.chY) * sy,
    cx: cx * sx,
    cy: cy * sy,
  };
}

export function readGroupTransformEmu(grpSpPr: XmlElement | undefined): GroupTransformEmu {
  const xfrm = grpSpPr === undefined ? undefined : findDescendant(grpSpPr, NS.a, 'xfrm');
  const off = xfrm === undefined ? undefined : findDescendant(xfrm, NS.a, 'off');
  const ext = xfrm === undefined ? undefined : findDescendant(xfrm, NS.a, 'ext');
  const chOff = xfrm === undefined ? undefined : findDescendant(xfrm, NS.a, 'chOff');
  const chExt = xfrm === undefined ? undefined : findDescendant(xfrm, NS.a, 'chExt');
  const num = (el: XmlElement | undefined, attr: string): number => {
    const v = Number(getAttr(el, null, attr));
    return Number.isFinite(v) ? v : 0;
  };
  return {
    x: num(off, 'x'),
    y: num(off, 'y'),
    w: num(ext, 'cx'),
    h: num(ext, 'cy'),
    chX: num(chOff, 'x'),
    chY: num(chOff, 'y'),
    chW: num(chExt, 'cx'),
    chH: num(chExt, 'cy'),
  };
}

export function applyGroupToXfrm(
  xfrm: { xPt: number; yPt: number; widthPt: number; heightPt: number; rotationDeg?: number },
  group: GroupTransformEmu | undefined,
): { xPt: number; yPt: number; widthPt: number; heightPt: number; rotationDeg?: number } {
  if (group === undefined) return xfrm;
  const rect = transformRectEmu(
    Math.round(xfrm.xPt * 12700),
    Math.round(xfrm.yPt * 12700),
    Math.round(xfrm.widthPt * 12700),
    Math.round(xfrm.heightPt * 12700),
    group,
  );
  return {
    xPt: emuToPt(rect.x),
    yPt: emuToPt(rect.y),
    widthPt: emuToPt(rect.cx),
    heightPt: emuToPt(rect.cy),
    ...(xfrm.rotationDeg !== undefined ? { rotationDeg: xfrm.rotationDeg } : {}),
  };
}
