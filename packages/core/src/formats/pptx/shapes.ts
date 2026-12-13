import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, getAttr, type XmlElement } from '../../xml/parser.js';
import { emuToPt } from '../ooxml/units.js';
import { applyDrawingColorTransforms, normalizeHex, type Theme } from '../ooxml/theme.js';

export const PML_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';

export interface ShapeAppearance {
  readonly fill?: string;
  readonly stroke?: string;
  readonly svgPath?: string;
  readonly strokeWidthPt?: number;
  readonly strokeDash?: 'solid' | 'dashed' | 'dotted';
  readonly fillGradient?: string;
}

/** Logical color name (`bg1`, `tx1`, …) → theme slot (`lt1`, `dk1`, `accent1`, …) from `p:clrMap`. */
export type ColorMap = Readonly<Record<string, string>>;

const DEFAULT_COLOR_ALIASES: Readonly<Record<string, string>> = {
  bg1: 'lt1',
  tx1: 'dk1',
  bg2: 'lt2',
  tx2: 'dk2',
};

/** Accepts only `#rrggbb` or `rgba(r, g, b, a)` produced by `applyDrawingColorTransforms`. */
function safeCssColor(v: string): string | undefined {
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  return /^rgba\(\d{1,3}, \d{1,3}, \d{1,3}, (?:0|1|0?\.\d{1,3})\)$/.test(v) ? v : undefined;
}

/** Resolves the first DrawingML color child (`srgbClr`/`schemeClr`/`sysClr`) of `holder` to a CSS color. */
export function parseColorChild(
  holder: XmlElement | undefined,
  theme: Theme | undefined,
  colorMap?: ColorMap,
): string | undefined {
  if (holder === undefined) return undefined;
  const srgb = childElements(holder, NS.a, 'srgbClr')[0];
  if (srgb !== undefined) {
    const hex = normalizeHex(getAttr(srgb, null, 'val'));
    return hex !== undefined ? safeCssColor(applyDrawingColorTransforms(hex, srgb)) : undefined;
  }
  const sys = childElements(holder, NS.a, 'sysClr')[0];
  if (sys !== undefined) {
    const hex = normalizeHex(getAttr(sys, null, 'lastClr'));
    return hex !== undefined ? safeCssColor(applyDrawingColorTransforms(hex, sys)) : undefined;
  }
  const scheme = childElements(holder, NS.a, 'schemeClr')[0];
  if (scheme !== undefined) {
    const hex = resolveSchemeHex(getAttr(scheme, null, 'val'), theme, colorMap);
    if (hex === undefined) return undefined;
    return safeCssColor(applyDrawingColorTransforms(hex, scheme));
  }
  return undefined;
}

/** `a:gradFill` child of `parent` → safe CSS `linear-gradient(...)`, or `undefined` (needs ≥ 2 resolvable stops). */
export function parseGradientFill(
  parent: XmlElement | undefined,
  theme: Theme | undefined,
  colorMap?: ColorMap,
): string | undefined {
  const grad = parent === undefined ? undefined : childElements(parent, NS.a, 'gradFill')[0];
  if (grad === undefined) return undefined;
  const lst = childElements(grad, NS.a, 'gsLst')[0];
  if (lst === undefined) return undefined;
  const stops: { pos: number; color: string }[] = [];
  for (const gs of childElements(lst, NS.a, 'gs')) {
    const color = parseColorChild(gs, theme, colorMap);
    const pos = Number(getAttr(gs, null, 'pos'));
    if (color === undefined || !Number.isFinite(pos)) continue;
    stops.push({ pos: Math.max(0, Math.min(100, pos / 1000)), color });
  }
  if (stops.length < 2) return undefined;
  stops.sort((x, y) => x.pos - y.pos);
  const lin = childElements(grad, NS.a, 'lin')[0];
  const ang = Number(getAttr(lin, null, 'ang'));
  // OOXML 0° = left→right, clockwise; CSS 90deg = left→right.
  const deg = (((Number.isFinite(ang) ? ang / 60_000 : 0) + 90) % 360 + 360) % 360;
  const list = stops.map((st) => `${st.color} ${Number(st.pos.toFixed(2))}%`).join(', ');
  return `linear-gradient(${Number(deg.toFixed(2))}deg, ${list})`;
}

/** Resolves a DrawingML `a:solidFill` that is a direct child of `parent` to a CSS color. */
export function parseSolidFill(
  parent: XmlElement | undefined,
  theme: Theme | undefined,
  colorMap?: ColorMap,
): string | undefined {
  const solid = parent === undefined ? undefined : childElements(parent, NS.a, 'solidFill')[0];
  return parseColorChild(solid, theme, colorMap);
}

function resolveSchemeHex(name: string | undefined, theme: Theme | undefined, colorMap: ColorMap | undefined): string | undefined {
  if (name === undefined || theme === undefined) return undefined;
  const mapped = colorMap?.[name] ?? name;
  return theme.colors[mapped] ?? theme.colors[DEFAULT_COLOR_ALIASES[mapped] ?? ''] ?? theme.colors[DEFAULT_COLOR_ALIASES[name] ?? ''];
}

