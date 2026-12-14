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
import { parseOdfBorder, parseOdfLengthPt, parseOdfPercent } from './units.js';

type Mut<T> = { -readonly [K in keyof T]?: T[K] };

// ---------------------------------------------------------------------------
// Attribute helpers
// ---------------------------------------------------------------------------

const fo = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.fo, name);
const st = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.style, name);
const tx = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.text, name);
const sv = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.svg, name);

function child(el: XmlElement, name: string): XmlElement | undefined {
  for (const c of el.children) {
    if (c.type === 'element' && c.ns === ODF_NS.style && c.localName === name) return c;
  }
  return undefined;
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
}

export interface CellLayer {
  readonly backgroundColor?: string;
  readonly clearBackground: boolean;
  readonly borders: Mut<BoxBorders>;
  readonly padding: { top?: number; right?: number; bottom?: number; left?: number };
  readonly verticalAlign?: 'top' | 'middle' | 'bottom';
}

export interface OdfStyleProps {
  readonly text: TextLayer;
  readonly para: ParaLayer;
  readonly cell: CellLayer;
  readonly columnWidthPt?: number;
  readonly rowHeightPt?: number;
  readonly minRowHeightPt?: number;
  readonly rowKeepTogether?: boolean;
  readonly tableWidthPt?: number;
  readonly listStyleName?: string;
  readonly masterPageName?: string;
  readonly tabStopDistancePt?: number;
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
  return { set, clearBackground, pagination: { ...a.pagination, ...b.pagination } };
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

/** Layers `b` over `a`. */
export function mergeProps(a: OdfStyleProps, b: OdfStyleProps): OdfStyleProps {
  const columnWidthPt = b.columnWidthPt ?? a.columnWidthPt;
  const rowHeightPt = b.rowHeightPt ?? a.rowHeightPt;
  const minRowHeightPt = b.minRowHeightPt ?? a.minRowHeightPt;
  const rowKeepTogether = b.rowKeepTogether ?? a.rowKeepTogether;
  const tableWidthPt = b.tableWidthPt ?? a.tableWidthPt;
  const listStyleName = b.listStyleName ?? a.listStyleName;
  const masterPageName = b.masterPageName ?? a.masterPageName;
  const tabStopDistancePt = b.tabStopDistancePt ?? a.tabStopDistancePt;
  return {
    text: mergeText(a.text, b.text),
    para: mergePara(a.para, b.para),
    cell: mergeCell(a.cell, b.cell),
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
  return out;
}

// ---------------------------------------------------------------------------
// Property parsing
// ---------------------------------------------------------------------------

function parseColor(v: string | undefined): string | undefined {
  return sanitizeCssColor(v);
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

function parseTextProps(el: XmlElement, fontFamilies: ReadonlyMap<string, string>): TextLayer {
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

  const color = parseColor(fo(el, 'color'));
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
  if (fontName !== undefined && fontName !== '') set.fontFamily = fontFamilies.get(fontName) ?? fontName;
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

function parseParaProps(el: XmlElement): ParaLayer {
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
  const indent = parseOdfLengthPt(fo(el, 'text-indent'));
  if (indent !== undefined) set.firstLineIndentPt = indent;

  const lineHeight = fo(el, 'line-height');
  if (lineHeight !== undefined) {
    if (lineHeight === 'normal') {
      delete set.lineHeight;
      delete set.lineHeightPt;
      set.lineHeightRule = 'auto';
    } else {
      const pct = parseOdfPercent(lineHeight);
      if (pct !== undefined) {
        set.lineHeight = pct;
        delete set.lineHeightPt;
        set.lineHeightRule = 'auto';
      } else {
        const pt = parseOdfLengthPt(lineHeight);
        if (pt !== undefined && pt > 0) {
          delete set.lineHeight;
          set.lineHeightPt = pt;
          set.lineHeightRule = 'exact';
        }
      }
    }
  }
  const atLeast = parseOdfLengthPt(st(el, 'line-height-at-least'));
  if (atLeast !== undefined && atLeast > 0) {
    delete set.lineHeight;
    set.lineHeightPt = atLeast;
    set.lineHeightRule = 'atLeast';
  }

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
  const widows = fo(el, 'widows');
  const orphans = fo(el, 'orphans');
  if (widows !== undefined || orphans !== undefined) {
    const w = Number.parseInt(widows ?? '', 10);
    const o = Number.parseInt(orphans ?? '', 10);
    pagination.widowControl = (Number.isFinite(w) && w >= 2) || (Number.isFinite(o) && o >= 2);
  }

  return { set, clearBackground, pagination };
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

function propsFromStyleElement(el: XmlElement, fontFamilies: ReadonlyMap<string, string>): OdfStyleProps {
  let props: OdfStyleProps = EMPTY_PROPS;
  const textEl = child(el, 'text-properties');
  const paraEl = child(el, 'paragraph-properties');
  const cellEl = child(el, 'table-cell-properties');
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

  props = {
    text: textEl !== undefined ? parseTextProps(textEl, fontFamilies) : EMPTY_PROPS.text,
    para: paraEl !== undefined ? parseParaProps(paraEl) : EMPTY_PROPS.para,
    cell: cellEl !== undefined ? parseCellProps(cellEl) : EMPTY_PROPS.cell,
    ...(columnWidthPt !== undefined ? { columnWidthPt } : {}),
    ...(rowHeightPt !== undefined ? { rowHeightPt } : {}),
    ...(minRowHeightPt !== undefined ? { minRowHeightPt } : {}),
    ...(keep !== undefined ? { rowKeepTogether: keep === 'always' } : {}),
    ...(tableWidthPt !== undefined ? { tableWidthPt } : {}),
    ...(listStyleName !== undefined && listStyleName !== '' ? { listStyleName } : {}),
    ...(masterPageName !== undefined && masterPageName !== '' ? { masterPageName } : {}),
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
}

export interface ListStyleDef {
  readonly name: string;
  readonly levels: ReadonlyMap<number, ListLevelDef>;
}

function parseListStyle(el: XmlElement, name: string): ListStyleDef {
  const levels = new Map<number, ListLevelDef>();
  for (const lvl of childElements(el, ODF_NS.text)) {
    let kind: ListLevelDef['kind'];
    if (lvl.localName === 'list-level-style-number') kind = 'number';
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
  readonly pageNumberStart?: number;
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

function parsePageLayout(el: XmlElement, name: string): PageLayoutDef {
  const props = child(el, 'page-layout-properties');
  const margins = props === undefined ? {} : parseSpacing(props, 'margin');
  const widthPt = parseOdfLengthPt(fo(props, 'page-width'));
  const heightPt = parseOdfLengthPt(fo(props, 'page-height'));
  const orient = st(props, 'print-orientation');
  const orientation = orient === 'landscape' || orient === 'portrait' ? orient : undefined;
  const columnsEl = props === undefined ? undefined : child(props, 'columns');
  const colCount = Number.parseInt(fo(columnsEl, 'column-count') ?? '1', 10);
  const columnGapPt = parseOdfLengthPt(fo(columnsEl, 'column-gap'));
  const colSepEl = columnsEl === undefined ? undefined : child(columnsEl, 'column-sep');
  const columnRule = colSepEl !== undefined && st(colSepEl, 'style') !== 'none' ? true : undefined;
  const first = Number.parseInt(st(props, 'first-page-number') ?? '', 10);

  const hf = (container: 'header-style' | 'footer-style'): { height: number; gap: number } => {
    const wrap = child(el, container);
    const p = wrap === undefined ? undefined : child(wrap, 'header-footer-properties');
    if (p === undefined) return { height: 0, gap: 0 };
    const height = parseOdfLengthPt(fo(p, 'min-height')) ?? parseOdfLengthPt(sv(p, 'height')) ?? parseOdfLengthPt(fo(p, 'height')) ?? 0;
    const gap = parseOdfLengthPt(fo(p, container === 'header-style' ? 'margin-bottom' : 'margin-top')) ?? 0;
    return { height: Math.max(0, height), gap: Math.max(0, gap) };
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
    ...(Number.isFinite(first) && first > 0 ? { pageNumberStart: first } : {}),
  };
}

/**
 * Converts an ODF page layout into `PageSetup`. ODF headers/footers live INSIDE the page margin,
 * so the IR body margin is `margin + header height + gap` and the header distance is the raw margin.
 */
export function buildPageSetup(layout: PageLayoutDef | undefined, master: MasterPageDef | undefined, defaultTabStopPt?: number): PageSetup {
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
      top: hasHeader ? top + layout.headerHeightPt + layout.headerGapPt : top,
      right: layout.margins.right ?? d.marginsPt.right,
      bottom: hasFooter ? bottom + layout.footerHeightPt + layout.footerGapPt : bottom,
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
    ...(defaultTabStopPt !== undefined && defaultTabStopPt > 0 ? { defaultTabStopPt } : {}),
  };
}

// ---------------------------------------------------------------------------
// Style sheet
// ---------------------------------------------------------------------------

export type StyleScope = 'content' | 'styles';

const key = (family: string, name: string): string => `${family}\u0000${name}`;

export class OdfStyleSheet {
  readonly fontFamilies = new Map<string, string>();
  readonly fonts: FontDescriptor[] = [];
  readonly pageLayouts = new Map<string, PageLayoutDef>();
  readonly masterPages = new Map<string, MasterPageDef>();
  /** Style names that participate in a `style:parent-style-name` cycle. */
  readonly cycleIds = new Set<string>();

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
          this.masterPages.set(name, {
            name,
            ...(layoutName !== undefined ? { layoutName } : {}),
            ...(header !== undefined ? { header } : {}),
            ...(footer !== undefined ? { footer } : {}),
            ...(headerLeft !== undefined ? { headerLeft } : {}),
            ...(footerLeft !== undefined ? { footerLeft } : {}),
            ...(headerFirst !== undefined ? { headerFirst } : {}),
            ...(footerFirst !== undefined ? { footerFirst } : {}),
          });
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
    for (const el of container.children) {
      if (el.type !== 'element' || el.ns !== ODF_NS.style && el.ns !== ODF_NS.text) continue;
      if (el.ns === ODF_NS.style && el.localName === 'style') {
        const name = st(el, 'name');
        const family = st(el, 'family');
        if (name === undefined || family === undefined) continue;
        const parent = st(el, 'parent-style-name');
        const props = propsFromStyleElement(el, this.fontFamilies);
        styles.set(key(family, name), {
          family,
          name,
          ...(parent !== undefined && parent !== '' ? { parentName: parent } : {}),
          ...props,
        });
      } else if (el.ns === ODF_NS.style && el.localName === 'default-style' && allowDefaults) {
        const family = st(el, 'family');
        if (family !== undefined) this.defaults.set(family, propsFromStyleElement(el, this.fontFamilies));
      } else if (el.ns === ODF_NS.text && el.localName === 'list-style') {
        const name = st(el, 'name');
        if (name !== undefined) lists.set(name, parseListStyle(el, name));
      } else if (el.ns === ODF_NS.style && el.localName === 'page-layout') {
        const name = st(el, 'name');
        if (name !== undefined) this.pageLayouts.set(name, parsePageLayout(el, name));
      }
    }
  }

  private lookup(family: string, name: string, scope: StyleScope, preferNamed: boolean): OdfStyle | undefined {
    const k = key(family, name);
    const auto = scope === 'content' ? this.autoContent : this.autoStyles;
    return preferNamed ? (this.named.get(k) ?? auto.get(k)) : (auto.get(k) ?? this.named.get(k));
  }

  /** Looks up a list style by name (automatic styles of the scope first). */
  listStyle(name: string | undefined, scope: StyleScope): ListStyleDef | undefined {
    if (name === undefined) return undefined;
    const auto = scope === 'content' ? this.autoContentLists : this.autoStylesLists;
    return auto.get(name) ?? this.namedLists.get(name);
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
