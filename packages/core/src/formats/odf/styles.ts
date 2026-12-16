import { DEFAULT_PAGE_SETUP } from '../../defaults.js';
import type {
  BorderEdge,
  BoxBorders,
  FontDescriptor,
  FontGenericFamily,
  PageSetup,
  ParagraphPaginationHints,
  ParagraphStyle,
  RunStyle,
  TabStop,
} from '../../ir/types.js';
import { sanitizeCssColor } from '../../security/sanitize.js';
import { childElements, getAttr, type XmlElement } from '../../xml/parser.js';
import { ODF_NS } from './ns.js';
import { parseOdfAngleDeg, parseOdfBorder, parseOdfLengthPt, parseOdfPercent } from './units.js';

const LOEXT_NS = 'urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0';

type Mut<T> = { -readonly [K in keyof T]?: T[K] };

// ---------------------------------------------------------------------------
// Attribute helpers
// ---------------------------------------------------------------------------

const fo = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.fo, name);
const st = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.style, name);
const tx = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.text, name);
const sv = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.svg, name);
const dr = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.draw, name);
const lx = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, LOEXT_NS, name);

function child(el: XmlElement, name: string): XmlElement | undefined {
  for (const c of el.children) {
    if (c.type === 'element' && c.ns === ODF_NS.style && c.localName === name) return c;
  }
  return undefined;
}

/**
 * Decodes an OpenDocument style name.
 *
 * ODF 1.3/1.4 Part 3 §19.476 `style:name` and `style:display-name` identify one style.
 * Producers that still follow the OpenOffice.org NCName encoding write characters outside
 * that production as `_` + hexadecimal code point + `_` in `style:name` (U+0020 → `_20_`,
 * U+005F → `_5f_`) and put the readable spelling in `style:display-name`. `text:style-name`
 * may cite either form. Decoding is idempotent for names that contain no such escape.
 */
export function decodeOdfStyleName(name: string): string {
  let out = '';
  for (let i = 0; i < name.length; i++) {
    if (name.charCodeAt(i) === 0x5f) {
      const end = name.indexOf('_', i + 1);
      const hex = end > i + 1 ? name.slice(i + 1, end) : '';
      if (hex !== '' && /^[0-9a-fA-F]+$/.test(hex)) {
        const cp = Number.parseInt(hex, 16);
        if (cp >= 0 && cp <= 0x10ffff) {
          out += String.fromCodePoint(cp);
          i = end;
          continue;
        }
      }
    }
    out += name.charAt(i);
  }
  return out;
}

/** Raw `style:name`, its decoded spelling, and `style:display-name`, without duplicates. */
function odfStyleNameKeys(raw: string, displayName?: string): string[] {
  const keys: string[] = [];
  const add = (value: string | undefined): void => {
    if (value === undefined || value === '') return;
    if (!keys.includes(value)) keys.push(value);
    const decoded = decodeOdfStyleName(value);
    if (decoded !== value && !keys.includes(decoded)) keys.push(decoded);
  };
  add(raw);
  add(displayName);
  return keys;
}

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

export interface TextLayer {
  readonly set: Mut<RunStyle>;
  /** `fo:background-color="transparent"` — removes an inherited background. */
  readonly clearBackground: boolean;
  /** Relative font size (`fo:font-size="80%"`) applied to the inherited size. */
  readonly sizeScale?: number;
}

export interface ParaLayer {
  readonly set: Mut<ParagraphStyle>;
  readonly clearBackground: boolean;
  readonly pagination: Mut<ParagraphPaginationHints>;
  /** `fo:break-after="page"` — not an IR pagination field; the ODT parser emits a following page break. */
  readonly breakAfterPage?: boolean;
}

export interface CellLayer {
  readonly backgroundColor?: string;
  readonly clearBackground: boolean;
  readonly borders: Mut<BoxBorders>;
  readonly padding: { top?: number; right?: number; bottom?: number; left?: number };
  readonly verticalAlign?: 'top' | 'middle' | 'bottom';
}

export type OdfFillRepeat = 'stretch' | 'repeat' | 'no-repeat';
export type OdfWrapMode = 'none' | 'left' | 'right' | 'parallel' | 'dynamic' | 'biggest' | 'run-through';

export interface GraphicLayer {
  readonly fill?: 'none' | 'solid' | 'gradient' | 'hatch' | 'bitmap';
  readonly fillColor?: string;
  readonly fillGradientName?: string;
  readonly fillHatchName?: string;
  readonly fillHatchSolid?: boolean;
  readonly fillImageName?: string;
  /** `style:repeat` on graphic / drawing-page properties (ODF 1.3 §20.341). */
  readonly fillRepeat?: OdfFillRepeat;
  /** Absolute `draw:fill-image-width` when > 0 (0 means the image's original size). */
  readonly fillImageWidthPt?: number;
  readonly fillImageHeightPt?: number;
  /** Percentage `draw:fill-image-width` / `height` relative to the filled area. */
  readonly fillImageWidthRatio?: number;
  readonly fillImageHeightRatio?: number;
  /** `draw:fill-image-ref-point` (`top-left` … `bottom-right`). */
  readonly fillImageRefPoint?: string;
  /** `draw:fill-image-ref-point-x` as a 0..1 ratio of the filled area (ODF 1.3 §20.128). */
  readonly fillImageRefPointXRatio?: number;
  /** `draw:fill-image-ref-point-y` as a 0..1 ratio of the filled area (ODF 1.3 §20.129). */
  readonly fillImageRefPointYRatio?: number;
  readonly fillOpacity?: number;
  readonly opacityName?: string;
  readonly stroke?: string;
  readonly strokeWidthPt?: number;
  readonly strokeColor?: string;
  readonly strokeLineCap?: 'butt' | 'round' | 'square';
  readonly strokeLineJoin?: 'miter' | 'round' | 'bevel' | 'middle' | 'none';
  readonly strokeOpacity?: number;
  readonly strokeDash?: string;
  readonly markerStart?: string;
  readonly markerEnd?: string;
  readonly shadowCss?: string;
  readonly textareaVerticalAlign?: 'top' | 'middle' | 'bottom' | 'justify';
  readonly textareaHorizontalAlign?: 'left' | 'center' | 'right' | 'justify';
  readonly padding?: { top?: number; right?: number; bottom?: number; left?: number };
  readonly fitToSize?: boolean;
  readonly shrinkToFit?: boolean;
  /** `style:wrap` (ODF 1.3 §20.393). */
  readonly wrap?: OdfWrapMode;
  /** `style:run-through` when `wrap="run-through"`. */
  readonly runThrough?: 'foreground' | 'background';
  /** `style:horizontal-pos` (`left` / `center` / `right` / `from-left` / …). */
  readonly horizontalPos?: string;
  /** `style:vertical-pos` (`top` / `middle` / `bottom` / `from-top` / …). */
  readonly verticalPos?: string;
  /** Wrap clearance from `fo:margin-*` on graphic-properties, in pt (`max(left, right)`). */
  readonly wrapDistancePt?: number;
}

export interface OdfGradientStop {
  readonly offset: number;
  readonly color: string;
}

export interface OdfGradientDef {
  readonly name: string;
  readonly style: 'linear' | 'axial' | 'radial' | 'ellipsoid' | 'square' | 'rectangular';
  readonly startColor?: string;
  readonly endColor?: string;
  readonly angleDeg: number;
  readonly cxPct: number;
  readonly cyPct: number;
  readonly borderPct: number;
  readonly stops: readonly OdfGradientStop[];
  readonly css: string;
}

export interface OdfOpacityDef {
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly style: string;
}

export interface OdfHatchDef {
  readonly name: string;
  readonly style: 'single' | 'double' | 'triple';
  readonly color?: string;
  readonly distancePt?: number;
  readonly rotationDeg?: number;
}

export interface OdfFillImageDef {
  readonly name: string;
  readonly href?: string;
  readonly binaryBase64?: string;
}

export interface OdfStyleProps {
  readonly text: TextLayer;
  readonly para: ParaLayer;
  readonly cell: CellLayer;
  readonly graphic?: GraphicLayer;
  readonly columnWidthPt?: number;
  readonly rowHeightPt?: number;
  readonly minRowHeightPt?: number;
  readonly rowKeepTogether?: boolean;
  readonly tableWidthPt?: number;
  readonly listStyleName?: string;
  readonly masterPageName?: string;
  readonly tabStopDistancePt?: number;
  /** `style:section-properties` / `fo:background-color` (ODF 1.3 §17.11). */
  readonly sectionBackgroundColor?: string;
}

export interface OdfStyle extends OdfStyleProps {
  readonly family: string;
  readonly name: string;
  readonly parentName?: string;
}

const EMPTY_PROPS: OdfStyleProps = {
  text: { set: {}, clearBackground: false },
  para: { set: {}, clearBackground: false, pagination: {} },
  cell: { clearBackground: false, borders: {}, padding: {} },
};

function mergeBorders(a: Mut<BoxBorders>, b: Mut<BoxBorders>): Mut<BoxBorders> {
  return { ...a, ...b };
}

function mergeText(a: TextLayer, b: TextLayer): TextLayer {
  const set: Mut<RunStyle> = { ...a.set, ...b.set };
  let clearBackground = a.clearBackground;
  if (b.clearBackground) {
    clearBackground = true;
    delete set.backgroundColor;
  } else if (b.set.backgroundColor !== undefined) {
    clearBackground = false;
  }
  let sizeScale: number | undefined = a.sizeScale;
  if (b.set.fontSizePt !== undefined) {
    sizeScale = undefined;
  } else if (b.sizeScale !== undefined) {
    if (a.set.fontSizePt !== undefined) {
      set.fontSizePt = a.set.fontSizePt * b.sizeScale;
      sizeScale = undefined;
    } else {
      sizeScale = (sizeScale ?? 1) * b.sizeScale;
    }
  }
  return { set, clearBackground, ...(sizeScale !== undefined ? { sizeScale } : {}) };
}

