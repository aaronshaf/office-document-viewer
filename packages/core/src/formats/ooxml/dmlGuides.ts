/** ECMA-376 §20.1.9.11 preset geometry guide evaluation and §20.1.8.1 `alphaModFix`. */

import { NS } from '../../xml/namespaces.js';
import { childElements, getAttr, type XmlElement } from '../../xml/parser.js';

const DEGREE_SCALE = 60000;

/** Built-in preset guide variables for a shape of width `w` and height `h` (path coordinate units / EMU). */
export function dmlBuiltinGuides(w: number, h: number): Readonly<Record<string, number>> {
  const wi = Math.trunc(w);
  const hi = Math.trunc(h);
  const ss = Math.min(wi, hi);
  const ls = Math.max(wi, hi);
  const env: Record<string, number> = {
    l: 0,
    t: 0,
    r: wi,
    w: wi,
    b: hi,
    h: hi,
    hc: Math.trunc(wi / 2),
    vc: Math.trunc(hi / 2),
    wd2: Math.trunc(wi / 2),
    hd2: Math.trunc(hi / 2),
    ss,
    ls,
    cd2: 10800000,
    cd4: 5400000,
    cd8: 2700000,
    '3cd4': 16200000,
    '3cd8': 8100000,
    '5cd8': 13500000,
    '7cd8': 18900000,
  };
  for (let d = 3; d <= 32; d++) {
    env[`wd${d}`] = Math.trunc(wi / d);
    if (d <= 10) env[`hd${d}`] = Math.trunc(hi / d);
    env[`ssd${d}`] = Math.trunc(ss / d);
  }
  return env;
}

function toRad(angle60000: number): number {
  return (angle60000 / DEGREE_SCALE) * (Math.PI / 180);
}

/**
 * Evaluates one DrawingML guide operator (`ST_GeomGuideFormula`) over integer arguments.
 * Division uses `Math.trunc` toward zero, matching the Wave 2 Lean conformance vectors.
 */
export function evalDmlGuide(
  op: string,
  args: { readonly x: number; readonly y: number; readonly z: number },
  _env?: Readonly<Record<string, number>>,
): number {
  const x = Math.trunc(args.x);
  const y = Math.trunc(args.y);
  const z = Math.trunc(args.z);
  switch (op) {
    case '*/':
      return z === 0 ? 0 : Math.trunc((x * y) / z);
    case '+-':
      return x + y - z;
    case '+/':
      return z === 0 ? 0 : Math.trunc((x + y) / z);
    case '?:':
      return x > 0 ? y : z;
    case 'pin':
      return Math.max(x, Math.min(y, z));
    case 'abs':
      return Math.abs(x);
    case 'val':
      return x;
    case 'min':
      return Math.min(x, y);
    case 'max':
      return Math.max(x, y);
    case 'mod':
      return Math.sqrt(x * x + y * y + z * z);
    case 'sqrt':
      return Math.sqrt(x);
    case 'sin':
      return x * Math.sin(toRad(y));
    case 'cos':
      return x * Math.cos(toRad(y));
    case 'tan':
      return x * Math.tan(toRad(y));
    case 'at2':
      return Math.trunc((Math.atan2(y, x) * 180) / Math.PI * DEGREE_SCALE);
    case 'cat2':
      return x * Math.cos(Math.atan2(z, y));
    case 'sat2':
      return x * Math.sin(Math.atan2(z, y));
    default:
      return 0;
  }
}

export function resolveGuideOperand(token: string, env: Readonly<Record<string, number>>): number {
  const n = Number(token);
  if (Number.isFinite(n)) return Math.trunc(n);
  const v = env[token];
  return v === undefined ? 0 : Math.trunc(v);
}

/** Evaluates one `a:gd/@fmla` guide equation over a built-in + custom guide environment. */
export function evalCustGeomGuideFormula(fmla: string, env: Readonly<Record<string, number>>): number {
  const parts = fmla.trim().split(/\s+/).filter((p) => p !== '');
  if (parts.length < 4) return 0;
  const op = parts[0]!;
  return evalDmlGuide(op, {
    x: resolveGuideOperand(parts[1]!, env),
    y: resolveGuideOperand(parts[2]!, env),
    z: resolveGuideOperand(parts[3]!, env),
  }, env);
}

