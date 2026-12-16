/** ECMA-376 §20.1.9.11 preset geometry guide evaluation and §20.1.8.1 `alphaModFix`. */

const DEGREE_SCALE = 60000;

/** Built-in preset guide variables for a shape of width `w` and height `h` (path coordinate units / EMU). */
export function dmlBuiltinGuides(w: number, h: number): Readonly<Record<string, number>> {
  const wi = Math.trunc(w);
  const hi = Math.trunc(h);
  const ss = Math.min(wi, hi);
  const ls = Math.max(wi, hi);
  return {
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