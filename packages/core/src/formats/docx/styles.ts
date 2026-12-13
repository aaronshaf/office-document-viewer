import type {
  BorderEdge,
  BoxBorders,
  BoxSpacingPt,
  ParagraphPaginationHints,
  ParagraphStyle,
  RunStyle,
  TabStop,
  TextAlignment,
} from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, parseXml, type XmlElement } from '../../xml/parser.js';
import { resolveColor, type Theme } from '../ooxml/theme.js';
import { eighthsOfPointToPt, halfPointsToPt, parseIntAttr, parseToggleAttr, twipsToPt, type ToggleValue } from '../ooxml/units.js';
import { wAttr, wChild, wChildren, wVal } from '../ooxml/wml.js';
import { sanitizeCssColor } from '../../security/sanitize.js';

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
  bold?: Toggle;
  italic?: Toggle;
  strike?: Toggle;
  dstrike?: Toggle;
  caps?: Toggle;
  smallCaps?: Toggle;
  hidden?: Toggle;
  underline?: NonNullable<RunStyle['underline']>;
  verticalAlign?: NonNullable<RunStyle['verticalAlign']>;
  /** `RRGGBB` hex, or the literal `'auto'`. */
  color?: string;
  /** `RRGGBB` hex from `w:shd`. */
  backgroundColor?: string;
  /** CSS color for `w:highlight`. */
  highlight?: string;
  border?: BorderEdge;
  language?: string;
  direction?: 'ltr' | 'rtl';
  /** `w:position` in pt (half-points / 2); positive raises the run. 0 is kept so direct formatting can cancel a style shift. */
  baselineShiftPt?: number;
}

export interface NumPr {
  numId?: string;
  ilvl?: number;
}