function applyGdLst(env: Record<string, number>, gdLst: XmlElement | undefined): void {
  if (gdLst === undefined) return;
  for (const gd of childElements(gdLst, NS.a, 'gd')) {
    const name = getAttr(gd, null, 'name');
    if (name === undefined || name === '') continue;
    const fmla = getAttr(gd, null, 'fmla') ?? '';
    env[name] = evalCustGeomGuideFormula(fmla, env);
  }
}

function applyAvLstOverrides(env: Record<string, number>, prstGeom: XmlElement | undefined): void {
  const av = prstGeom === undefined ? undefined : childElements(prstGeom, NS.a, 'avLst')[0];
  if (av === undefined) return;
  for (const gd of childElements(av, NS.a, 'gd')) {
    const name = getAttr(gd, null, 'name');
    if (name === undefined || name === '') continue;
    const fmla = getAttr(gd, null, 'fmla') ?? '';
    const v = evalCustGeomGuideFormula(fmla, env);
    if (Object.prototype.hasOwnProperty.call(env, name)) {
      env[name] = v;
    } else {
      env[name] = v;
    }
  }
}

/** Builds the guide table for `a:custGeom/a:gdLst` on top of `dmlBuiltinGuides(w,h)`. */
export function buildCustGeomGuideEnv(custGeom: XmlElement, widthEmu: number, heightEmu: number): Record<string, number> {
  const env: Record<string, number> = { ...dmlBuiltinGuides(widthEmu, heightEmu) };
  applyGdLst(env, childElements(custGeom, NS.a, 'gdLst')[0]);
  return env;
}

/** `a:prstGeom` guide table: built-ins, `a:avLst` adjust overrides, then optional `a:gdLst`. */
export function buildPrstGeomGuideEnv(prstGeom: XmlElement | undefined, widthUnits: number, heightUnits: number): Record<string, number> {
  const env: Record<string, number> = { ...dmlBuiltinGuides(widthUnits, heightUnits) };
  if (prstGeom === undefined) return env;
  applyAvLstOverrides(env, prstGeom);
  applyGdLst(env, childElements(prstGeom, NS.a, 'gdLst')[0]);
  return env;
}

export interface InscribedTextRect {
  readonly l: number;
  readonly t: number;
  readonly r: number;
  readonly b: number;
}

/** Resolves `a:rect` guide-name insets for the inscribed text box (§20.1.9.16). */
export function evalInscribedTextRect(
  rect: XmlElement | undefined,
  env: Readonly<Record<string, number>>,
): InscribedTextRect | undefined {
  if (rect === undefined) return undefined;
  const lAttr = getAttr(rect, null, 'l');
  const tAttr = getAttr(rect, null, 't');
  const rAttr = getAttr(rect, null, 'r');
  const bAttr = getAttr(rect, null, 'b');
  if (lAttr === undefined && tAttr === undefined && rAttr === undefined && bAttr === undefined) return undefined;
  const resolve = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (Number.isFinite(n)) return Math.trunc(n);
    const g = env[raw];
    return g === undefined ? fallback : Math.trunc(g);
  };
  const w = env.w ?? env.r ?? 0;
  const h = env.h ?? env.b ?? 0;
  return {
    l: resolve(lAttr, env.l ?? 0),
    t: resolve(tAttr, env.t ?? 0),
    r: resolve(rAttr, w),
    b: resolve(bAttr, h),
  };
}

/** Clamps an `a:alphaModFix/@amt` value to `[0, 100000]`. */
export function clampAlphaModFixAmt(amt: number): number {
  const a = Math.trunc(amt);
  if (a < 0) return 0;
  if (a > 100000) return 100000;
  return a;
}

/** Applies multiplicative alphaModFix to `baseAlpha` (each in 1/100000 units), clamping the result to `[0, 100000]`. */
export function applyAlphaModFix(baseAlpha: number, amt: number): number {
  const base = Math.trunc(baseAlpha);
  const factor = clampAlphaModFixAmt(amt);
  const out = Math.trunc((base * factor) / 100000);
  if (out < 0) return 0;
  if (out > 100000) return 100000;
  return out;
}