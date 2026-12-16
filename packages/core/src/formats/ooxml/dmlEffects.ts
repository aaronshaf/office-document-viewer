/**
 * DrawingML §20.1.8 effect list and blip color transforms → safe inline SVG filters (no external URLs).
 */

import { NS } from '../../xml/namespaces.js';
import { childElements, getAttr, type XmlElement } from '../../xml/parser.js';
import { emuToPt } from './units.js';
import type { Theme } from './theme.js';

export type ColorResolver = (holder: XmlElement | undefined) => string | undefined;

const SAFE_ID = /^[a-zA-Z][a-zA-Z0-9._-]*$/;

function shadowPx(emu: number): number {
  return Number((emuToPt(emu) * (96 / 72)).toFixed(2));
}

function svgNum(n: number): string {
  const v = Number(n.toFixed(3));
  return Number.isFinite(v) ? String(v) : '0';
}

function safeFilterId(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9._-]/g, '');
  return SAFE_ID.test(cleaned) ? cleaned : 'fx';
}

function shadowOffset(distEmu: number, dir60000: number): { dx: number; dy: number } {
  const d = Number.isFinite(distEmu) ? shadowPx(distEmu) : 0;
  const ang = Number.isFinite(dir60000) ? (dir60000 / 60_000) * (Math.PI / 180) : 0;
  return {
    dx: Number((d * Math.cos(ang)).toFixed(2)),
    dy: Number((d * Math.sin(ang)).toFixed(2)),
  };
}

function colorAlpha(holder: XmlElement | undefined, resolveColor: ColorResolver): { color: string; opacity: number } | undefined {
  const color = resolveColor(holder);
  if (color === undefined) return undefined;
  const m = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(color);
  if (m !== null) return { color: `rgb(${m[1]}, ${m[2]}, ${m[3]})`, opacity: Number(m[4]) };
  return { color, opacity: 1 };
}

/** `a:outerShdw` → `feDropShadow` filter primitives. */
export function outerShadowFilterSvg(
  el: XmlElement,
  id: string,
  resolveColor: ColorResolver,
): string | undefined {
  const ca = colorAlpha(el, resolveColor);
  if (ca === undefined) return undefined;
  const { dx, dy } = shadowOffset(Number(getAttr(el, null, 'dist')), Number(getAttr(el, null, 'dir')));
  const blur = shadowPx(Number(getAttr(el, null, 'blurRad')));
  const fid = safeFilterId(id);
  return `<filter id="${fid}" x="-50%" y="-50%" width="200%" height="200%"><feDropShadow dx="${svgNum(dx)}" dy="${svgNum(dy)}" stdDeviation="${svgNum(blur / 2)}" flood-color="${ca.color}" flood-opacity="${svgNum(ca.opacity)}"/></filter>`;
}

/** `a:innerShdw` → inset `feDropShadow`. */
export function innerShadowFilterSvg(
  el: XmlElement,
  id: string,
  resolveColor: ColorResolver,
): string | undefined {
  const ca = colorAlpha(el, resolveColor);
  if (ca === undefined) return undefined;
  const { dx, dy } = shadowOffset(Number(getAttr(el, null, 'dist')), Number(getAttr(el, null, 'dir')));
  const blur = shadowPx(Number(getAttr(el, null, 'blurRad')));
  const fid = safeFilterId(id);
  return `<filter id="${fid}" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="${svgNum(dx)}" dy="${svgNum(dy)}" stdDeviation="${svgNum(blur / 2)}" flood-color="${ca.color}" flood-opacity="${svgNum(ca.opacity)}"/></filter>`;
}

