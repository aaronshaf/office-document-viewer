import type {
  BorderEdge,
  BoxBorders,
  BoxSpacingPt,
  ParagraphPaginationHints,
  ParagraphStyle,
  RunStyle,
  TabStop,
  TableBlock,
  TextAlignment,
} from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, parseXml, type XmlElement } from '../../xml/parser.js';
import { resolveColor, type Theme } from '../ooxml/theme.js';
import { clampBorderEighths, eighthsOfPointToPt, halfPointsToPt, parseIntAttr, parseOnOffToken, parseToggleAttr, twipsToPt, type ToggleValue } from '../ooxml/units.js';
import { wAttr, wChild, wChildren, wVal } from '../ooxml/wml.js';
import { sanitizeCssColor } from '../../security/sanitize.js';
import { resolveTrackedFormatValue } from './modern.js';

// ---------------------------------------------------------------------------
// Property models (mutable, sparse; later layers override earlier ones)
// ---------------------------------------------------------------------------

export type Toggle = ToggleValue;

export interface RunProps {
  styleId?: string;
  fontFamily?: string;
  eastAsiaFont?: string;
  csFont?: string;
  fontSizePt?: number;
  /** `w:szCs` (§17.3.2.38): complex-script font size in pt. */
  fontSizeCsPt?: number;
  bold?: Toggle;
  italic?: Toggle;
  /** `w:bCs` (§17.3.2.2): complex-script bold. */
  boldCs?: Toggle;
  /** `w:iCs` (§17.3.2.17): complex-script italic. */
  italicCs?: Toggle;
  strike?: Toggle;
  dstrike?: Toggle;
  caps?: Toggle;
  smallCaps?: Toggle;
  hidden?: Toggle;
  /** `w:webHidden` (§17.3.2.44): hidden in web-layout view only, preserved in print/page-sheet layout. */
  webHidden?: Toggle;
  underline?: NonNullable<RunStyle['underline']>;
  /** `w:u/@w:color` as `#rrggbb` (themed colors resolved), or `'auto'` (dropped in `toRunStyle` after overriding inherited colour). */
  underlineColor?: string;
  /** `w:spacing/@w:val` (§17.3.2.35) in pt, clamped to -10..100; 0 is kept so direct formatting can cancel a style value. */
  letterSpacingPt?: number;
  verticalAlign?: NonNullable<RunStyle['verticalAlign']>;
  /** `RRGGBB` hex, or the literal `'auto'`. */
  color?: string;
  /** `RRGGBB` hex from `w:shd`. */
  backgroundColor?: string;
  /** CSS color for `w:highlight`. */
  highlight?: string;
  border?: BorderEdge;
  /** `w:lang/@w:val` (§17.3.2.20): BCP-47 tag of Latin / default text. */
  language?: string;
  /** `w:lang/@w:bidi`: BCP-47 tag of complex-script (RTL) text. */
  languageCs?: string;
  /** `w:lang/@w:eastAsia`: BCP-47 tag of East Asian text. */
  languageEa?: string;
  direction?: 'ltr' | 'rtl';
  /** `w:position` in pt (half-points / 2); positive raises the run. 0 is kept so direct formatting can cancel a style shift. */
  baselineShiftPt?: number;
  /** `w:w/@w:val` (§17.3.2.43) horizontal scale in percent, clamped to 10..600. 100 is kept so direct formatting can cancel a style scale. */
  textScalePct?: number;
  /** `w:shadow` (§17.3.2.31). */
  shadow?: Toggle;
  /** `w:outline` (§17.3.2.23). */
  outline?: Toggle;
  /** `w:emboss` (§17.3.2.10). */
  emboss?: Toggle;
  /** `w:imprint` (§17.3.2.17). */
  imprint?: Toggle;
  /** `w:em/@w:val` (§17.3.2.9); `'none'` is kept so a later layer can cancel an inherited mark. */
  emphasisMark?: NonNullable<RunStyle['emphasisMark']> | 'none';
  /** `w:kern/@w:val` (§17.3.2.19) in pt (half-points / 2, clamped to 0..1638); 0 is kept so a later layer can disable inherited kerning. */
  kerningPt?: number;
}

/** `w:pBdr`: the four box edges plus `w:between` (§17.3.1.5), the rule drawn between consecutive bordered paragraphs. */
export type ParaBorders = { -readonly [K in keyof BoxBorders]?: BorderEdge } & { between?: BorderEdge };

export interface NumPr {
  numId?: string;
  ilvl?: number;
}

export interface ParaProps {
  styleId?: string;
  alignment?: TextAlignment;
  spaceBeforePt?: number;
  spaceAfterPt?: number;
  /**
   * ECMA-376 §17.3.1.33: `true` when `beforeAutospacing` is on; `false` when explicitly cleared.
   * Absent means this layer did not mention autospacing (inherited auto still wins over a bare `w:before`).
   */
  beforeAutospacing?: boolean;
  /** Same as `beforeAutospacing` for `w:after` / `afterAutospacing`. */
  afterAutospacing?: boolean;
  lineHeight?: number;
  lineHeightRule?: NonNullable<ParagraphStyle['lineHeightRule']>;
  /** `w:spacing/@w:line` in pt when `lineHeightRule` is `exact` / `atLeast`. */
  lineHeightPt?: number;
  indentLeftPt?: number;
  indentRightPt?: number;
  firstLineIndentPt?: number;
  /** `RRGGBB` hex. */
  backgroundColor?: string;
  borders?: ParaBorders;
  direction?: 'ltr' | 'rtl';
  /** Zero-based outline level (0..8); 9 means body text. */
  outlineLevel?: number;
  keepNext?: boolean;
  keepLines?: boolean;
  pageBreakBefore?: boolean;
  widowControl?: boolean;
  /** `w:contextualSpacing`. */
  contextualSpacing?: boolean;
  /** `w:framePr` drop cap: height in lines. */
  dropCapLines?: number;
  /** `w:suppressAutoHyphens` (§17.3.1.37). */
  suppressHyphens?: boolean;
  /** `w:textAlignment` (§17.3.1.39). */
  textVerticalAlign?: NonNullable<ParagraphStyle['textVerticalAlign']>;
  /** `w:snapToGrid` (§17.3.1.32). */
  snapToGrid?: boolean;
  /** `w:wordWrap` (§17.3.1.45): `false` allows mid-word line breaks; `true` is Word's default. */
  wordWrap?: boolean;
  /** `w:suppressLineNumbers` (§17.3.1.38). */
  suppressLineNumbers?: boolean;
  numPr?: NumPr;
  /** Keyed by position; `clear` entries cancel inherited stops and are dropped by `toParagraphStyle`. */
  tabStops?: ParaTab[];
}

export interface ParaTab {
  positionPt: number;
  alignment: TabStop['alignment'] | 'clear';
  leader?: NonNullable<TabStop['leader']>;
}

export interface TableBorders {
  top?: BorderEdge;
  right?: BorderEdge;
  bottom?: BorderEdge;
  left?: BorderEdge;
  insideH?: BorderEdge;
  insideV?: BorderEdge;
  /** `w:tl2br` (top-left → bottom-right); `w:tcBorders` only. */
  diagonalDown?: BorderEdge;
  /** `w:tr2bl` (top-right → bottom-left); `w:tcBorders` only. */
  diagonalUp?: BorderEdge;
}

export interface ConditionalFormat {
  backgroundColor?: string;
  borders?: TableBorders;
  rPr: RunProps;
  pPr: ParaProps;
}

export interface TableStyleProps {
  borders?: TableBorders;
  cellMarginPt?: Partial<BoxSpacingPt>;
  backgroundColor?: string;
  /** `w:tblStyleRowBandSize` (§17.4.60): rows per horizontal band, >= 1. */
  rowBandSize?: number;
  /** `w:tblStyleColBandSize` (§17.4.59): columns per vertical band, >= 1. */
  colBandSize?: number;
  /** `w:tblLayout/@w:type` (§17.4.57). */
  layout?: NonNullable<TableBlock['layout']>;
  /** `w:tblPr/w:bidiVisual` (§17.4.6); explicit `false` lets a derived style cancel an inherited `true`. */
  bidiVisual?: boolean;
  /** `w:tblPr/w:tblInd` (§17.4.51) in pt; signed dxa, including negative hanging-into-margin indents. */
  indentPt?: number;
  /** `w:tblPr/w:jc` / `w:tblJc` (§17.4.28). */
  alignment?: NonNullable<TableBlock['alignment']>;
  /** `w:tblPr/w:tblW` (§17.4.63) absolute preferred width in pt. */
  widthPt?: number;
  /** `w:tblPr/w:tblW` (§17.4.63) preferred width as 0..100 percent. */
  widthPct?: number;
  /** `w:tblPr/w:tblCellSpacing` (§17.4.45) in pt. */
  cellSpacingPt?: number;
  /** Keyed by `w:tblStylePr/@w:type`: `firstRow`, `lastRow`, `firstCol`, `lastCol`, `band1Horz`, `band2Horz`, `band1Vert`, `band2Vert`. */
  conditional: Map<string, ConditionalFormat>;
}

export interface StyleDef {
  readonly id: string;
  readonly type: 'paragraph' | 'character' | 'table' | 'numbering';
  readonly name?: string;
  readonly basedOn?: string;
  /** `w:link`: id of the paired paragraph/character style that mirrors this one. */
  readonly link?: string;
  readonly isDefault: boolean;
  readonly pPr: ParaProps;
  readonly rPr: RunProps;
  readonly table?: TableStyleProps;
}

