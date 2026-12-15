/**
 * PDF colour spaces (ISO 32000 §8.6) reduced to sRGB `#rrggbb`: Device*, Cal*, Lab, ICCBased (by component count),
 * Indexed, Separation and DeviceN (tint approximations), Pattern (no colour).
 */
import { isName, isStream, isString, type PdfObj } from './lexer.js';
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
function labToRgb(L: number, a: number, b: number): Rgb {
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const inv = (t: number): number => (t > 6 / 29 ? t ** 3 : (108 / 841) * (t - 4 / 29));
  const X = D50[0] * inv(fx);
  const Y = D50[1] * inv(fy);
  const Z = D50[2] * inv(fz);
  // D50 XYZ → linear sRGB (Bradford-adapted matrix).
  const r = 3.1338561 * X - 1.6168667 * Y - 0.4906146 * Z;
  const g = -0.9787684 * X + 1.9161415 * Y + 0.033454 * Z;
  const bl = 0.0719453 * X - 0.2289914 * Y + 1.4052427 * Z;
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
    case 'Lab':
      return { name: 'Lab', n: 3, initial: [0, 0, 0], toRgb: ([L = 0, a = 0, b = 0]) => labToRgb(L, a, b) };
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
          if (base.name === 'Lab') comps.splice(0, 3, (comps[0] ?? 0) * 100, ((comps[1] ?? 0) - 0.5) * 255, ((comps[2] ?? 0) - 0.5) * 255);
          return base.toRgb(comps);
        },
      };
    }
    case 'Separation': {
      const alt = resolveColorSpace(reader, o[2], resources, depth + 1);
      const colorant = reader.name(o[1]);
      return {
        name: 'Separation',
        n: 1,
        initial: [1],
        toRgb: ([t = 1]) => {
          if (colorant === 'None') return [255, 255, 255];
          if (alt.n === 4 && colorant !== 'All') return alt.toRgb([0, 0, 0, t]);
          return GRAY.toRgb([1 - t]);
        },
      };
    }
    case 'DeviceN': {
      const names = reader.array(o[1]) ?? [];
      const n = Math.max(1, names.length);
      return {
        name: 'DeviceN',
        n,
        initial: new Array<number>(n).fill(1),
        toRgb: (c) => {
          if (n === 4) return CMYK.toRgb(c);
          if (n === 3) return RGB.toRgb(c);
          const avg = c.length === 0 ? 0 : c.reduce((a, b) => a + b, 0) / c.length;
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
