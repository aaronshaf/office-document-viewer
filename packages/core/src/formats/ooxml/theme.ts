import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, getAttr, parseXml, type XmlElement } from '../../xml/parser.js';

export interface ThemeFonts {
  readonly latin?: string;
  readonly ea?: string;
  readonly cs?: string;
}

export interface Theme {
  /** Color name -> uppercase `RRGGBB`. Includes `text1`/`background1`/… aliases. */
  readonly colors: Readonly<Record<string, string>>;
  readonly majorFont: ThemeFonts;
  readonly minorFont: ThemeFonts;
}

const SCHEME_SLOTS = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'] as const;

/** Names Word uses in `w:themeColor` mapped to scheme slots. */
const THEME_COLOR_ALIASES: Readonly<Record<string, string>> = {
  text1: 'dk1',
  dark1: 'dk1',
  background1: 'lt1',
  light1: 'lt1',
  text2: 'dk2',
  dark2: 'dk2',
  background2: 'lt2',
  light2: 'lt2',
  hyperlink: 'hlink',
  followedHyperlink: 'folHlink',
};

export function normalizeHex(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().replace(/^#/, '');
  return /^[0-9a-fA-F]{6}$/.test(v) ? v.toUpperCase() : undefined;
}

function schemeColor(slot: XmlElement): string | undefined {
  for (const child of childElements(slot, NS.a)) {
    if (child.localName === 'srgbClr') return normalizeHex(getAttr(child, null, 'val'));
    if (child.localName === 'sysClr') return normalizeHex(getAttr(child, null, 'lastClr'));
  }
  return undefined;
}

function themeFonts(el: XmlElement | undefined): ThemeFonts {
  if (el === undefined) return {};
  const pick = (name: string): string | undefined => {
    const f = childElements(el, NS.a, name)[0];
    const face = getAttr(f, null, 'typeface');
    return face !== undefined && face !== '' ? face : undefined;
  };
  const latin = pick('latin');
  const ea = pick('ea');
  const cs = pick('cs');
  return {
    ...(latin !== undefined ? { latin } : {}),
    ...(ea !== undefined ? { ea } : {}),
    ...(cs !== undefined ? { cs } : {}),
  };
}

export function parseTheme(xml: string, part = 'word/theme/theme1.xml'): Theme {
  const root = parseXml(xml, part);
  const colors: Record<string, string> = {};
  const clrScheme = findDescendant(root, NS.a, 'clrScheme');
  if (clrScheme) {
    for (const slot of childElements(clrScheme, NS.a)) {
      if ((SCHEME_SLOTS as readonly string[]).includes(slot.localName)) {
        const hex = schemeColor(slot);
        if (hex !== undefined) colors[slot.localName] = hex;
      }
    }
  }
  for (const [alias, slot] of Object.entries(THEME_COLOR_ALIASES)) {
    const hex = colors[slot];
    if (hex !== undefined) colors[alias] = hex;
  }
  const fontScheme = findDescendant(root, NS.a, 'fontScheme');
  const major = fontScheme ? childElements(fontScheme, NS.a, 'majorFont')[0] : undefined;
  const minor = fontScheme ? childElements(fontScheme, NS.a, 'minorFont')[0] : undefined;
  return { colors, majorFont: themeFonts(major), minorFont: themeFonts(minor) };
}

// ---------------------------------------------------------------------------
// Color math (HSL, as used by Word for themeTint / themeShade)
// ---------------------------------------------------------------------------

function hexToRgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r: number, g: number, b: number): string {
  const c = (v: number): string => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `${c(r)}${c(g)}${c(b)}`.toUpperCase();
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [h / 6, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) return [l * 255, l * 255, l * 255];
  const hue2rgb = (p: number, q: number, tIn: number): number => {
    let t = tIn;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return [hue2rgb(p, q, h + 1 / 3) * 255, hue2rgb(p, q, h) * 255, hue2rgb(p, q, h - 1 / 3) * 255];
}

function factor(v: string | number): number | undefined {
  const n = typeof v === 'number' ? v : Number.parseInt(v, 16);
  return Number.isFinite(n) ? Math.max(0, Math.min(255, n)) / 255 : undefined;
}

/**
 * OOXML `w:themeTint`: lightens toward white. Equivalent to lumMod = t, lumOff = 1 - t in HSL.
 * `tintHex` is the two-digit hex attribute value (e.g. `"99"` = lighter 40%).
 */
export function applyTint(hex: string, tintHex: string | number): string {
  const t = factor(tintHex);
  const base = normalizeHex(hex);
  if (t === undefined || base === undefined) return hex;
  const [r, g, b] = hexToRgb(base);
  const [h, s, l] = rgbToHsl(r, g, b);
  const [nr, ng, nb] = hslToRgb(h, s, l * t + (1 - t));
  return rgbToHex(nr, ng, nb);
}

/** OOXML `w:themeShade`: darkens toward black (HSL lumMod = shade). */
export function applyShade(hex: string, shadeHex: string | number): string {
  const sh = factor(shadeHex);
  const base = normalizeHex(hex);
  if (sh === undefined || base === undefined) return hex;
  const [r, g, b] = hexToRgb(base);
  const [h, s, l] = rgbToHsl(r, g, b);
  const [nr, ng, nb] = hslToRgb(h, s, l * sh);
  return rgbToHex(nr, ng, nb);
}

export interface ColorSpec {
  readonly val?: string | undefined;
  readonly themeColor?: string | undefined;
  readonly themeTint?: string | undefined;
  readonly themeShade?: string | undefined;
}

/**
 * Resolves a WordprocessingML color to uppercase `RRGGBB`, the literal `'auto'`, or `undefined`.
 * Theme colors take precedence over `val` when they resolve.
 */
export function resolveColor(theme: Theme | undefined, spec: ColorSpec): string | undefined {
  if (spec.themeColor !== undefined && theme !== undefined) {
    const slot = theme.colors[spec.themeColor] ?? theme.colors[THEME_COLOR_ALIASES[spec.themeColor] ?? ''];
    if (slot !== undefined) {
      let hex = slot;
      if (spec.themeTint !== undefined) hex = applyTint(hex, spec.themeTint);
      if (spec.themeShade !== undefined) hex = applyShade(hex, spec.themeShade);
      return hex;
    }
  }
  if (spec.val === undefined) return undefined;
  if (spec.val.toLowerCase() === 'auto') return 'auto';
  return normalizeHex(spec.val);
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

/**
 * Applies DrawingML color transform children (`a:tint`, `a:shade`, `a:lumMod`, `a:lumOff`, `a:satMod`, `a:alpha`)
 * of `el` to `hex`, in document order. Returns lowercase `#rrggbb`, or `rgba(r, g, b, a)` when alpha < 100%.
 * An invalid `hex` is returned unchanged.
 */
export function applyDrawingColorTransforms(hex: string, el: XmlElement): string {
  const base = normalizeHex(hex);
  if (base === undefined) return hex;
  const hsl = rgbToHsl(...hexToRgb(base));
  const h = hsl[0];
  let s = hsl[1];
  let l = hsl[2];
  let alpha = 1;
  for (const mod of childElements(el, NS.a)) {
    const raw = Number(getAttr(mod, null, 'val'));
    if (!Number.isFinite(raw)) continue;
    const f = raw / 100_000;
    switch (mod.localName) {
      case 'tint':
        l = clamp01(l * clamp01(f) + (1 - clamp01(f)));
        break;
      case 'shade':
        l = clamp01(l * clamp01(f));
        break;
      case 'lumMod':
        l = clamp01(l * Math.max(0, f));
        break;
      case 'lumOff':
        l = clamp01(l + f);
        break;
      case 'satMod':
        s = clamp01(s * Math.max(0, f));
        break;
      case 'alpha':
        alpha = clamp01(f);
        break;
      default:
        break;
    }
  }
  const [r, g, b] = hslToRgb(h, s, l);
  const out = rgbToHex(r, g, b).toLowerCase();
  if (alpha >= 0.9995) return `#${out}`;
  const [rr, gg, bb] = hexToRgb(out);
  return `rgba(${rr}, ${gg}, ${bb}, ${Number(alpha.toFixed(3))})`;
}