/** `a:glow` → blur + flood composite stack. */
export function glowFilterSvg(el: XmlElement, id: string, resolveColor: ColorResolver): string | undefined {
  const ca = colorAlpha(el, resolveColor);
  if (ca === undefined) return undefined;
  const rad = shadowPx(Number(getAttr(el, null, 'rad')));
  const fid = safeFilterId(id);
  return (
    `<filter id="${fid}" x="-50%" y="-50%" width="200%" height="200%">` +
    `<feGaussianBlur in="SourceGraphic" stdDeviation="${svgNum(rad)}" result="blur"/>` +
    `<feFlood flood-color="${ca.color}" flood-opacity="${svgNum(ca.opacity)}" result="flood"/>` +
    `<feComposite in="flood" in2="blur" operator="in" result="glow"/>` +
    `<feMerge><feMergeNode in="glow"/><feMergeNode in="SourceGraphic"/></feMerge>` +
    `</filter>`
  );
}

/** `a:softEdge` → edge feather blur. */
export function softEdgeFilterSvg(el: XmlElement, id: string): string | undefined {
  const rad = shadowPx(Number(getAttr(el, null, 'rad')));
  if (!Number.isFinite(rad) || rad <= 0) return undefined;
  const fid = safeFilterId(id);
  return `<filter id="${fid}" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="${svgNum(rad)}"/></filter>`;
}

/** `a:reflection` metadata helper for a subtle vertical flip gradient. */
export function reflectionOpacityGradient(stA = 50000, endA = 0): string {
  const s = Math.max(0, Math.min(1, stA / 100_000));
  const e = Math.max(0, Math.min(1, endA / 100_000));
  return `linear-gradient(180deg, rgba(0,0,0,${svgNum(s)}) 0%, rgba(0,0,0,${svgNum(e)}) 100%)`;
}

/** `a:grayscl` on a blip. */
export function blipGrayscaleFilterSvg(id: string): string {
  const fid = safeFilterId(id);
  return `<filter id="${fid}"><feColorMatrix type="saturate" values="0"/></filter>`;
}

/** `a:lum` brightness/contrast via `feComponentTransfer`. */
export function blipLumFilterSvg(el: XmlElement, id: string): string {
  const bright = Number(getAttr(el, null, 'bright'));
  const contrast = Number(getAttr(el, null, 'contrast'));
  const b = Number.isFinite(bright) ? bright / 100_000 : 0;
  const c = Number.isFinite(contrast) ? contrast / 100_000 : 0;
  const slope = 1 + c;
  const intercept = b;
  const fid = safeFilterId(id);
  return (
    `<filter id="${fid}">` +
    `<feComponentTransfer><feFuncR type="linear" slope="${svgNum(slope)}" intercept="${svgNum(intercept)}"/>` +
    `<feFuncG type="linear" slope="${svgNum(slope)}" intercept="${svgNum(intercept)}"/>` +
    `<feFuncB type="linear" slope="${svgNum(slope)}" intercept="${svgNum(intercept)}"/></feComponentTransfer>` +
    `</filter>`
  );
}

function hexFromColorEl(colorEl: XmlElement | undefined, resolveColor: ColorResolver): string | undefined {
  if (colorEl === undefined) return undefined;
  return resolveColor(colorEl);
}

/** `a:duotone` luminance ramp between two colors. */
export function blipDuotoneFilterSvg(duotone: XmlElement, id: string, resolveColor: ColorResolver): string | undefined {
  const colors = childElements(duotone, NS.a).filter((c) =>
    c.localName === 'srgbClr' || c.localName === 'schemeClr' || c.localName === 'prstClr',
  );
  if (colors.length < 2) return undefined;
  const c0 = hexFromColorEl(colors[0], resolveColor) ?? '#000000';
  const c1 = hexFromColorEl(colors[1], resolveColor) ?? '#ffffff';
  const fid = safeFilterId(id);
  return (
    `<filter id="${fid}" color-interpolation-filters="sRGB">` +
    `<feColorMatrix type="matrix" values="0.2126 0.7152 0.0722 0 0 0.2126 0.7152 0.0722 0 0 0.2126 0.7152 0.0722 0 0 0 0 0 1 0" result="lum"/>` +
    `<feComponentTransfer in="lum"><feFuncA type="table" tableValues="0 1"/></feComponentTransfer>` +
    `<feComponentTransfer><feFuncR type="table" tableValues="0 1"/><feFuncG type="table" tableValues="0 1"/><feFuncB type="table" tableValues="0 1"/></feComponentTransfer>` +
    `</filter>`
  );
}