function mergePara(a: ParaLayer, b: ParaLayer): ParaLayer {
  const set: Mut<ParagraphStyle> = { ...a.set, ...b.set };
  if (b.set.lineHeightRule !== undefined) {
    if (b.set.lineHeight === undefined) delete set.lineHeight;
    if (b.set.lineHeightPt === undefined) delete set.lineHeightPt;
  }
  if (set.lineSpacingExtraPt === 0) delete set.lineSpacingExtraPt;
  if (a.set.borders !== undefined || b.set.borders !== undefined) {
    set.borders = mergeBorders(a.set.borders ?? {}, b.set.borders ?? {});
  }
  let clearBackground = a.clearBackground;
  if (b.clearBackground) {
    clearBackground = true;
    delete set.backgroundColor;
  } else if (b.set.backgroundColor !== undefined) {
    clearBackground = false;
  }
  const breakAfterPage = b.breakAfterPage !== undefined ? b.breakAfterPage : a.breakAfterPage;
  return {
    set,
    clearBackground,
    pagination: { ...a.pagination, ...b.pagination },
    ...(breakAfterPage === true ? { breakAfterPage: true } : {}),
  };
}

function mergeCell(a: CellLayer, b: CellLayer): CellLayer {
  let backgroundColor = a.backgroundColor;
  let clearBackground = a.clearBackground;
  if (b.clearBackground) {
    backgroundColor = undefined;
    clearBackground = true;
  } else if (b.backgroundColor !== undefined) {
    backgroundColor = b.backgroundColor;
    clearBackground = false;
  }
  const verticalAlign = b.verticalAlign ?? a.verticalAlign;
  return {
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    clearBackground,
    borders: mergeBorders(a.borders, b.borders),
    padding: { ...a.padding, ...b.padding },
    ...(verticalAlign !== undefined ? { verticalAlign } : {}),
  };
}

export function mergeGraphic(a: GraphicLayer | undefined, b: GraphicLayer | undefined): GraphicLayer | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return {
    ...a,
    ...b,
    ...(a.padding !== undefined || b.padding !== undefined ? { padding: { ...a.padding, ...b.padding } } : {}),
  };
}

/** Layers `b` over `a`. */
export function mergeProps(a: OdfStyleProps, b: OdfStyleProps): OdfStyleProps {
  const columnWidthPt = b.columnWidthPt ?? a.columnWidthPt;
  const rowHeightPt = b.rowHeightPt ?? a.rowHeightPt;
  const minRowHeightPt = b.minRowHeightPt ?? a.minRowHeightPt;
  const rowKeepTogether = b.rowKeepTogether ?? a.rowKeepTogether;
  const tableWidthPt = b.tableWidthPt ?? a.tableWidthPt;
  const listStyleName = b.listStyleName ?? a.listStyleName;
  // Empty `style:master-page-name=""` clears an inherited master (common named-style pattern).
  const masterPageName =
    b.masterPageName !== undefined ? (b.masterPageName === '' ? undefined : b.masterPageName) : a.masterPageName;
  const tabStopDistancePt = b.tabStopDistancePt ?? a.tabStopDistancePt;
  const graphic = mergeGraphic(a.graphic, b.graphic);
  const sectionBackgroundColor = b.sectionBackgroundColor ?? a.sectionBackgroundColor;
  return {
    text: mergeText(a.text, b.text),
    para: mergePara(a.para, b.para),
    cell: mergeCell(a.cell, b.cell),
    ...(graphic !== undefined ? { graphic } : {}),
    ...(sectionBackgroundColor !== undefined ? { sectionBackgroundColor } : {}),
    ...(columnWidthPt !== undefined ? { columnWidthPt } : {}),
    ...(rowHeightPt !== undefined ? { rowHeightPt } : {}),
    ...(minRowHeightPt !== undefined ? { minRowHeightPt } : {}),
    ...(rowKeepTogether !== undefined ? { rowKeepTogether } : {}),
    ...(tableWidthPt !== undefined ? { tableWidthPt } : {}),
    ...(listStyleName !== undefined ? { listStyleName } : {}),
    ...(masterPageName !== undefined ? { masterPageName } : {}),
    ...(tabStopDistancePt !== undefined ? { tabStopDistancePt } : {}),
  };
}

/** Applies a text layer over an inherited run style. */
export function applyTextLayer(base: RunStyle, layer: TextLayer): RunStyle {
  const out: Mut<RunStyle> = { ...base, ...layer.set };
  if (layer.clearBackground) delete out.backgroundColor;
  if (layer.sizeScale !== undefined && layer.set.fontSizePt === undefined && base.fontSizePt !== undefined) {
    out.fontSizePt = base.fontSizePt * layer.sizeScale;
  }
  return out;
}

/** Final paragraph style (background resets applied). */
export function paragraphStyleOf(layer: ParaLayer): ParagraphStyle {
  const out: Mut<ParagraphStyle> = { ...layer.set };
  if (layer.clearBackground) delete out.backgroundColor;
  if (out.lineSpacingExtraPt === 0) delete out.lineSpacingExtraPt;
  if (out.snapToGrid === true) delete out.snapToGrid;
  return out;
}

// ---------------------------------------------------------------------------
// Property parsing
// ---------------------------------------------------------------------------

