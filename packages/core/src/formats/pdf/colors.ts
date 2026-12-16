/**
 * PDF colour spaces (ISO 32000 §8.6) reduced to sRGB `#rrggbb`: Device*, Cal*, Lab, ICCBased (by component count),
 * Indexed, Separation and DeviceN (via tintTransform functions), Pattern (no colour).
 */
import { isName, isStream, isString, type PdfObj } from './lexer.js';
import { parsePdfFunction } from './functions.js';
import type { PdfReader } from './xref.js';

export type Rgb = readonly [number, number, number];

export interface ColorSpace {
  readonly name: string;
  /** Number of colour components (`0` for Pattern). */
  readonly n: number;
  /** Initial colour components (§8.6.8). */
  readonly initial: readonly number[];
  /** Converts components in the space's natural range (Indexed: palette index) to 0..255 sRGB. */
  toRgb(c: readonly number[]): Rgb;
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const to255 = (v: number): number => Math.round(clamp01(v) * 255);
const clamp = (v: number, lo: number, hi: number): number => {
  const min = lo <= hi ? lo : hi;
  const max = lo <= hi ? hi : lo;
  return !Number.isFinite(v) ? min : v < min ? min : v > max ? max : v;
};

export const GRAY: ColorSpace = { name: 'DeviceGray', n: 1, initial: [0], toRgb: ([g = 0]) => [to255(g), to255(g), to255(g)] };
export const RGB: ColorSpace = { name: 'DeviceRGB', n: 3, initial: [0, 0, 0], toRgb: ([r = 0, g = 0, b = 0]) => [to255(r), to255(g), to255(b)] };
export const CMYK: ColorSpace = {
  name: 'DeviceCMYK',
  n: 4,
  initial: [0, 0, 0, 1],
  toRgb: ([c = 0, m = 0, y = 0, k = 1]) => [to255((1 - clamp01(c)) * (1 - clamp01(k))), to255((1 - clamp01(m)) * (1 - clamp01(k))), to255((1 - clamp01(y)) * (1 - clamp01(k)))],
};
export const PATTERN: ColorSpace = { name: 'Pattern', n: 0, initial: [], toRgb: () => [128, 128, 128] };

export function rgbToHex(rgb: Rgb): string {
  return `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

const D50: Rgb = [0.9642, 1, 0.8249];
const D65: Rgb = [0.95047, 1, 1.08883];
type LabRange = readonly [number, number, number, number];
const DEFAULT_LAB_RANGE: LabRange = [-100, 100, -100, 100];
const labRanges = new WeakMap<ColorSpace, LabRange>();

function xyzToLinearSrgb(X: number, Y: number, Z: number, wp: Rgb): readonly [number, number, number] {
  let xd = X;
  let yd = Y;
  let zd = Z;
  // Bradford chromatic adaptation from source WhitePoint to D65 when wp differs from D65.
  if (
    Math.abs(wp[0] - D65[0]) > 1e-4 ||
    Math.abs(wp[1] - D65[1]) > 1e-4 ||
    Math.abs(wp[2] - D65[2]) > 1e-4
  ) {
    const rhoS = 0.8951 * wp[0] + 0.2664 * wp[1] - 0.1614 * wp[2];
    const gamS = -0.7502 * wp[0] + 1.7135 * wp[1] + 0.0367 * wp[2];
    const betS = 0.0389 * wp[0] - 0.0685 * wp[1] + 1.0296 * wp[2];

    const rhoD = 0.8951 * D65[0] + 0.2664 * D65[1] - 0.1614 * D65[2];
    const gamD = -0.7502 * D65[0] + 1.7135 * D65[1] + 0.0367 * D65[2];
    const betD = 0.0389 * D65[0] - 0.0685 * D65[1] + 1.0296 * D65[2];

    const s0 = Math.abs(rhoS) > 1e-9 ? rhoD / rhoS : 1;
    const s1 = Math.abs(gamS) > 1e-9 ? gamD / gamS : 1;
    const s2 = Math.abs(betS) > 1e-9 ? betD / betS : 1;

    const l = (0.8951 * X + 0.2664 * Y - 0.1614 * Z) * s0;
    const m = (-0.7502 * X + 1.7135 * Y + 0.0367 * Z) * s1;
    const s = (0.0389 * X - 0.0685 * Y + 1.0296 * Z) * s2;

    xd = 0.9869929 * l - 0.1470543 * m + 0.1599627 * s;
    yd = 0.4323053 * l + 0.5183603 * m + 0.0492912 * s;
    zd = -0.0085287 * l + 0.0400428 * m + 0.9684867 * s;
  }
  const r = 3.2404542 * xd - 1.5371385 * yd - 0.4985314 * zd;
  const g = -0.969266 * xd + 1.8760108 * yd + 0.041556 * zd;
  const b = 0.0556434 * xd - 0.2040259 * yd + 1.0572252 * zd;
  return [r, g, b];
}

function labToRgb(L: number, a: number, b: number, wp: Rgb = D50, range: LabRange = DEFAULT_LAB_RANGE): Rgb {
  const Lc = clamp(L, 0, 100);
  const ac = clamp(a, range[0], range[1]);
  const bc = clamp(b, range[2], range[3]);
  const fy = (Lc + 16) / 116;
  const fx = fy + ac / 500;
  const fz = fy - bc / 200;
  const inv = (t: number): number => (t > 6 / 29 ? t ** 3 : (108 / 841) * (t - 4 / 29));
  const X = wp[0] * inv(fx);
  const Y = wp[1] * inv(fy);
  const Z = wp[2] * inv(fz);
  const [r, g, bl] = xyzToLinearSrgb(X, Y, Z, wp);
  const gam = (u: number): number => (u <= 0.0031308 ? 12.92 * u : 1.055 * clamp01(u) ** (1 / 2.4) - 0.055);
  return [to255(gam(r)), to255(gam(g)), to255(gam(bl))];
}

const NAMED: Readonly<Record<string, ColorSpace>> = {
  DeviceGray: GRAY, G: GRAY, CalGray: GRAY,
  DeviceRGB: RGB, RGB: RGB, CalRGB: RGB,
  DeviceCMYK: CMYK, CMYK: CMYK,
  Pattern: PATTERN,
};

/** Resolves a colour space object (name or array form), with a recursion bound. */
export function resolveColorSpace(reader: PdfReader, obj: PdfObj | undefined, resources?: (name: string) => PdfObj | undefined, depth = 0): ColorSpace {
  if (depth > 8) return GRAY;
  const o = reader.resolve(obj);
  if (isName(o)) {
    const known = NAMED[o.v];
    if (known !== undefined) return known;
    const fromRes = resources?.(o.v);
    if (fromRes !== undefined) return resolveColorSpace(reader, fromRes, undefined, depth + 1);
    return GRAY;
  }
  if (!Array.isArray(o) || o.length === 0) return GRAY;
  const family = reader.name(o[0]);
  switch (family) {
    case 'ICCBased': {
      const s = reader.stream(o[1]);
      const n = s !== undefined ? reader.num(s.dict.m.get('N')) : undefined;
      return n === 1 ? GRAY : n === 4 ? CMYK : n === 3 ? RGB : GRAY;
    }
    case 'CalRGB':
      return RGB;
    case 'CalGray':
      return GRAY;
    case 'Lab': {
      const dict = reader.dict(o[1]);
      const wpRaw = reader.numbers(dict?.m.get('WhitePoint'));
      const wp: Rgb =
        wpRaw.length >= 3 && wpRaw[0]! > 0 && wpRaw[1]! > 0 && wpRaw[2]! > 0
          ? [wpRaw[0]!, wpRaw[1]!, wpRaw[2]!]
          : D50;
      const rangeRaw = reader.numbers(dict?.m.get('Range'));
      const r0 = rangeRaw[0] ?? -100;
      const r1 = rangeRaw[1] ?? 100;
      const r2 = rangeRaw[2] ?? -100;
      const r3 = rangeRaw[3] ?? 100;
      const range: LabRange = [
        r0 <= r1 ? r0 : r1,
        r0 <= r1 ? r1 : r0,
        r2 <= r3 ? r2 : r3,
        r2 <= r3 ? r3 : r2,
      ];
      const cs: ColorSpace = {
        name: 'Lab',
        n: 3,
        initial: [0, clamp(0, range[0], range[1]), clamp(0, range[2], range[3])],
        toRgb: ([L = 0, a = 0, b = 0]) => labToRgb(L, a, b, wp, range),
      };
      labRanges.set(cs, range);
      return cs;
    }
    case 'Indexed':
    case 'I': {
      const base = resolveColorSpace(reader, o[1], resources, depth + 1);
      const hival = Math.max(0, Math.min(255, Math.trunc(reader.num(o[2]) ?? 0)));
      const lookupObj = reader.resolve(o[3] ?? null);
      const table: Uint8Array = isString(lookupObj) ? lookupObj.b : isStream(lookupObj) ? reader.decoded(lookupObj) : new Uint8Array(0);
      return {
        name: 'Indexed',
        n: 1,
        initial: [0],
        toRgb: ([idx = 0]) => {
          const i = Math.max(0, Math.min(hival, Math.trunc(idx)));
          const comps: number[] = [];
          for (let k = 0; k < base.n; k += 1) comps.push(((table[i * base.n + k] ?? 0) as number) / 255);
          if (base.name === 'Lab') {
            const [aMin, aMax, bMin, bMax] = labRanges.get(base) ?? DEFAULT_LAB_RANGE;
            comps.splice(
              0,
              3,
              (comps[0] ?? 0) * 100,
              aMin + (comps[1] ?? 0) * (aMax - aMin),
              bMin + (comps[2] ?? 0) * (bMax - bMin),
            );
          }
          return base.toRgb(comps);
        },
      };
    }
    case 'Separation': {
      const colorant = reader.name(o[1]);
      const alt = resolveColorSpace(reader, o[2], resources, depth + 1);
      const tintTransform = parsePdfFunction(reader, o[3]);
      return {
        name: 'Separation',
        n: 1,
        initial: [1],
        toRgb: ([t = 1]) => {
          if (colorant === 'None') return [255, 255, 255];
          const tint = clamp01(Number.isFinite(t) ? t : 1);
          if (tintTransform !== undefined && tintTransform.m === 1) {
            const altComps = tintTransform.evaluate([tint]);
            if (altComps !== undefined && altComps.length >= alt.n) return alt.toRgb(altComps);
          }
          if (alt.n === 4 && colorant !== 'All') return alt.toRgb([0, 0, 0, tint]);
          return GRAY.toRgb([1 - tint]);
        },
      };
    }
    case 'DeviceN': {
      const names = reader.array(o[1]) ?? [];
      const n = Math.max(1, names.length);
      const allNone = names.length > 0 && names.every((nm) => reader.name(nm) === 'None');
      const alt = resolveColorSpace(reader, o[2], resources, depth + 1);
      const tintTransform = parsePdfFunction(reader, o[3]);
      return {
        name: 'DeviceN',
        n,
        initial: new Array<number>(n).fill(1),
        toRgb: (c) => {
          if (allNone) return [255, 255, 255];
          const tints = new Array<number>(n);
          for (let i = 0; i < n; i += 1) {
            const v = c[i];
            tints[i] = clamp01(v !== undefined && Number.isFinite(v) ? v : c.length === 0 ? 1 : 0);
          }
          if (tintTransform !== undefined && tintTransform.m === n) {
            const altComps = tintTransform.evaluate(tints);
            if (altComps !== undefined && altComps.length >= alt.n) return alt.toRgb(altComps);
          }
          if (n === 4) return CMYK.toRgb(tints);
          if (n === 3) return RGB.toRgb(tints);
          const avg = tints.reduce((a, b) => a + b, 0) / tints.length;
          return GRAY.toRgb([1 - avg]);
        },
      };
    }
    case 'Pattern':
      return PATTERN;
    default: {
      const known = family !== undefined ? NAMED[family] : undefined;
      return known ?? GRAY;
    }
  }
}