export interface ParaProps {
  styleId?: string;
  alignment?: TextAlignment;
  spaceBeforePt?: number;
  spaceAfterPt?: number;
  lineHeight?: number;
  lineHeightRule?: NonNullable<ParagraphStyle['lineHeightRule']>;
  indentLeftPt?: number;
  indentRightPt?: number;
  firstLineIndentPt?: number;
  /** `RRGGBB` hex. */
  backgroundColor?: string;
  borders?: { -readonly [K in keyof BoxBorders]?: BorderEdge };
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

/** `w:shd` fill as `RRGGBB`; `undefined` when absent, `auto`, or no fill. */
export function parseShadingFill(shd: XmlElement | undefined, theme: Theme | undefined): string | undefined {
  if (shd === undefined) return undefined;
  const pattern = wAttr(shd, 'val');
  if (pattern === 'nil') return undefined;
  const fill = resolveColor(theme, {
    val: wAttr(shd, 'fill'),
    themeColor: wAttr(shd, 'themeFill'),
    themeTint: wAttr(shd, 'themeFillTint'),
    themeShade: wAttr(shd, 'themeFillShade'),
  });
  return fill === undefined || fill === 'auto' ? undefined : fill;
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
  return {
    style,
    widthPt: style === 'none' ? 0 : eighthsOfPointToPt(sz ?? 4),
    ...(css !== undefined ? { color: css } : {}),
  };
}

/** Parses `w:pBdr`-style containers (top/left/bottom/right plus start/end aliases). */
export function parseBoxBorders(el: XmlElement | undefined, theme: Theme | undefined): NonNullable<ParaProps['borders']> | undefined {
  if (el === undefined) return undefined;
  const out: NonNullable<ParaProps['borders']> = {};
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

/** Parses a `w:tblCellMar` / `w:tcMar` container in twips. */
export function parseCellMargins(el: XmlElement | undefined): Partial<BoxSpacingPt> | undefined {
  if (el === undefined) return undefined;
  const out: { -readonly [K in keyof BoxSpacingPt]?: number } = {};
  for (const child of childElements(el, NS.w)) {
    const w = parseIntAttr(child, 'w');
    if (w === undefined) continue;
    const pt = twipsToPt(w);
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

/** Parses `w:rPr` into sparse `RunProps`. */
export function parseRunProps(rPr: XmlElement | undefined, theme: Theme | undefined): RunProps {
  const out: RunProps = {};
  if (rPr === undefined) return out;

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

  const toggles: ReadonlyArray<readonly [string, 'bold' | 'italic' | 'strike' | 'dstrike' | 'caps' | 'smallCaps' | 'hidden']> = [
    ['b', 'bold'],
    ['i', 'italic'],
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

  const u = wChild(rPr, 'u');
  if (u !== undefined) {
    const parsed = parseUnderline(wVal(u));
    if (parsed !== undefined) out.underline = parsed;
  }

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

  const lang = wVal(wChild(rPr, 'lang'));
  if (lang !== undefined && lang !== '') out.language = lang;

  const rtl = wChild(rPr, 'rtl');
  if (rtl !== undefined) out.direction = parseToggleAttr(rtl) === 'on' ? 'rtl' : 'ltr';

  const position = parseIntAttr(wChild(rPr, 'position'), 'val');
  if (position !== undefined) out.baselineShiftPt = halfPointsToPt(position);

  return out;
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

/** Parses `w:pPr` into sparse `ParaProps` (the nested `w:rPr` and `w:sectPr` are ignored here). */
export function parseParagraphProps(pPr: XmlElement | undefined, theme: Theme | undefined): ParaProps {
  const out: ParaProps = {};
  if (pPr === undefined) return out;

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
    if (before !== undefined) out.spaceBeforePt = twipsToPt(before);
    if (after !== undefined) out.spaceAfterPt = twipsToPt(after);
    if (line !== undefined && line > 0) {
      if (rule === 'exact' || rule === 'atLeast') {
        out.lineHeightRule = rule;
        out.lineHeight = twipsToPt(line);
      } else {
        out.lineHeightRule = 'auto';
        out.lineHeight = line / 240;
      }
    }
  }

  const ind = wChild(pPr, 'ind');
  if (ind !== undefined) {
    const left = parseIntAttr(ind, 'left') ?? parseIntAttr(ind, 'start');
    const right = parseIntAttr(ind, 'right') ?? parseIntAttr(ind, 'end');
    const firstLine = parseIntAttr(ind, 'firstLine');
    const hanging = parseIntAttr(ind, 'hanging');
    if (left !== undefined) out.indentLeftPt = twipsToPt(left);
    if (right !== undefined) out.indentRightPt = twipsToPt(right);
    if (hanging !== undefined && hanging > 0) out.firstLineIndentPt = -twipsToPt(hanging);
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

  return out;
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

function parseTableStyleProps(style: XmlElement, theme: Theme | undefined): TableStyleProps {
  const props: TableStyleProps = { conditional: new Map() };
  const tblPr = wChild(style, 'tblPr');
  const borders = parseTableBorders(wChild(tblPr, 'tblBorders'), theme);
  if (borders !== undefined) props.borders = borders;
  const mar = parseCellMargins(wChild(tblPr, 'tblCellMar'));
  if (mar !== undefined) props.cellMarginPt = mar;
  const tblShd = parseShadingFill(wChild(tblPr, 'shd'), theme);
  if (tblShd !== undefined) props.backgroundColor = tblShd;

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
  }
  if (props.direction !== undefined) style.direction = props.direction;
  if (props.contextualSpacing) style.contextualSpacing = true;
  if (props.dropCapLines !== undefined) style.dropCapLines = props.dropCapLines;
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
}

type ToggleKey = 'bold' | 'italic' | 'strike' | 'dstrike' | 'caps' | 'smallCaps' | 'hidden';
const TOGGLE_KEYS: readonly ToggleKey[] = ['bold', 'italic', 'strike', 'dstrike', 'caps', 'smallCaps', 'hidden'];

function isDark(hex: string): boolean {
  const n = Number.parseInt(hex, 16);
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
export function resolveRunProps(sheet: StyleSheet, input: RunCascadeInput): RunProps & { toggles: Record<ToggleKey, boolean> } {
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
  for (const key of TOGGLE_KEYS) {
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
    toggles[key] = v;
  }
  return Object.assign(merged, { toggles });
}

/** Converts cascaded run properties into the IR `RunStyle`. */
export function toRunStyle(resolved: RunProps & { toggles: Record<ToggleKey, boolean> }): ResolvedRun {
  const style: { -readonly [K in keyof RunStyle]: RunStyle[K] } = {};
  const t = resolved.toggles;
  if (resolved.fontFamily !== undefined) style.fontFamily = resolved.fontFamily;
  if (resolved.fontSizePt !== undefined) style.fontSizePt = resolved.fontSizePt;
  if (t.bold) style.bold = true;
  if (t.italic) style.italic = true;
  if (resolved.underline !== undefined && resolved.underline !== 'none') style.underline = resolved.underline;
  if (t.dstrike) style.strikethrough = 'double';
  else if (t.strike) style.strikethrough = 'single';
  if (resolved.verticalAlign !== undefined && resolved.verticalAlign !== 'baseline') style.verticalAlign = resolved.verticalAlign;
  if (t.smallCaps) style.textTransform = 'small-caps';
  if (t.caps) style.textTransform = 'uppercase';

  const bgHex = resolved.backgroundColor;
  const bg = bgHex === undefined ? undefined : sanitizeCssColor(bgHex);
  if (bg !== undefined) style.backgroundColor = bg;

  if (resolved.color !== undefined) {
    if (resolved.color === 'auto') {
      // "Automatic" text flips to white on dark shading.
      if (bgHex !== undefined && isDark(bgHex)) style.color = '#ffffff';
    } else {
      const c = sanitizeCssColor(resolved.color);
      if (c !== undefined) style.color = c;
    }
  } else if (bgHex !== undefined && isDark(bgHex)) {
    style.color = '#ffffff';
  }

  if (resolved.highlight !== undefined && resolved.highlight !== '') style.highlight = resolved.highlight;
  if (resolved.border !== undefined && resolved.border.style !== 'none') style.border = resolved.border;
  if (resolved.language !== undefined) style.language = resolved.language;
  if (resolved.direction === 'rtl') style.direction = 'rtl';
  if (resolved.baselineShiftPt !== undefined && resolved.baselineShiftPt !== 0) style.baselineShiftPt = resolved.baselineShiftPt;

  return {
    style,
    hidden: t.hidden,
    ...(resolved.eastAsiaFont !== undefined ? { eastAsiaFont: resolved.eastAsiaFont } : {}),
    ...(resolved.csFont !== undefined ? { csFont: resolved.csFont } : {}),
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
    if (lvl >= 6 && lvl <= 8) return undefined;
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