function parseColor(v: string | undefined): string | undefined {
  return sanitizeCssColor(v);
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHex(r: number, g: number, b: number): string {
  const h = (v: number): string => clampByte(v).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

function parseHexRgb(hex: string): [number, number, number] | undefined {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (m === null) return undefined;
  const n = Number.parseInt(m[1] as string, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/** Applies ODF `draw:start-intensity` / `draw:end-intensity` (0%..100%) by darkening RGB, never alpha. */
function applyIntensity(hex: string, pctStr: string | undefined): string {
  if (pctStr === undefined) return hex;
  const ratio = parseOdfPercent(pctStr);
  if (ratio === undefined || ratio >= 1) return hex;
  const k = Math.max(0, ratio);
  const rgb = parseHexRgb(hex);
  if (rgb === undefined) return hex;
  return toHex(rgb[0] * k, rgb[1] * k, rgb[2] * k);
}

/** Resolves `loext:fill-complex-color` or `loext:char-complex-color` against `loext:theme-colors`. */
function resolveComplexColor(el: XmlElement | undefined, themeColors: ReadonlyMap<string, string>): string | undefined {
  if (el === undefined) return undefined;
  const colorType = lx(el, 'color-type') ?? lx(el, 'type');
  const colorVal = lx(el, 'color-value') ?? lx(el, 'value') ?? lx(el, 'theme-type');
  let base: string | undefined;
  if (colorType === 'rgb' && colorVal !== undefined) {
    base = sanitizeCssColor(colorVal);
  } else if ((colorType === 'theme' || colorType === undefined) && colorVal !== undefined) {
    base = themeColors.get(colorVal) ?? themeColors.get(colorVal.toLowerCase());
  }
  if (base === undefined) return undefined;
  const rgb = parseHexRgb(base);
  if (rgb === undefined) return base;
  let [r, g, b] = rgb;
  for (const t of childElements(el, LOEXT_NS, 'transformation')) {
    const kind = lx(t, 'type');
    const val = Number.parseFloat(lx(t, 'value') ?? '');
    if (!Number.isFinite(val)) continue;
    const f = val > 100 ? val / 100000 : val / 100;
    if (kind === 'tint') {
      r = r + (255 - r) * (1 - f);
      g = g + (255 - g) * (1 - f);
      b = b + (255 - b) * (1 - f);
    } else if (kind === 'shade') {
      r *= f;
      g *= f;
      b *= f;
    } else if (kind === 'lummod') {
      r *= f;
      g *= f;
      b *= f;
    } else if (kind === 'lumoff') {
      const off = f * 255;
      r += off;
      g += off;
      b += off;
    }
  }
  return toHex(r, g, b);
}

function parseUnderline(type: string | undefined, style: string | undefined): RunStyle['underline'] | undefined {
  if (type === 'none' || style === 'none') return 'none';
  if (type === 'double') return 'double';
  switch (style) {
    case 'solid':
      return 'single';
    case 'dotted':
      return 'dotted';
    case 'dash':
    case 'long-dash':
    case 'dot-dash':
    case 'dot-dot-dash':
      return 'dashed';
    case 'wave':
      return 'wave';
    default:
      break;
  }
  if (type === 'single' || type === 'bold') return 'single';
  return undefined;
}

function parseTextProps(
  el: XmlElement,
  fontFamilies: ReadonlyMap<string, string>,
  themeColors: ReadonlyMap<string, string>,
): TextLayer {
  const set: Mut<RunStyle> = {};
  let clearBackground = false;
  let sizeScale: number | undefined;

  const weight = fo(el, 'font-weight');
  if (weight !== undefined) {
    if (weight === 'bold') set.bold = true;
    else if (weight === 'normal') set.bold = false;
    else {
      const n = Number.parseInt(weight, 10);
      if (Number.isFinite(n)) set.bold = n >= 600;
    }
  }
  const fstyle = fo(el, 'font-style');
  if (fstyle === 'italic' || fstyle === 'oblique') set.italic = true;
  else if (fstyle === 'normal') set.italic = false;

  const underline = parseUnderline(st(el, 'text-underline-type'), st(el, 'text-underline-style'));
  if (underline !== undefined) set.underline = underline;

  const lineType = st(el, 'text-line-through-type');
  const lineStyle = st(el, 'text-line-through-style');
  if (lineType === 'none' || lineStyle === 'none') set.strikethrough = 'none';
  else if (lineType === 'double') set.strikethrough = 'double';
  else if (lineType === 'single' || lineStyle === 'solid' || lineStyle === 'dash' || lineStyle === 'dotted') set.strikethrough = 'single';

  const color = parseColor(fo(el, 'color')) ?? resolveComplexColor(childElements(el, LOEXT_NS, 'char-complex-color')[0], themeColors);
  if (color !== undefined) set.color = color;

  const bg = fo(el, 'background-color');
  if (bg !== undefined) {
    if (bg === 'transparent') clearBackground = true;
    else {
      const c = parseColor(bg);
      if (c !== undefined) set.backgroundColor = c;
    }
  }

  const size = fo(el, 'font-size');
  if (size !== undefined) {
    const pct = parseOdfPercent(size);
    if (pct !== undefined) sizeScale = pct;
    else {
      const pt = parseOdfLengthPt(size);
      if (pt !== undefined && pt > 0) set.fontSizePt = pt;
    }
  }

  const fontName = st(el, 'font-name');
  const fontFamily = fo(el, 'font-family');
  if (fontName !== undefined && fontName !== '') {
    // §19.476: `style:font-name` may cite the encoded `style:font-face/@style:name` or its decoded spelling.
    const decodedFont = decodeOdfStyleName(fontName);
    set.fontFamily = fontFamilies.get(fontName) ?? fontFamilies.get(decodedFont) ?? decodedFont;
  }
  else if (fontFamily !== undefined && fontFamily.trim() !== '') {
    const primary = stripQuotes(fontFamily);
    if (primary !== '') set.fontFamily = primary;
  }

  const position = st(el, 'text-position');
  if (position !== undefined) {
    const first = position.trim().split(/\s+/)[0] ?? '';
    if (first === 'super') set.verticalAlign = 'superscript';
    else if (first === 'sub') set.verticalAlign = 'subscript';
    else {
      const pct = parseOdfPercent(first);
      if (pct !== undefined) set.verticalAlign = pct > 0 ? 'superscript' : pct < 0 ? 'subscript' : 'baseline';
    }
  }

  const transform = fo(el, 'text-transform');
  const variant = fo(el, 'font-variant');
  if (transform !== undefined || variant !== undefined) {
    if (transform === 'uppercase') set.textTransform = 'uppercase';
    else if (variant === 'small-caps') set.textTransform = 'small-caps';
    else if (transform === 'none' || variant === 'normal') set.textTransform = 'none';
  }

  const lang = fo(el, 'language');
  if (lang !== undefined && lang !== 'none' && lang !== '') {
    const country = fo(el, 'country');
    set.language = country !== undefined && country !== 'none' && country !== '' ? `${lang}-${country}` : lang;
  }

  return { set, clearBackground, ...(sizeScale !== undefined ? { sizeScale } : {}) };
}

function stripQuotes(v: string): string {
  for (const part of v.split(',')) {
    const t = part.trim();
    const unquoted =
      t.length >= 2 && ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"')))
        ? t.slice(1, -1).trim()
        : t;
    if (unquoted !== '') return unquoted;
  }
  return '';
}

function parseTabLeader(leaderStyle: string | undefined, leaderText: string | undefined): TabStop['leader'] | undefined {
  if (leaderStyle === 'none') return 'none';
  if (leaderText === '.') return 'dot';
  if (leaderText === '-') return 'hyphen';
  if (leaderText === '_') return 'underscore';
  switch (leaderStyle) {
    case 'dotted':
      return 'dot';
    case 'dash':
    case 'long-dash':
    case 'dot-dash':
    case 'dot-dot-dash':
      return 'hyphen';
    case 'solid':
      return 'underscore';
    default:
      return leaderText === ' ' ? 'none' : undefined;
  }
}

const SIDES = ['top', 'right', 'bottom', 'left'] as const;

function parseBorders(el: XmlElement): Mut<BoxBorders> {
  const out: Mut<BoxBorders> = {};
  const all = parseOdfBorder(fo(el, 'border'));
  if (all !== undefined) for (const s of SIDES) out[s] = all;
  for (const s of SIDES) {
    const edge: BorderEdge | undefined = parseOdfBorder(fo(el, `border-${s}`));
    if (edge !== undefined) out[s] = edge;
  }
  return out;
}

function parseSpacing(el: XmlElement, prefix: string): { top?: number; right?: number; bottom?: number; left?: number } {
  const out: { top?: number; right?: number; bottom?: number; left?: number } = {};
  const all = parseOdfLengthPt(fo(el, prefix));
  if (all !== undefined) for (const s of SIDES) out[s] = all;
  for (const s of SIDES) {
    const v = parseOdfLengthPt(fo(el, `${prefix}-${s}`));
    if (v !== undefined) out[s] = v;
  }
  return out;
}

function parseParaProps(el: XmlElement, fontSizePt?: number): ParaLayer {
  const set: Mut<ParagraphStyle> = {};
  const pagination: Mut<ParagraphPaginationHints> = {};
  let clearBackground = false;

  const align = fo(el, 'text-align');
  switch (align) {
    case 'start':
    case 'end':
    case 'left':
    case 'right':
    case 'center':
      set.alignment = align;
      break;
    case 'justify':
    case 'justified':
      set.alignment = 'justify';
      break;
    default:
      break;
  }

  const margins = parseSpacing(el, 'margin');
  if (margins.top !== undefined) set.spaceBeforePt = margins.top;
  if (margins.bottom !== undefined) set.spaceAfterPt = margins.bottom;
  if (margins.left !== undefined) set.indentLeftPt = margins.left;
  if (margins.right !== undefined) set.indentRightPt = margins.right;
  const autoIndent = st(el, 'auto-text-indent');
  if (autoIndent === 'true') {
    set.firstLineIndentPt = fontSizePt !== undefined ? Number((fontSizePt * 1.2).toFixed(2)) : 14.4;
  } else {
    const indent = parseOdfLengthPt(fo(el, 'text-indent'));
    if (indent !== undefined) set.firstLineIndentPt = indent;
  }
  const contextual = st(el, 'contextual-spacing');
  if (contextual === 'true') set.contextualSpacing = true;
  else if (contextual === 'false') set.contextualSpacing = false;

  // ODF line-height precedence (§20.204 / §20.317 / §20.318): an explicit `fo:line-height` (normal, %, length) wins over
  // `style:line-height-at-least` and `style:line-spacing`; those two only apply, and coexist, when `fo:line-height` is omitted.
  // `lineSpacingExtraPt = 0` is a layer-level "clear inherited extra spacing" marker, stripped when layers are merged / finalized.
  const lineHeight = fo(el, 'line-height');
  if (lineHeight !== undefined) {
    if (lineHeight === 'normal') {
      delete set.lineHeight;
      delete set.lineHeightPt;
      set.lineHeightRule = 'auto';
      set.lineSpacingExtraPt = 0;
    } else {
      const pct = parseOdfPercent(lineHeight);
      if (pct !== undefined) {
        set.lineHeight = pct;
        delete set.lineHeightPt;
        set.lineHeightRule = 'auto';
        set.lineSpacingExtraPt = 0;
      } else {
        const pt = parseOdfLengthPt(lineHeight);
        if (pt !== undefined && pt > 0) {
          delete set.lineHeight;
          set.lineHeightPt = pt;
          set.lineHeightRule = 'exact';
          set.lineSpacingExtraPt = 0;
        }
      }
    }
  }
  const foApplied = set.lineSpacingExtraPt === 0 && set.lineHeightRule !== undefined;
  if (!foApplied) {
    const atLeast = parseOdfLengthPt(st(el, 'line-height-at-least'));
    if (atLeast !== undefined && atLeast > 0) {
      delete set.lineHeight;
      set.lineHeightPt = atLeast;
      set.lineHeightRule = 'atLeast';
    }
    const extra = parseOdfLengthPt(st(el, 'line-spacing'));
    if (extra !== undefined) set.lineSpacingExtraPt = extra > 0 ? extra : 0;
  }

  const vAlign = st(el, 'vertical-align');
  if (vAlign === 'top' || vAlign === 'baseline' || vAlign === 'bottom' || vAlign === 'auto') set.textVerticalAlign = vAlign;
  else if (vAlign === 'middle') set.textVerticalAlign = 'center';
  const snap = st(el, 'snap-to-layout-grid');
  if (snap === 'false') set.snapToGrid = false;
  else if (snap === 'true') set.snapToGrid = true;

  const tabStopsEl = child(el, 'tab-stops');
  if (tabStopsEl !== undefined) {
    const stops: TabStop[] = [];
    for (const stop of childElements(tabStopsEl, ODF_NS.style, 'tab-stop')) {
      const pos = parseOdfLengthPt(st(stop, 'position'));
      if (pos === undefined) continue;
      const rawType = st(stop, 'type');
      const alignment: TabStop['alignment'] =
        rawType === 'center' ? 'center' : rawType === 'right' ? 'right' : rawType === 'char' ? 'decimal' : 'left';
      const leader = parseTabLeader(st(stop, 'leader-style'), st(stop, 'leader-text'));
      stops.push({ positionPt: pos, alignment, ...(leader !== undefined ? { leader } : {}) });
    }
    stops.sort((a, b) => a.positionPt - b.positionPt);
    if (stops.length > 0) set.tabStops = stops;
  }

  const bg = fo(el, 'background-color');
  if (bg !== undefined) {
    if (bg === 'transparent') clearBackground = true;
    else {
      const c = parseColor(bg);
      if (c !== undefined) set.backgroundColor = c;
    }
  }

  const borders = parseBorders(el);
  if (Object.keys(borders).length > 0) set.borders = borders;

  const writing = st(el, 'writing-mode');
  if (writing !== undefined) {
    if (writing.startsWith('lr')) set.direction = 'ltr';
    else if (writing.startsWith('rl')) set.direction = 'rtl';
  }

  const keepNext = fo(el, 'keep-with-next');
  if (keepNext !== undefined) pagination.keepNext = keepNext === 'always';
  const keepTogether = fo(el, 'keep-together');
  if (keepTogether !== undefined) pagination.keepLines = keepTogether === 'always';
  const breakBefore = fo(el, 'break-before');
  if (breakBefore !== undefined) pagination.pageBreakBefore = breakBefore === 'page';
  const breakAfter = fo(el, 'break-after');
  let breakAfterPage: boolean | undefined;
  if (breakAfter === 'page') breakAfterPage = true;
  else if (breakAfter !== undefined) breakAfterPage = false;
  const widows = fo(el, 'widows');
  const orphans = fo(el, 'orphans');
  if (widows !== undefined || orphans !== undefined) {
    const w = Number.parseInt(widows ?? '', 10);
    const o = Number.parseInt(orphans ?? '', 10);
    if (Number.isFinite(w) || Number.isFinite(o)) {
      pagination.widowControl = (Number.isFinite(w) && w >= 2) || (Number.isFinite(o) && o >= 2);
    }
    if (Number.isFinite(o) && o >= 1) pagination.orphans = Math.min(16, o);
    if (Number.isFinite(w) && w >= 1) pagination.widows = Math.min(16, w);
  }

  return { set, clearBackground, pagination, ...(breakAfterPage !== undefined ? { breakAfterPage } : {}) };
}

function parseCellProps(el: XmlElement): CellLayer {
  let backgroundColor: string | undefined;
  let clearBackground = false;
  const bg = fo(el, 'background-color');
  if (bg !== undefined) {
    if (bg === 'transparent') clearBackground = true;
    else backgroundColor = parseColor(bg);
  }
  const va = st(el, 'vertical-align');
  const verticalAlign = va === 'top' || va === 'middle' || va === 'bottom' ? va : undefined;
  return {
    ...(backgroundColor !== undefined ? { backgroundColor } : {}),
    clearBackground,
    borders: parseBorders(el),
    padding: parseSpacing(el, 'padding'),
    ...(verticalAlign !== undefined ? { verticalAlign } : {}),
  };
}

function parseGraphicProps(el: XmlElement, themeColors: ReadonlyMap<string, string>): GraphicLayer {
  const fillRaw = dr(el, 'fill');
  const fill: GraphicLayer['fill'] =
    fillRaw === 'none' || fillRaw === 'solid' || fillRaw === 'gradient' || fillRaw === 'hatch' || fillRaw === 'bitmap'
      ? fillRaw
      : undefined;
  const fillColor =
    parseColor(dr(el, 'fill-color')) ??
    resolveComplexColor(childElements(el, LOEXT_NS, 'fill-complex-color')[0], themeColors);
  const fillGradientName = dr(el, 'fill-gradient-name');
  const fillHatchName = dr(el, 'fill-hatch-name');
  const fillHatchSolidRaw = dr(el, 'fill-hatch-solid');
  const fillHatchSolid = fillHatchSolidRaw === 'true' ? true : fillHatchSolidRaw === 'false' ? false : undefined;
  const fillImageName = dr(el, 'fill-image-name');
  const fillRepeat = parseOdfFillRepeat(st(el, 'repeat'));
  const fillImageWidth = parseFillExtent(dr(el, 'fill-image-width'));
  const fillImageHeight = parseFillExtent(dr(el, 'fill-image-height'));
  const fillImageRefPoint = parseFillImageRefPoint(dr(el, 'fill-image-ref-point'));
  const fillImageRefPointXRatio = parseOdfPercent(dr(el, 'fill-image-ref-point-x'));
  const fillImageRefPointYRatio = parseOdfPercent(dr(el, 'fill-image-ref-point-y'));
  const fillOpacityRatio = parseOdfPercent(dr(el, 'opacity'));
  const fillOpacity = fillOpacityRatio !== undefined ? Math.max(0, Math.min(1, fillOpacityRatio)) : undefined;
  const opacityName = dr(el, 'opacity-name');

  const stroke = dr(el, 'stroke');
  const strokeWidthPt = parseOdfLengthPt(sv(el, 'stroke-width'));
  // `svg:stroke-color` is normative; `draw:stroke-color` is tolerated for hand-written files.
  const strokeColor = parseColor(sv(el, 'stroke-color') ?? dr(el, 'stroke-color'));
  const capRaw = sv(el, 'stroke-linecap');
  const strokeLineCap: GraphicLayer['strokeLineCap'] =
    capRaw === 'butt' || capRaw === 'round' || capRaw === 'square' ? capRaw : undefined;
  const joinRaw = dr(el, 'stroke-linejoin');
  const strokeLineJoin: GraphicLayer['strokeLineJoin'] =
    joinRaw === 'miter' || joinRaw === 'round' || joinRaw === 'bevel' || joinRaw === 'middle' || joinRaw === 'none'
      ? joinRaw
      : undefined;
  const strokeOpRaw = sv(el, 'stroke-opacity');
  let strokeOpacity: number | undefined;
  if (strokeOpRaw !== undefined) {
    const pct = parseOdfPercent(strokeOpRaw);
    const ratio = pct !== undefined ? pct : Number.parseFloat(strokeOpRaw.trim());
    if (Number.isFinite(ratio)) strokeOpacity = Math.max(0, Math.min(1, ratio));
  }
  const strokeDash = dr(el, 'stroke-dash');
  const markerStart = dr(el, 'marker-start');
  const markerEnd = dr(el, 'marker-end');

  let shadowCss: string | undefined;
  if (dr(el, 'shadow') === 'visible') {
    const ox = parseOdfLengthPt(dr(el, 'shadow-offset-x')) ?? 2;
    const oy = parseOdfLengthPt(dr(el, 'shadow-offset-y')) ?? 2;
    const blur = parseOdfLengthPt(lx(el, 'shadow-blur')) ?? 0;
    const sColor = parseColor(dr(el, 'shadow-color')) ?? '#000000';
    const sOp = parseOdfPercent(dr(el, 'shadow-opacity'));
    const rgb = parseHexRgb(sColor);
    const cssColor =
      rgb !== undefined && sOp !== undefined
        ? `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Number(Math.max(0, Math.min(1, sOp)).toFixed(3))})`
        : sColor;
    shadowCss = `drop-shadow(${Number(ox.toFixed(2))}pt ${Number(oy.toFixed(2))}pt ${Number(Math.max(0, blur).toFixed(2))}pt ${cssColor})`;
  }

  const va = dr(el, 'textarea-vertical-align');
  const textareaVerticalAlign: GraphicLayer['textareaVerticalAlign'] =
    va === 'top' || va === 'middle' || va === 'bottom' || va === 'justify' ? va : undefined;
  const ha = dr(el, 'textarea-horizontal-align');
  const textareaHorizontalAlign: GraphicLayer['textareaHorizontalAlign'] =
    ha === 'left' || ha === 'center' || ha === 'right' || ha === 'justify' ? ha : undefined;

  const padding = parseSpacing(el, 'padding');
  const hasPadding = padding.top !== undefined || padding.right !== undefined || padding.bottom !== undefined || padding.left !== undefined;

  const fitRaw = dr(el, 'fit-to-size');
  const fitToSize = fitRaw === 'true' || fitRaw === 'shrink-to-fit' ? true : fitRaw === 'false' ? false : undefined;
  const shrinkRaw = st(el, 'shrink-to-fit');
  const shrinkToFit = shrinkRaw === 'true' ? true : shrinkRaw === 'false' ? false : undefined;
  const wrapRaw = st(el, 'wrap');
  const wrap: GraphicLayer['wrap'] =
    wrapRaw === 'none' ||
    wrapRaw === 'left' ||
    wrapRaw === 'right' ||
    wrapRaw === 'parallel' ||
    wrapRaw === 'dynamic' ||
    wrapRaw === 'biggest' ||
    wrapRaw === 'run-through'
      ? wrapRaw
      : undefined;
  const runThroughRaw = st(el, 'run-through');
  const runThrough: GraphicLayer['runThrough'] =
    runThroughRaw === 'foreground' || runThroughRaw === 'background' ? runThroughRaw : undefined;
  const horizontalPos = st(el, 'horizontal-pos');
  const verticalPos = st(el, 'vertical-pos');
  const wrapMargin = parseSpacing(el, 'margin');
  const wrapDist = Math.max(wrapMargin.left ?? 0, wrapMargin.right ?? 0, wrapMargin.top ?? 0, wrapMargin.bottom ?? 0);
  const wrapDistancePt = wrapDist > 0 ? wrapDist : undefined;

  return {
    ...(fill !== undefined ? { fill } : {}),
    ...(fillColor !== undefined ? { fillColor } : {}),
    ...(fillGradientName !== undefined && fillGradientName !== '' ? { fillGradientName } : {}),
    ...(fillHatchName !== undefined && fillHatchName !== '' ? { fillHatchName } : {}),
    ...(fillHatchSolid !== undefined ? { fillHatchSolid } : {}),
    ...(fillImageName !== undefined && fillImageName !== '' ? { fillImageName } : {}),
    ...(fillRepeat !== undefined ? { fillRepeat } : {}),
    ...(fillImageWidth.pt !== undefined ? { fillImageWidthPt: fillImageWidth.pt } : {}),
    ...(fillImageHeight.pt !== undefined ? { fillImageHeightPt: fillImageHeight.pt } : {}),
    ...(fillImageWidth.ratio !== undefined ? { fillImageWidthRatio: fillImageWidth.ratio } : {}),
    ...(fillImageHeight.ratio !== undefined ? { fillImageHeightRatio: fillImageHeight.ratio } : {}),
    ...(fillImageRefPoint !== undefined ? { fillImageRefPoint } : {}),
    ...(fillImageRefPointXRatio !== undefined ? { fillImageRefPointXRatio } : {}),
    ...(fillImageRefPointYRatio !== undefined ? { fillImageRefPointYRatio } : {}),
    ...(fillOpacity !== undefined ? { fillOpacity } : {}),
    ...(opacityName !== undefined && opacityName !== '' ? { opacityName } : {}),
    ...(stroke !== undefined ? { stroke } : {}),
    ...(strokeWidthPt !== undefined ? { strokeWidthPt } : {}),
    ...(strokeColor !== undefined ? { strokeColor } : {}),
    ...(strokeLineCap !== undefined ? { strokeLineCap } : {}),
    ...(strokeLineJoin !== undefined ? { strokeLineJoin } : {}),
    ...(strokeOpacity !== undefined ? { strokeOpacity } : {}),
    ...(strokeDash !== undefined ? { strokeDash } : {}),
    ...(markerStart !== undefined ? { markerStart } : {}),
    ...(markerEnd !== undefined ? { markerEnd } : {}),
    ...(shadowCss !== undefined ? { shadowCss } : {}),
    ...(textareaVerticalAlign !== undefined ? { textareaVerticalAlign } : {}),
    ...(textareaHorizontalAlign !== undefined ? { textareaHorizontalAlign } : {}),
    ...(hasPadding ? { padding } : {}),
    ...(fitToSize !== undefined ? { fitToSize } : {}),
    ...(shrinkToFit !== undefined ? { shrinkToFit } : {}),
    ...(wrap !== undefined ? { wrap } : {}),
    ...(runThrough !== undefined ? { runThrough } : {}),
    ...(horizontalPos !== undefined && horizontalPos !== '' ? { horizontalPos } : {}),
    ...(verticalPos !== undefined && verticalPos !== '' ? { verticalPos } : {}),
    ...(wrapDistancePt !== undefined ? { wrapDistancePt } : {}),
  };
}

/** `style:repeat` (ODF 1.3 §20.341): `no-repeat` | `repeat` | `stretch`. */
export function parseOdfFillRepeat(raw: string | undefined): OdfFillRepeat | undefined {
  if (raw === 'stretch' || raw === 'repeat' || raw === 'no-repeat') return raw;
  return undefined;
}

const FILL_IMAGE_REF_POINTS = new Set([
  'top-left',
  'top',
  'top-right',
  'left',
  'center',
  'right',
  'bottom-left',
  'bottom',
  'bottom-right',
]);

export function parseFillImageRefPoint(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const v = raw.trim().toLowerCase();
  return FILL_IMAGE_REF_POINTS.has(v) ? v : undefined;
}

/**
 * Maps `draw:fill-image-ref-point` (ODF 1.3 §20.127) onto a safe CSS `background-position`.
 *
 * `draw:fill-image-ref-point-x` / `y` (§20.128 / §20.129) are extra offsets of that named
 * point inside the filled area. A 0% / omitted offset leaves the named mapping unchanged.
 * Non-zero CSS `%` background-position couples the image point and the area point, so those
 * offsets cannot be expressed independently and the named origin is kept.
 */
export function fillImageRefPointToCss(
  point: string | undefined,
  offsetXRatio?: number,
  offsetYRatio?: number,
): string | undefined {
  void offsetXRatio;
  void offsetYRatio;
  switch (point) {
    case 'top-left':
      return 'left top';
    case 'top':
      return 'center top';
    case 'top-right':
      return 'right top';
    case 'left':
      return 'left center';
    case 'center':
      return 'center';
    case 'right':
      return 'right center';
    case 'bottom-left':
      return 'left bottom';
    case 'bottom':
      return 'center bottom';
    case 'bottom-right':
      return 'right bottom';
    default:
      return undefined;
  }
}

/**
 * `draw:fill-image-width` / `height`: a percentage of the filled area, a positive length, or 0/omitted
 * for the image's original size (ODF 1.3 §19.162 / §19.166).
 */
function parseFillExtent(raw: string | undefined): { pt?: number; ratio?: number } {
  if (raw === undefined) return {};
  const ratio = parseOdfPercent(raw);
  if (ratio !== undefined) return { ratio };
  const pt = parseOdfLengthPt(raw);
  if (pt !== undefined && pt > 0) return { pt };
  return {};
}

function propsFromStyleElement(
  el: XmlElement,
  fontFamilies: ReadonlyMap<string, string>,
  themeColors: ReadonlyMap<string, string>,
): OdfStyleProps {
  let props: OdfStyleProps = EMPTY_PROPS;
  const textEl = child(el, 'text-properties');
  const paraEl = child(el, 'paragraph-properties');
  const cellEl = child(el, 'table-cell-properties');
  const graphicEl = child(el, 'graphic-properties');
  const sectionEl = child(el, 'section-properties');
  const colEl = child(el, 'table-column-properties');
  const rowEl = child(el, 'table-row-properties');
  const tableEl = child(el, 'table-properties');
  const listStyleName = st(el, 'list-style-name');
  const masterPageName = st(el, 'master-page-name');

  const columnWidthPt = parseOdfLengthPt(st(colEl, 'column-width'));
  const rowHeightPt = parseOdfLengthPt(st(rowEl, 'row-height'));
  const minRowHeightPt = parseOdfLengthPt(st(rowEl, 'min-row-height'));
  const keep = fo(rowEl, 'keep-together');
  const tableWidthPt = parseOdfLengthPt(st(tableEl, 'width'));
  const tabStopDistancePt = parseOdfLengthPt(st(paraEl, 'tab-stop-distance'));
  const graphic = graphicEl !== undefined ? parseGraphicProps(graphicEl, themeColors) : undefined;
  const sectionBgRaw = fo(sectionEl, 'background-color');
  const sectionBackgroundColor =
    sectionBgRaw !== undefined && sectionBgRaw !== 'transparent' ? parseColor(sectionBgRaw) : undefined;

  const text = textEl !== undefined ? parseTextProps(textEl, fontFamilies, themeColors) : EMPTY_PROPS.text;

  props = {
    text,
    para: paraEl !== undefined ? parseParaProps(paraEl, text.set.fontSizePt) : EMPTY_PROPS.para,
    cell: cellEl !== undefined ? parseCellProps(cellEl) : EMPTY_PROPS.cell,
    ...(graphic !== undefined ? { graphic } : {}),
    ...(sectionBackgroundColor !== undefined ? { sectionBackgroundColor } : {}),
    ...(columnWidthPt !== undefined ? { columnWidthPt } : {}),
    ...(rowHeightPt !== undefined ? { rowHeightPt } : {}),
    ...(minRowHeightPt !== undefined ? { minRowHeightPt } : {}),
    ...(keep !== undefined ? { rowKeepTogether: keep === 'always' } : {}),
    ...(tableWidthPt !== undefined ? { tableWidthPt } : {}),
    ...(listStyleName !== undefined && listStyleName !== '' ? { listStyleName } : {}),
    ...(masterPageName !== undefined ? { masterPageName } : {}),
    ...(tabStopDistancePt !== undefined && tabStopDistancePt > 0 ? { tabStopDistancePt } : {}),
  };
  return props;
}

// ---------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------

const GENERIC: Readonly<Record<string, FontGenericFamily>> = {
  swiss: 'sans-serif',
  system: 'sans-serif',
  roman: 'serif',
  modern: 'monospace',
  script: 'cursive',
  decorative: 'fantasy',
};

// ---------------------------------------------------------------------------
// List styles
// ---------------------------------------------------------------------------

export interface ListLevelDef {
  /** 0-based level. */
  readonly level: number;
  readonly kind: 'number' | 'bullet' | 'image';
  readonly numFormat: string;
  readonly prefix: string;
  readonly suffix: string;
  readonly startValue: number;
  readonly bulletChar: string;
  readonly displayLevels: number;
  readonly indentLeftPt?: number;
  readonly firstLineIndentPt?: number;
  /** `text:style-name` of the level: the text style that formats the label (ODF 1.4 Part 3 §16.34). */
  readonly textStyleName?: string;
  /** Direct `style:text-properties` child of the level, which also formats the label (ODF 1.4 Part 3 §16.34). */
  readonly textLayer?: TextLayer;
}

export interface ListStyleDef {
  readonly name: string;
  readonly levels: ReadonlyMap<number, ListLevelDef>;
}

function parseListStyle(
  el: XmlElement,
  name: string,
  fontFamilies: ReadonlyMap<string, string>,
  themeColors: ReadonlyMap<string, string>,
): ListStyleDef {
  const levels = new Map<number, ListLevelDef>();
  for (const lvl of childElements(el, ODF_NS.text)) {
    let kind: ListLevelDef['kind'];
    if (lvl.localName === 'list-level-style-number' || lvl.localName === 'outline-level-style') kind = 'number';
    else if (lvl.localName === 'list-level-style-bullet') kind = 'bullet';
    else if (lvl.localName === 'list-level-style-image') kind = 'image';
    else continue;
    const n = Number.parseInt(tx(lvl, 'level') ?? '1', 10);
    const level = Number.isFinite(n) && n >= 1 ? Math.min(n, 10) - 1 : 0;
    const props = child(lvl, 'list-level-properties');
    const align = props === undefined ? undefined : childElements(props, ODF_NS.style, 'list-label-alignment')[0];
    let indentLeftPt: number | undefined;
    let firstLineIndentPt: number | undefined;
    if (align !== undefined) {
      indentLeftPt = parseOdfLengthPt(fo(align, 'margin-left'));
      firstLineIndentPt = parseOdfLengthPt(fo(align, 'text-indent'));
    }
    const start = Number.parseInt(tx(lvl, 'start-value') ?? '1', 10);
    const display = Number.parseInt(tx(lvl, 'display-levels') ?? '1', 10);
    const bullet = tx(lvl, 'bullet-char');
    const textStyleName = tx(lvl, 'style-name');
    const directText = child(lvl, 'text-properties');
    const textLayer = directText !== undefined ? parseTextProps(directText, fontFamilies, themeColors) : undefined;
    levels.set(level, {
      level,
      kind,
      numFormat: st(lvl, 'num-format') ?? '1',
      prefix: st(lvl, 'num-prefix') ?? '',
      suffix: st(lvl, 'num-suffix') ?? '',
      startValue: Number.isFinite(start) ? start : 1,
      bulletChar: bullet !== undefined && bullet !== '' ? bullet : '•',
      displayLevels: Number.isFinite(display) && display >= 1 ? Math.min(display, 10) : 1,
      ...(indentLeftPt !== undefined ? { indentLeftPt } : {}),
      ...(firstLineIndentPt !== undefined ? { firstLineIndentPt } : {}),
      ...(textStyleName !== undefined && textStyleName !== '' ? { textStyleName } : {}),
      ...(textLayer !== undefined ? { textLayer } : {}),
    });
  }
  return { name, levels };
}

// ---------------------------------------------------------------------------
// Page layouts / master pages
// ---------------------------------------------------------------------------

export interface PageLayoutDef {
  readonly name: string;
  readonly widthPt?: number;
  readonly heightPt?: number;
  readonly orientation?: 'portrait' | 'landscape';
  readonly margins: { top?: number; right?: number; bottom?: number; left?: number };
  readonly columns: number;
  readonly columnGapPt?: number;
  readonly columnRule?: boolean;
  readonly headerHeightPt: number;
  readonly headerGapPt: number;
  readonly footerHeightPt: number;
  readonly footerGapPt: number;
  /** `style:dynamic-spacing="true"` on the header / footer properties (ODF 1.4 Part 3 §17.5, §20.264). */
  readonly headerDynamicSpacing?: boolean;
  readonly footerDynamicSpacing?: boolean;
  readonly pageNumberStart?: number;
  readonly lineGridPitchPt?: number;
  readonly lineGridMode?: 'lines' | 'linesAndChars';
}

export interface MasterPageDef {
  readonly name: string;
  readonly layoutName?: string;
  readonly header?: XmlElement;
  readonly footer?: XmlElement;
  readonly headerLeft?: XmlElement;
  readonly footerLeft?: XmlElement;
  readonly headerFirst?: XmlElement;
  readonly footerFirst?: XmlElement;
}

function pageLayoutPropertyElements(el: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  for (const c of el.children) {
    if (c.type === 'element' && c.ns === ODF_NS.style && c.localName === 'page-layout-properties') out.push(c);
  }
  return out;
}

/** Last `style:page-layout-properties` that defines the attribute wins (ODF 1.3/1.4 §17.2). */
function lastPageLayoutAttr(props: readonly XmlElement[], read: (el: XmlElement) => string | undefined): string | undefined {
  let found: string | undefined;
  for (const el of props) {
    const value = read(el);
    if (value !== undefined) found = value;
  }
  return found;
}

function parsePageLayout(el: XmlElement, name: string): PageLayoutDef {
  // ODF 1.3/1.4 §17.2: a page layout has one `style:page-layout-properties`. Some producers emit a
  // leading stub (`style:layout-grid-standard-mode` only) and a second element that carries
  // `fo:page-width` / `fo:margin-*`. Merge them; a defined attribute on a later sibling overrides.
  // `style:default-page-layout` is a separate fallback (§16.4) and is not read here.
  const propsList = pageLayoutPropertyElements(el);
  let margins: { top?: number; right?: number; bottom?: number; left?: number } = {};
  for (const props of propsList) {
    const spacing = parseSpacing(props, 'margin');
    if (spacing.top !== undefined) margins = { ...margins, top: spacing.top };
    if (spacing.right !== undefined) margins = { ...margins, right: spacing.right };
    if (spacing.bottom !== undefined) margins = { ...margins, bottom: spacing.bottom };
    if (spacing.left !== undefined) margins = { ...margins, left: spacing.left };
  }
  const widthPt = parseOdfLengthPt(lastPageLayoutAttr(propsList, (p) => fo(p, 'page-width')));
  const heightPt = parseOdfLengthPt(lastPageLayoutAttr(propsList, (p) => fo(p, 'page-height')));
  const orient = lastPageLayoutAttr(propsList, (p) => st(p, 'print-orientation'));
  const orientation = orient === 'landscape' || orient === 'portrait' ? orient : undefined;
  let columnsEl: XmlElement | undefined;
  for (const props of propsList) {
    const found = child(props, 'columns');
    if (found !== undefined) columnsEl = found;
  }
  const colCount = Number.parseInt(fo(columnsEl, 'column-count') ?? '1', 10);
  let columnGapPt = parseOdfLengthPt(fo(columnsEl, 'column-gap'));
  if (columnGapPt === undefined && columnsEl !== undefined) {
    const colEls = childElements(columnsEl, ODF_NS.style, 'column');
    if (colEls.length >= 2) {
      const gap0 = (parseOdfLengthPt(fo(colEls[0], 'space-after')) ?? parseOdfLengthPt(fo(colEls[0], 'end-indent')) ?? 0) +
        (parseOdfLengthPt(fo(colEls[1], 'space-before')) ?? parseOdfLengthPt(fo(colEls[1], 'start-indent')) ?? 0);
      if (gap0 > 0) columnGapPt = gap0;
    }
  }
  const colSepEl = columnsEl === undefined ? undefined : child(columnsEl, 'column-sep');
  const columnRule = colSepEl !== undefined && st(colSepEl, 'style') !== 'none' ? true : undefined;
  const first = Number.parseInt(lastPageLayoutAttr(propsList, (p) => st(p, 'first-page-number')) ?? '', 10);
  const gridModeRaw = lastPageLayoutAttr(propsList, (p) => st(p, 'layout-grid-mode'));
  const lineGridMode = gridModeRaw === 'line' ? 'lines' : gridModeRaw === 'both' ? 'linesAndChars' : undefined;
  const gridBasePt = parseOdfLengthPt(lastPageLayoutAttr(propsList, (p) => st(p, 'layout-grid-base-height')));
  const gridRubyPt = parseOdfLengthPt(lastPageLayoutAttr(propsList, (p) => st(p, 'layout-grid-ruby-height')));
  const lineGridPitchPt = gridBasePt !== undefined && gridBasePt > 0 ? gridBasePt + (gridRubyPt !== undefined && gridRubyPt > 0 ? gridRubyPt : 0) : undefined;

  const hf = (container: 'header-style' | 'footer-style'): { height: number; gap: number; dynamic: boolean } => {
    const wrap = child(el, container);
    const p = wrap === undefined ? undefined : child(wrap, 'header-footer-properties');
    if (p === undefined) return { height: 0, gap: 0, dynamic: false };
    const height = parseOdfLengthPt(fo(p, 'min-height')) ?? parseOdfLengthPt(sv(p, 'height')) ?? parseOdfLengthPt(fo(p, 'height')) ?? 0;
    const gap = parseOdfLengthPt(fo(p, container === 'header-style' ? 'margin-bottom' : 'margin-top')) ?? 0;
    return { height: Math.max(0, height), gap: Math.max(0, gap), dynamic: st(p, 'dynamic-spacing') === 'true' };
  };
  const header = hf('header-style');
  const footer = hf('footer-style');

  return {
    name,
    ...(widthPt !== undefined ? { widthPt } : {}),
    ...(heightPt !== undefined ? { heightPt } : {}),
    ...(orientation !== undefined ? { orientation } : {}),
    margins,
    columns: Number.isFinite(colCount) && colCount >= 1 ? Math.min(colCount, 20) : 1,
    ...(columnGapPt !== undefined && columnGapPt >= 0 ? { columnGapPt } : {}),
    ...(columnRule ? { columnRule: true } : {}),
    headerHeightPt: header.height,
    headerGapPt: header.gap,
    footerHeightPt: footer.height,
    footerGapPt: footer.gap,
    ...(header.dynamic ? { headerDynamicSpacing: true } : {}),
    ...(footer.dynamic ? { footerDynamicSpacing: true } : {}),
    ...(Number.isFinite(first) && first > 0 ? { pageNumberStart: first } : {}),
    ...(lineGridMode !== undefined && lineGridPitchPt !== undefined ? { lineGridMode, lineGridPitchPt } : {}),
  };
}

/**
 * Distance from the page edge (inside the page margin) to the body origin taken by a header or footer.
 *
 * Static (`dynamic-spacing` false): `max(fo:min-height, content) + spacing` (ODF 1.4 Part 3 §17.5, §20.264).
 * Dynamic (`style:dynamic-spacing="true"`): header/footer content grows into its own spacing gap before it
 * pushes the body origin inward, so the spacing shrinks by the content height: `max(minH, C) + max(0, gap - C)`.
 */
export function headerFooterOffsetPt(heightPt: number, gapPt: number, dynamicSpacing: boolean, contentPt: number | undefined): number {
  const box = contentPt === undefined ? heightPt : Math.max(heightPt, contentPt);
  if (!dynamicSpacing || contentPt === undefined) return box + gapPt;
  return box + Math.max(0, gapPt - contentPt);
}

/** Measured heights of the default header / footer content, used by dynamic spacing. */
export interface HeaderFooterContentPt {
  readonly header?: number;
  readonly footer?: number;
}

/**
 * Converts an ODF page layout into `PageSetup`. ODF headers/footers live INSIDE the page margin,
 * so the IR body margin is `margin + header offset` and the header distance is the raw margin.
 */
export function buildPageSetup(
  layout: PageLayoutDef | undefined,
  master: MasterPageDef | undefined,
  defaultTabStopPt?: number,
  contentPt?: HeaderFooterContentPt,
): PageSetup {
  const d = DEFAULT_PAGE_SETUP;
  if (layout === undefined) {
    return {
      ...d,
      marginsPt: { ...d.marginsPt },
      ...(defaultTabStopPt !== undefined && defaultTabStopPt > 0 ? { defaultTabStopPt } : {}),
    };
  }
  const widthPt = layout.widthPt ?? d.widthPt;
  const heightPt = layout.heightPt ?? d.heightPt;
  const hasHeader = master?.header !== undefined || master?.headerLeft !== undefined || master?.headerFirst !== undefined;
  const hasFooter = master?.footer !== undefined || master?.footerLeft !== undefined || master?.footerFirst !== undefined;
  const top = layout.margins.top ?? d.marginsPt.top;
  const bottom = layout.margins.bottom ?? d.marginsPt.bottom;
  const orientation = layout.orientation ?? (widthPt > heightPt ? 'landscape' : 'portrait');
  return {
    widthPt,
    heightPt,
    orientation,
    marginsPt: {
      top: hasHeader
        ? top + headerFooterOffsetPt(layout.headerHeightPt, layout.headerGapPt, layout.headerDynamicSpacing === true, contentPt?.header)
        : top,
      right: layout.margins.right ?? d.marginsPt.right,
      bottom: hasFooter
        ? bottom + headerFooterOffsetPt(layout.footerHeightPt, layout.footerGapPt, layout.footerDynamicSpacing === true, contentPt?.footer)
        : bottom,
      left: layout.margins.left ?? d.marginsPt.left,
    },
    headerDistancePt: hasHeader ? top : d.headerDistancePt,
    footerDistancePt: hasFooter ? bottom : d.footerDistancePt,
    columns: layout.columns,
    ...(layout.columnGapPt !== undefined ? { columnGapPt: layout.columnGapPt } : {}),
    ...(layout.columnRule ? { columnRule: true } : {}),
    differentFirstPage: master?.headerFirst !== undefined || master?.footerFirst !== undefined,
    evenAndOddHeaders: master?.headerLeft !== undefined || master?.footerLeft !== undefined,
    ...(layout.pageNumberStart !== undefined ? { pageNumberStart: layout.pageNumberStart } : {}),
    ...(layout.lineGridMode !== undefined && layout.lineGridPitchPt !== undefined
      ? { lineGridMode: layout.lineGridMode, lineGridPitchPt: layout.lineGridPitchPt }
      : {}),
    ...(defaultTabStopPt !== undefined && defaultTabStopPt > 0 ? { defaultTabStopPt } : {}),
  };
}

// ---------------------------------------------------------------------------
// Style sheet
// ---------------------------------------------------------------------------

export type StyleScope = 'content' | 'styles';

const key = (family: string, name: string): string => `${family}\u0000${name}`;

function parseGradientDef(el: XmlElement, themeColors: ReadonlyMap<string, string>): OdfGradientDef | undefined {
  const name = dr(el, 'name');
  if (name === undefined || name === '') return undefined;
  const styleRaw = dr(el, 'style') ?? 'linear';
  const style: OdfGradientDef['style'] =
    styleRaw === 'axial' || styleRaw === 'radial' || styleRaw === 'ellipsoid' || styleRaw === 'square' || styleRaw === 'rectangular'
      ? styleRaw
      : 'linear';

  const startRaw = sanitizeCssColor(dr(el, 'start-color'));
  const endRaw = sanitizeCssColor(dr(el, 'end-color'));
  const startColor = startRaw !== undefined ? applyIntensity(startRaw, dr(el, 'start-intensity')) : undefined;
  const endColor = endRaw !== undefined ? applyIntensity(endRaw, dr(el, 'end-intensity')) : undefined;
  const angleDeg = parseOdfAngleDeg(dr(el, 'angle')) ?? 0;
  const cxRatio = parseOdfPercent(dr(el, 'cx')) ?? 0.5;
  const cyRatio = parseOdfPercent(dr(el, 'cy')) ?? 0.5;
  const borderRatio = parseOdfPercent(dr(el, 'border')) ?? 0;
  const cxPct = Math.max(0, Math.min(100, Math.round(cxRatio * 100)));
  const cyPct = Math.max(0, Math.min(100, Math.round(cyRatio * 100)));
  const borderPct = Math.max(0, Math.min(100, Math.round(borderRatio * 100)));

  const stops: OdfGradientStop[] = [];
  for (const childEl of el.children) {
    if (childEl.type !== 'element') continue;
    if ((childEl.ns === LOEXT_NS || childEl.ns === ODF_NS.draw) && childEl.localName === 'gradient-stop') {
      const offRaw = sv(childEl, 'offset') ?? getAttr(childEl, null, 'offset');
      let off = 0;
      if (offRaw !== undefined) {
        const pct = parseOdfPercent(offRaw);
        off = pct !== undefined ? pct : Number.parseFloat(offRaw);
        if (!Number.isFinite(off)) off = 0;
      }
      off = Math.max(0, Math.min(1, off));
      const cType = lx(childEl, 'color-type');
      const cVal = lx(childEl, 'color-value') ?? sv(childEl, 'stop-color');
      const color =
        cType === 'theme' && cVal !== undefined
          ? (themeColors.get(cVal) ?? themeColors.get(cVal.toLowerCase()))
          : sanitizeCssColor(cVal);
      if (color !== undefined) stops.push({ offset: off, color });
    }
  }

  let css = '';
  if (stops.length >= 2) {
    const list = stops.map((s) => `${s.color} ${Number((s.offset * 100).toFixed(1))}%`).join(', ');
    css =
      style === 'radial' || style === 'ellipsoid' || style === 'square' || style === 'rectangular'
        ? `radial-gradient(at ${cxPct}% ${cyPct}%, ${list})`
        : `linear-gradient(${Number(angleDeg.toFixed(2))}deg, ${list})`;
  } else if (startColor !== undefined && endColor !== undefined) {
    if (style === 'axial') {
      css = `linear-gradient(${Number(angleDeg.toFixed(2))}deg, ${endColor} 0%, ${startColor} 50%, ${endColor} 100%)`;
    } else if (style === 'radial' || style === 'ellipsoid' || style === 'square' || style === 'rectangular') {
      css = `radial-gradient(at ${cxPct}% ${cyPct}%, ${startColor} 0%, ${endColor} ${100 - borderPct}%)`;
    } else {
      css = `linear-gradient(${Number(angleDeg.toFixed(2))}deg, ${startColor} ${borderPct}%, ${endColor} 100%)`;
    }
  } else if (startColor !== undefined || endColor !== undefined) {
    const only = startColor ?? endColor ?? '#000000';
    css = `linear-gradient(${Number(angleDeg.toFixed(2))}deg, ${only} 0%, ${only} 100%)`;
  } else {
    return undefined;
  }

  return {
    name,
    style,
    ...(startColor !== undefined ? { startColor } : {}),
    ...(endColor !== undefined ? { endColor } : {}),
    angleDeg,
    cxPct,
    cyPct,
    borderPct,
    stops,
    css,
  };
}

function parseOpacityDef(el: XmlElement): OdfOpacityDef | undefined {
  const name = dr(el, 'name');
  if (name === undefined || name === '') return undefined;
  const start = Math.max(0, Math.min(1, parseOdfPercent(dr(el, 'start')) ?? 1));
  const end = Math.max(0, Math.min(1, parseOdfPercent(dr(el, 'end')) ?? 1));
  const style = dr(el, 'style') ?? 'linear';
  return { name, start, end, style };
}

function parseHatchDef(el: XmlElement): OdfHatchDef | undefined {
  const name = dr(el, 'name');
  if (name === undefined || name === '') return undefined;
  const styleRaw = dr(el, 'style');
  const style: OdfHatchDef['style'] = styleRaw === 'double' || styleRaw === 'triple' ? styleRaw : 'single';
  const color = sanitizeCssColor(dr(el, 'color'));
  const distancePt = parseOdfLengthPt(dr(el, 'distance'));
  const rotation = dr(el, 'rotation');
  const rotationDeg = rotation !== undefined ? (parseOdfAngleDeg(rotation) ?? 0) : undefined;
  return {
    name,
    style,
    ...(color !== undefined ? { color } : {}),
    ...(distancePt !== undefined ? { distancePt } : {}),
    ...(rotationDeg !== undefined ? { rotationDeg } : {}),
  };
}

function parseFillImageDef(el: XmlElement): OdfFillImageDef | undefined {
  const name = dr(el, 'name');
  if (name === undefined || name === '') return undefined;
  const href = getAttr(el, ODF_NS.xlink, 'href');
  const binEl = childElements(el, ODF_NS.office, 'binary-data')[0];
  const binaryBase64 = binEl !== undefined ? binEl.children.filter((c) => c.type === 'text').map((c) => c.text).join('').trim() : undefined;
  return {
    name,
    ...(href !== undefined && href !== '' ? { href } : {}),
    ...(binaryBase64 !== undefined && binaryBase64 !== '' ? { binaryBase64 } : {}),
  };
}

function parseLoextTheme(el: XmlElement, themeColors: Map<string, string>): void {
  for (const tc of childElements(el, LOEXT_NS, 'theme-colors')) {
    for (const c of childElements(tc, LOEXT_NS, 'color')) {
      const name = lx(c, 'name') ?? getAttr(c, null, 'name');
      const hex = sanitizeCssColor(lx(c, 'color') ?? getAttr(c, null, 'color'));
      if (name !== undefined && name !== '' && hex !== undefined) {
        themeColors.set(name, hex);
        themeColors.set(name.toLowerCase(), hex);
      }
    }
  }
}

export class OdfStyleSheet {
  readonly fontFamilies = new Map<string, string>();
  readonly fonts: FontDescriptor[] = [];
  readonly pageLayouts = new Map<string, PageLayoutDef>();
  readonly masterPages = new Map<string, MasterPageDef>();
  readonly gradients = new Map<string, OdfGradientDef>();
  readonly opacities = new Map<string, OdfOpacityDef>();
  readonly hatches = new Map<string, OdfHatchDef>();
  readonly fillImages = new Map<string, OdfFillImageDef>();
  readonly themeColors = new Map<string, string>();
  /** Style names that participate in a `style:parent-style-name` cycle. */
  readonly cycleIds = new Set<string>();
  outlineStyle?: ListStyleDef;

  private readonly named = new Map<string, OdfStyle>();
  private readonly autoStyles = new Map<string, OdfStyle>();
  private readonly autoContent = new Map<string, OdfStyle>();
  private readonly defaults = new Map<string, OdfStyleProps>();
  private readonly namedLists = new Map<string, ListStyleDef>();
  private readonly autoStylesLists = new Map<string, ListStyleDef>();
  private readonly autoContentLists = new Map<string, ListStyleDef>();
  private readonly cache = new Map<string, OdfStyleProps>();
  private readonly fontNames = new Set<string>();

  /** Reads `office:font-face-decls` of a document root. */
  parseFontDecls(root: XmlElement): void {
    for (const decls of childElements(root, ODF_NS.office, 'font-face-decls')) {
      for (const face of childElements(decls, ODF_NS.style, 'font-face')) {
        const name = st(face, 'name');
        if (name === undefined || name === '' || this.fontNames.has(name)) continue;
        this.fontNames.add(name);
        const rawFamily = sv(face, 'font-family');
        const stripped = rawFamily !== undefined ? stripQuotes(rawFamily) : '';
        const family = stripped !== '' ? stripped : name;
        this.fontFamilies.set(name, family);
        const decodedFont = decodeOdfStyleName(name);
        if (decodedFont !== name && !this.fontFamilies.has(decodedFont)) this.fontFamilies.set(decodedFont, family);
        const generic = GENERIC[st(face, 'font-family-generic') ?? ''];
        const pitch = st(face, 'font-pitch');
        const panose = sv(face, 'panose-1');
        this.fonts.push({
          name: family,
          ...(family !== name ? { altNames: [name] } : {}),
          ...(generic !== undefined ? { genericFamily: generic } : {}),
          ...(pitch === 'fixed' || pitch === 'variable' ? { pitch } : {}),
          ...(panose !== undefined && panose.trim() !== '' ? { panose1: panose.trim() } : {}),
        });
      }
    }
  }

  /**
   * Reads `office:styles`, `office:automatic-styles` and `office:master-styles`.
   * `part` decides which automatic-style scope receives the styles.
   */
  parseStyles(root: XmlElement, part: StyleScope): void {
    for (const container of childElements(root, ODF_NS.office)) {
      const lname = container.localName;
      if (lname === 'styles') this.readContainer(container, this.named, this.namedLists, true);
      else if (lname === 'automatic-styles') {
        if (part === 'styles') this.readContainer(container, this.autoStyles, this.autoStylesLists, false);
        else this.readContainer(container, this.autoContent, this.autoContentLists, false);
      } else if (lname === 'master-styles' && part === 'styles') {
        for (const mp of childElements(container, ODF_NS.style, 'master-page')) {
          const name = st(mp, 'name');
          if (name === undefined) continue;
          const layoutName = st(mp, 'page-layout-name');
          const pick = (n: string): XmlElement | undefined => {
            const el = childElements(mp, ODF_NS.style, n)[0];
            return el !== undefined && st(el, 'display') !== 'false' ? el : undefined;
          };
          const header = pick('header');
          const footer = pick('footer');
          const headerLeft = pick('header-left');
          const footerLeft = pick('footer-left');
          const headerFirst = pick('header-first');
          const footerFirst = pick('footer-first');
          const master: MasterPageDef = {
            name,
            ...(layoutName !== undefined ? { layoutName } : {}),
            ...(header !== undefined ? { header } : {}),
            ...(footer !== undefined ? { footer } : {}),
            ...(headerLeft !== undefined ? { headerLeft } : {}),
            ...(footerLeft !== undefined ? { footerLeft } : {}),
            ...(headerFirst !== undefined ? { headerFirst } : {}),
            ...(footerFirst !== undefined ? { footerFirst } : {}),
          };
          // §19.476: cite the master by `style:name` or its decoded / display spelling.
          for (const alias of odfStyleNameKeys(name, st(mp, 'display-name'))) {
            if (alias === name || !this.masterPages.has(alias)) this.masterPages.set(alias, master);
          }
        }
      }
    }
  }

  private readContainer(
    container: XmlElement,
    styles: Map<string, OdfStyle>,
    lists: Map<string, ListStyleDef>,
    allowDefaults: boolean,
  ): void {
    // Pass 1: theme colors & drawing declarations (gradients/opacities/hatches/fill-images) before styles so complex colors resolve.
    for (const el of container.children) {
      if (el.type !== 'element') continue;
      if (el.ns === LOEXT_NS && el.localName === 'theme') {
        parseLoextTheme(el, this.themeColors);
      } else if (el.ns === ODF_NS.draw) {
        if (el.localName === 'gradient') {
          const g = parseGradientDef(el, this.themeColors);
          if (g !== undefined) this.gradients.set(g.name, g);
        } else if (el.localName === 'opacity') {
          const op = parseOpacityDef(el);
          if (op !== undefined) this.opacities.set(op.name, op);
        } else if (el.localName === 'hatch') {
          const h = parseHatchDef(el);
          if (h !== undefined) this.hatches.set(h.name, h);
        } else if (el.localName === 'fill-image') {
          const img = parseFillImageDef(el);
          if (img !== undefined) this.fillImages.set(img.name, img);
        }
      }
    }
    // Pass 2: styles, defaults, list-styles, page-layouts.
    for (const el of container.children) {
      if (el.type !== 'element' || (el.ns !== ODF_NS.style && el.ns !== ODF_NS.text)) continue;
      if (el.ns === ODF_NS.style && el.localName === 'style') {
        const name = st(el, 'name');
        const family = st(el, 'family');
        if (name === undefined || family === undefined) continue;
        const parent = st(el, 'parent-style-name');
        const props = propsFromStyleElement(el, this.fontFamilies, this.themeColors);
        const style: OdfStyle = {
          family,
          name,
          ...(parent !== undefined && parent !== '' ? { parentName: parent } : {}),
          ...props,
        };
        // §19.476 `style:name` / `style:display-name`: index every spelling of this style.
        for (const alias of odfStyleNameKeys(name, st(el, 'display-name'))) {
          const k = key(family, alias);
          if (alias === name || !styles.has(k)) styles.set(k, style);
        }
      } else if (el.ns === ODF_NS.style && el.localName === 'default-style' && allowDefaults) {
        const family = st(el, 'family');
        if (family !== undefined) this.defaults.set(family, propsFromStyleElement(el, this.fontFamilies, this.themeColors));
      } else if (el.ns === ODF_NS.text && el.localName === 'list-style') {
        const name = st(el, 'name');
        if (name !== undefined) {
          const list = parseListStyle(el, name, this.fontFamilies, this.themeColors);
          for (const alias of odfStyleNameKeys(name, st(el, 'display-name'))) {
            if (alias === name || !lists.has(alias)) lists.set(alias, list);
          }
        }
      } else if (el.ns === ODF_NS.text && el.localName === 'outline-style') {
        const name = st(el, 'name') ?? '__outline__';
        this.outlineStyle = parseListStyle(el, name, this.fontFamilies, this.themeColors);
      } else if (el.ns === ODF_NS.style && el.localName === 'page-layout') {
        const name = st(el, 'name');
        if (name !== undefined) {
          const layout = parsePageLayout(el, name);
          for (const alias of odfStyleNameKeys(name, st(el, 'display-name'))) {
            if (alias === name || !this.pageLayouts.has(alias)) this.pageLayouts.set(alias, layout);
          }
        }
      }
    }
  }

  private lookup(family: string, name: string, scope: StyleScope, preferNamed: boolean): OdfStyle | undefined {
    const auto = scope === 'content' ? this.autoContent : this.autoStyles;
    for (const alias of odfStyleNameKeys(name)) {
      const k = key(family, alias);
      const found = preferNamed ? (this.named.get(k) ?? auto.get(k)) : (auto.get(k) ?? this.named.get(k));
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /**
   * Common paragraph style used by `style:contextual-spacing` (ODF 1.3 §20.251 / 1.4 §20.255):
   * the nearest named ancestor that itself evaluates `style:contextual-spacing` as true
   * (`style:parent-style-name`). Walking through a named style that does not carry the
   * attribute (typically `Standard`) is not a match — automatic children of that style
   * compare by their applied `text:style-name` instead.
   */
  paragraphCommonStyleName(name: string | undefined, scope: StyleScope): string {
    if (name === undefined || name === '') return '';
    const applied = name;
    const seen = new Set<string>();
    let current = this.lookup('paragraph', name, scope, false);
    while (current !== undefined) {
      if (seen.has(current.name)) break;
      seen.add(current.name);
      if (this.named.has(key('paragraph', current.name))) {
        const props = this.resolve('paragraph', current.name, scope);
        if (props.para.set.contextualSpacing === true) return current.name;
      }
      current = current.parentName === undefined ? undefined : this.lookup('paragraph', current.parentName, scope, true);
    }
    return applied;
  }

  /** Looks up a list style by name (automatic styles of the scope first). */
  listStyle(name: string | undefined, scope: StyleScope): ListStyleDef | undefined {
    if (name === undefined) return undefined;
    const auto = scope === 'content' ? this.autoContentLists : this.autoStylesLists;
    for (const alias of odfStyleNameKeys(name)) {
      const found = auto.get(alias) ?? this.namedLists.get(alias);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  /**
   * Resolves a style: the family's default style, then each ancestor from the root down to
   * the style itself. `style:parent-style-name` cycles are broken and recorded in `cycleIds`.
   */
  resolve(family: string, name: string | undefined, scope: StyleScope): OdfStyleProps {
    const cacheKey = `${scope}\u0000${family}\u0000${name ?? ''}`;
    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) return cached;

    let result: OdfStyleProps = this.defaults.get(family) ?? EMPTY_PROPS;
    if (name !== undefined && name !== '') {
      const chain: OdfStyle[] = [];
      const seen = new Set<string>();
      let current = this.lookup(family, name, scope, false);
      while (current !== undefined) {
        if (seen.has(current.name)) {
          this.cycleIds.add(`${family}:${current.name}`);
          break;
        }
        seen.add(current.name);
        chain.push(current);
        current = current.parentName === undefined ? undefined : this.lookup(family, current.parentName, scope, true);
      }
      for (let i = chain.length - 1; i >= 0; i--) result = mergeProps(result, chain[i] as OdfStyle);
    }
    this.cache.set(cacheKey, result);
    return result;
  }

  /** Default master page: the first declared one. */
  get defaultMasterPage(): MasterPageDef | undefined {
    return this.masterPages.values().next().value;
  }

  /** Default document language from the default paragraph style. */
  get defaultLanguage(): string | undefined {
    return this.defaults.get('paragraph')?.text.set.language;
  }

  /** Default tab-stop interval in pt from the default paragraph style (`style:tab-stop-distance`). */
  get defaultTabStopPt(): number | undefined {
    return this.defaults.get('paragraph')?.tabStopDistancePt;
  }
}