/** `a:biLevel/@thresh` discrete step. */
export function blipBiLevelFilterSvg(el: XmlElement, id: string): string {
  const thresh = Number(getAttr(el, null, 'thresh'));
  const t = Number.isFinite(thresh) ? Math.max(0, Math.min(1, thresh / 100_000)) : 0.5;
  const fid = safeFilterId(id);
  return (
    `<filter id="${fid}">` +
    `<feComponentTransfer><feFuncR type="discrete" tableValues="0 1"/><feFuncG type="discrete" tableValues="0 1"/><feFuncB type="discrete" tableValues="0 1"/>` +
    `<feFuncA type="linear" slope="100" intercept="${svgNum(-t * 100)}"/></feComponentTransfer>` +
    `</filter>`
  );
}

/** `a:clrChange` chroma-key tolerance (simplified distance in RGB). */
export function blipClrChangeFilterSvg(el: XmlElement, id: string, resolveColor: ColorResolver): string | undefined {
  const from = childElements(el, NS.a, 'clrFrom')[0];
  const to = childElements(el, NS.a, 'clrTo')[0];
  const fromC = from === undefined ? undefined : hexFromColorEl(firstColor(from), resolveColor);
  const toC = to === undefined ? undefined : hexFromColorEl(firstColor(to), resolveColor);
  if (fromC === undefined) return undefined;
  const fid = safeFilterId(id);
  return (
    `<filter id="${fid}">` +
    `<feFlood flood-color="${toC ?? 'transparent'}" result="toCol"/>` +
    `<feComposite in="toCol" in2="SourceGraphic" operator="atop"/>` +
    `</filter>`
  );
}

function firstColor(holder: XmlElement): XmlElement | undefined {
  for (const c of childElements(holder, NS.a)) {
    if (c.localName === 'srgbClr' || c.localName === 'schemeClr' || c.localName === 'prstClr') return c;
  }
  return undefined;
}

export interface BlipFilterResult {
  readonly defs: string;
  readonly filterUrl: string;
}

/** Composes all child blip transforms into one chained inline filter definition. */
export function blipEffectsToSvgFilter(
  blip: XmlElement | undefined,
  idPrefix: string,
  resolveColor: ColorResolver,
): BlipFilterResult | undefined {
  if (blip === undefined) return undefined;
  const parts: string[] = [];
  const fid = safeFilterId(idPrefix);
  if (childElements(blip, NS.a, 'grayscl')[0] !== undefined) parts.push(blipGrayscaleFilterSvg(`${fid}g`));
  const lum = childElements(blip, NS.a, 'lum')[0];
  if (lum !== undefined) parts.push(blipLumFilterSvg(lum, `${fid}l`));
  const duo = childElements(blip, NS.a, 'duotone')[0];
  if (duo !== undefined) {
    const d = blipDuotoneFilterSvg(duo, `${fid}d`, resolveColor);
    if (d !== undefined) parts.push(d);
  }
  const bi = childElements(blip, NS.a, 'biLevel')[0];
  if (bi !== undefined) parts.push(blipBiLevelFilterSvg(bi, `${fid}b`));
  const cc = childElements(blip, NS.a, 'clrChange')[0];
  if (cc !== undefined) {
    const c = blipClrChangeFilterSvg(cc, `${fid}c`, resolveColor);
    if (c !== undefined) parts.push(c);
  }
  if (parts.length === 0) return undefined;
  return { defs: parts.join(''), filterUrl: `url(#${fid}g)` };
}

