import type { AssetEntry, ImageNode, SlideElement } from '../../ir/types.js';
import type { RelationshipSet } from '../../archive/opc.js';
import type { Archive } from '../../archive/zip.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, getAttr, type XmlElement } from '../../xml/parser.js';
import {
  loadSmartArtPartsFromGraphicData,
  parseSmartArtDiagram,
  registerSmartArtSvgAsset,
} from '../ooxml/smartArt.js';
import { prstDashToArray, resolveLineWidthEmu } from '../ooxml/connectorsLines.js';
import { emuToPt } from '../ooxml/units.js';
import {
  blipRefCandidates,
  findLineSketchStyleProps,
  findModel3D,
  parseModel3D,
  perturbSvgPathSketchy,
  type BlipRelRef,
} from '../ooxml/model3dAndSketchy.js';
import {
  applyAlphaModFix,
  buildCustGeomGuideEnv,
  buildPrstGeomGuideEnv,
  evalCustGeomGuideFormula,
  evalInscribedTextRect,
} from '../ooxml/dmlGuides.js';
import { effectLstToShadowCss } from '../ooxml/dmlEffects.js';

export { buildCustGeomGuideEnv, evalCustGeomGuideFormula };
import {
  dmlResolvedToCss,
  firstDmlColorEl,
  resolveDmlColor,
  resolveDmlFill,
  resolveFmtSchemeFill,
  type Theme,
} from '../ooxml/theme.js';

export const PML_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';

