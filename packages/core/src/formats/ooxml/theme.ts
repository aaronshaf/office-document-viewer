import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, getAttr, parseXml, type XmlElement } from '../../xml/parser.js';

export interface ThemeFonts {
  readonly latin?: string;
  readonly ea?: string;
  readonly cs?: string;
}

export interface ThemeFmtScheme {
  readonly fillStyles: readonly XmlElement[];
  readonly bgFillStyles: readonly XmlElement[];
  readonly lineStyles: readonly XmlElement[];
  readonly effectStyles: readonly XmlElement[];
}

export interface Theme {
  /** Color name -> uppercase `RRGGBB`. Includes `text1`/`background1`/… aliases. */
  readonly colors: Readonly<Record<string, string>>;
  readonly majorFont: ThemeFonts;
  readonly minorFont: ThemeFonts;
  readonly fmtScheme?: ThemeFmtScheme;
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

/** DrawingML `p:clrMap` logical names → theme slot names. */
const DML_COLOR_ALIASES: Readonly<Record<string, string>> = {
  bg1: 'lt1',
  tx1: 'dk1',
  bg2: 'lt2',
  tx2: 'dk2',
};

export const PRESET_COLORS: Readonly<Record<string, string>> = {
  aliceBlue: 'F0F8FF',
  antiqueWhite: 'FAEBD7',
  aqua: '00FFFF',
  aquamarine: '7FFFD4',
  azure: 'F0FFFF',
  beige: 'F5F5DC',
  bisque: 'FFE4C4',
  black: '000000',
  blanchedAlmond: 'FFEBCD',
  blue: '0000FF',
  blueViolet: '8A2BE2',
  brown: 'A52A2A',
  burlyWood: 'DEB887',
  cadetBlue: '5F9EA0',
  chartreuse: '7FFF00',
  chocolate: 'D2691E',
  coral: 'FF7F50',
  cornflowerBlue: '6495ED',
  cornsilk: 'FFF8DC',
  crimson: 'DC143C',
  cyan: '00FFFF',
  darkBlue: '00008B',
  darkCyan: '008B8B',
  darkGoldenrod: 'B8860B',
  darkGray: 'A9A9A9',
  darkGreen: '006400',
  darkGrey: 'A9A9A9',
  darkKhaki: 'BDB76B',
  darkMagenta: '8B008B',
  darkOliveGreen: '556B2F',
  darkOrange: 'FF8C00',
  darkOrchid: '9932CC',
  darkRed: '8B0000',
  darkSalmon: 'E9967A',
  darkSeaGreen: '8FBC8F',
  darkSlateBlue: '483D8B',
  darkSlateGray: '2F4F4F',
  darkSlateGrey: '2F4F4F',
  darkTurquoise: '00CED1',
  darkViolet: '9400D3',
  deepPink: 'FF1493',
  deepSkyBlue: '00BFFF',
  dimGray: '696969',
  dimGrey: '696969',
  dkBlue: '00008B',
  dkCyan: '008B8B',
  dkGoldenrod: 'B8860B',
  dkGray: 'A9A9A9',
  dkGreen: '006400',
  dkGrey: 'A9A9A9',
  dkKhaki: 'BDB76B',
  dkMagenta: '8B008B',
  dkOliveGreen: '556B2F',
  dkOrange: 'FF8C00',
  dkOrchid: '9932CC',
  dkRed: '8B0000',
  dkSalmon: 'E9967A',
  dkSeaGreen: '8FBC8B',
  dkSlateBlue: '483D8B',
  dkSlateGray: '2F4F4F',
  dkSlateGrey: '2F4F4F',
  dkTurquoise: '00CED1',
  dkViolet: '9400D3',
  dodgerBlue: '1E90FF',
  firebrick: 'B22222',
  floralWhite: 'FFFAF0',
  forestGreen: '228B22',
  fuchsia: 'FF00FF',
  gainsboro: 'DCDCDC',
  ghostWhite: 'F8F8FF',
  gold: 'FFD700',
  goldenrod: 'DAA520',
  gray: '808080',
  green: '008000',
  greenYellow: 'ADFF2F',
  grey: '808080',
  honeydew: 'F0FFF0',
  hotPink: 'FF69B4',
  indianRed: 'CD5C5C',
  indigo: '4B0082',
  ivory: 'FFFFF0',
  khaki: 'F0E68C',
  lavender: 'E6E6FA',
  lavenderBlush: 'FFF0F5',
  lawnGreen: '7CFC00',
  lemonChiffon: 'FFFACD',
  lightBlue: 'ADD8E6',
  lightCoral: 'F08080',
  lightCyan: 'E0FFFF',
  lightGoldenrodYellow: 'FAFAD2',
  lightGray: 'D3D3D3',
  lightGreen: '90EE90',
  lightGrey: 'D3D3D3',
  lightPink: 'FFB6C1',
  lightSalmon: 'FFA07A',
  lightSeaGreen: '20B2AA',
  lightSkyBlue: '87CEFA',
  lightSlateGray: '778899',
  lightSlateGrey: '778899',
  lightSteelBlue: 'B0C4DE',
  lightYellow: 'FFFFE0',
  lime: '00FF00',
  limeGreen: '32CD32',
  linen: 'FAF0E6',
  ltBlue: 'ADD8E6',
  ltCoral: 'F08080',
  ltCyan: 'E0FFFF',
  ltGoldenrodYellow: 'FAFA78',
  ltGray: 'D3D3D3',
  ltGreen: '90EE90',
  ltGrey: 'D3D3D3',
  ltPink: 'FFB6C1',
  ltSalmon: 'FFA07A',
  ltSeaGreen: '20B2AA',
  ltSkyBlue: '87CEFA',
  ltSlateGray: '778899',
  ltSlateGrey: '778899',
  ltSteelBlue: 'B0C4DE',
  ltYellow: 'FFFFE0',
  magenta: 'FF00FF',
  maroon: '800000',
  medAquamarine: '66CDAA',
  medBlue: '0000CD',
  mediumAquamarine: '66CDAA',
  mediumBlue: '0000CD',
  mediumOrchid: 'BA55D3',
  mediumPurple: '9370DB',
  mediumSeaGreen: '3CB371',
  mediumSlateBlue: '7B68EE',
  mediumSpringGreen: '00FA9A',
  mediumTurquoise: '48D1CC',
  mediumVioletRed: 'C71585',
  medOrchid: 'BA55D3',
  medPurple: '9370DB',
  medSeaGreen: '3CB371',
  medSlateBlue: '7B68EE',
  medSpringGreen: '00FA9A',
  medTurquoise: '48D1CC',
  medVioletRed: 'C71585',
  midnightBlue: '191970',
  mintCream: 'F5FFFA',
  mistyRose: 'FFE4E1',
  moccasin: 'FFE4B5',
  navajoWhite: 'FFDEAD',
  navy: '000080',
  oldLace: 'FDF5E6',
  olive: '808000',
  oliveDrab: '6B8E23',
  orange: 'FFA500',
  orangeRed: 'FF4500',
  orchid: 'DA70D6',
  paleGoldenrod: 'EEE8AA',
  paleGreen: '98FB98',
  paleTurquoise: 'AFEEEE',
  paleVioletRed: 'DB7093',
  papayaWhip: 'FFEFD5',
  peachPuff: 'FFDAB9',
  peru: 'CD853F',
  pink: 'FFC0CB',
  plum: 'DDA0DD',
  powderBlue: 'B0E0E6',
  purple: '800080',
  red: 'FF0000',
  rosyBrown: 'BC8F8F',
  royalBlue: '4169E1',
  saddleBrown: '8B4513',
  salmon: 'FA8072',
  sandyBrown: 'F4A460',
  seaGreen: '2E8B57',
  seaShell: 'FFF5EE',
  sienna: 'A0522D',
  silver: 'C0C0C0',
  skyBlue: '87CEEB',
  slateBlue: '6A5ACD',
  slateGray: '708090',
  slateGrey: '708090',
  snow: 'FFFAFA',
  springGreen: '00FF7F',
  steelBlue: '4682B4',
  tan: 'D2B48C',
  teal: '008080',
  thistle: 'D8BFD8',
  tomato: 'FF6347',
  turquoise: '40E0D0',
  violet: 'EE82EE',
  wheat: 'F5DEB3',
  white: 'FFFFFF',
  whiteSmoke: 'F5F5F5',
  yellow: 'FFFF00',
  yellowGreen: '9ACD32',
};

/** Cached RGB for deterministic `a:sysClr` rendering when `lastClr` is absent. */
export const SYS_COLOR_FALLBACKS: Readonly<Record<string, string>> = {
  windowText: '000000',
  window: 'FFFFFF',
  btnFace: 'F0F0F0',
  btnText: '000000',
  btnShadow: 'A0A0A0',
  highlight: '0078D7',
  highlightText: 'FFFFFF',
  grayText: '6D6D6D',
  inactiveCaptionText: '6D6D6D',
  inactiveBorder: 'D4D4D4',
  activeBorder: 'B4B4B4',
  appWorkspace: 'ABABAB',
  scrollBar: 'C8C8C8',
  menu: 'F0F0F0',
  menuText: '000000',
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

function parseFmtScheme(root: XmlElement): ThemeFmtScheme | undefined {
  const fmtSchemeEl = findDescendant(root, NS.a, 'fmtScheme');
  if (fmtSchemeEl === undefined) return undefined;
  const lst = (name: string): readonly XmlElement[] => {
    const container = childElements(fmtSchemeEl, NS.a, name)[0];
    return container === undefined ? [] : childElements(container, NS.a);
  };
  return {
    fillStyles: lst('fillStyleLst'),
    bgFillStyles: lst('bgFillStyleLst'),
    lineStyles: lst('lnStyleLst'),
    effectStyles: lst('effectStyleLst'),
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
  const fmtScheme = parseFmtScheme(root);
  return {
    colors,
    majorFont: themeFonts(major),
    minorFont: themeFonts(minor),
    ...(fmtScheme !== undefined ? { fmtScheme } : {}),
  };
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

export function applyTint(hex: string, tintHex: string | number): string {
  const t = factor(tintHex);
  const base = normalizeHex(hex);
  if (t === undefined || base === undefined) return hex;
  const [r, g, b] = hexToRgb(base);
  const [h, s, l] = rgbToHsl(r, g, b);
  const [nr, ng, nb] = hslToRgb(h, s, l * t + (1 - t));
  return rgbToHex(nr, ng, nb);
}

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

function clamp255(v: number): number {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function fp(val: string | undefined): number | undefined {
  if (val === undefined) return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n / 100_000 : undefined;
}

function linearToSrgb(c: number): number {
  if (c <= 0) return 0;
  if (c <= 0.0031308) return clamp255(c * 12.92 * 255);
  return clamp255((1.055 * c ** (1 / 2.4) - 0.055) * 255);
}

function hslClrBase(el: XmlElement): string | undefined {
  const hue = Number(getAttr(el, null, 'hue'));
  const sat = Number(getAttr(el, null, 'sat'));
  const lum = Number(getAttr(el, null, 'lum'));
  if (!Number.isFinite(hue) || !Number.isFinite(sat) || !Number.isFinite(lum)) return undefined;
  const h = ((hue / 60000) % 360) / 360;
  const s = clamp01(sat / 100_000);
  const l = clamp01(lum / 100_000);
  const [r, g, b] = hslToRgb(h, s, l);
  return rgbToHex(r, g, b);
}

function scrgbClrBase(el: XmlElement): string | undefined {
  const r = fp(getAttr(el, null, 'r'));
  const g = fp(getAttr(el, null, 'g'));
  const b = fp(getAttr(el, null, 'b'));
  if (r === undefined || g === undefined || b === undefined) return undefined;
  return rgbToHex(linearToSrgb(r), linearToSrgb(g), linearToSrgb(b));
}

function resolveSchemeSlot(
  name: string | undefined,
  theme: Theme | undefined,
  colorMap?: Readonly<Record<string, string>>,
): string | undefined {
  if (name === undefined || theme === undefined) return undefined;
  const mapped = colorMap?.[name] ?? DML_COLOR_ALIASES[name] ?? name;
  return theme.colors[mapped] ?? theme.colors[DML_COLOR_ALIASES[mapped] ?? ''] ?? theme.colors[THEME_COLOR_ALIASES[mapped] ?? ''];
}

interface DmlRgbState {
  r: number;
  g: number;
  b: number;
  h: number;
  s: number;
  l: number;
  alpha: number;
}

function stateFromHex(hex: string): DmlRgbState {
  const [r, g, b] = hexToRgb(hex);
  const [h, s, l] = rgbToHsl(r, g, b);
  return { r, g, b, h, s, l, alpha: 1 };
}

function applyModifiers(state: DmlRgbState, el: XmlElement): DmlRgbState {
  let { h, s, l, alpha } = state;
  for (const mod of childElements(el, NS.a)) {
    const raw = Number(getAttr(mod, null, 'val'));
    const f = Number.isFinite(raw) ? raw / 100_000 : undefined;
    switch (mod.localName) {
      case 'tint':
        if (f !== undefined) l = clamp01(l * clamp01(f) + (1 - clamp01(f)));
        break;
      case 'shade':
        if (f !== undefined) l = clamp01(l * clamp01(f));
        break;
      case 'lumMod':
        if (f !== undefined) l = clamp01(l * Math.max(0, f));
        break;
      case 'lumOff':
        if (f !== undefined) l = clamp01(l + f);
        break;
      case 'satMod':
        if (f !== undefined) s = clamp01(s * Math.max(0, f));
        break;
      case 'satOff':
        if (f !== undefined) s = clamp01(s + f);
        break;
      case 'hueMod':
        if (f !== undefined) h = (h * Math.max(0, f)) % 1;
        break;
      case 'hueOff':
        if (f !== undefined) h = (h + f / 360) % 1;
        break;
      case 'alpha':
        if (f !== undefined) alpha = clamp01(f);
        break;
      case 'alphaMod':
        if (f !== undefined) alpha = clamp01(alpha * Math.max(0, f));
        break;
      case 'alphaOff':
        if (f !== undefined) alpha = clamp01(alpha + f);
        break;
      case 'comp':
        h = (h + 0.5) % 1;
        break;
      case 'inv': {
        const [r, g, b] = hslToRgb(h, s, l);
        const inv = stateFromHex(rgbToHex(255 - r, 255 - g, 255 - b));
        h = inv.h;
        s = inv.s;
        l = inv.l;
        break;
      }
      case 'gray':
        s = 0;
        break;
      default:
        break;
    }
  }
  const [r, g, b] = hslToRgb(h, s, l);
  return { r, g, b, h, s, l, alpha };
}

function baseColorOf(
  el: XmlElement,
  theme: Theme | undefined,
  phClrHex?: string,
  colorMap?: Readonly<Record<string, string>>,
): string | undefined {
  const local = el.localName;
  if (local === 'srgbClr') return normalizeHex(getAttr(el, null, 'val'));
  if (local === 'sysClr') {
    const last = normalizeHex(getAttr(el, null, 'lastClr'));
    if (last !== undefined) return last;
    const val = getAttr(el, null, 'val');
    return val === undefined ? undefined : (SYS_COLOR_FALLBACKS[val] ?? normalizeHex(val));
  }
  if (local === 'prstClr') {
    const val = getAttr(el, null, 'val');
    return val === undefined ? undefined : PRESET_COLORS[val];
  }
  if (local === 'hslClr') return hslClrBase(el);
  if (local === 'scrgbClr') return scrgbClrBase(el);
  if (local === 'schemeClr') {
    const val = getAttr(el, null, 'val');
    if (val === 'phClr') return phClrHex !== undefined ? normalizeHex(phClrHex) : undefined;
    return resolveSchemeSlot(val, theme, colorMap);
  }
  return undefined;
}

/** First DrawingML color element under `holder`. */
export function firstDmlColorEl(holder: XmlElement): XmlElement | undefined {
  for (const child of childElements(holder, NS.a)) {
    if (
      child.localName === 'srgbClr' ||
      child.localName === 'schemeClr' ||
      child.localName === 'sysClr' ||
      child.localName === 'prstClr' ||
      child.localName === 'hslClr' ||
      child.localName === 'scrgbClr'
    ) {
      return child;
    }
  }
  return undefined;
}

export function resolveDmlColor(
  colorEl: XmlElement,
  theme?: Theme,
  phClrHex?: string,
  colorMap?: Readonly<Record<string, string>>,
): { hex: string; alpha?: number } | undefined {
  const base = baseColorOf(colorEl, theme, phClrHex, colorMap);
  if (base === undefined) return undefined;
  const state = applyModifiers(stateFromHex(base), colorEl);
  const hex = rgbToHex(state.r, state.g, state.b);
  return state.alpha < 0.9995 ? { hex, alpha: Number(state.alpha.toFixed(4)) } : { hex };
}

export function dmlResolvedToCss(resolved: { hex: string; alpha?: number }): string {
  const out = resolved.hex.toLowerCase();
  if (resolved.alpha === undefined || resolved.alpha >= 0.9995) return `#${out}`;
  const [r, g, b] = hexToRgb(resolved.hex);
  return `rgba(${r}, ${g}, ${b}, ${Number(resolved.alpha.toFixed(3))})`;
}

export function applyDrawingColorTransforms(hex: string, el: XmlElement): string {
  const base = normalizeHex(hex);
  if (base === undefined) return hex;
  const state = applyModifiers(stateFromHex(base), el);
  const resolved = {
    hex: rgbToHex(state.r, state.g, state.b),
    ...(state.alpha < 0.9995 ? { alpha: state.alpha } : {}),
  };
  return dmlResolvedToCss(resolved);
}

export interface DmlFillResult {
  readonly fill?: string;
  readonly fillGradient?: string;
  readonly fillOpacity?: number;
  readonly explicitNone?: boolean;
}

function gradFillToCss(grad: XmlElement, theme: Theme | undefined, phClrHex?: string, colorMap?: Readonly<Record<string, string>>): string | undefined {
  const lst = childElements(grad, NS.a, 'gsLst')[0];
  if (lst === undefined) return undefined;
  const stops: { pos: number; color: string }[] = [];
  for (const gs of childElements(lst, NS.a, 'gs')) {
    const colorEl = firstDmlColorEl(gs);
    const resolved = colorEl === undefined ? undefined : resolveDmlColor(colorEl, theme, phClrHex, colorMap);
    const pos = Number(getAttr(gs, null, 'pos'));
    if (resolved === undefined || !Number.isFinite(pos)) continue;
    const clamped = Math.max(0, Math.min(100_000, pos));
    stops.push({ pos: clamped / 1000, color: dmlResolvedToCss(resolved) });
  }
  if (stops.length < 2) return undefined;
  stops.sort((a, b) => a.pos - b.pos);
  const list = stops.map((st) => `${st.color} ${Number(st.pos.toFixed(2))}%`).join(', ');
  const lin = childElements(grad, NS.a, 'lin')[0];
  if (lin !== undefined) {
    const ang = Number(getAttr(lin, null, 'ang'));
    const deg = (((Number.isFinite(ang) ? ang / 60_000 : 0) + 90) % 360 + 360) % 360;
    return `linear-gradient(${Number(deg.toFixed(2))}deg, ${list})`;
  }
  const path = childElements(grad, NS.a, 'path')[0];
  if (path !== undefined) {
    const rect = childElements(path, NS.a, 'fillToRect')[0];
    const l = Number(getAttr(rect, null, 'l'));
    const t = Number(getAttr(rect, null, 't'));
    const r = Number(getAttr(rect, null, 'r'));
    const b = Number(getAttr(rect, null, 'b'));
    const cx = 50;
    const cy = 50;
    let atX = `${cx}%`;
    let atY = `${cy}%`;
    if (Number.isFinite(l) && Number.isFinite(t) && Number.isFinite(r) && Number.isFinite(b)) {
      atX = `${((l + (100_000 - r)) / 2000).toFixed(2)}%`;
      atY = `${((t + (100_000 - b)) / 2000).toFixed(2)}%`;
    }
    return `radial-gradient(circle at ${atX} ${atY}, ${list})`;
  }
  return `linear-gradient(90deg, ${list})`;
}

export function resolveDmlFill(
  container: XmlElement,
  theme?: Theme,
  phClrHex?: string,
  colorMap?: Readonly<Record<string, string>>,
): DmlFillResult | undefined {
  const local = container.localName;
  const wrap =
    local === 'solidFill' || local === 'gradFill' || local === 'noFill' || local === 'pattFill'
      ? container
      : undefined;
  const noFill = wrap?.localName === 'noFill' ? wrap : childElements(container, NS.a, 'noFill')[0];
  if (noFill !== undefined) return { explicitNone: true, fill: 'none' };
  const solid = wrap?.localName === 'solidFill' ? wrap : childElements(container, NS.a, 'solidFill')[0];
  if (solid !== undefined) {
    const colorEl = firstDmlColorEl(solid);
    const resolved = colorEl === undefined ? undefined : resolveDmlColor(colorEl, theme, phClrHex, colorMap);
    if (resolved === undefined) return undefined;
    return {
      fill: dmlResolvedToCss(resolved),
      ...(resolved.alpha !== undefined ? { fillOpacity: resolved.alpha } : {}),
    };
  }
  const grad = wrap?.localName === 'gradFill' ? wrap : childElements(container, NS.a, 'gradFill')[0];
  if (grad !== undefined) {
    const css = gradFillToCss(grad, theme, phClrHex, colorMap);
    return css === undefined ? undefined : { fillGradient: css };
  }
  const patt = wrap?.localName === 'pattFill' ? wrap : childElements(container, NS.a, 'pattFill')[0];
  if (patt !== undefined) {
    const fg = childElements(patt, NS.a, 'fgClr')[0];
    const bg = childElements(patt, NS.a, 'bgClr')[0];
    const fgEl = fg === undefined ? undefined : firstDmlColorEl(fg);
    const bgEl = bg === undefined ? undefined : firstDmlColorEl(bg);
    const fgC = fgEl === undefined ? undefined : resolveDmlColor(fgEl, theme, phClrHex, colorMap);
    const bgC = bgEl === undefined ? undefined : resolveDmlColor(bgEl, theme, phClrHex, colorMap);
    if (fgC !== undefined) {
      return {
        fill: dmlResolvedToCss(fgC),
        ...(bgC !== undefined ? { fillGradient: `repeating-linear-gradient(45deg, ${dmlResolvedToCss(bgC)} 0 4px, ${dmlResolvedToCss(fgC)} 4px 8px)` } : {}),
        ...(fgC.alpha !== undefined ? { fillOpacity: fgC.alpha } : {}),
      };
    }
  }
  return undefined;
}

export function resolveFmtSchemeFill(theme: Theme, idx: number, phClrHex?: string): DmlFillResult | undefined {
  if (idx === 0) return { explicitNone: true, fill: 'none' };
  const scheme = theme.fmtScheme;
  if (scheme === undefined) return undefined;
  if (idx >= 1001) {
    const el = scheme.bgFillStyles[idx - 1001];
    return el === undefined ? undefined : resolveDmlFill(el, theme, phClrHex);
  }
  if (idx >= 1 && idx <= 999) {
    const el = scheme.fillStyles[idx - 1];
    return el === undefined ? undefined : resolveDmlFill(el, theme, phClrHex);
  }
  return undefined;
}
