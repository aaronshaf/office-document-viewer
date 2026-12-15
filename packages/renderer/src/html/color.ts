/**
 * Perceptual OKLCH color-space helpers for dark-mode highlight and ink derivation.
 *
 * Uses Bjorn Ottosson's OKLab/OKLCH transform so every highlight hue (yellow, cyan,
 * green, pink, red, blue, gray) lands at uniform perceived lightness on dark paper
 * while preserving the authored hue and guaranteeing WCAG 2.1 contrast targets.
 */

import type { OdvTheme } from '../css.js';

export type RgbTuple = readonly [number, number, number];

export interface OklchColor {
  readonly l: number;
  readonly c: number;
  readonly h: number;
}

/** ECMA-376 §17.18.40 ST_HighlightColor + common CSS named highlight colors. */
const NAMED_COLORS: Readonly<Record<string, RgbTuple>> = {
  yellow: [255, 255, 0],
  green: [0, 255, 0],
  cyan: [0, 255, 255],
  magenta: [255, 0, 255],
  blue: [0, 0, 255],
  red: [255, 0, 0],
  darkblue: [0, 0, 128],
  darkcyan: [0, 128, 128],
  darkgreen: [0, 128, 0],
  darkmagenta: [128, 0, 128],
  darkred: [128, 0, 0],
  darkyellow: [128, 128, 0],
  darkgray: [128, 128, 128],
  darkgrey: [128, 128, 128],
  lightgray: [211, 211, 211],
  lightgrey: [211, 211, 211],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  pink: [255, 192, 203],
  orange: [255, 165, 0],
  lime: [0, 255, 0],
  aqua: [0, 255, 255],
  fuchsia: [255, 0, 255],
  purple: [128, 0, 128],
  teal: [0, 128, 128],
  navy: [0, 0, 128],
  olive: [128, 128, 0],
  maroon: [128, 0, 0],
  silver: [192, 192, 192],
  white: [255, 255, 255],
  black: [0, 0, 0],
};

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

export function parseCssColorToRgb(cssColor: string): RgbTuple | undefined {
  if (typeof cssColor !== 'string') {
    return undefined;
  }
  const trimmed = cssColor.trim().toLowerCase();
  if (trimmed === '' || trimmed === 'none' || trimmed === 'transparent') {
    return undefined;
  }
  const named = NAMED_COLORS[trimmed];
  if (named !== undefined) {
    return named;
  }
  const short = /^#([0-9a-f]{3})$/.exec(trimmed);
  if (short !== null) {
    const s = short[1]!;
    return [
      Number.parseInt(`${s[0]}${s[0]}`, 16),
      Number.parseInt(`${s[1]}${s[1]}`, 16),
      Number.parseInt(`${s[2]}${s[2]}`, 16),
    ];
  }
  const long = /^#([0-9a-f]{6})$/.exec(trimmed);
  if (long !== null) {
    const s = long[1]!;
    return [
      Number.parseInt(s.slice(0, 2), 16),
      Number.parseInt(s.slice(2, 4), 16),
      Number.parseInt(s.slice(4, 6), 16),
    ];
  }
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/.exec(trimmed);
  if (rgbMatch !== null) {
    return [
      clampByte(Number(rgbMatch[1])),
      clampByte(Number(rgbMatch[2])),
      clampByte(Number(rgbMatch[3])),
    ];
  }
  return undefined;
}

export function rgbToHex([r, g, b]: RgbTuple): string {
  const hex = (n: number) => clampByte(n).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function srgbChannelToLinear(c255: number): number {
  const s = c255 / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function linearToSrgbChannel(lin: number): number {
  const clamped = Math.max(0, Math.min(1, lin));
  const s = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
  return clampByte(s * 255);
}

export function relativeLuminance([r, g, b]: RgbTuple): number {
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  );
}

export function wcagContrastRatio(a: RgbTuple, b: RgbTuple): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

export function rgbToOklch([r, g, b]: RgbTuple): OklchColor {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);

  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;

  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);

  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const bVal = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;

  const C = Math.hypot(a, bVal);
  let H = (Math.atan2(bVal, a) * 180) / Math.PI;
  if (H < 0) H += 360;
  return { l: L, c: C, h: H };
}