export function parseLineStroke(spPr: XmlElement | undefined, theme: Theme | undefined, colorMap?: ColorMap): string | undefined {
  const ln = spPr === undefined ? undefined : childElements(spPr, NS.a, 'ln')[0];
  if (ln === undefined) return undefined;
  const noFill = childElements(ln, NS.a, 'noFill')[0];
  if (noFill !== undefined) return undefined;
  return parseSolidFill(ln, theme, colorMap);
}

export interface LineStyle {
  readonly strokeWidthPt?: number;
  readonly strokeDash?: 'solid' | 'dashed' | 'dotted';
}

/** `a:ln/@w` (EMU) and `a:ln/a:prstDash/@val` of `spPr`. */
export function parseLineStyle(spPr: XmlElement | undefined): LineStyle {
  const ln = spPr === undefined ? undefined : childElements(spPr, NS.a, 'ln')[0];
  if (ln === undefined) return {};
  const w = Number(getAttr(ln, null, 'w'));
  const dash = getAttr(childElements(ln, NS.a, 'prstDash')[0], null, 'val');
  const strokeDash =
    dash === 'dash' || dash === 'sysDash' || dash === 'lgDash' || dash === 'dashDot' || dash === 'lgDashDot' || dash === 'lgDashDotDot' || dash === 'sysDashDot' || dash === 'sysDashDotDot'
      ? 'dashed'
      : dash === 'dot' || dash === 'sysDot'
        ? 'dotted'
        : dash === 'solid'
          ? 'solid'
          : undefined;
  return {
    ...(Number.isFinite(w) && w > 0 ? { strokeWidthPt: emuToPt(w) } : {}),
    ...(strokeDash !== undefined ? { strokeDash } : {}),
  };
}

export function adjustValue(prstGeom: XmlElement | undefined, name: string, fallback: number): number {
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

export function parseShapeAppearance(
  spPr: XmlElement | undefined,
  theme: Theme | undefined,
  colorMap?: ColorMap,
): ShapeAppearance {
  if (spPr === undefined) return {};
  const prstGeom = findDescendant(spPr, NS.a, 'prstGeom');
  const prst = getAttr(prstGeom, null, 'prst');
  const fill = parseSolidFill(spPr, theme, colorMap);
  const stroke = parseLineStroke(spPr, theme, colorMap);
  const fillGradient = parseGradientFill(spPr, theme, colorMap);
  const line = parseLineStyle(spPr);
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
    ...(fillGradient !== undefined ? { fillGradient } : {}),
    ...line,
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

/** An `a:xfrm` whose parts may be individually absent (placeholders inherit them from layout/master). */
export interface PartialXfrm {
  readonly xPt?: number;
  readonly yPt?: number;
  readonly widthPt?: number;
  readonly heightPt?: number;
  readonly rotationDeg?: number;
  readonly flipH?: boolean;
  readonly flipV?: boolean;
}

export function readPartialXfrm(spPr: XmlElement | undefined): PartialXfrm {
  const xfrm = spPr === undefined ? undefined : childElements(spPr, NS.a, 'xfrm')[0];
  if (xfrm === undefined) return {};
  const off = childElements(xfrm, NS.a, 'off')[0];
  const ext = childElements(xfrm, NS.a, 'ext')[0];
  const num = (el: XmlElement | undefined, name: string): number | undefined => {
    const raw = getAttr(el, null, name);
    if (raw === undefined) return undefined;
    const v = Number(raw);
    return Number.isFinite(v) ? v : undefined;
  };
  const x = num(off, 'x');
  const y = num(off, 'y');
  const cx = num(ext, 'cx');
  const cy = num(ext, 'cy');
  const rot = num(xfrm, 'rot');
  const flip = (name: string): boolean => {
    const v = getAttr(xfrm, null, name);
    return v === '1' || v === 'true';
  };
  return {
    ...(x !== undefined && y !== undefined ? { xPt: emuToPt(x), yPt: emuToPt(y) } : {}),
    ...(cx !== undefined && cy !== undefined && cx >= 0 && cy >= 0 ? { widthPt: emuToPt(cx), heightPt: emuToPt(cy) } : {}),
    ...(rot !== undefined && rot !== 0 ? { rotationDeg: rot / 60_000 } : {}),
    ...(flip('flipH') ? { flipH: true } : {}),
    ...(flip('flipV') ? { flipV: true } : {}),
  };
}

/** Per-field first-defined merge: `own` → layout placeholder → master placeholder; missing fields become 0. */
export function resolveXfrm(
  ...chain: ReadonlyArray<PartialXfrm | undefined>
): { xPt: number; yPt: number; widthPt: number; heightPt: number; rotationDeg?: number } {
  const pick = <K extends 'xPt' | 'yPt' | 'widthPt' | 'heightPt' | 'rotationDeg'>(key: K): number | undefined => {
    for (const x of chain) {
      const v = x?.[key];
      if (v !== undefined) return v;
    }
    return undefined;
  };
  const rot = pick('rotationDeg');
  return {
    xPt: pick('xPt') ?? 0,
    yPt: pick('yPt') ?? 0,
    widthPt: pick('widthPt') ?? 0,
    heightPt: pick('heightPt') ?? 0,
    ...(rot !== undefined ? { rotationDeg: rot } : {}),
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