export interface ShapeAppearance {
  readonly fill?: string;
  readonly stroke?: string;
  readonly svgPath?: string;
  readonly svgViewBox?: string;
  readonly strokeWidthPt?: number;
  readonly strokeDash?: 'solid' | 'dashed' | 'dotted';
  /** SVG `stroke-dasharray` (pt) from `a:custDash`. */
  readonly strokeDashArray?: string;
  readonly fillGradient?: string;
  readonly fillOpacity?: number;
  readonly shadowCss?: string;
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

/** Resolves the first DrawingML color child of `holder` to a CSS color. */
export function parseColorChild(
  holder: XmlElement | undefined,
  theme: Theme | undefined,
  colorMap?: ColorMap,
  phClrHex?: string,
): string | undefined {
  if (holder === undefined) return undefined;
  const colorEl = firstDmlColorEl(holder);
  if (colorEl === undefined) return undefined;
  let ph = phClrHex;
  if (colorEl.localName === 'schemeClr' && getAttr(colorEl, null, 'val') === 'phClr' && ph === undefined) {
    ph = resolveSchemeHex(getAttr(holder, null, 'val'), theme, colorMap);
  }
  const resolved = resolveDmlColor(colorEl, theme, ph, colorMap);
  if (resolved === undefined) return undefined;
  return safeCssColor(dmlResolvedToCss(resolved));
}

/** `a:gradFill` child of `parent` → safe CSS gradient, or `undefined` (needs ≥ 2 resolvable stops). */
export function parseGradientFill(
  parent: XmlElement | undefined,
  theme: Theme | undefined,
  colorMap?: ColorMap,
  phClrHex?: string,
): string | undefined {
  if (parent === undefined) return undefined;
  const fill = resolveDmlFill(parent, theme, phClrHex, colorMap);
  return fill?.fillGradient;
}

/** Resolves a DrawingML `a:solidFill` that is a direct child of `parent` to a CSS color. */
export function parseSolidFill(
  parent: XmlElement | undefined,
  theme: Theme | undefined,
  colorMap?: ColorMap,
  phClrHex?: string,
): string | undefined {
  if (parent === undefined) return undefined;
  const fill = resolveDmlFill(parent, theme, phClrHex, colorMap);
  if (fill?.explicitNone === true) return undefined;
  return fill?.fill;
}

/**
 * Resolves a DML paint on `parent` to a single CSS color (ECMA-376 §20.1.8.54 `a:solidFill`,
 * §20.1.8.30 `a:gradFill`, §20.1.8.47 `a:pattFill`). Run style has no gradient field, so a
 * gradient uses the last `a:gs` stop (typically `pos="100000"`).
 */
export function parseFillColor(
  parent: XmlElement | undefined,
  theme: Theme | undefined,
  colorMap?: ColorMap,
  phClrHex?: string,
): string | undefined {
  const solid = parseSolidFill(parent, theme, colorMap, phClrHex);
  if (solid !== undefined) return solid;
  if (parent === undefined) return undefined;
  const fill = resolveDmlFill(parent, theme, phClrHex, colorMap);
  if (fill?.explicitNone === true) return undefined;
  const grad = childElements(parent, NS.a, 'gradFill')[0];
  if (grad === undefined) return undefined;
  const lst = childElements(grad, NS.a, 'gsLst')[0];
  const stops = lst === undefined ? [] : childElements(lst, NS.a, 'gs');
  for (let i = stops.length - 1; i >= 0; i--) {
    const c = parseColorChild(stops[i], theme, colorMap, phClrHex);
    if (c !== undefined) return c;
  }
  return undefined;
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
  /** SVG `stroke-dasharray` (pt) from `a:custDash`. */
  readonly strokeDashArray?: string;
}

/**
 * `a:custDash/a:ds` stops (`@d` mark, `@sp` gap, each in 1/1000 of a percent of the stroke width: 100000 = 1x width)
 * as an SVG `stroke-dasharray` in pt. The stop sequence repeats; an odd stop count is not possible (each `ds` adds a
 * dash and a gap). Returns `undefined` for no usable stops (rendered solid).
 */
export function parseCustDashArray(ln: XmlElement | undefined, widthPt: number): string | undefined {
  const cust = ln === undefined ? undefined : childElements(ln, NS.a, 'custDash')[0];
  if (cust === undefined) return undefined;
  const w = Number.isFinite(widthPt) && widthPt > 0 ? widthPt : 0.75;
  const parts: number[] = [];
  for (const ds of childElements(cust, NS.a, 'ds')) {
    const d = Number(getAttr(ds, null, 'd'));
    const sp = Number(getAttr(ds, null, 'sp'));
    if (!Number.isFinite(d) || !Number.isFinite(sp) || d < 0 || sp < 0 || d + sp <= 0) continue;
    parts.push(Number(((d / 100_000) * w).toFixed(3)), Number(((sp / 100_000) * w).toFixed(3)));
  }
  return parts.length === 0 ? undefined : parts.join(' ');
}

/** Line properties of a theme `a:ln` reached through `p:style/a:lnRef/@idx`. */
export interface LnRefLine {
  readonly stroke?: string;
  readonly strokeWidthPt?: number;
  readonly strokeDash?: 'solid' | 'dashed' | 'dotted';
  readonly strokeDashArray?: string;
}

/**
 * Resolves `p:style/a:lnRef`: `idx` 0 means no theme stroke, `1..N` selects the 1-based entry of
 * `a:fmtScheme/a:lnStyleLst`. The lnRef's own color child substitutes for `phClr` inside that theme line.
 * Callers apply explicit `spPr/a:ln` properties over this result individually.
 */
export function resolveLnRef(style: XmlElement | undefined, theme: Theme | undefined, colorMap?: ColorMap): LnRefLine | undefined {
  const lnRef = style === undefined ? undefined : childElements(style, NS.a, 'lnRef')[0];
  if (lnRef === undefined) return undefined;
  const idx = Number(getAttr(lnRef, null, 'idx'));
  if (!Number.isInteger(idx) || idx <= 0) return undefined;
  const refColor = parseColorChild(lnRef, theme, colorMap);
  const themeLn = theme?.fmtScheme?.lineStyles[idx - 1];
  if (themeLn === undefined) return refColor === undefined ? undefined : { stroke: refColor };
  const phHex = refColor !== undefined && /^#[0-9a-f]{6}$/.test(refColor) ? refColor.slice(1).toUpperCase() : undefined;
  const hasNoFill = childElements(themeLn, NS.a, 'noFill')[0] !== undefined;
  const stroke = hasNoFill ? undefined : (parseSolidFill(themeLn, theme, colorMap, phHex) ?? refColor);
  const w = Number(getAttr(themeLn, null, 'w'));
  const strokeWidthPt = Number.isFinite(w) && w > 0 ? emuToPt(resolveLineWidthEmu(w)) : undefined;
  const style2 = parseLineStyle(wrapLn(themeLn));
  const dashArray =
    style2.strokeDashArray ??
    prstDashToArray(getAttr(childElements(themeLn, NS.a, 'prstDash')[0], null, 'val'), strokeWidthPt ?? emuToPt(resolveLineWidthEmu(undefined)));
  return {
    ...(stroke !== undefined ? { stroke } : {}),
    ...(strokeWidthPt !== undefined ? { strokeWidthPt } : {}),
    ...(style2.strokeDash !== undefined ? { strokeDash: style2.strokeDash } : {}),
    ...(dashArray !== undefined ? { strokeDashArray: dashArray } : {}),
  };
}

/** Wraps a bare `a:ln` in a synthetic `spPr` so `parseLineStyle` can read it. */
function wrapLn(ln: XmlElement): XmlElement {
  return { type: 'element', ns: PML_NS, localName: 'spPr', prefix: 'p', qname: 'p:spPr', attrs: [], children: [ln] };
}

/** `a:ln/@w` (EMU) and `a:ln/a:prstDash/@val` of `spPr`. */
export function parseLineStyle(spPr: XmlElement | undefined): LineStyle {
  const ln = spPr === undefined ? undefined : childElements(spPr, NS.a, 'ln')[0];
  if (ln === undefined) return {};
  const w = Number(getAttr(ln, null, 'w'));
  const dash = getAttr(childElements(ln, NS.a, 'prstDash')[0], null, 'val');
  const widthPt = emuToPt(resolveLineWidthEmu(Number.isFinite(w) && w > 0 ? w : undefined));
  const custDashArray = parseCustDashArray(ln, widthPt);
  const strokeDash =
    custDashArray !== undefined
      ? 'dashed'
      : dash === 'dash' || dash === 'sysDash' || dash === 'lgDash' || dash === 'dashDot' || dash === 'lgDashDot' || dash === 'lgDashDotDot' || dash === 'sysDashDot' || dash === 'sysDashDotDot'
      ? 'dashed'
      : dash === 'dot' || dash === 'sysDot'
        ? 'dotted'
        : dash === 'solid'
          ? 'solid'
          : undefined;
  return {
    ...(Number.isFinite(w) && w > 0 ? { strokeWidthPt: emuToPt(w) } : {}),
    ...(strokeDash !== undefined ? { strokeDash } : {}),
    ...(custDashArray !== undefined ? { strokeDashArray: custDashArray } : {}),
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
    case 'smileyFace': {
      // ECMA-376 ST_ShapeType smileyFace: inscribed ellipse (eyes/mouth are preset guides; filled body is the ellipse).
      return `M ${cx} 0 A ${w / 2} ${h / 2} 0 1 1 ${cx - 0.01} 0 Z`;
    }
    case 'stripedRightArrow': {
      // ECMA-376 presetShapeDefinitions `stripedRightArrow`, with ss = min(w, h):
      //   adj1 (default 50000) = shaft thickness a1, pinned to [0, 100000];
      //   adj2 (default 50000) = head length a2, pinned to [0, maxAdj2] where maxAdj2 = 84375 * w / ss;
      //   dx2 = ss * a2, x2 = w - dx2 (head base); dy2 = (h / 2) * a1, y1/y2 = h/2 ∓ dy2 (shaft edges).
      // Path: stripe [0, ss/32], stripe [ss/16, ss/8], then the shaft from x = 5ss/32 to x2 with a head
      // whose base spans y 0..h and whose tip is (w, h/2).
      const ss = Math.min(w, h);
      const a1 = Math.min(Math.max(adjustValue(prstGeom, 'adj1', 0.5), 0), 1);
      const a2 = Math.min(Math.max(adjustValue(prstGeom, 'adj2', 0.5), 0), (84375 * w) / 100_000 / ss);
      const x2 = w - ss * a2;
      const dy2 = (h / 2) * a1;
      const y1 = h / 2 - dy2;
      const y2 = h / 2 + dy2;
      const s1 = ss / 32;
      const s2 = ss / 16;
      const s3 = ss / 8;
      const s4 = (ss * 5) / 32;
      return [
        `M 0 ${y1} L ${s1} ${y1} L ${s1} ${y2} L 0 ${y2} Z`,
        `M ${s2} ${y1} L ${s3} ${y1} L ${s3} ${y2} L ${s2} ${y2} Z`,
        `M ${s4} ${y1} L ${x2} ${y1} L ${x2} 0 L ${w} ${cy} L ${x2} ${h} L ${x2} ${y2} L ${s4} ${y2} Z`,
      ].join(' ');
    }
    default:
      return undefined;
  }
}

/** Reads multiplicative `a:alphaModFix/@amt` on an `a:blip`, returning CSS opacity in `[0,1]`. */
export function blipAlphaModFixOpacity(blip: XmlElement | undefined, baseAlpha100k = 100_000): number | undefined {
  if (blip === undefined) return undefined;
  const alphaModFix = childElements(blip, NS.a, 'alphaModFix')[0];
  if (alphaModFix === undefined) return undefined;
  const amt = Number(getAttr(alphaModFix, null, 'amt'));
  if (!Number.isFinite(amt)) return undefined;
  const out = applyAlphaModFix(baseAlpha100k, amt);
  return Math.max(0, Math.min(1, out / 100_000));
}

function ptOf(raw: number, pathSize: number | undefined, boxPt: number): number {
  if (pathSize !== undefined && pathSize > 0) return (raw / pathSize) * boxPt;
  return emuToPt(raw);
}

function pathPoint(
  pt: XmlElement | undefined,
  pathW: number | undefined,
  pathH: number | undefined,
  boxW: number,
  boxH: number,
  guideEnv: Readonly<Record<string, number>>,
): { x: number; y: number } {
  const xRaw = getAttr(pt, null, 'x');
  const yRaw = getAttr(pt, null, 'y');
  const xNum = Number(xRaw);
  const yNum = Number(yRaw);
  const xGuide = xRaw !== undefined && !Number.isFinite(xNum) ? guideEnv[xRaw] : undefined;
  const yGuide = yRaw !== undefined && !Number.isFinite(yNum) ? guideEnv[yRaw] : undefined;
  const x = xGuide ?? (Number.isFinite(xNum) ? xNum : 0);
  const y = yGuide ?? (Number.isFinite(yNum) ? yNum : 0);
  return {
    x: ptOf(x, pathW, boxW),
    y: ptOf(y, pathH, boxH),
  };
}

/** `a:custGeom/a:pathLst` → SVG path in shape-local pt coordinates. */
export function custGeomToPath(
  custGeom: XmlElement | undefined,
  widthPt: number,
  heightPt: number,
): { svgPath: string; svgViewBox?: string } | undefined {
  if (custGeom === undefined) return undefined;
  const pathLst = childElements(custGeom, NS.a, 'pathLst')[0];
  if (pathLst === undefined) return undefined;
  const paths = childElements(pathLst, NS.a, 'path');
  if (paths.length === 0) return undefined;
  const firstPath = paths[0]!;
  const pathWraw = Number(getAttr(firstPath, null, 'w'));
  const pathHraw = Number(getAttr(firstPath, null, 'h'));
  const guideW = Number.isFinite(pathWraw) && pathWraw > 0 ? Math.trunc(pathWraw) : Math.trunc(widthPt * 12_700);
  const guideH = Number.isFinite(pathHraw) && pathHraw > 0 ? Math.trunc(pathHraw) : Math.trunc(heightPt * 12_700);
  const guideEnv = buildCustGeomGuideEnv(custGeom, guideW, guideH);
  let d = '';
  let minX = 0;
  let minY = 0;
  let maxX = widthPt;
  let maxY = heightPt;
  const touch = (x: number, y: number): void => {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  };
  for (const path of paths) {
    const pathWraw = Number(getAttr(path, null, 'w'));
    const pathHraw = Number(getAttr(path, null, 'h'));
    const pathW = Number.isFinite(pathWraw) && pathWraw > 0 ? pathWraw : undefined;
    const pathH = Number.isFinite(pathHraw) && pathHraw > 0 ? pathHraw : undefined;
    let cx = 0;
    let cy = 0;
    for (const cmd of childElements(path, NS.a)) {
      switch (cmd.localName) {
        case 'moveTo': {
          const p = pathPoint(childElements(cmd, NS.a, 'pt')[0], pathW, pathH, widthPt, heightPt, guideEnv);
          cx = p.x;
          cy = p.y;
          touch(cx, cy);
          d += `M ${cx} ${cy} `;
          break;
        }
        case 'lnTo': {
          const p = pathPoint(childElements(cmd, NS.a, 'pt')[0], pathW, pathH, widthPt, heightPt, guideEnv);
          cx = p.x;
          cy = p.y;
          touch(cx, cy);
          d += `L ${cx} ${cy} `;
          break;
        }
        case 'cubicBezTo': {
          const pts = childElements(cmd, NS.a, 'pt');
          if (pts.length < 3) break;
          const p1 = pathPoint(pts[0], pathW, pathH, widthPt, heightPt, guideEnv);
          const p2 = pathPoint(pts[1], pathW, pathH, widthPt, heightPt, guideEnv);
          const p3 = pathPoint(pts[2], pathW, pathH, widthPt, heightPt, guideEnv);
          touch(p1.x, p1.y);
          touch(p2.x, p2.y);
          cx = p3.x;
          cy = p3.y;
          touch(cx, cy);
          d += `C ${p1.x} ${p1.y} ${p2.x} ${p2.y} ${cx} ${cy} `;
          break;
        }
        case 'quadBezTo': {
          const pts = childElements(cmd, NS.a, 'pt');
          if (pts.length < 2) break;
          const p1 = pathPoint(pts[0], pathW, pathH, widthPt, heightPt, guideEnv);
          const p2 = pathPoint(pts[1], pathW, pathH, widthPt, heightPt, guideEnv);
          touch(p1.x, p1.y);
          cx = p2.x;
          cy = p2.y;
          touch(cx, cy);
          d += `Q ${p1.x} ${p1.y} ${cx} ${cy} `;
          break;
        }
        case 'arcTo': {
          const wR = Number(getAttr(cmd, null, 'wR'));
          const hR = Number(getAttr(cmd, null, 'hR'));
          const stAng = Number(getAttr(cmd, null, 'stAng'));
          const swAng = Number(getAttr(cmd, null, 'swAng'));
          const rx = ptOf(Number.isFinite(wR) ? wR : 0, pathW, widthPt) / 2;
          const ry = ptOf(Number.isFinite(hR) ? hR : 0, pathH, heightPt) / 2;
          const sweep = Number.isFinite(swAng) ? swAng / 60_000 : 0;
          const large = Math.abs(sweep) > 180 ? 1 : 0;
          const rad0 = ((Number.isFinite(stAng) ? stAng : 0) / 60_000) * (Math.PI / 180);
          const rad1 = rad0 + sweep * (Math.PI / 180);
          const ex = cx + rx * Math.cos(rad1);
          const ey = cy + ry * Math.sin(rad1);
          cx = ex;
          cy = ey;
          touch(cx, cy);
          d += `A ${Math.max(rx, 0.01)} ${Math.max(ry, 0.01)} 0 ${large} ${sweep >= 0 ? 1 : 0} ${cx} ${cy} `;
          break;
        }
        case 'close':
          d += 'Z ';
          break;
        default:
          break;
      }
    }
  }
  const trimmed = d.trim();
  if (trimmed === '') return undefined;
  const vbW = Math.max(maxX - minX, 0.01);
  const vbH = Math.max(maxY - minY, 0.01);
  return {
    svgPath: trimmed,
    svgViewBox: `${minX} ${minY} ${vbW} ${vbH}`,
  };
}

/** `a:effectLst` → safe CSS `drop-shadow(...)`. */
export function parseEffectLst(spPr: XmlElement | undefined, theme: Theme | undefined, colorMap?: ColorMap): string | undefined {
  return effectLstToShadowCss(spPr, theme, (holder) => parseColorChild(holder, theme, colorMap));
}

export function parseShapeAppearance(
  spPr: XmlElement | undefined,
  theme: Theme | undefined,
  colorMap?: ColorMap,
  phClrHex?: string,
): ShapeAppearance {
  if (spPr === undefined) return {};
  const prstGeom = findDescendant(spPr, NS.a, 'prstGeom');
  const custGeom = findDescendant(spPr, NS.a, 'custGeom');
  const prst = getAttr(prstGeom, null, 'prst');
  const fillInfo = resolveDmlFill(spPr, theme, phClrHex, colorMap);
  const blipFill = findDescendant(spPr, NS.a, 'blipFill');
  const blip = blipFill === undefined ? undefined : childElements(blipFill, NS.a, 'blip')[0];
  const blipOpacity = blipAlphaModFixOpacity(blip);
  const fill = fillInfo?.explicitNone === true ? undefined : fillInfo?.fill;
  const stroke = parseLineStroke(spPr, theme, colorMap);
  const fillGradient = fillInfo?.fillGradient ?? parseGradientFill(spPr, theme, colorMap, phClrHex);
  const line = parseLineStyle(spPr);
  const ext = findDescendant(spPr, NS.a, 'ext');
  const cx = Number(getAttr(ext, null, 'cx'));
  const cy = Number(getAttr(ext, null, 'cy'));
  const w = Number.isFinite(cx) && cx > 0 ? emuToPt(cx) : 1;
  const h = Number.isFinite(cy) && cy > 0 ? emuToPt(cy) : 1;
  const guideWEmu = Math.trunc(w * 12_700);
  const guideHEmu = Math.trunc(h * 12_700);
  if (prstGeom !== undefined) {
    const prstEnv = buildPrstGeomGuideEnv(prstGeom, guideWEmu, guideHEmu);
    const rect = childElements(prstGeom, NS.a, 'rect')[0];
    evalInscribedTextRect(rect, prstEnv);
  }
  const custom = custGeomToPath(custGeom, w, h);
  const baseSvgPath = custom?.svgPath ?? (prst !== undefined ? presetGeomToPath(prst, w, h, prstGeom) : undefined);
  // `lineSketchStyleProps` (MS-ODRAWXML §2.38): deterministic hand-drawn outline keyed on the stored seed.
  const sketch = findLineSketchStyleProps(spPr);
  const svgPath =
    baseSvgPath !== undefined && sketch !== undefined && sketch.sketchType !== 'lineSketchNone'
      ? perturbSvgPathSketchy(baseSvgPath, sketch.sketchType, sketch.seed ?? 0)
      : baseSvgPath;
  const shadowCss = parseEffectLst(spPr, theme, colorMap);
  return {
    ...(fill !== undefined ? { fill } : {}),
    ...(stroke !== undefined ? { stroke } : {}),
    ...(svgPath !== undefined ? { svgPath } : {}),
    ...(custom?.svgViewBox !== undefined ? { svgViewBox: custom.svgViewBox } : {}),
    ...(fillGradient !== undefined ? { fillGradient } : {}),
    ...(blipOpacity !== undefined
      ? { fillOpacity: blipOpacity }
      : fillInfo?.fillOpacity !== undefined
        ? { fillOpacity: fillInfo.fillOpacity }
        : {}),
    ...(shadowCss !== undefined ? { shadowCss } : {}),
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

/** Composes nested `p:grpSp` transforms inside-out into slide space. */
export function composeGroupTransforms(outer: GroupTransformEmu | undefined, inner: GroupTransformEmu): GroupTransformEmu {
  if (outer === undefined) return inner;
  const box = transformRectEmu(inner.x, inner.y, inner.w, inner.h, outer);
  const ch = transformRectEmu(inner.chX, inner.chY, inner.chW, inner.chH, outer);
  return {
    x: box.x,
    y: box.y,
    w: box.cx,
    h: box.cy,
    chX: ch.x,
    chY: ch.y,
    chW: ch.cx,
    chH: ch.cy,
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
  xfrm: { xPt: number; yPt: number; widthPt: number; heightPt: number; rotationDeg?: number; flipH?: boolean; flipV?: boolean },
  group: GroupTransformEmu | undefined,
  groupXfrm?: PartialXfrm,
): { xPt: number; yPt: number; widthPt: number; heightPt: number; rotationDeg?: number; flipH?: boolean; flipV?: boolean } {
  let out = xfrm;
  if (group !== undefined) {
    const rect = transformRectEmu(
      Math.round(out.xPt * 12700),
      Math.round(out.yPt * 12700),
      Math.round(out.widthPt * 12700),
      Math.round(out.heightPt * 12700),
      group,
    );
    out = {
      xPt: emuToPt(rect.x),
      yPt: emuToPt(rect.y),
      widthPt: emuToPt(rect.cx),
      heightPt: emuToPt(rect.cy),
      ...(out.rotationDeg !== undefined ? { rotationDeg: out.rotationDeg } : {}),
      ...(out.flipH === true ? { flipH: true } : {}),
      ...(out.flipV === true ? { flipV: true } : {}),
    };
  }
  if (groupXfrm !== undefined) {
    const rot = (out.rotationDeg ?? 0) + (groupXfrm.rotationDeg ?? 0);
    const flipH = (out.flipH === true) !== (groupXfrm.flipH === true) ? true : undefined;
    const flipV = (out.flipV === true) !== (groupXfrm.flipV === true) ? true : undefined;
    out = {
      ...out,
      ...(rot !== 0 ? { rotationDeg: rot } : {}),
      ...(flipH === true ? { flipH: true } : {}),
      ...(flipV === true ? { flipV: true } : {}),
    };
  }
  return out;
}

/**
 * Resolves `p:style/a:fillRef`: `idx` 0 means no theme fill, `1..999` selects the 1-based entry of
 * `a:fmtScheme/a:fillStyleLst`, `>= 1001` indexes `a:bgFillStyleLst`. The fillRef's own color child
 * substitutes for `phClr` inside that theme fill (ECMA-376 §19.3.1.46 / §20.1.4.2.10).
 */
export function resolveFillRef(
  style: XmlElement | undefined,
  theme: Theme | undefined,
  colorMap?: ColorMap,
): { fill?: string; fillGradient?: string; fillOpacity?: number } | undefined {
  const fillRef = style === undefined ? undefined : childElements(style, NS.a, 'fillRef')[0];
  if (fillRef === undefined) return undefined;
  const idx = Number(getAttr(fillRef, null, 'idx'));
  if (!Number.isInteger(idx) || idx <= 0) return undefined;
  const refColor = parseColorChild(fillRef, theme, colorMap);
  const phHex = refColor !== undefined && /^#[0-9a-fA-F]{6}$/.test(refColor) ? refColor.slice(1).toUpperCase() : undefined;
  const fmt = theme !== undefined ? resolveFmtSchemeFill(theme, idx, phHex) : undefined;
  if (fmt?.explicitNone === true) return undefined;
  const fill = fmt?.fill !== undefined && fmt.fill !== 'none' ? fmt.fill : refColor;
  return {
    ...(fill !== undefined ? { fill } : {}),
    ...(fmt?.fillGradient !== undefined ? { fillGradient: fmt.fillGradient } : {}),
    ...(fmt?.fillOpacity !== undefined ? { fillOpacity: fmt.fillOpacity } : {}),
  };
}

/**
 * Explicit `spPr/a:ln` properties layered over the `p:style/a:lnRef` theme line, property by property
 * (width, fill, dash). An explicit `a:ln/a:noFill` removes the stroke entirely.
 */
export function resolveEffectiveLine(
  spPr: XmlElement | undefined,
  style: XmlElement | undefined,
  theme: Theme | undefined,
  colorMap?: ColorMap,
): LnRefLine {
  const ln = spPr === undefined ? undefined : childElements(spPr, NS.a, 'ln')[0];
  const ref = resolveLnRef(style, theme, colorMap);
  const noFill = ln !== undefined && childElements(ln, NS.a, 'noFill')[0] !== undefined;
  const explicitStroke = parseLineStroke(spPr, theme, colorMap);
  const stroke = noFill ? undefined : (explicitStroke ?? ref?.stroke);
  const explicit = parseLineStyle(spPr);
  const strokeWidthPt = explicit.strokeWidthPt ?? ref?.strokeWidthPt;
  const hasExplicitDash = ln !== undefined && (childElements(ln, NS.a, 'custDash')[0] !== undefined || childElements(ln, NS.a, 'prstDash')[0] !== undefined);
  let strokeDashArray: string | undefined;
  if (ln !== undefined && childElements(ln, NS.a, 'custDash')[0] !== undefined) {
    strokeDashArray = parseCustDashArray(ln, strokeWidthPt ?? emuToPt(resolveLineWidthEmu(undefined)));
  } else if (!hasExplicitDash) {
    strokeDashArray = ref?.strokeDashArray;
  }
  const strokeDash = hasExplicitDash ? explicit.strokeDash : (ref?.strokeDash ?? (strokeDashArray !== undefined ? 'dashed' : undefined));
  return {
    ...(stroke !== undefined ? { stroke } : {}),
    ...(strokeWidthPt !== undefined ? { strokeWidthPt } : {}),
    ...(strokeDash !== undefined ? { strokeDash } : {}),
    ...(strokeDashArray !== undefined ? { strokeDashArray } : {}),
  };
}

/** Renders a `p:graphicFrame` whose `a:graphicData` contains `dgm:relIds` SmartArt diagram parts. */
export function parseSmartArtGraphicFrame(
  frame: XmlElement,
  ctx: {
    readonly archive: Archive;
    readonly rels: RelationshipSet;
    readonly partPath: string;
    readonly assets: Record<string, AssetEntry>;
  },
  placement: {
    readonly id: string;
    readonly xPt: number;
    readonly yPt: number;
    readonly widthPt: number;
    readonly heightPt: number;
    readonly zIndex: number;
  },
): SlideElement | undefined {
  const graphicData = findDescendant(frame, NS.a, 'graphicData');
  if (graphicData === undefined || findDescendant(graphicData, NS.dgm, 'relIds') === undefined) return undefined;
  const cNvPr = findDescendant(frame, PML_NS, 'cNvPr');
  const descr = getAttr(cNvPr, null, 'descr');
  const title = getAttr(cNvPr, null, 'title');
  const name = getAttr(cNvPr, null, 'name');
  const parts = loadSmartArtPartsFromGraphicData(graphicData, ctx);
  const parsed = parseSmartArtDiagram({
    ...parts,
    widthPt: placement.widthPt > 0 ? placement.widthPt : 400,
    heightPt: placement.heightPt > 0 ? placement.heightPt : 300,
  });
  if (parsed === undefined) return undefined;
  const assetId = registerSmartArtSvgAsset(ctx.assets, parsed.svg);
  const altFallback = parsed.altList.join('; ');
  const alt =
    descr !== undefined && descr !== ''
      ? descr
      : title !== undefined && title !== ''
        ? title
        : name !== undefined && name !== ''
          ? name
          : altFallback;
  const image: ImageNode = {
    kind: 'image',
    assetId,
    alt,
    altList: parsed.altList,
    ...(placement.widthPt > 0 ? { widthPt: placement.widthPt } : {}),
    ...(placement.heightPt > 0 ? { heightPt: placement.heightPt } : {}),
  };
  return {
    id: placement.id,
    xPt: placement.xPt,
    yPt: placement.yPt,
    widthPt: placement.widthPt,
    heightPt: placement.heightPt,
    zIndex: placement.zIndex,
    content: { type: 'image', image },
  };
}

// ---------------------------------------------------------------------------
// Modern DrawingML extensions on slides: svgBlip, model3d, ink replay fallback
// ---------------------------------------------------------------------------

/**
 * Relationship candidates for a slide picture `a:blip`, in render order: `asvg:svgBlip` (`@r:embed`, else `@r:link`)
 * first, then the parent raster PNG. The caller tries each in turn and falls back to the next when the part is missing,
 * unreadable or an unreachable link (MS-ODRAWXML §2.26).
 */
export function pptxPictureBlipCandidates(blip: XmlElement | undefined): readonly (BlipRelRef & { readonly isSvg: boolean })[] {
  return blipRefCandidates(blip);
}

/**
 * Relationship id of the pre-rasterized 2D snapshot (`am3d:model3d/am3d:raster/a:blip`) of a slide `p:graphicFrame`
 * (or any element containing `a:graphicData`). Slides without a 3D pipeline paint this image (MS-ODRAWXML §2.31.3.5).
 */
export function pptxModel3DRasterRef(frame: XmlElement): BlipRelRef | undefined {
  const el = findModel3D(frame);
  if (el === undefined) return undefined;
  return parseModel3D(el).raster?.blip;
}

/**
 * `mc:AlternateContent` hosting ink (`mc:Choice` with `p14:contentPart` / `p:contentPart` / `iact:actions`) paired with
 * a static `p:pic` snapshot in `mc:Fallback`. Without InkML replay the snapshot is the only faithful rendering, so this
 * returns the fallback's `p:pic` elements. Returns `undefined` when the element is not ink alternate content.
 */
export function inkAlternateContentFallbackPics(alternateContent: XmlElement): readonly XmlElement[] | undefined {
  if (alternateContent.ns !== NS.mc || alternateContent.localName !== 'AlternateContent') return undefined;
  const hasInk = (el: XmlElement): boolean =>
    el.children.some(
      (c) =>
        c.type === 'element' &&
        ((c.localName === 'contentPart' && c.ns !== null) || (c.localName === 'actions' && c.ns === NS.iact) || hasInk(c)),
    );
  const choices = childElements(alternateContent, NS.mc, 'Choice');
  if (!choices.some(hasInk)) return undefined;
  const fallback = childElements(alternateContent, NS.mc, 'Fallback')[0];
  return fallback === undefined ? [] : childElements(fallback, PML_NS, 'pic');
}