export interface StyleSheet {
  readonly docDefaults: { readonly pPr: ParaProps; readonly rPr: RunProps };
  readonly styles: ReadonlyMap<string, StyleDef>;
  readonly defaultParagraphStyleId?: string;
  readonly defaultCharacterStyleId?: string;
  readonly defaultTableStyleId?: string;
  /** Style ids discovered to participate in `basedOn` cycles (filled lazily). */
  readonly cycleIds: Set<string>;
  /** @internal */
  readonly chainCache: Map<string, StyleDef[]>;
}

export interface ThemeCtx {
  readonly theme: Theme | undefined;
}

// ---------------------------------------------------------------------------
// Low-level property parsers
// ---------------------------------------------------------------------------

const HIGHLIGHT_COLORS: Readonly<Record<string, string>> = {
  black: '#000000',
  blue: '#0000ff',
  cyan: '#00ffff',
  darkBlue: '#000080',
  darkCyan: '#008080',
  darkGray: '#808080',
  darkGreen: '#008000',
  darkMagenta: '#800080',
  darkRed: '#800000',
  darkYellow: '#808000',
  green: '#00ff00',
  lightGray: '#c0c0c0',
  magenta: '#ff00ff',
  red: '#ff0000',
  white: '#ffffff',
  yellow: '#ffff00',
};

function parseUnderline(val: string | undefined): RunProps['underline'] | undefined {
  switch (val) {
    case undefined:
      return 'single';
    case 'none':
      return 'none';
    case 'double':
      return 'double';
    case 'dotted':
    case 'dottedHeavy':
      return 'dotted';
    case 'dash':
    case 'dashedHeavy':
    case 'dashLong':
    case 'dashLongHeavy':
    case 'dotDash':
    case 'dashDotHeavy':
    case 'dotDotDash':
    case 'dashDotDotHeavy':
      return 'dashed';
    case 'wave':
    case 'wavyHeavy':
    case 'wavyDouble':
      return 'wave';
    default:
      return 'single';
  }
}

function colorOf(el: XmlElement | undefined, theme: Theme | undefined): string | undefined {
  if (el === undefined) return undefined;
  return resolveColor(theme, {
    val: wAttr(el, 'val'),
    themeColor: wAttr(el, 'themeColor'),
    themeTint: wAttr(el, 'themeTint'),
    themeShade: wAttr(el, 'themeShade'),
  });
}

/** Resolves a `w:color` / `w:fill`-style attribute triple to `RRGGBB`; `undefined` when absent or `auto`. */
function shadingChannel(shd: XmlElement, theme: Theme | undefined, attr: 'color' | 'fill'): string | undefined {
  const cap = attr === 'color' ? 'Color' : 'Fill';
  const hex = resolveColor(theme, {
    val: wAttr(shd, attr),
    themeColor: wAttr(shd, `theme${cap}`),
    themeTint: wAttr(shd, `theme${cap}Tint`),
    themeShade: wAttr(shd, `theme${cap}Shade`),
  });
  return hex === undefined || hex === 'auto' ? undefined : hex;
}