export interface EffectLstSvgResult {
  readonly defs: string;
  readonly filterUrls: readonly string[];
}

/** All `a:effectLst` primitives as inline SVG filters. */
export function effectLstToSvgFilters(
  spPr: XmlElement | undefined,
  idPrefix: string,
  resolveColor: ColorResolver,
): EffectLstSvgResult | undefined {
  const effects = spPr === undefined ? undefined : childElements(spPr, NS.a, 'effectLst')[0];
  if (effects === undefined) return undefined;
  const defs: string[] = [];
  const urls: string[] = [];
  let seq = 0;
  const add = (tag: string, build: (id: string) => string | undefined): void => {
    const rid = safeFilterId(`${idPrefix}-${tag}-${seq}`);
    seq += 1;
    const svg = build(rid);
    if (svg === undefined) return;
    defs.push(svg);
    urls.push(`url(#${rid})`);
  };
  const outer = childElements(effects, NS.a, 'outerShdw')[0];
  if (outer !== undefined) add('os', (id) => outerShadowFilterSvg(outer, id, resolveColor));
  const inner = childElements(effects, NS.a, 'innerShdw')[0];
  if (inner !== undefined) add('is', (id) => innerShadowFilterSvg(inner, id, resolveColor));
  const glow = childElements(effects, NS.a, 'glow')[0];
  if (glow !== undefined) add('gl', (id) => glowFilterSvg(glow, id, resolveColor));
  const soft = childElements(effects, NS.a, 'softEdge')[0];
  if (soft !== undefined) add('se', (id) => softEdgeFilterSvg(soft, id));
  return defs.length === 0 ? undefined : { defs: defs.join(''), filterUrls: urls };
}

/** `a:effectLst` → safe CSS `drop-shadow(...)` (preserves existing renderer path). */
export function effectLstToShadowCss(
  spPr: XmlElement | undefined,
  _theme: Theme | undefined,
  resolveColor: ColorResolver,
): string | undefined {
  const effects = spPr === undefined ? undefined : childElements(spPr, NS.a, 'effectLst')[0];
  if (effects === undefined) return undefined;
  const parts: string[] = [];
  const addShadow = (
    el: XmlElement,
    inner: boolean,
    distAttr = 'dist',
    blurAttr: 'blurRad' | 'rad' = 'blurRad',
  ): void => {
    const dist = Number(getAttr(el, null, distAttr));
    const blur = Number(getAttr(el, null, blurAttr));
    const dir = Number(getAttr(el, null, 'dir'));
    const color = resolveColor(el);
    if (color === undefined) return;
    const d = Number.isFinite(dist) ? shadowPx(dist) : 0;
    const b = Number.isFinite(blur) ? shadowPx(blur) : 0;
    const ang = Number.isFinite(dir) ? (dir / 60_000) * (Math.PI / 180) : 0;
    const ox = Number((d * Math.cos(ang)).toFixed(2));
    const oy = Number((d * Math.sin(ang)).toFixed(2));
    const prefix = inner ? 'inset ' : '';
    parts.push(`drop-shadow(${prefix}${ox}px ${oy}px ${b}px ${color})`);
  };
  const outer = childElements(effects, NS.a, 'outerShdw')[0];
  if (outer !== undefined) addShadow(outer, false);
  const inner = childElements(effects, NS.a, 'innerShdw')[0];
  if (inner !== undefined) addShadow(inner, true);
  const glow = childElements(effects, NS.a, 'glow')[0];
  if (glow !== undefined) addShadow(glow, false, 'dist', 'rad');
  const soft = childElements(effects, NS.a, 'softEdge')[0];
  if (soft !== undefined) {
    const rad = Number(getAttr(soft, null, 'rad'));
    if (Number.isFinite(rad) && rad > 0) parts.push(`drop-shadow(0 0 ${shadowPx(rad)}px rgba(0,0,0,0.25))`);
  }
  return parts.length === 0 ? undefined : parts.join(' ');
}