function oklchToLinearRgb({ l, c, h }: OklchColor): readonly [number, number, number] {
  const rad = (h * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const b = c * Math.sin(rad);

  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;

  const l3 = l_ * l_ * l_;
  const m3 = m_ * m_ * m_;
  const s3 = s_ * s_ * s_;

  return [
    +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3,
    -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3,
    -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3,
  ];
}

function inSrgbGamut([r, g, b]: readonly [number, number, number]): boolean {
  return r >= -1e-4 && r <= 1.0001 && g >= -1e-4 && g <= 1.0001 && b >= -1e-4 && b <= 1.0001;
}

/** Gamut-mapped OKLCH → sRGB conversion: preserves lightness and hue while reducing chroma into gamut. */
export function oklchToRgb(color: OklchColor): RgbTuple {
  const clampedL = Math.max(0, Math.min(1, color.l));
  const raw = oklchToLinearRgb({ l: clampedL, c: Math.max(0, color.c), h: color.h });
  if (inSrgbGamut(raw)) {
    return [linearToSrgbChannel(raw[0]), linearToSrgbChannel(raw[1]), linearToSrgbChannel(raw[2])];
  }
  let lo = 0;
  let hi = Math.max(0, color.c);
  for (let i = 0; i < 14; i += 1) {
    const mid = (lo + hi) / 2;
    if (inSrgbGamut(oklchToLinearRgb({ l: clampedL, c: mid, h: color.h }))) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const mapped = oklchToLinearRgb({ l: clampedL, c: lo, h: color.h });
  return [linearToSrgbChannel(mapped[0]), linearToSrgbChannel(mapped[1]), linearToSrgbChannel(mapped[2])];
}

const DARK_PAPER_RGB: RgbTuple = [30, 34, 44]; // #1e222c
const DARK_INK_RGB: RgbTuple = [236, 234, 228]; // #eceae4
const HC_DARK_PAPER_RGB: RgbTuple = [0, 0, 0]; // #000000
const HC_DARK_INK_RGB: RgbTuple = [255, 255, 255]; // #ffffff

export interface DerivedDarkHighlight {
  readonly backgroundColor: string;
  readonly rgb: RgbTuple;
}

/**
 * Derives a perceptually uniform, WCAG-compliant dark-mode highlight surface from any
 * authored highlight/shading color while preserving its OKLCH hue.
 */
export function deriveDarkHighlightColor(
  rawBg: string,
  theme: OdvTheme | undefined,
): DerivedDarkHighlight | undefined {
  const rgb = parseCssColorToRgb(rawBg);
  if (rgb === undefined) {
    return undefined;
  }
  const highContrast = theme === 'high-contrast-dark' || theme === 'high-contrast';
  const targetInk = highContrast ? HC_DARK_INK_RGB : DARK_INK_RGB;
  const minContrast = highContrast ? 7.5 : 5.5;
  const maxChroma = highContrast ? 0.13 : 0.105;
  const minL = highContrast ? 0.28 : 0.34;
  const maxL = highContrast ? 0.37 : 0.44;

  const src = rgbToOklch(rgb);
  const isNeutral = src.c < 0.02;

  // Compress the source lightness smoothly into [minL, maxL] so bright highlights (yellow/cyan/pink)
  // become rich dark-mode surfaces and near-black highlights lift visibly off dark paper.
  let targetL = minL + (maxL - minL) * Math.max(0, Math.min(1, src.l));
  const targetC = isNeutral ? 0.012 : Math.min(src.c * 0.62, maxChroma);
  const targetH = isNeutral ? 255 : src.h;

  // Verify contrast against light dark-mode ink; step L downward in OKLCH if needed.
  let candidate = oklchToRgb({ l: targetL, c: targetC, h: targetH });
  if (wcagContrastRatio(candidate, targetInk) < minContrast) {
    let lo = 0.12;
    let hi = targetL;
    for (let i = 0; i < 14; i += 1) {
      const mid = (lo + hi) / 2;
      const testRgb = oklchToRgb({ l: mid, c: targetC, h: targetH });
      if (wcagContrastRatio(testRgb, targetInk) >= minContrast) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    targetL = lo;
    candidate = oklchToRgb({ l: targetL, c: targetC, h: targetH });
  }

  // Ensure clearly visible separation from dark paper.
  const paper = highContrast ? HC_DARK_PAPER_RGB : DARK_PAPER_RGB;
  if (wcagContrastRatio(candidate, paper) < 1.35) {
    candidate = oklchToRgb({ l: Math.min(maxL, targetL + 0.08), c: targetC, h: targetH });
  }

  return { backgroundColor: rgbToHex(candidate), rgb: candidate };
}

/**
 * Ensures an explicit foreground text color meets WCAG AA/AAA contrast on a dark-mode
 * highlight surface, preserving its OKLCH hue while lifting lightness as needed.
 */
export function ensureDarkHighlightForeground(
  rawFg: string,
  bgRgb: RgbTuple,
  theme: OdvTheme | undefined,
): string | undefined {
  const rgb = parseCssColorToRgb(rawFg);
  if (rgb === undefined) {
    return undefined;
  }
  const highContrast = theme === 'high-contrast-dark' || theme === 'high-contrast';
  const minContrast = highContrast ? 7.0 : 4.8;
  if (wcagContrastRatio(rgb, bgRgb) >= minContrast) {
    return rawFg;
  }
  const src = rgbToOklch(rgb);
  // Near-black or very low-chroma dark ink intended for white paper: let it inherit theme light ink.
  if (src.l < 0.25 && src.c < 0.04) {
    return undefined;
  }
  let lo = Math.max(src.l, 0.55);
  let hi = 0.98;
  const c = Math.min(src.c, 0.14);
  for (let i = 0; i < 14; i += 1) {
    const mid = (lo + hi) / 2;
    const testRgb = oklchToRgb({ l: mid, c, h: src.h });
    if (wcagContrastRatio(testRgb, bgRgb) >= minContrast) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return rgbToHex(oklchToRgb({ l: hi, c, h: src.h }));
}