function rgbOf(hex: string): [number, number, number] | undefined {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (m === null) return undefined;
  const n = Number.parseInt(m[1] as string, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * `w:shd` fill as `RRGGBB`; `undefined` when absent, `auto`, or no fill.
 *
 * §17.3.1.31 pattern shading: `pct5`…`pct95` blend the foreground pattern colour (`w:color`, default black) over the
 * background (`w:fill`, default white) in proportion to the percentage; `solid` paints `w:color` (falling back to
 * `w:fill` when no explicit foreground is given).
 */
export function parseShadingFill(shd: XmlElement | undefined, theme: Theme | undefined): string | undefined {
  if (shd === undefined) return undefined;
  const pattern = wAttr(shd, 'val');
  if (pattern === 'nil') return undefined;
  const fill = shadingChannel(shd, theme, 'fill');
  const pct = pattern === undefined ? null : /^pct(\d{1,3})$/.exec(pattern);
  if (pct !== null) {
    const ratio = Math.min(100, Number(pct[1])) / 100;
    const fg = rgbOf(shadingChannel(shd, theme, 'color') ?? '000000');
    const bg = rgbOf(fill ?? 'FFFFFF');
    if (fg !== undefined && bg !== undefined) {
      return [0, 1, 2]
        .map((i) => Math.round((fg[i] as number) * ratio + (bg[i] as number) * (1 - ratio)).toString(16).padStart(2, '0'))
        .join('')
        .toUpperCase();
    }
  } else if (pattern === 'solid') {
    return shadingChannel(shd, theme, 'color') ?? fill;
  }
  return fill;
}

/** Parses a single border element (`w:top`, `w:left`, …). */
export function parseBorderEdge(el: XmlElement, theme: Theme | undefined): BorderEdge {
  const val = wAttr(el, 'val') ?? 'single';
  let style: BorderEdge['style'];
  switch (val) {
    case 'nil':
    case 'none':
      style = 'none';
      break;
    case 'double':
    case 'triple':
    case 'thinThickSmallGap':
    case 'thickThinSmallGap':
      style = 'double';
      break;
    case 'dotted':
      style = 'dotted';
      break;
    case 'dashed':
    case 'dashSmallGap':
    case 'dotDash':
    case 'dotDotDash':
      style = 'dashed';
      break;
    case 'thick':
      style = 'thick';
      break;
    default:
      style = 'single';
  }
  const sz = parseIntAttr(el, 'sz');
  const color = resolveColor(theme, {
    val: wAttr(el, 'color'),
    themeColor: wAttr(el, 'themeColor'),
    themeTint: wAttr(el, 'themeTint'),
    themeShade: wAttr(el, 'themeShade'),
  });
  const hex = color === undefined || color === 'auto' ? undefined : color;
  const css = hex === undefined ? undefined : sanitizeCssColor(hex);
  // §17.3.1.2: `w:space` is the offset in whole points (0..31); `w:shadow` is an on/off toggle.
  const space = parseIntAttr(el, 'space');
  const spacePt = space === undefined ? 0 : Math.min(31, Math.max(0, space));
  const shadow = isOnAttr(wAttr(el, 'shadow'));
  return {
    style,
    widthPt: style === 'none' ? 0 : eighthsOfPointToPt(clampBorderEighths(sz ?? 4)),
    ...(css !== undefined ? { color: css } : {}),
    ...(spacePt > 0 ? { spacePt } : {}),
    ...(shadow ? { shadow: true } : {}),
  };
}

/** Parses `w:pBdr`-style containers (top/left/bottom/right plus start/end aliases). */
export function parseBoxBorders(el: XmlElement | undefined, theme: Theme | undefined): ParaBorders | undefined {
  if (el === undefined) return undefined;
  const out: ParaBorders = {};
  for (const child of childElements(el, NS.w)) {
    const edge = parseBorderEdge(child, theme);
    switch (child.localName) {
      case 'top':
        out.top = edge;
        break;
      case 'bottom':
        out.bottom = edge;
        break;
      case 'left':
      case 'start':
        out.left = edge;
        break;
      case 'right':
      case 'end':
        out.right = edge;
        break;
      case 'between':
        out.between = edge;
        break;
      default:
        break;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Parses `w:tblBorders` / `w:tcBorders` including `insideH` / `insideV`. */
export function parseTableBorders(el: XmlElement | undefined, theme: Theme | undefined): TableBorders | undefined {
  if (el === undefined) return undefined;
  const out: TableBorders = {};
  for (const child of childElements(el, NS.w)) {
    const edge = parseBorderEdge(child, theme);
    switch (child.localName) {
      case 'top':
        out.top = edge;
        break;
      case 'bottom':
        out.bottom = edge;
        break;
      case 'left':
      case 'start':
        out.left = edge;
        break;
      case 'right':
      case 'end':
        out.right = edge;
        break;
      case 'insideH':
        out.insideH = edge;
        break;
      case 'insideV':
        out.insideV = edge;
        break;
      case 'tl2br':
        out.diagonalDown = edge;
        break;
      case 'tr2bl':
        out.diagonalUp = edge;
        break;
      default:
        break;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Parses a `w:tblCellMar` / `w:tcMar` container. ECMA-376 §17.4.9 / §17.4.43: `CT_TblWidth` dxa (or omitted type) in twips; `nil` is 0; `pct`/`auto` are not cell padding. */
export function parseCellMargins(el: XmlElement | undefined): Partial<BoxSpacingPt> | undefined {
  if (el === undefined) return undefined;
  const out: { -readonly [K in keyof BoxSpacingPt]?: number } = {};
  for (const child of childElements(el, NS.w)) {
    const type = wAttr(child, 'type');
    let pt: number;
    if (type === 'nil') {
      pt = 0;
    } else if (type !== undefined && type !== 'dxa') {
      // §17.18.90 ST_TblWidth: pct/auto are preferred-width hints, not tcMar padding.
      continue;
    } else {
      const w = parseIntAttr(child, 'w');
      if (w === undefined) continue;
      pt = twipsToPt(w);
    }
    switch (child.localName) {
      case 'top':
        out.top = pt;
        break;
      case 'bottom':
        out.bottom = pt;
        break;
      case 'left':
      case 'start':
        out.left = pt;
        break;
      case 'right':
      case 'end':
        out.right = pt;
        break;
      default:
        break;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const BCP47_TAG = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

/** A `w:lang` attribute as a BCP-47 tag (`en`, `en-US`, `zh-Hant-TW`); `undefined` for anything malformed (`x-none`, `""`, injection payloads). */
export function sanitizeLanguageTag(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const tag = raw.trim();
  return tag.length <= 35 && BCP47_TAG.test(tag) ? tag : undefined;
}

export interface ParsePropsOptions {
  /** When true, nested `w:rPrChange` / `w:pPrChange` snapshots override outer accepted values. */
  readonly showOriginal?: boolean;
  /**
   * HTML paragraph auto-spacing in pt (§17.3.1.33). Defaults to 14pt; 5pt (100 twips) when
   * `w:doNotUseHTMLParagraphAutoSpacing` is set. Live `parseDocx` injects this via `beginLiveDocxParse`.
   */
  readonly htmlAutoSpacingPt?: number;
}

/** Word/LibreOffice HTML auto spacing (280 twips). */
export const HTML_PARAGRAPH_AUTO_SPACING_PT = 14;
/** Compat auto spacing when `w:doNotUseHTMLParagraphAutoSpacing` is on (100 twips). */
export const HTML_PARAGRAPH_AUTO_SPACING_COMPAT_PT = 5;

interface LiveDocxParseState {
  htmlAutoSpacingPt: number;
  showOriginal: boolean;
}

const defaultLiveParse: LiveDocxParseState = {
  htmlAutoSpacingPt: HTML_PARAGRAPH_AUTO_SPACING_PT,
  showOriginal: false,
};

let liveParse: LiveDocxParseState = { ...defaultLiveParse };

/** Installs document-wide parse flags used by `parseRunProps` / `parseParagraphProps` during `parseDocx`. */
export function beginLiveDocxParse(state: Partial<LiveDocxParseState> = {}): void {
  liveParse = { ...defaultLiveParse, ...state };
}

/** Restores default live-parse flags. Always pair with `beginLiveDocxParse` in a `finally`. */
export function endLiveDocxParse(): void {
  liveParse = { ...defaultLiveParse };
}

/** 14pt unless settings enable `w:doNotUseHTMLParagraphAutoSpacing` (then 5pt / 100 twips). */
export function htmlAutoSpacingPtFromSettings(settingsRoot: XmlElement | undefined): number {
  if (settingsRoot === undefined) return HTML_PARAGRAPH_AUTO_SPACING_PT;
  const compat = wChild(settingsRoot, 'compat');
  const el =
    wChild(compat, 'doNotUseHTMLParagraphAutoSpacing') ?? wChild(settingsRoot, 'doNotUseHTMLParagraphAutoSpacing');
  return parseToggleAttr(el) === 'on' ? HTML_PARAGRAPH_AUTO_SPACING_COMPAT_PT : HTML_PARAGRAPH_AUTO_SPACING_PT;
}

/**
 * Document-level `w:compat` flags from `word/settings.xml`.
 * Extra keys beyond the IR `compat` shape are preserved at runtime; spacing defaults are never changed here.
 */
export interface DocxCompatFlags {
  readonly noLeading?: boolean;
  readonly suppressTopSpacing?: boolean;
  readonly suppressTopSpacingWP?: boolean;
  readonly useSingleBorderforContiguousCells?: boolean;
  readonly balanceSingleByteDoubleByteWidth?: boolean;
  readonly spaceForUL?: boolean;
  readonly ulTrailSpace?: boolean;
  readonly doNotExpandShiftReturn?: boolean;
  readonly suppressSpBfAfterPgBrk?: boolean;
  readonly autoSpaceLikeWord95?: boolean;
}

/** Parsed `w:settings` compat rows. `compatibilityMode` is omitted when the named setting is absent (Word default is 12). */
export interface ParsedDocxSettings {
  readonly compatibilityMode?: number;
  readonly compat?: DocxCompatFlags;
}

const COMPAT_BOOLEAN_FLAGS = [
  'noLeading',
  'suppressTopSpacing',
  'suppressTopSpacingWP',
  'useSingleBorderforContiguousCells',
  'balanceSingleByteDoubleByteWidth',
  'spaceForUL',
  'ulTrailSpace',
  'doNotExpandShiftReturn',
  'suppressSpBfAfterPgBrk',
  'autoSpaceLikeWord95',
] as const;

function parseCompatibilityMode(compat: XmlElement): number | undefined {
  let mode: number | undefined;
  for (const setting of childElements(compat, NS.w, 'compatSetting')) {
    if (wAttr(setting, 'name') !== 'compatibilityMode') continue;
    const n = Number.parseInt(wAttr(setting, 'val') ?? '', 10);
    // Last-wins for duplicate name+uri rows (MS-OI29500 CT_CompatSetting).
    if (Number.isInteger(n) && n > 0) mode = n;
  }
  return mode;
}

function parseCompatBooleanFlags(compat: XmlElement): DocxCompatFlags | undefined {
  const out: { -readonly [K in keyof DocxCompatFlags]: DocxCompatFlags[K] } = {};
  let any = false;
  for (const name of COMPAT_BOOLEAN_FLAGS) {
    if (parseToggleAttr(wChild(compat, name)) !== 'on') continue;
    out[name] = true;
    any = true;
  }
  return any ? out : undefined;
}

/**
 * Reads `w:settings/w:compat` (legacy boolean children + `w:compatSetting` rows).
 * Additive only: never mutates paragraph auto-spacing, page spacing, or other live-parse defaults.
 */
export function parseSettings(settingsRoot: XmlElement | undefined): ParsedDocxSettings {
  if (settingsRoot === undefined) return {};
  const compat = wChild(settingsRoot, 'compat');
  if (compat === undefined) return {};
  const compatibilityMode = parseCompatibilityMode(compat);
  const flags = parseCompatBooleanFlags(compat);
  return {
    ...(compatibilityMode !== undefined ? { compatibilityMode } : {}),
    ...(flags !== undefined ? { compat: flags } : {}),
  };
}

function effectiveShowOriginal(options?: ParsePropsOptions): boolean {
  return options?.showOriginal === true || liveParse.showOriginal;
}

function effectiveHtmlAutoSpacingPt(options?: ParsePropsOptions): number {
  return options?.htmlAutoSpacingPt ?? liveParse.htmlAutoSpacingPt;
}

function mergeTrackedRunProps(accepted: RunProps, change: RunProps | undefined, showOriginal: boolean): RunProps {
  if (!showOriginal || change === undefined) return accepted;
  const out: RunProps = { ...accepted };
  const bag = out as Record<keyof RunProps, RunProps[keyof RunProps] | undefined>;
  for (const key of Object.keys(change) as (keyof RunProps)[]) {
    const merged = resolveTrackedFormatValue(accepted[key], change[key], showOriginal);
    if (merged === undefined) Reflect.deleteProperty(bag, key);
    else bag[key] = merged;
  }
  return out;
}

/** Parses `w:rPr` into sparse `RunProps`. */
export function parseRunProps(rPr: XmlElement | undefined, theme: Theme | undefined, options?: ParsePropsOptions): RunProps {
  const out: RunProps = {};
  if (rPr === undefined) return out;
  const showOriginal = effectiveShowOriginal(options);
  const rPrChange = wChild(rPr, 'rPrChange');
  const changeSnapshot =
    showOriginal && rPrChange !== undefined
      ? parseRunProps(wChild(rPrChange, 'rPr'), theme, {
          showOriginal: false,
          ...(options?.htmlAutoSpacingPt !== undefined ? { htmlAutoSpacingPt: options.htmlAutoSpacingPt } : {}),
        })
      : undefined;

  const rStyle = wVal(wChild(rPr, 'rStyle'));
  if (rStyle !== undefined) out.styleId = rStyle;

  const rFonts = wChild(rPr, 'rFonts');
  if (rFonts !== undefined && theme !== undefined) {
    const themeFont = (attr: string | undefined, kind: 'latin' | 'ea' | 'cs'): string | undefined => {
      if (attr === undefined) return undefined;
      const set = attr.startsWith('major') ? theme.majorFont : theme.minorFont;
      return set[kind];
    };
    const ascii = themeFont(wAttr(rFonts, 'asciiTheme'), 'latin') ?? wAttr(rFonts, 'ascii');
    const hAnsi = themeFont(wAttr(rFonts, 'hAnsiTheme'), 'latin') ?? wAttr(rFonts, 'hAnsi');
    const ea = themeFont(wAttr(rFonts, 'eastAsiaTheme'), 'ea') ?? wAttr(rFonts, 'eastAsia');
    const cs = themeFont(wAttr(rFonts, 'cstheme'), 'cs') ?? wAttr(rFonts, 'cs');
    const family = ascii ?? hAnsi;
    if (family !== undefined && family !== '') out.fontFamily = family;
    if (ea !== undefined && ea !== '') out.eastAsiaFont = ea;
    if (cs !== undefined && cs !== '') out.csFont = cs;
  } else if (rFonts !== undefined) {
    const family = wAttr(rFonts, 'ascii') ?? wAttr(rFonts, 'hAnsi');
    if (family !== undefined && family !== '') out.fontFamily = family;
    const ea = wAttr(rFonts, 'eastAsia');
    if (ea !== undefined && ea !== '') out.eastAsiaFont = ea;
    const cs = wAttr(rFonts, 'cs');
    if (cs !== undefined && cs !== '') out.csFont = cs;
  }

  const sz = parseIntAttr(wChild(rPr, 'sz'), 'val');
  if (sz !== undefined && sz > 0) out.fontSizePt = halfPointsToPt(sz);
  const szCs = parseIntAttr(wChild(rPr, 'szCs'), 'val');
  if (szCs !== undefined && szCs > 0) out.fontSizeCsPt = halfPointsToPt(szCs);

  const toggles: ReadonlyArray<readonly [string, 'bold' | 'italic' | 'boldCs' | 'italicCs' | 'strike' | 'dstrike' | 'caps' | 'smallCaps' | 'hidden']> = [
    ['b', 'bold'],
    ['i', 'italic'],
    ['bCs', 'boldCs'],
    ['iCs', 'italicCs'],
    ['strike', 'strike'],
    ['dstrike', 'dstrike'],
    ['caps', 'caps'],
    ['smallCaps', 'smallCaps'],
    ['vanish', 'hidden'],
  ];
  for (const [elName, key] of toggles) {
    const el = wChild(rPr, elName);
    if (el !== undefined) out[key] = parseToggleAttr(el);
  }
  // §17.3.2.36 `w:specVanish`: treated like `w:vanish` (an explicit "on" wins).
  // `specVanish` marks Word's hidden style-separator runs, which must never leak into visible text.
  const specVanish = wChild(rPr, 'specVanish');
  if (specVanish !== undefined) {
    const h = parseToggleAttr(specVanish);
    if (h === 'on' || out.hidden === undefined) out.hidden = h;
  }
  // §17.3.2.44 `w:webHidden`: hidden only in web page view (reflow), kept visible in page-sheet / print layout (e.g. TOC page numbers).
  const webHiddenEl = wChild(rPr, 'webHidden');
  if (webHiddenEl !== undefined) out.webHidden = parseToggleAttr(webHiddenEl);

  const u = wChild(rPr, 'u');
  if (u !== undefined) {
    const parsed = parseUnderline(wVal(u));
    if (parsed !== undefined) out.underline = parsed;
    // On `w:u`, `@w:val` is the line style; the colour lives in `@w:color` / `@w:themeColor` / `@w:themeTint` / `@w:themeShade`.
    const uColor = resolveColor(theme, {
      val: wAttr(u, 'color'),
      themeColor: wAttr(u, 'themeColor'),
      themeTint: wAttr(u, 'themeTint'),
      themeShade: wAttr(u, 'themeShade'),
    });
    if (uColor === 'auto') {
      out.underlineColor = 'auto';
    } else {
      const uCss = uColor === undefined ? undefined : sanitizeCssColor(uColor);
      if (uCss !== undefined) out.underlineColor = uCss;
    }
  }

  // §17.3.2.35 `w:spacing`: signed twips of extra advance between characters.
  const letterSpacing = parseIntAttr(wChild(rPr, 'spacing'), 'val');
  if (letterSpacing !== undefined) out.letterSpacingPt = Math.min(100, Math.max(-10, twipsToPt(letterSpacing)));

  // §17.3.2.43 `w:w`: horizontal text scale in percent (10..600); an out-of-range value is clamped.
  const scale = parseIntAttr(wChild(rPr, 'w'), 'val');
  if (scale !== undefined && scale > 0) out.textScalePct = Math.min(600, Math.max(10, scale));

  for (const effect of EFFECT_KEYS) {
    const el = wChild(rPr, effect);
    if (el !== undefined) out[effect] = parseToggleAttr(el);
  }

  // §17.3.2.9 `w:em`: emphasis mark; `none` is kept so it can cancel an inherited mark.
  const em = wVal(wChild(rPr, 'em'));
  if (em === 'dot' || em === 'comma' || em === 'circle' || em === 'underDot' || em === 'none') out.emphasisMark = em;

  // §17.3.2.19 `w:kern`: half-points, clamped to 0..1638 pt (0 disables kerning); a malformed value is ignored.
  const kern = parseIntAttr(wChild(rPr, 'kern'), 'val');
  if (kern !== undefined) out.kerningPt = Math.min(1638, Math.max(0, halfPointsToPt(kern)));

  const va = wVal(wChild(rPr, 'vertAlign'));
  if (va === 'superscript' || va === 'subscript' || va === 'baseline') out.verticalAlign = va;

  const color = colorOf(wChild(rPr, 'color'), theme);
  if (color !== undefined) out.color = color;

  const fill = parseShadingFill(wChild(rPr, 'shd'), theme);
  if (fill !== undefined) out.backgroundColor = fill;

  const hl = wVal(wChild(rPr, 'highlight'));
  if (hl !== undefined) {
    out.highlight = hl === 'none' ? '' : (HIGHLIGHT_COLORS[hl] ?? '');
  }

  const bdr = wChild(rPr, 'bdr');
  if (bdr !== undefined) out.border = parseBorderEdge(bdr, theme);

  // §17.3.2.20 `w:lang`: `@w:val` Latin/default, `@w:bidi` complex script, `@w:eastAsia` East Asian; only valid BCP-47 tags survive.
  const langEl = wChild(rPr, 'lang');
  if (langEl !== undefined) {
    const latin = sanitizeLanguageTag(wAttr(langEl, 'val'));
    const cs = sanitizeLanguageTag(wAttr(langEl, 'bidi'));
    const ea = sanitizeLanguageTag(wAttr(langEl, 'eastAsia'));
    if (latin !== undefined) out.language = latin;
    if (cs !== undefined) out.languageCs = cs;
    if (ea !== undefined) out.languageEa = ea;
  }

  const rtl = wChild(rPr, 'rtl');
  if (rtl !== undefined) out.direction = parseToggleAttr(rtl) === 'on' ? 'rtl' : 'ltr';

  const position = parseIntAttr(wChild(rPr, 'position'), 'val');
  if (position !== undefined) out.baselineShiftPt = halfPointsToPt(position);

  return mergeTrackedRunProps(out, changeSnapshot, showOriginal);
}

function isOnAttr(v: string | undefined): boolean {
  const t = v?.trim().toLowerCase();
  return t === '1' || t === 'true' || t === 'on';
}

/** ST_OnOff for spacing autospacing attributes; `undefined` when the attribute is absent or unrecognised. */
function autospacingFlag(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined;
  const parsed = parseOnOffToken(raw);
  return parsed === null ? undefined : parsed;
}

function onOff(el: XmlElement | undefined): boolean | undefined {
  if (el === undefined) return undefined;
  const t = parseToggleAttr(el);
  return t === 'inherit' ? undefined : t === 'on';
}

function parseTabStops(tabs: XmlElement | undefined): ParaTab[] | undefined {
  if (tabs === undefined) return undefined;
  const out: ParaTab[] = [];
  for (const tab of wChildren(tabs, 'tab')) {
    const pos = parseIntAttr(tab, 'pos');
    if (pos === undefined) continue;
    const val = wVal(tab);
    let alignment: ParaTab['alignment'];
    switch (val) {
      case 'clear':
        alignment = 'clear';
        break;
      case 'center':
        alignment = 'center';
        break;
      case 'right':
      case 'end':
        alignment = 'right';
        break;
      case 'decimal':
        alignment = 'decimal';
        break;
      case 'bar':
        continue; // vertical bar decoration, not a tab stop
      default:
        alignment = 'left'; // left, start, num, missing
    }
    const leaderRaw = wAttr(tab, 'leader');
    const leader: ParaTab['leader'] | undefined =
      leaderRaw === 'dot' || leaderRaw === 'middleDot'
        ? 'dot'
        : leaderRaw === 'hyphen'
          ? 'hyphen'
          : leaderRaw === 'underscore' || leaderRaw === 'heavy'
            ? 'underscore'
            : leaderRaw === 'none'
              ? 'none'
              : undefined;
    out.push({ positionPt: twipsToPt(pos), alignment, ...(leader !== undefined ? { leader } : {}) });
  }
  return out.length > 0 ? out : undefined;
}

function mergeTrackedParaProps(accepted: ParaProps, change: ParaProps | undefined, showOriginal: boolean): ParaProps {
  if (!showOriginal || change === undefined) return accepted;
  const out: ParaProps = { ...accepted };
  const bag = out as Record<keyof ParaProps, ParaProps[keyof ParaProps] | undefined>;
  for (const key of Object.keys(change) as (keyof ParaProps)[]) {
    const merged = resolveTrackedFormatValue(accepted[key], change[key], showOriginal);
    if (merged === undefined) Reflect.deleteProperty(bag, key);
    else bag[key] = merged;
  }
  return out;
}

/** Parses `w:pPr` into sparse `ParaProps` (the nested `w:rPr` and `w:sectPr` are ignored here). */
export function parseParagraphProps(pPr: XmlElement | undefined, theme: Theme | undefined, options?: ParsePropsOptions): ParaProps {
  const out: ParaProps = {};
  if (pPr === undefined) return out;
  const showOriginal = effectiveShowOriginal(options);
  const autoPt = effectiveHtmlAutoSpacingPt(options);
  const pPrChange = wChild(pPr, 'pPrChange');
  const changeSnapshot =
    showOriginal && pPrChange !== undefined
      ? parseParagraphProps(wChild(pPrChange, 'pPr'), theme, { showOriginal: false, htmlAutoSpacingPt: autoPt })
      : undefined;

  const pStyle = wVal(wChild(pPr, 'pStyle'));
  if (pStyle !== undefined) out.styleId = pStyle;

  const jc = wVal(wChild(pPr, 'jc'));
  switch (jc) {
    case 'left':
    case 'center':
    case 'right':
    case 'start':
    case 'end':
      out.alignment = jc;
      break;
    case 'both':
    case 'distribute':
    case 'thaiDistribute':
    case 'highKashida':
    case 'mediumKashida':
    case 'lowKashida':
      out.alignment = 'justify';
      break;
    default:
      break;
  }

  const spacing = wChild(pPr, 'spacing');
  if (spacing !== undefined) {
    const before = parseIntAttr(spacing, 'before');
    const after = parseIntAttr(spacing, 'after');
    const line = parseIntAttr(spacing, 'line');
    const rule = wAttr(spacing, 'lineRule');
    // ECMA-376 Part 1 §17.3.1.33: when beforeAutospacing / afterAutospacing is enabled,
    // any w:before / w:beforeLines (or w:after / w:afterLines) on the same w:spacing element is ignored
    // unless the flag is explicitly cleared (`0` / `false` / `off`).
    const beforeAuto = autospacingFlag(wAttr(spacing, 'beforeAutospacing'));
    const afterAuto = autospacingFlag(wAttr(spacing, 'afterAutospacing'));
    if (beforeAuto === true) {
      out.beforeAutospacing = true;
      out.spaceBeforePt = autoPt;
    } else if (beforeAuto === false) {
      out.beforeAutospacing = false;
      if (before !== undefined) out.spaceBeforePt = twipsToPt(before);
    } else if (before !== undefined) {
      out.spaceBeforePt = twipsToPt(before);
    }
    if (afterAuto === true) {
      out.afterAutospacing = true;
      out.spaceAfterPt = autoPt;
    } else if (afterAuto === false) {
      out.afterAutospacing = false;
      if (after !== undefined) out.spaceAfterPt = twipsToPt(after);
    } else if (after !== undefined) {
      out.spaceAfterPt = twipsToPt(after);
    }
    if (line !== undefined && line > 0) {
      if (rule === 'exact' || rule === 'atLeast') {
        out.lineHeightRule = rule;
        out.lineHeight = twipsToPt(line);
        out.lineHeightPt = twipsToPt(line);
      } else {
        out.lineHeightRule = 'auto';
        out.lineHeight = line / 240;
      }
    }
  }

  const ind = wChild(pPr, 'ind');
  if (ind !== undefined) {
    const left = parseIntAttr(ind, 'start') ?? parseIntAttr(ind, 'left');
    const right = parseIntAttr(ind, 'end') ?? parseIntAttr(ind, 'right');
    const firstLine = parseIntAttr(ind, 'firstLine');
    const hanging = parseIntAttr(ind, 'hanging');
    if (left !== undefined) out.indentLeftPt = twipsToPt(left);
    if (right !== undefined) out.indentRightPt = twipsToPt(right);
    if (hanging !== undefined && hanging >= 0) out.firstLineIndentPt = hanging === 0 ? 0 : -twipsToPt(hanging);
    else if (firstLine !== undefined) out.firstLineIndentPt = twipsToPt(firstLine);
  }

  const borders = parseBoxBorders(wChild(pPr, 'pBdr'), theme);
  if (borders !== undefined) out.borders = borders;

  const fill = parseShadingFill(wChild(pPr, 'shd'), theme);
  if (fill !== undefined) out.backgroundColor = fill;

  const bidi = wChild(pPr, 'bidi');
  if (bidi !== undefined) out.direction = parseToggleAttr(bidi) === 'on' ? 'rtl' : 'ltr';

  const outline = parseIntAttr(wChild(pPr, 'outlineLvl'), 'val');
  if (outline !== undefined) out.outlineLevel = outline;

  const keepNext = onOff(wChild(pPr, 'keepNext'));
  if (keepNext !== undefined) out.keepNext = keepNext;
  const keepLines = onOff(wChild(pPr, 'keepLines'));
  if (keepLines !== undefined) out.keepLines = keepLines;
  const pbb = onOff(wChild(pPr, 'pageBreakBefore'));
  if (pbb !== undefined) out.pageBreakBefore = pbb;
  const widow = onOff(wChild(pPr, 'widowControl'));
  if (widow !== undefined) out.widowControl = widow;

  const suppressHyphens = onOff(wChild(pPr, 'suppressAutoHyphens'));
  if (suppressHyphens !== undefined) out.suppressHyphens = suppressHyphens;
  const textAlign = wVal(wChild(pPr, 'textAlignment'));
  if (textAlign === 'top' || textAlign === 'center' || textAlign === 'baseline' || textAlign === 'bottom' || textAlign === 'auto') {
    out.textVerticalAlign = textAlign;
  }

  const snapToGrid = onOff(wChild(pPr, 'snapToGrid'));
  if (snapToGrid !== undefined) out.snapToGrid = snapToGrid;
  const wordWrap = onOff(wChild(pPr, 'wordWrap'));
  if (wordWrap !== undefined) out.wordWrap = wordWrap;
  const suppressLineNumbers = onOff(wChild(pPr, 'suppressLineNumbers'));
  if (suppressLineNumbers !== undefined) out.suppressLineNumbers = suppressLineNumbers;

  const contextual = onOff(wChild(pPr, 'contextualSpacing'));
  if (contextual !== undefined) out.contextualSpacing = contextual;

  const framePr = wChild(pPr, 'framePr');
  const dropCap = wAttr(framePr, 'dropCap');
  if (framePr !== undefined && (dropCap === 'drop' || dropCap === 'margin')) {
    const lines = parseIntAttr(framePr, 'lines');
    out.dropCapLines = lines !== undefined && lines > 0 ? lines : 3;
  }

  const tabs = parseTabStops(wChild(pPr, 'tabs'));
  if (tabs !== undefined) out.tabStops = tabs;

  const numPr = wChild(pPr, 'numPr');
  if (numPr !== undefined) {
    const np: NumPr = {};
    const numId = wVal(wChild(numPr, 'numId'));
    const ilvl = parseIntAttr(wChild(numPr, 'ilvl'), 'val');
    if (numId !== undefined) np.numId = numId;
    if (ilvl !== undefined) np.ilvl = ilvl;
    out.numPr = np;
  }

  return mergeTrackedParaProps(out, changeSnapshot, showOriginal);
}

// ---------------------------------------------------------------------------
// Merging
// ---------------------------------------------------------------------------

function assignDefined<T extends object>(target: T, source: T): void {
  for (const key of Object.keys(source) as Array<keyof T>) {
    const v = source[key];
    if (v !== undefined) target[key] = v;
  }
}

export function mergeRunProps(base: RunProps, over: RunProps | undefined): RunProps {
  const out: RunProps = { ...base };
  if (over !== undefined) assignDefined(out, over);
  return out;
}

export function mergeParaProps(base: ParaProps, over: ParaProps | undefined): ParaProps {
  const out: ParaProps = { ...base };
  if (over === undefined) return out;
  for (const key of Object.keys(over) as Array<keyof ParaProps>) {
    const v = over[key];
    if (v === undefined) continue;
    if (key === 'borders') {
      out.borders = { ...(base.borders ?? {}), ...(over.borders ?? {}) };
    } else if (key === 'tabStops') {
      const byPos = new Map<number, ParaTab>();
      for (const t of base.tabStops ?? []) byPos.set(t.positionPt, t);
      for (const t of over.tabStops ?? []) byPos.set(t.positionPt, t);
      out.tabStops = [...byPos.values()];
    } else if (key === 'numPr') {
      out.numPr = { ...(base.numPr ?? {}), ...(over.numPr ?? {}) };
    } else {
      (out as Record<string, unknown>)[key] = v;
    }
  }
  return out;
}

function mergeTableBorders(base: TableBorders | undefined, over: TableBorders | undefined): TableBorders | undefined {
  if (base === undefined) return over === undefined ? undefined : { ...over };
  if (over === undefined) return { ...base };
  return { ...base, ...over };
}

// ---------------------------------------------------------------------------
// styles.xml
// ---------------------------------------------------------------------------

/** `w:tblStyleRowBandSize` / `w:tblStyleColBandSize` (§17.4.60 / §17.4.59): band size, clamped to >= 1; `undefined` when absent. */
export function parseBandSize(tblPr: XmlElement | undefined, name: 'tblStyleRowBandSize' | 'tblStyleColBandSize'): number | undefined {
  const v = parseIntAttr(wChild(tblPr, name), 'val');
  return v === undefined ? undefined : Math.max(1, v);
}

/** `w:tblPr/w:tblLayout/@w:type` (§17.4.57); `undefined` when absent or unrecognised. */
export function parseTableLayout(tblPr: XmlElement | undefined): NonNullable<TableBlock['layout']> | undefined {
  const type = wAttr(wChild(tblPr, 'tblLayout'), 'type');
  return type === 'fixed' || type === 'autofit' ? type : undefined;
}

/** `w:tblPr/w:bidiVisual` (§17.4.6) as an explicit boolean; `undefined` when the element is absent (inherit). */
export function parseTableBidiVisual(tblPr: XmlElement | undefined): boolean | undefined {
  const toggle = parseToggleAttr(wChild(tblPr, 'bidiVisual'));
  return toggle === 'inherit' ? undefined : toggle === 'on';
}

/** `w:tblW` / style `tblPr/tblW` (§17.4.63 / §17.4.88). `auto`/`nil` yield `{}` so a later layer can still supply a width. */
export function parseTblWidth(tblW: XmlElement | undefined): { widthPt?: number; widthPct?: number } {
  if (tblW === undefined) return {};
  const type = wAttr(tblW, 'type');
  const raw = wAttr(tblW, 'w');
  if (type === 'pct') {
    if (raw === undefined) return {};
    const n = raw.endsWith('%') ? Number.parseFloat(raw) : Number.parseFloat(raw) / 50;
    if (!Number.isFinite(n) || n <= 0) return {};
    return { widthPct: Math.min(100, Math.max(0, n)) };
  }
  if (type === 'auto' || type === 'nil') return {};
  if (type !== undefined && type !== 'dxa') return {};
  const w = parseIntAttr(tblW, 'w');
  return w !== undefined && w > 0 ? { widthPt: twipsToPt(w) } : {};
}

/**
 * `w:tblInd` (§17.4.51): signed dxa indent before the leading edge. `0` is kept so a direct
 * `tblInd` can cancel an inherited style indent; non-dxa types are ignored.
 */
export function parseTblIndent(tblPr: XmlElement | undefined): number | undefined {
  const ind = wChild(tblPr, 'tblInd');
  if (ind === undefined) return undefined;
  const type = wAttr(ind, 'type');
  if (type !== undefined && type !== 'dxa') return undefined;
  const w = parseIntAttr(ind, 'w');
  return w !== undefined ? twipsToPt(w) : undefined;
}

/** `w:tblPr/w:jc` / `w:tblJc` (§17.4.28 / §17.18.45 ST_JcTable). */
export function parseTblAlignment(tblPr: XmlElement | undefined): TableBlock['alignment'] {
  switch (wVal(wChild(tblPr, 'jc')) ?? wVal(wChild(tblPr, 'tblJc'))) {
    case 'left':
    case 'start':
      return 'left';
    case 'center':
      return 'center';
    case 'right':
    case 'end':
      return 'right';
    default:
      return undefined;
  }
}

/** `w:tblCellSpacing` in pt (dxa only, > 0). ECMA-376 §17.4.45. */
export function parseCellSpacing(tblPr: XmlElement | undefined): number | undefined {
  const el = wChild(tblPr, 'tblCellSpacing');
  if (el === undefined) return undefined;
  const type = wAttr(el, 'type');
  if (type !== undefined && type !== 'dxa') return undefined;
  const w = parseIntAttr(el, 'w');
  return w !== undefined && w > 0 ? twipsToPt(w) : undefined;
}

function parseTableStyleProps(style: XmlElement, theme: Theme | undefined): TableStyleProps {
  const props: TableStyleProps = { conditional: new Map() };
  const tblPr = wChild(style, 'tblPr');
  const borders = parseTableBorders(wChild(tblPr, 'tblBorders'), theme);
  if (borders !== undefined) props.borders = borders;
  const mar = parseCellMargins(wChild(tblPr, 'tblCellMar'));
  if (mar !== undefined) props.cellMarginPt = mar;
  const tblShd = parseShadingFill(wChild(tblPr, 'shd'), theme);
  if (tblShd !== undefined) props.backgroundColor = tblShd;
  const rowBand = parseBandSize(tblPr, 'tblStyleRowBandSize');
  if (rowBand !== undefined) props.rowBandSize = rowBand;
  const colBand = parseBandSize(tblPr, 'tblStyleColBandSize');
  if (colBand !== undefined) props.colBandSize = colBand;
  const layout = parseTableLayout(tblPr);
  if (layout !== undefined) props.layout = layout;
  const bidiVisual = parseTableBidiVisual(tblPr);
  if (bidiVisual !== undefined) props.bidiVisual = bidiVisual;
  const indentPt = parseTblIndent(tblPr);
  if (indentPt !== undefined && indentPt !== 0) props.indentPt = indentPt;
  const alignment = parseTblAlignment(tblPr);
  if (alignment !== undefined) props.alignment = alignment;
  const tblW = parseTblWidth(wChild(tblPr, 'tblW'));
  if (tblW.widthPt !== undefined) props.widthPt = tblW.widthPt;
  if (tblW.widthPct !== undefined) props.widthPct = tblW.widthPct;
  const cellSpacingPt = parseCellSpacing(tblPr);
  if (cellSpacingPt !== undefined) props.cellSpacingPt = cellSpacingPt;

  // ECMA-376 §17.7.6: a table style's own `w:tcPr` is the whole-table cell default
  // (shading, borders, margins), distinct from `w:tblStylePr` conditional layers.
  const styleTcPr = wChild(style, 'tcPr');
  if (styleTcPr !== undefined) {
    const tcFill = parseShadingFill(wChild(styleTcPr, 'shd'), theme);
    if (tcFill !== undefined) props.backgroundColor = tcFill;
    const tcBorders = parseTableBorders(wChild(styleTcPr, 'tcBorders'), theme);
    if (tcBorders !== undefined) {
      const merged = mergeTableBorders(props.borders, tcBorders);
      if (merged !== undefined) props.borders = merged;
    }
    const tcMar = parseCellMargins(wChild(styleTcPr, 'tcMar'));
    if (tcMar !== undefined) props.cellMarginPt = { ...props.cellMarginPt, ...tcMar };
  }

  for (const cond of wChildren(style, 'tblStylePr')) {
    const type = wAttr(cond, 'type');
    if (type === undefined) continue;
    const tcPr = wChild(cond, 'tcPr');
    const fmt: ConditionalFormat = {
      rPr: parseRunProps(wChild(cond, 'rPr'), theme),
      pPr: parseParagraphProps(wChild(cond, 'pPr'), theme),
    };
    const fill = parseShadingFill(wChild(tcPr, 'shd'), theme);
    if (fill !== undefined) fmt.backgroundColor = fill;
    const cb = parseTableBorders(wChild(tcPr, 'tcBorders'), theme);
    if (cb !== undefined) fmt.borders = cb;
    props.conditional.set(type, fmt);
  }
  return props;
}

export function parseStyles(xml: string, theme: Theme | undefined, part = 'word/styles.xml'): StyleSheet {
  const root = parseXml(xml, part);
  const docDefaults = wChild(root, 'docDefaults');
  const defaults = {
    pPr: parseParagraphProps(wChild(wChild(docDefaults, 'pPrDefault'), 'pPr'), theme),
    rPr: parseRunProps(wChild(wChild(docDefaults, 'rPrDefault'), 'rPr'), theme),
  };

  const styles = new Map<string, StyleDef>();
  let defaultParagraphStyleId: string | undefined;
  let defaultCharacterStyleId: string | undefined;
  let defaultTableStyleId: string | undefined;

  for (const el of wChildren(root, 'style')) {
    const id = wAttr(el, 'styleId');
    if (id === undefined) continue;
    const rawType = wAttr(el, 'type') ?? 'paragraph';
    if (rawType !== 'paragraph' && rawType !== 'character' && rawType !== 'table' && rawType !== 'numbering') continue;
    const defaultAttr = wAttr(el, 'default');
    const def = defaultAttr === '1' || defaultAttr === 'true' || defaultAttr === 'on';
    const name = wVal(wChild(el, 'name'));
    const basedOn = wVal(wChild(el, 'basedOn'));
    const link = wVal(wChild(el, 'link'));
    const style: StyleDef = {
      id,
      type: rawType,
      isDefault: def,
      pPr: parseParagraphProps(wChild(el, 'pPr'), theme),
      rPr: parseRunProps(wChild(el, 'rPr'), theme),
      ...(name !== undefined ? { name } : {}),
      ...(basedOn !== undefined ? { basedOn } : {}),
      ...(link !== undefined ? { link } : {}),
      ...(rawType === 'table' ? { table: parseTableStyleProps(el, theme) } : {}),
    };
    styles.set(id, style);
    if (def) {
      if (rawType === 'paragraph') defaultParagraphStyleId = id;
      else if (rawType === 'character') defaultCharacterStyleId = id;
      else if (rawType === 'table') defaultTableStyleId = id;
    }
  }

  return {
    docDefaults: defaults,
    styles,
    cycleIds: new Set(),
    chainCache: new Map(),
    ...(defaultParagraphStyleId !== undefined ? { defaultParagraphStyleId } : {}),
    ...(defaultCharacterStyleId !== undefined ? { defaultCharacterStyleId } : {}),
    ...(defaultTableStyleId !== undefined ? { defaultTableStyleId } : {}),
  };
}

export function emptyStyleSheet(): StyleSheet {
  return { docDefaults: { pPr: {}, rPr: {} }, styles: new Map(), cycleIds: new Set(), chainCache: new Map() };
}

// ---------------------------------------------------------------------------
// Cascade resolution
// ---------------------------------------------------------------------------

/**
 * Returns the `basedOn` chain ordered base → derived. Cycles are detected and truncated;
 * participating ids are recorded in `sheet.cycleIds`. Unknown ids yield an empty chain.
 */
export function resolveStyleChain(sheet: StyleSheet, id: string | undefined): StyleDef[] {
  if (id === undefined) return [];
  const cached = sheet.chainCache.get(id);
  if (cached) return cached;
  const chain: StyleDef[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined = id;
  while (cursor !== undefined) {
    if (seen.has(cursor)) {
      for (const s of seen) sheet.cycleIds.add(s);
      break;
    }
    seen.add(cursor);
    const style = sheet.styles.get(cursor);
    if (style === undefined) break;
    chain.unshift(style);
    cursor = style.basedOn;
  }
  sheet.chainCache.set(id, chain);
  return chain;
}

/** Merged `pPr` along a style chain (derived overrides base). */
export function effectiveStyleParaProps(sheet: StyleSheet, id: string | undefined): ParaProps {
  let out: ParaProps = {};
  for (const s of resolveStyleChain(sheet, id)) out = mergeParaProps(out, s.pPr);
  return out;
}

/** Merged `rPr` along a style chain (derived overrides base). */
export function effectiveStyleRunProps(sheet: StyleSheet, id: string | undefined): RunProps {
  let out: RunProps = {};
  for (const s of resolveStyleChain(sheet, id)) out = mergeRunProps(out, s.rPr);
  return out;
}

/**
 * Run props of a style layered over those of its `w:link`ed counterpart (paragraph ↔ character pair).
 * Word keeps the pair in sync, but generators sometimes write formatting on only one side; the style's own
 * properties win and the linked style only fills gaps.
 */
export function effectiveLinkedRunProps(sheet: StyleSheet, id: string | undefined): RunProps {
  const own = effectiveStyleRunProps(sheet, id);
  const linkId = id === undefined ? undefined : sheet.styles.get(id)?.link;
  if (linkId === undefined || linkId === id || !sheet.styles.has(linkId)) return own;
  return mergeRunProps(effectiveStyleRunProps(sheet, linkId), own);
}

/** Merged table-style properties along a chain, including conditional formats. */
export function effectiveTableStyle(sheet: StyleSheet, id: string | undefined): TableStyleProps {
  const out: TableStyleProps = { conditional: new Map() };
  for (const s of resolveStyleChain(sheet, id)) {
    const t = s.table;
    if (t === undefined) continue;
    const borders = mergeTableBorders(out.borders, t.borders);
    if (borders !== undefined) out.borders = borders;
    if (t.cellMarginPt !== undefined) out.cellMarginPt = { ...out.cellMarginPt, ...t.cellMarginPt };
    if (t.backgroundColor !== undefined) out.backgroundColor = t.backgroundColor;
    if (t.rowBandSize !== undefined) out.rowBandSize = t.rowBandSize;
    if (t.colBandSize !== undefined) out.colBandSize = t.colBandSize;
    if (t.layout !== undefined) out.layout = t.layout;
    if (t.bidiVisual !== undefined) out.bidiVisual = t.bidiVisual;
    if (t.indentPt !== undefined) out.indentPt = t.indentPt;
    if (t.alignment !== undefined) out.alignment = t.alignment;
    if (t.widthPt !== undefined) out.widthPt = t.widthPt;
    if (t.widthPct !== undefined) out.widthPct = t.widthPct;
    if (t.cellSpacingPt !== undefined) out.cellSpacingPt = t.cellSpacingPt;
    for (const [type, fmt] of t.conditional) {
      const prev = out.conditional.get(type);
      const merged: ConditionalFormat = {
        rPr: mergeRunProps(prev?.rPr ?? {}, fmt.rPr),
        pPr: mergeParaProps(prev?.pPr ?? {}, fmt.pPr),
      };
      const bg = fmt.backgroundColor ?? prev?.backgroundColor;
      if (bg !== undefined) merged.backgroundColor = bg;
      const b = mergeTableBorders(prev?.borders, fmt.borders);
      if (b !== undefined) merged.borders = b;
      out.conditional.set(type, merged);
    }
  }
  return out;
}

/** Table-level layer applied to paragraphs/runs inside table cells. */
export interface TableLayer {
  pPr: ParaProps;
  rPr: RunProps;
}

export interface ParagraphCascadeInput {
  readonly styleId?: string | undefined;
  readonly table?: TableLayer | undefined;
  /** Numbering-level `pPr` (indentation etc.), applied after styles but before direct formatting. */
  readonly numbering?: ParaProps | undefined;
  readonly direct?: ParaProps | undefined;
}

/**
 * Paragraph cascade: docDefaults → table style → paragraph style chain → numbering level → direct `pPr`.
 */
export function resolveParagraphProps(sheet: StyleSheet, input: ParagraphCascadeInput): ParaProps {
  const styleId = input.styleId ?? sheet.defaultParagraphStyleId;
  let props = mergeParaProps({}, sheet.docDefaults.pPr);
  props = mergeParaProps(props, input.table?.pPr);
  props = mergeParaProps(props, effectiveStyleParaProps(sheet, styleId));
  props = mergeParaProps(props, input.numbering);
  props = mergeParaProps(props, input.direct);
  return props;
}

export function toParagraphStyle(props: ParaProps): { style: ParagraphStyle; pagination: ParagraphPaginationHints } {
  const style: { -readonly [K in keyof ParagraphStyle]: ParagraphStyle[K] } = {};
  if (props.alignment !== undefined) style.alignment = props.alignment;
  style.spaceBeforePt = props.spaceBeforePt ?? 0;
  style.spaceAfterPt = props.spaceAfterPt ?? 0;
  if (props.lineHeight !== undefined) {
    style.lineHeight = props.lineHeight;
    style.lineHeightRule = props.lineHeightRule ?? 'auto';
    // A derived `auto` rule leaves the base style's fixed `lineHeightPt` stale: only report it for fixed rules.
    if (style.lineHeightRule !== 'auto' && props.lineHeightPt !== undefined) style.lineHeightPt = props.lineHeightPt;
  }
  if (props.indentLeftPt !== undefined) style.indentLeftPt = props.indentLeftPt;
  if (props.indentRightPt !== undefined) style.indentRightPt = props.indentRightPt;
  if (props.firstLineIndentPt !== undefined) style.firstLineIndentPt = props.firstLineIndentPt;
  if (props.backgroundColor !== undefined) {
    const bg = sanitizeCssColor(props.backgroundColor);
    if (bg !== undefined) style.backgroundColor = bg;
  }
  if (props.borders !== undefined) {
    // `w:val="nil"|"none"` already won the merge against inherited edges; the suppressed edge itself is never emitted.
    const visible: { -readonly [K in keyof BoxBorders]?: BorderEdge } = {};
    for (const side of ['top', 'right', 'bottom', 'left'] as const) {
      const edge = props.borders[side];
      if (edge !== undefined && edge.style !== 'none') visible[side] = edge;
    }
    if (Object.keys(visible).length > 0) style.borders = visible;
    if (props.borders.between !== undefined) style.borderBetween = props.borders.between;
  }
  if (props.direction !== undefined) style.direction = props.direction;
  if (props.contextualSpacing) style.contextualSpacing = true;
  if (props.dropCapLines !== undefined) style.dropCapLines = props.dropCapLines;
  if (props.suppressHyphens) style.suppressHyphens = true;
  if (props.textVerticalAlign !== undefined) style.textVerticalAlign = props.textVerticalAlign;
  // Word wraps at word boundaries by default, so only an explicit `off` is reported.
  if (props.wordWrap === false) style.wordWrap = false;
  // Grid snapping defaults to on, so only an explicit `off` is reported.
  if (props.snapToGrid === false) style.snapToGrid = false;
  if (props.suppressLineNumbers) style.suppressLineNumbers = true;
  if (props.tabStops !== undefined) {
    const stops: TabStop[] = props.tabStops
      .filter((t): t is ParaTab & { alignment: TabStop['alignment'] } => t.alignment !== 'clear')
      .map((t) => ({ positionPt: t.positionPt, alignment: t.alignment, ...(t.leader !== undefined ? { leader: t.leader } : {}) }))
      .sort((a, b) => a.positionPt - b.positionPt);
    if (stops.length > 0) style.tabStops = stops;
  }

  const pagination: { -readonly [K in keyof ParagraphPaginationHints]: ParagraphPaginationHints[K] } = {};
  if (props.keepNext) pagination.keepNext = true;
  if (props.keepLines) pagination.keepLines = true;
  if (props.pageBreakBefore) pagination.pageBreakBefore = true;
  // Word's default is widow control ON.
  pagination.widowControl = props.widowControl ?? true;
  return { style, pagination };
}

export interface RunCascadeInput {
  readonly paragraphStyleId?: string | undefined;
  readonly characterStyleId?: string | undefined;
  readonly table?: TableLayer | undefined;
  /** Numbering marker run properties are not applied to text runs; reserved for callers. */
  readonly direct?: RunProps | undefined;
}

export interface ResolvedRun {
  readonly style: RunStyle;
  readonly hidden: boolean;
  readonly eastAsiaFont?: string;
  readonly csFont?: string;
  /** Complex-script (`w:lang/@w:bidi`) and East Asian (`w:lang/@w:eastAsia`) language tags, for script-specific text. */
  readonly languageCs?: string;
  readonly languageEa?: string;
  /** Complex-script overrides (`w:bCs` / `w:iCs` / `w:szCs`) that were explicitly set; present only when at least one is. */
  readonly cs?: ComplexScriptOverrides;
}

/** `w:bCs` / `w:iCs` / `w:szCs` values (§17.3.2) used instead of `b` / `i` / `sz` for complex-script (RTL) text. */
export interface ComplexScriptOverrides {
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly fontSizePt?: number;
}

/** Applies explicitly-set complex-script bold / italic / size to `style`, leaving unset properties on their Latin values. */
export function applyComplexScriptStyle(style: RunStyle, cs: ComplexScriptOverrides | undefined): RunStyle {
  if (cs === undefined) return style;
  const out: { -readonly [K in keyof RunStyle]: RunStyle[K] } = { ...style };
  if (cs.bold !== undefined) {
    if (cs.bold) out.bold = true;
    else delete out.bold;
  }
  if (cs.italic !== undefined) {
    if (cs.italic) out.italic = true;
    else delete out.italic;
  }
  if (cs.fontSizePt !== undefined) out.fontSizePt = cs.fontSizePt;
  return out;
}

/** Text-effect and view-visibility toggles; resolved alongside `ToggleKey`s so `toggles` keeps its existing shape. */
type EffectKey = 'shadow' | 'outline' | 'emboss' | 'imprint' | 'webHidden';
const EFFECT_KEYS: readonly EffectKey[] = ['shadow', 'outline', 'emboss', 'imprint', 'webHidden'];

type ToggleKey = 'bold' | 'italic' | 'strike' | 'dstrike' | 'caps' | 'smallCaps' | 'hidden';
const TOGGLE_KEYS: readonly ToggleKey[] = ['bold', 'italic', 'strike', 'dstrike', 'caps', 'smallCaps', 'hidden'];

function isDark(hex: string): boolean {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex;
  const n = Number.parseInt(clean, 16);
  if (!Number.isFinite(n)) return false;
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b < 110;
}

/**
 * Run cascade: docDefaults → table style → paragraph style chain → character style chain → direct `rPr`.
 *
 * Toggle properties (bold, italic, caps, …): docDefaults is the absolute base; table and paragraph styles
 * override it; a character style that turns a toggle ON flips the inherited value (XOR per ECMA-376 §17.7.3,
 * so `Strong` inside a bold heading is NOT bold), and one that turns it OFF forces it off;
 * direct formatting is absolute.
 */
type CsToggleKey = 'boldCs' | 'italicCs';
const CS_TOGGLE_KEYS: readonly CsToggleKey[] = ['boldCs', 'italicCs'];
type ResolvedRunProps = RunProps & {
  toggles: Record<ToggleKey, boolean>;
  csToggles?: Record<CsToggleKey, boolean>;
  effectToggles?: Record<EffectKey, boolean>;
};

export function resolveRunProps(sheet: StyleSheet, input: RunCascadeInput): ResolvedRunProps {
  const pStyleId = input.paragraphStyleId ?? sheet.defaultParagraphStyleId;
  const cStyleId = input.characterStyleId ?? sheet.defaultCharacterStyleId;

  const paragraphLayer = effectiveLinkedRunProps(sheet, pStyleId);
  const characterLayer = effectiveLinkedRunProps(sheet, cStyleId);
  const tableLayer = input.table?.rPr ?? {};
  const direct = input.direct ?? {};

  let merged: RunProps = mergeRunProps({}, sheet.docDefaults.rPr);
  merged = mergeRunProps(merged, tableLayer);
  merged = mergeRunProps(merged, paragraphLayer);
  merged = mergeRunProps(merged, characterLayer);
  merged = mergeRunProps(merged, direct);

  const toggles = {} as Record<ToggleKey, boolean>;
  const csToggles = {} as Record<CsToggleKey, boolean>;
  const effectToggles = {} as Record<EffectKey, boolean>;
  for (const key of [...TOGGLE_KEYS, ...CS_TOGGLE_KEYS, ...EFFECT_KEYS]) {
    let v = sheet.docDefaults.rPr[key] === 'on';
    const t = tableLayer[key];
    if (t === 'on') v = true;
    else if (t === 'off') v = false;
    const p = paragraphLayer[key];
    if (p === 'on') v = true;
    else if (p === 'off') v = false;
    const c = characterLayer[key];
    if (c === 'on') v = !v;
    else if (c === 'off') v = false;
    const d = direct[key];
    if (d === 'on') v = true;
    else if (d === 'off') v = false;
    if (key === 'boldCs' || key === 'italicCs') csToggles[key] = v;
    else if (key === 'shadow' || key === 'outline' || key === 'emboss' || key === 'imprint' || key === 'webHidden') effectToggles[key] = v;
    else toggles[key] = v;
  }
  return Object.assign(merged, { toggles, csToggles, effectToggles });
}

/** Converts cascaded run properties into the IR `RunStyle`. */
export function toRunStyle(resolved: ResolvedRunProps): ResolvedRun {
  const style: { -readonly [K in keyof RunStyle]: RunStyle[K] } = {};
  const t = resolved.toggles;
  if (resolved.fontFamily !== undefined) style.fontFamily = resolved.fontFamily;
  if (resolved.fontSizePt !== undefined) style.fontSizePt = resolved.fontSizePt;
  if (t.bold) style.bold = true;
  if (t.italic) style.italic = true;
  if (resolved.underline !== undefined && resolved.underline !== 'none') {
    style.underline = resolved.underline;
    if (resolved.underlineColor !== undefined && resolved.underlineColor !== 'auto') style.underlineColor = resolved.underlineColor;
  }
  if (resolved.letterSpacingPt !== undefined && resolved.letterSpacingPt !== 0) style.letterSpacingPt = resolved.letterSpacingPt;
  if (t.dstrike) style.strikethrough = 'double';
  else if (t.strike) style.strikethrough = 'single';
  if (resolved.verticalAlign !== undefined && resolved.verticalAlign !== 'baseline') style.verticalAlign = resolved.verticalAlign;
  if (t.smallCaps) style.textTransform = 'small-caps';
  if (t.caps) style.textTransform = 'uppercase';

  const hl = resolved.highlight !== undefined && resolved.highlight !== '' ? resolved.highlight : undefined;
  const bgHex = resolved.backgroundColor;
  const bg = bgHex === undefined ? undefined : sanitizeCssColor(bgHex);
  if (bg !== undefined) style.backgroundColor = bg;

  const effectiveBg = hl ?? bgHex;
  if (resolved.color !== undefined) {
    if (resolved.color === 'auto') {
      // "Automatic" text flips to white on dark highlight/shading (highlight takes precedence over shading).
      if (effectiveBg !== undefined && isDark(effectiveBg)) style.color = '#ffffff';
    } else {
      const c = sanitizeCssColor(resolved.color);
      if (c !== undefined) style.color = c;
    }
  } else if (effectiveBg !== undefined && isDark(effectiveBg)) {
    style.color = '#ffffff';
  }

  if (hl !== undefined) style.highlight = hl;
  if (resolved.border !== undefined && resolved.border.style !== 'none') style.border = resolved.border;
  // §17.3.2.20: right-to-left runs take the complex-script language (falling back to the default one).
  const language = resolved.direction === 'rtl' ? (resolved.languageCs ?? resolved.language) : resolved.language;
  if (language !== undefined) style.language = language;
  if (resolved.direction !== undefined) style.direction = resolved.direction;
  if (resolved.baselineShiftPt !== undefined && resolved.baselineShiftPt !== 0) style.baselineShiftPt = resolved.baselineShiftPt;
  if (resolved.textScalePct !== undefined && resolved.textScalePct !== 100) style.textScalePct = resolved.textScalePct;
  // Callers that build `ResolvedRunProps` by hand (list markers) have no cascade: read the effects straight off the props.
  const fx = resolved.effectToggles ?? {
    shadow: resolved.shadow === 'on',
    outline: resolved.outline === 'on',
    emboss: resolved.emboss === 'on',
    imprint: resolved.imprint === 'on',
    webHidden: resolved.webHidden === 'on',
  };
  if (fx.emboss) style.textEffect = 'emboss';
  else if (fx.imprint) style.textEffect = 'imprint';
  else if (fx.outline) style.textEffect = 'outline';
  else if (fx.shadow) style.textEffect = 'shadow';
  if (fx.webHidden) style.webHidden = true;
  if (resolved.emphasisMark !== undefined && resolved.emphasisMark !== 'none') style.emphasisMark = resolved.emphasisMark;
  if (resolved.kerningPt !== undefined) style.kerningPt = resolved.kerningPt;

  const csOverrides: { -readonly [K in keyof ComplexScriptOverrides]: ComplexScriptOverrides[K] } = {};
  if (resolved.boldCs !== undefined && resolved.csToggles !== undefined) csOverrides.bold = resolved.csToggles.boldCs;
  if (resolved.italicCs !== undefined && resolved.csToggles !== undefined) csOverrides.italic = resolved.csToggles.italicCs;
  if (resolved.fontSizeCsPt !== undefined) csOverrides.fontSizePt = resolved.fontSizeCsPt;
  const cs = Object.keys(csOverrides).length > 0 ? csOverrides : undefined;
  const finalStyle = resolved.direction === 'rtl' ? applyComplexScriptStyle(style, cs) : style;

  return {
    style: finalStyle,
    hidden: t.hidden,
    ...(cs !== undefined ? { cs } : {}),
    ...(resolved.eastAsiaFont !== undefined ? { eastAsiaFont: resolved.eastAsiaFont } : {}),
    ...(resolved.csFont !== undefined ? { csFont: resolved.csFont } : {}),
    ...(resolved.languageCs !== undefined ? { languageCs: resolved.languageCs } : {}),
    ...(resolved.languageEa !== undefined ? { languageEa: resolved.languageEa } : {}),
  };
}

/** Convenience: cascade + convert. */
export function resolveRunStyle(sheet: StyleSheet, input: RunCascadeInput): ResolvedRun {
  return toRunStyle(resolveRunProps(sheet, input));
}

/** Heading level from `w:outlineLvl` (cascaded) or a `Heading1..6` style id / `heading N` style name. */
export function headingLevelOf(sheet: StyleSheet, props: ParaProps, styleIdOverride?: string): 1 | 2 | 3 | 4 | 5 | 6 | undefined {
  const lvl = props.outlineLevel;
  if (lvl !== undefined) {
    if (lvl >= 0 && lvl <= 5) return (lvl + 1) as 1 | 2 | 3 | 4 | 5 | 6;
    // §17.3.1.20: levels 7-9 (zero-based 6..8) are outline levels below `h6`; HTML has nothing deeper, so clamp to 6.
    if (lvl >= 6 && lvl <= 8) return 6;
    // `9` is "body text": it explicitly overrides a heading level inherited through `basedOn` (and a `Heading N` style name).
    if (lvl >= 9) return undefined;
  }
  const id = styleIdOverride ?? props.styleId ?? sheet.defaultParagraphStyleId;
  if (id === undefined) return undefined;
  const style = sheet.styles.get(id);
  const candidates = [id, style?.name ?? ''];
  for (const c of candidates) {
    const m = /^heading\s*([1-6])$/i.exec(c);
    if (m) return Number(m[1]) as 1 | 2 | 3 | 4 | 5 | 6;
  }
  return undefined;
}
