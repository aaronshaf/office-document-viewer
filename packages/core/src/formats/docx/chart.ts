import type { ChartKind, ChartNode, ChartSeries, ChartTextStyle } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, getAttr, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import type { Theme } from '../ooxml/theme.js';
import { parseSolidFill } from '../pptx/shapes.js';
import {
  indexForUniqueId,
  isChartNaError,
  multiLvlStrLitInnermostLevel,
  parseChart16Extensions,
} from './chartExtensions.js';
import { formatChartCategoryValue } from './chartNumberFormat.js';
import { isChartExXml, parseChartExPartDetailed } from './chartEx.js';

/** Caps guarding against hostile `c:pt idx` values that would force huge sparse arrays. */
const MAX_POINTS = 10_000;

const CHART_ELEMENT_KIND: Readonly<Record<string, ChartKind | 'bar-or-column'>> = {
  barChart: 'bar-or-column',
  bar3DChart: 'bar-or-column',
  lineChart: 'line',
  line3DChart: 'line',
  pieChart: 'pie',
  pie3DChart: 'pie',
  ofPieChart: 'pie',
  doughnutChart: 'doughnut',
  areaChart: 'area',
  area3DChart: 'area',
  scatterChart: 'scatter',
  radarChart: 'radar',
  bubbleChart: 'bubble',
  // §21.2.2.198 `c:stockChart`: high / low / open / close series over a category (usually date) axis, drawn as lines.
  stockChart: 'line',
};

/** CT_Boolean (§21.2.2): a present element with no `@val` is true; `0` / `false` is false. */
function chartBool(el: XmlElement | undefined): boolean {
  const raw = el === undefined ? undefined : getAttr(el, null, 'val');
  return el !== undefined && (raw === undefined || !['0', 'false'].includes(raw.trim().toLowerCase()));
}

/** `c:dLbls` (§21.2.2.49) shows value or percent labels, and is not suppressed by a sibling `c:delete`. */
function dLblsShowValues(dLbls: XmlElement | undefined): boolean {
  return !chartBool(cChild(dLbls, 'delete')) && (chartBool(cChild(dLbls, 'showVal')) || chartBool(cChild(dLbls, 'showPercent')));
}

export interface ChartMeta {
  readonly widthPt?: number;
  readonly heightPt?: number;
  readonly alt?: string;
  readonly title?: string;
  readonly partPath: string;
  /** Optional resolver mapping a chart-part relationship ID (`r:embed`) to a registered asset ID. */
  readonly resolveImage?: (relId: string) => string | undefined;
}

export interface ParsedChart {
  readonly node: ChartNode;
  /** Every distinct chart type found in the plot area (more than one means a combo chart). */
  readonly kinds: readonly ChartKind[];
}

function cChild(el: XmlElement | undefined, name: string): XmlElement | undefined {
  return el === undefined ? undefined : childElements(el, NS.c, name)[0];
}

/** Collects `c:pt` of a cache/literal as a dense array keyed by `idx`, filling gaps with `fill`. */
function readPoints<T>(cache: XmlElement | undefined, map: (v: string) => T, fill: T): T[] {
  if (cache === undefined) return [];
  const points: { idx: number; value: T }[] = [];
  let seq = 0;
  for (const pt of childElements(cache, NS.c, 'pt')) {
    const raw = Number(getAttr(pt, null, 'idx'));
    const idx = Number.isInteger(raw) && raw >= 0 ? raw : seq;
    seq = idx + 1;
    if (idx >= MAX_POINTS) continue;
    const v = cChild(pt, 'v');
    points.push({ idx, value: v === undefined ? fill : map(textContent(v)) });
  }
  points.sort((a, b) => a.idx - b.idx);
  const out: T[] = [];
  for (const p of points) {
    while (out.length < p.idx) out.push(fill);
    out[p.idx] = p.value;
  }
  return out;
}

function toNumber(raw: string): number {
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : 0;
}

function toText(raw: string): string {
  return raw.trim();
}

/** Resolves a `c:cat` / `c:val` / `c:xVal` / `c:yVal` holder to its cached cells; the first spelling present wins, in this order. */
function cacheOf(holder: XmlElement | undefined): XmlElement | undefined {
  if (holder === undefined) return undefined;
  const strRef = cChild(holder, 'strRef');
  if (strRef !== undefined) return cChild(strRef, 'strCache');
  const numRef = cChild(holder, 'numRef');
  if (numRef !== undefined) return cChild(numRef, 'numCache');
  const strLit = cChild(holder, 'strLit');
  if (strLit !== undefined) return strLit;
  const numLit = cChild(holder, 'numLit');
  if (numLit !== undefined) return numLit;
  const multi = cChild(holder, 'multiLvlStrRef');
  // Multi-level categories: the first `c:lvl` is the innermost (leaf) level.
  if (multi !== undefined) {
    const cache = cChild(cChild(multi, 'multiLvlStrCache'), 'lvl');
    if (cache !== undefined) return cache;
    return multiLvlStrLitInnermostLevel(parseChart16Extensions(holder).multiLvlStrLit);
  }
  return multiLvlStrLitInnermostLevel(parseChart16Extensions(holder).multiLvlStrLit);
}

function readStrings(holder: XmlElement | undefined): string[] {
  return readPoints(cacheOf(holder), toText, '');
}

/** `c:formatCode` (§21.2.2.71) of a numeric cache/literal (`c:numRef/c:numCache`, `c:numLit`); `undefined` for string data. */
function cacheFormatCode(holder: XmlElement | undefined): string | undefined {
  if (holder === undefined) return undefined;
  const cache = cChild(cChild(holder, 'numRef'), 'numCache') ?? cChild(holder, 'numLit');
  const code = cache === undefined ? undefined : cChild(cache, 'formatCode');
  const text = code === undefined ? undefined : textContent(code).trim();
  const ext = parseChart16Extensions(holder).formatCode2 ?? (cache === undefined ? undefined : parseChart16Extensions(cache).formatCode2);
  if (ext !== undefined && ext !== '') return ext;
  return text === undefined || text === '' ? undefined : text;
}

/**
 * Category labels of a `c:cat` / `c:xVal` holder. Numeric categories are displayed through their number format
 * (§21.2.2.71): the axis `c:numFmt` when it is not source-linked, else the cache's own `c:formatCode`, so a date
 * serial such as `37261` reads `1/5/2002` instead of the raw number. String categories pass through unchanged.
 */
function readCategoryLabels(holder: XmlElement | undefined, axisNumFmt: XmlElement | undefined, date1904: boolean): string[] {
  const raw = readStrings(holder);
  const cacheCode = cacheFormatCode(holder);
  if (cacheCode === undefined) return raw;
  const sourceLinked = getAttr(axisNumFmt, null, 'sourceLinked');
  const axisCode = getAttr(axisNumFmt, null, 'formatCode')?.trim();
  const code = axisCode !== undefined && axisCode !== '' && (sourceLinked === '0' || sourceLinked === 'false') ? axisCode : cacheCode;
  return raw.map((label) => (label === '' ? label : formatChartCategoryValue(label, code, date1904)));
}

/**
 * True when a series paints nothing: its line is `a:noFill` (§20.1.2.2.24) and its marker symbol is `none`
 * (§21.2.2.32 `c:marker/c:symbol`). A series with a visible marker (e.g. a stock chart's close dots) still paints.
 */
function seriesPaintsNothing(ser: XmlElement): boolean {
  const spPr = cChild(ser, 'spPr');
  const ln = spPr === undefined ? undefined : childElements(spPr, NS.a, 'ln')[0];
  const lineHidden = ln !== undefined && childElements(ln, NS.a, 'noFill').length > 0;
  const symbol = getAttr(cChild(cChild(ser, 'marker'), 'symbol'), null, 'val');
  return lineHidden && symbol === 'none';
}

const MARKER_SYMBOLS: ReadonlySet<string> = new Set(['none', 'circle', 'square', 'diamond', 'triangle', 'x', 'plus', 'dash', 'dot', 'auto']);

/**
 * `c:marker/c:symbol/@val` (§21.2.2.32 / ST_MarkerStyle §21.2.3.28) of a series. `star` and `picture` have no IR
 * counterpart and read as `undefined`, so the renderer keeps its default dot.
 * Without a series-level marker the chart-group `c:marker val="0"` (§21.2.2.97, "show marker" = false) hides the dots.
 */
function markerSymbolOf(ser: XmlElement, group: XmlElement): ChartSeries['markerSymbol'] {
  const raw = getAttr(cChild(cChild(ser, 'marker'), 'symbol'), null, 'val')?.trim();
  if (raw !== undefined && MARKER_SYMBOLS.has(raw)) return raw as ChartSeries['markerSymbol'];
  const groupMarker = cChild(group, 'marker');
  if (cChild(ser, 'marker') === undefined && groupMarker !== undefined && !chartBool(groupMarker)) return 'none';
  return undefined;
}

/**
 * `c:radarStyle/@val` (§21.2.2.146): `filled` radar polygons carry no marker symbol (IR: `markerSymbol` stays unset, which
 * the renderer paints as a translucent fill); `standard` / `marker` radars are line-only, so each series gets an explicit
 * symbol (`none` for `standard`, the authored symbol or `auto` for `marker`).
 */
function radarMarkerSymbolOf(ser: XmlElement, group: XmlElement): ChartSeries['markerSymbol'] {
  const style = getAttr(cChild(group, 'radarStyle'), null, 'val')?.trim();
  if (style === 'filled') return undefined;
  const explicit = markerSymbolOf(ser, group);
  if (explicit !== undefined) return explicit;
  return style === 'marker' ? 'auto' : 'none';
}

function readNumbers(holder: XmlElement | undefined): number[] {
  return readPoints(cacheOf(holder), toNumber, 0);
}

function cIdx(el: XmlElement): number | undefined {
  const raw = getAttr(cChild(el, 'idx'), null, 'val') ?? getAttr(el, null, 'idx');
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 && n < MAX_POINTS ? n : undefined;
}

/** Numeric cache/literal with finite values (gaps stay `0`) and `blankIndices` for missing/empty `c:pt` slots. */
function readNumericSeries(holder: XmlElement | undefined, dispNaAsBlank = false): { values: number[]; blanks: number[] } {
  const cache = cacheOf(holder);
  if (cache === undefined) return { values: [], blanks: [] };
  const points: { idx: number; raw: string | undefined }[] = [];
  let seq = 0;
  for (const pt of childElements(cache, NS.c, 'pt')) {
    const rawIdx = Number(getAttr(pt, null, 'idx'));
    const idx = Number.isInteger(rawIdx) && rawIdx >= 0 ? rawIdx : seq;
    seq = idx + 1;
    if (idx >= MAX_POINTS) continue;
    const v = cChild(pt, 'v');
    points.push({ idx, raw: v === undefined ? undefined : textContent(v) });
  }
  points.sort((a, b) => a.idx - b.idx);
  const values: number[] = [];
  const blanks: number[] = [];
  for (const p of points) {
    while (values.length < p.idx) {
      blanks.push(values.length);
      values.push(0);
    }
    const empty = p.raw === undefined || p.raw.trim() === '' || (dispNaAsBlank && isChartNaError(p.raw));
    if (empty) {
      if (!blanks.includes(p.idx)) blanks.push(p.idx);
      values[p.idx] = 0;
    } else {
      values[p.idx] = toNumber(p.raw ?? '');
    }
  }
  return { values, blanks };
}

function applyCategoryFilterExceptions(
  ser: XmlElement,
  theme: Theme | undefined,
  pointColors: (string | undefined)[] | undefined,
  pointLabels: (string | undefined)[] | undefined,
): { pointColors?: (string | undefined)[]; pointLabels?: (string | undefined)[] } {
  const ext = parseChart16Extensions(ser);
  if (ext.categoryFilterExceptions.length === 0) {
    return {
      ...(pointColors !== undefined ? { pointColors } : {}),
      ...(pointLabels !== undefined ? { pointLabels } : {}),
    };
  }
  const colors = pointColors !== undefined ? [...pointColors] : [];
  const labels = pointLabels !== undefined ? [...pointLabels] : [];
  let anyC = pointColors !== undefined;
  let anyL = pointLabels !== undefined;
  for (const ex of ext.categoryFilterExceptions) {
    const idx = indexForUniqueId(ext.dataPointUniqueIdMap, ex.uniqueId);
    if (idx === undefined) continue;
    if (ex.spPr !== undefined) {
      const hex = toHexColor(parseSolidFill(ex.spPr, theme));
      if (hex !== undefined) {
        colors[idx] = hex;
        anyC = true;
      }
    }
    if (ex.dLbl !== undefined) {
      labels[idx] = chartBool(cChild(ex.dLbl, 'delete')) ? '' : '1';
      anyL = true;
    }
  }
  return {
    ...(anyC ? { pointColors: colors } : {}),
    ...(anyL ? { pointLabels: labels } : {}),
  };
}

function pointColorsOf(ser: XmlElement, theme: Theme | undefined): (string | undefined)[] | undefined {
  const colors: (string | undefined)[] = [];
  let any = false;
  for (const dPt of childElements(ser, NS.c, 'dPt')) {
    const idx = cIdx(dPt);
    if (idx === undefined) continue;
    const spPr = cChild(dPt, 'spPr');
    const fill = spPr === undefined ? undefined : parseSolidFill(spPr, theme);
    const hex = toHexColor(fill);
    if (hex === undefined) continue;
    colors[idx] = hex;
    any = true;
  }
  return any ? colors : undefined;
}

function pointLabelsOf(ser: XmlElement): (string | undefined)[] | undefined {
  const dLbls = cChild(ser, 'dLbls');
  if (dLbls === undefined) return undefined;
  const labels: (string | undefined)[] = [];
  let any = false;
  for (const dLbl of childElements(dLbls, NS.c, 'dLbl')) {
    const idx = cIdx(dLbl);
    if (idx === undefined) continue;
    any = true;
    labels[idx] = chartBool(cChild(dLbl, 'delete')) ? '' : '1';
  }
  return any ? labels : undefined;
}

function dispBlanksAsOf(chart: XmlElement): ChartNode['dispBlanksAs'] {
  const raw = getAttr(cChild(chart, 'dispBlanksAs'), null, 'val')?.trim();
  return raw === 'gap' || raw === 'span' || raw === 'zero' ? raw : undefined;
}

function seriesName(ser: XmlElement, index: number): string {
  const tx = cChild(ser, 'tx');
  if (tx !== undefined) {
    const strRef = cChild(tx, 'strRef');
    const cached = readPoints(cChild(strRef, 'strCache'), toText, '').find((s) => s !== '');
    if (cached !== undefined) return cached;
    const v = cChild(tx, 'v');
    const direct = v === undefined ? '' : textContent(v).trim();
    if (direct !== '') return direct;
  }
  return `Series ${index + 1}`;
}

/** `#rrggbb` from the CSS color helpers (alpha dropped). */
function toHexColor(css: string | undefined): string | undefined {
  if (css === undefined) return undefined;
  if (/^#[0-9a-fA-F]{6}$/.test(css)) return css.toLowerCase();
  const m = /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,/.exec(css);
  if (m === null) return undefined;
  const h = (s: string | undefined): string => Math.min(255, Number(s)).toString(16).padStart(2, '0');
  return `#${h(m[1])}${h(m[2])}${h(m[3])}`;
}

function seriesColor(ser: XmlElement, theme: Theme | undefined): string | undefined {
  const spPr = cChild(ser, 'spPr');
  if (spPr === undefined) return undefined;
  const fill = parseSolidFill(spPr, theme);
  const line = fill === undefined ? parseSolidFill(childElements(spPr, NS.a, 'ln')[0], theme) : undefined;
  return toHexColor(fill ?? line);
}

function clampInt(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.round(v)));
}

/** First `a:defRPr` (or `a:rPr`) under chart `c:txPr` paragraph defaults. */
function defRPrFromTxPr(txPr: XmlElement | undefined): XmlElement | undefined {
  if (txPr === undefined) return undefined;
  for (const p of childElements(txPr, NS.a, 'p')) {
    const pPr = childElements(p, NS.a, 'pPr')[0];
    const fromPPr = pPr === undefined ? undefined : childElements(pPr, NS.a, 'defRPr')[0];
    if (fromPPr !== undefined) return fromPPr;
    for (const r of childElements(p, NS.a, 'r')) {
      const rPr = childElements(r, NS.a, 'rPr')[0];
      if (rPr !== undefined) return rPr;
    }
  }
  return undefined;
}

/** Parses `c:txPr` font size (`a:defRPr/@sz` in 1/100 pt), bold, and solid fill (incl. themed lumMod/lumOff). */
function chartTextStyleOf(txPr: XmlElement | undefined, theme: Theme | undefined): ChartTextStyle | undefined {
  const defRPr = defRPrFromTxPr(txPr);
  if (defRPr === undefined) return undefined;
  const szRaw = Number(getAttr(defRPr, null, 'sz'));
  const fontSizePt = Number.isFinite(szRaw) && szRaw > 0 ? Math.round((szRaw / 100) * 100) / 100 : undefined;
  const b = getAttr(defRPr, null, 'b')?.trim().toLowerCase();
  const bold = b === '1' || b === 'true' ? true : b === '0' || b === 'false' ? false : undefined;
  const fill = parseSolidFill(defRPr, theme);
  const color = toHexColor(fill);
  if (fontSizePt === undefined && bold === undefined && color === undefined) {
    return undefined;
  }
  return {
    ...(fontSizePt !== undefined ? { fontSizePt } : {}),
    ...(bold !== undefined ? { bold } : {}),
    ...(color !== undefined ? { color } : {}),
  };
}

function gapWidthOf(el: XmlElement): number | undefined {
  const raw = Number(getAttr(cChild(el, 'gapWidth'), null, 'val'));
  return Number.isFinite(raw) ? clampInt(raw, 0, 500) : undefined;
}

function overlapOf(el: XmlElement): number | undefined {
  const raw = Number(getAttr(cChild(el, 'overlap'), null, 'val'));
  return Number.isFinite(raw) ? clampInt(raw, -100, 100) : undefined;
}

/** Text of a `c:title` (rich text paragraphs joined by a space, else the cached string reference). */
function titleText(title: XmlElement | undefined): string | undefined {
  const tx = cChild(title, 'tx');
  if (tx === undefined) return undefined;
  const rich = cChild(tx, 'rich');
  if (rich !== undefined) {
    const paragraphs = childElements(rich, NS.a, 'p');
    const text = paragraphs
      .map((p) => {
        let s = '';
        const walk = (el: XmlElement): void => {
          for (const child of el.children) {
            if (child.type !== 'element') continue;
            if (child.ns === NS.a && child.localName === 't') s += textContent(child);
            else walk(child);
          }
        };
        walk(p);
        return s;
      })
      .filter((s) => s !== '')
      .join(' ')
      .trim();
    if (text !== '') return text;
  }
  const cached = readPoints(cChild(cChild(tx, 'strRef'), 'strCache'), toText, '').find((s) => s !== '');
  return cached;
}

/**
 * ECMA-376 Part 1 §21.2.2.7 `c:autoTitleDeleted` & §21.2.2.210 `c:title`:
 * when `autoTitleDeleted` is false and `c:title` lacks `c:tx`, synthesize
 * `firstSeriesName` for a single-series chart or `"Chart Title"` for multi-series charts.
 */
export function resolveChartAutoTitle(
  autoTitleDeleted: boolean,
  hasExplicitTx: boolean,
  seriesCount: number,
  firstSeriesName?: string,
): string | undefined {
  if (autoTitleDeleted || hasExplicitTx) return undefined;
  if (seriesCount === 1) {
    return firstSeriesName !== undefined && firstSeriesName.trim() !== '' ? firstSeriesName : 'Chart Title';
  }
  if (seriesCount > 1) return 'Chart Title';
  return undefined;
}

function chartTitle(chart: XmlElement): string | undefined {
  return titleText(cChild(chart, 'title'));
}

interface ChartSpaceChrome {
  readonly backgroundColor?: string;
  readonly backgroundImageAssetId?: string;
  readonly borderColor?: string;
  readonly borderWidthPt?: number;
}

/** Parses ECMA-376 §21.2.2.29 `c:chartSpace/c:spPr` fill (picture/solid) and outer border stroke. */
function chartLineStroke(
  spPr: XmlElement | undefined,
  theme: Theme | undefined,
): { readonly color?: string; readonly widthPt?: number } {
  if (spPr === undefined) return {};
  const ln = childElements(spPr, NS.a, 'ln')[0];
  if (ln === undefined || childElements(ln, NS.a, 'noFill')[0] !== undefined) return {};
  const color = parseSolidFill(ln, theme);
  if (color === undefined) return {};
  const wRaw = Number(getAttr(ln, null, 'w'));
  const widthPt = Number.isFinite(wRaw) && wRaw > 0 ? Math.round((wRaw / 12700) * 100) / 100 : 0.75;
  return { color, widthPt };
}

function chartSpaceChromeOf(
  root: XmlElement,
  theme: Theme | undefined,
  resolveImage?: (relId: string) => string | undefined,
): ChartSpaceChrome {
  const spPr = cChild(root, 'spPr');
  if (spPr === undefined) return {};
  let backgroundImageAssetId: string | undefined;
  const blipFill = childElements(spPr, NS.a, 'blipFill')[0];
  if (blipFill !== undefined && resolveImage !== undefined) {
    const blip = childElements(blipFill, NS.a, 'blip')[0];
    const embedId = blip === undefined ? undefined : getAttr(blip, NS.r, 'embed');
    if (embedId !== undefined) {
      backgroundImageAssetId = resolveImage(embedId);
    }
  }
  const solidFill = backgroundImageAssetId === undefined ? parseSolidFill(spPr, theme) : undefined;
  let borderColor: string | undefined;
  let borderWidthPt: number | undefined;
  const ln = childElements(spPr, NS.a, 'ln')[0];
  if (ln !== undefined && childElements(ln, NS.a, 'noFill').length === 0) {
    const lnFill = parseSolidFill(ln, theme);
    if (lnFill !== undefined) {
      borderColor = lnFill;
      const wRaw = Number(getAttr(ln, null, 'w'));
      borderWidthPt = Number.isFinite(wRaw) && wRaw > 0 ? Math.round((wRaw / 12700) * 100) / 100 : 0.75;
    }
  }
  return {
    ...(solidFill !== undefined ? { backgroundColor: solidFill } : {}),
    ...(backgroundImageAssetId !== undefined ? { backgroundImageAssetId } : {}),
    ...(borderColor !== undefined ? { borderColor } : {}),
    ...(borderWidthPt !== undefined ? { borderWidthPt } : {}),
  };
}

/** `c:grouping/@val` (§21.2.2.76) of a plot chart element; only the stacked modes are reported. */
function groupingOf(el: XmlElement): ChartNode['grouping'] {
  const val = getAttr(cChild(el, 'grouping'), null, 'val');
  return val === 'stacked' || val === 'percentStacked' ? val : undefined;
}

const LEGEND_POSITIONS: Readonly<Record<string, NonNullable<ChartNode['legendPosition']>>> = {
  t: 'top',
  b: 'bottom',
  l: 'left',
  r: 'right',
  tr: 'right',
};

/** `c:legend` (§21.2.2.93): an explicit position, or `none` when the legend is deleted. */
function legendPositionOf(chart: XmlElement, seriesCount: number): ChartNode['legendPosition'] {
  const legend = cChild(chart, 'legend');
  if (legend === undefined) return undefined;
  if (chartBool(cChild(legend, 'delete'))) return 'none';
  const entries = childElements(legend, NS.c, 'legendEntry');
  if (entries.length > 0) {
    const deleted = entries.filter((e) => chartBool(cChild(e, 'delete')));
    if (deleted.length === entries.length) return 'none';
    if (seriesCount > 0 && deleted.length >= seriesCount) {
      const idxs = new Set(deleted.map(cIdx).filter((n): n is number => n !== undefined));
      if ([...Array(seriesCount).keys()].every((i) => idxs.has(i))) return 'none';
    }
  }
  const pos = getAttr(cChild(legend, 'legendPos'), null, 'val');
  return pos !== undefined && Object.hasOwn(LEGEND_POSITIONS, pos) ? LEGEND_POSITIONS[pos] : undefined;
}

/** Category and value axis (`c:catAx`/`c:dateAx`/`c:serAx` vs `c:valAx`), x-then-y for scatter's two value axes. */
function axesOf(plotArea: XmlElement): { x: XmlElement | undefined; y: XmlElement | undefined } {
  const catAx = cChild(plotArea, 'catAx') ?? cChild(plotArea, 'dateAx');
  const valAxes = childElements(plotArea, NS.c, 'valAx');
  if (catAx !== undefined) return { x: catAx, y: valAxes[0] };
  return valAxes.length > 1 ? { x: valAxes[0], y: valAxes[1] } : { x: undefined, y: valAxes[0] };
}

/** `c:errBars` (§21.2.2.58) as per-point magnitudes aligned to `values`; `undefined` when absent or all zero. */
function errorBarsOf(ser: XmlElement, values: readonly number[]): number[] | undefined {
  const bars = childElements(ser, NS.c, 'errBars').find((b) => getAttr(cChild(b, 'errDir'), null, 'val') !== 'x');
  if (bars === undefined) return undefined;
  const type = getAttr(cChild(bars, 'errValType'), null, 'val');
  const amount = Number(getAttr(cChild(bars, 'val'), null, 'val'));
  let out: number[] | undefined;
  if (type === 'fixedVal') {
    if (Number.isFinite(amount) && amount > 0) out = values.map(() => amount);
  } else if (type === 'percentage') {
    if (Number.isFinite(amount) && amount > 0) out = values.map((v) => (Math.abs(v) * amount) / 100);
  } else if (type === 'cust') {
    const plus = readNumbers(cChild(bars, 'plus'));
    const raw = plus.length > 0 ? plus : readNumbers(cChild(bars, 'minus'));
    const mags = raw.map((n) => (Number.isFinite(n) ? Math.abs(n) : 0));
    while (mags.length < values.length) mags.push(0);
    out = mags.slice(0, Math.max(values.length, 0));
  }
  return out !== undefined && out.some((n) => n > 0) ? out : undefined;
}

/**
 * Parses a ChartML part (`c:chartSpace`) into a `ChartNode` from the cached series data.
 * Returns `undefined` for malformed XML or chart types without a mapped `ChartKind`.
 * Combo charts keep the first chart type's series as `series`; the series of the other chart types become `secondarySeries`
 * (typed by the second distinct chart type).
 */
export function parseChartPartDetailed(xml: string, theme: Theme | undefined, meta: ChartMeta): ParsedChart | undefined {
  // `cx:chartSpace` (MS-ODRAWXML chartex: boxWhisker, waterfall, funnel, treemap, sunburst, ...) has its own part grammar.
  if (isChartExXml(xml)) return parseChartExPartDetailed(xml, theme, meta);
  let root: XmlElement;
  try {
    root = parseXml(xml, meta.partPath);
  } catch {
    return undefined;
  }
  const chart = root.ns === NS.c && root.localName === 'chart' ? root : cChild(root, 'chart') ?? findDescendant(root, NS.c, 'chart');
  const plotArea = cChild(chart, 'plotArea');
  if (chart === undefined || plotArea === undefined) return undefined;

  const kinds: ChartKind[] = [];
  const series: ChartSeries[] = [];
  const secondarySeries: ChartSeries[] = [];
  let seriesCount = 0;
  let grouping: ChartNode['grouping'];
  let categories: string[] | undefined;
  let showDataLabels = false;
  let firstSliceAngleDeg: number | undefined;
  let gapWidth: number | undefined;
  let overlap: number | undefined;

  const chart16 = parseChart16Extensions(root);
  const dispNaAsBlank = chart16.dataDisplayOptions16?.dispNaAsBlank === true;
  const dispBlanksAs = dispBlanksAsOf(chart) ?? (dispNaAsBlank ? 'gap' : undefined);
  const date1904 = chartBool(cChild(root, 'date1904'));
  const axes = axesOf(plotArea);
  const categoryNumFmt = cChild(axes.x, 'numFmt');
  for (const el of childElements(plotArea, NS.c)) {
    // Own properties only: a hostile `c:constructor` / `c:toString` must not resolve through Object.prototype.
    const mapped = Object.hasOwn(CHART_ELEMENT_KIND, el.localName) ? CHART_ELEMENT_KIND[el.localName] : undefined;
    if (mapped === undefined) continue;
    if (
      firstSliceAngleDeg === undefined &&
      (el.localName === 'pieChart' || el.localName === 'pie3DChart' || el.localName === 'doughnutChart' || el.localName === 'ofPieChart')
    ) {
      const angRaw = getAttr(cChild(el, 'firstSliceAng'), null, 'val');
      if (angRaw !== undefined) {
        const deg = Number.parseInt(angRaw, 10);
        if (Number.isFinite(deg)) firstSliceAngleDeg = ((deg % 360) + 360) % 360;
      }
    }
    const kind: ChartKind =
      mapped === 'bar-or-column' ? (getAttr(cChild(el, 'barDir'), null, 'val') === 'bar' ? 'bar' : 'column') : mapped;
    const isExtendedKind = kind === 'radar' || kind === 'bubble';
    const groupSeriesEls = childElements(el, NS.c, 'ser');
    if (isExtendedKind && groupSeriesEls.length === 0) continue;
    let addedAnyForGroup = false;
    const prevKindsLen = kinds.length;
    if (!kinds.includes(kind)) kinds.push(kind);
    if (kinds.length === 1 && grouping === undefined) grouping = groupingOf(el);
    if (
      (el.localName === 'barChart' || el.localName === 'bar3DChart') &&
      gapWidth === undefined &&
      overlap === undefined
    ) {
      gapWidth = gapWidthOf(el);
      overlap = overlapOf(el);
    }
    // Series of the first chart type are primary; every other chart type in the plot area is the combo overlay.
    const target = kind === kinds[0] ? series : secondarySeries;
    if (dLblsShowValues(cChild(el, 'dLbls'))) showDataLabels = true;

    for (const ser of groupSeriesEls) {
      const index = seriesCount++;
      // A stock series with `a:ln/a:noFill` and no marker (the high / low series, drawn only as hi-low lines) paints
      // nothing; keep just its category labels so the axes still read.
      if (el.localName === 'stockChart' && seriesPaintsNothing(ser)) {
        if (categories === undefined) categories = readCategoryLabels(cChild(ser, 'cat'), categoryNumFmt, date1904);
        continue;
      }
      if (dLblsShowValues(cChild(ser, 'dLbls'))) showDataLabels = true;
      const isScatter = kind === 'scatter';
      const isBubble = kind === 'bubble';
      const numeric = readNumericSeries(cChild(ser, 'val') ?? cChild(ser, 'yVal'), dispNaAsBlank);
      const values = numeric.values;
      const xValues = isScatter || isBubble ? readNumbers(cChild(ser, 'xVal')) : [];
      const bubbleSizes = isBubble ? readNumbers(cChild(ser, 'bubbleSize')) : [];
      if (isExtendedKind && values.length === 0 && xValues.length === 0 && bubbleSizes.length === 0) {
        continue;
      }
      addedAnyForGroup = true;
      if (categories === undefined) {
        let cats = readCategoryLabels(cChild(ser, 'cat'), categoryNumFmt, date1904);
        if (cats.length === 0 && (isScatter || isBubble)) {
          const xHolder = cChild(ser, 'xVal');
          cats = readCategoryLabels(xHolder, categoryNumFmt, date1904);
        }
        categories = cats;
      }
      const color = seriesColor(ser, theme);
      const errorBars = errorBarsOf(ser, values);
      const filtered = applyCategoryFilterExceptions(ser, theme, pointColorsOf(ser, theme), pointLabelsOf(ser));
      const pointColors = filtered.pointColors;
      const pointLabels = filtered.pointLabels;
      const markerSymbol =
        kind === 'radar' ? radarMarkerSymbolOf(ser, el) : kind === 'line' ? markerSymbolOf(ser, el) : undefined;
      target.push({
        name: seriesName(ser, index),
        values,
        ...(xValues.length > 0 ? { xValues } : {}),
        ...(bubbleSizes.length > 0 ? { bubbleSizes } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(errorBars !== undefined ? { errorBars } : {}),
        ...(pointColors !== undefined ? { pointColors } : {}),
        ...(pointLabels !== undefined ? { pointLabels } : {}),
        ...((dispBlanksAs !== undefined || dispNaAsBlank) && numeric.blanks.length > 0 ? { blankIndices: numeric.blanks } : {}),
        ...(markerSymbol !== undefined ? { markerSymbol } : {}),
      });
    }
    if (isExtendedKind && !addedAnyForGroup && kinds.length > prevKindsLen) {
      kinds.pop();
    }
  }
  const first = kinds[0];
  if (first === undefined) return undefined;

  const explicitTitle = chartTitle(chart);
  const metaTitle = meta.title !== undefined && meta.title !== '' ? meta.title : undefined;
  const autoDelEl = cChild(chart, 'autoTitleDeleted');
  const autoTitle =
    explicitTitle === undefined &&
    metaTitle === undefined &&
    cChild(chart, 'title') !== undefined &&
    autoDelEl !== undefined &&
    !chartBool(autoDelEl)
      ? resolveChartAutoTitle(false, false, series.length, series[0]?.name)
      : undefined;
  const title = explicitTitle ?? metaTitle ?? autoTitle;
  const chrome = chartSpaceChromeOf(root, theme, meta.resolveImage);
  const alt = meta.alt !== undefined && meta.alt !== '' ? meta.alt : (title ?? 'Chart');
  const legendPosition = legendPositionOf(chart, series.length + secondarySeries.length);
  const legend = cChild(chart, 'legend');
  const titleEl = cChild(chart, 'title');
  const titleStyle =
    chartTextStyleOf(cChild(titleEl, 'txPr'), theme) ?? chartTextStyleOf(cChild(root, 'txPr'), theme);
  const categoryAxisLabelStyle = chartTextStyleOf(cChild(axes.x, 'txPr'), theme);
  const valueAxisLabelStyle = chartTextStyleOf(cChild(axes.y, 'txPr'), theme);
  const legendLabelStyle = chartTextStyleOf(cChild(legend, 'txPr'), theme);
  const valueGrid = chartLineStroke(cChild(cChild(axes.y, 'majorGridlines'), 'spPr'), theme);
  const categoryAxisLine = chartLineStroke(cChild(axes.x, 'spPr'), theme);
  const lblOffsetRaw = Number(getAttr(cChild(axes.x, 'lblOffset'), null, 'val'));
  const categoryLabelOffsetPct = Number.isFinite(lblOffsetRaw) ? lblOffsetRaw : undefined;
  const yScaling = cChild(axes.y, 'scaling');
  const reverseAxis = getAttr(cChild(yScaling, 'orientation'), null, 'val') === 'maxMin';
  const logBaseRaw = Number(getAttr(cChild(yScaling, 'logBase'), null, 'val'));
  const logBase = Number.isFinite(logBaseRaw) && logBaseRaw >= 2 && logBaseRaw <= 1000 ? logBaseRaw : undefined;
  const axisMinRaw = Number(getAttr(cChild(yScaling, 'min'), null, 'val'));
  const axisMaxRaw = Number(getAttr(cChild(yScaling, 'max'), null, 'val'));
  const axisMin = Number.isFinite(axisMinRaw) ? axisMinRaw : undefined;
  const axisMax = Number.isFinite(axisMaxRaw) ? axisMaxRaw : undefined;
  const xAxisTitle = titleText(cChild(axes.x, 'title'));
  const yAxisTitle = titleText(cChild(axes.y, 'title'));
  const formatCode =
    chart16.formatCode2 ??
    (axes.y === undefined ? undefined : parseChart16Extensions(axes.y).formatCode2) ??
    getAttr(cChild(axes.y, 'numFmt'), null, 'formatCode')?.trim();
  const valueFormat = formatCode === undefined || formatCode === '' || formatCode.toLowerCase() === 'general' ? undefined : formatCode;
  const secondaryKind = kinds[1];
  return {
    kinds,
    node: {
      kind: 'chart',
      chartKind: first,
      ...(title !== undefined ? { title } : {}),
      categories: categories ?? [],
      series,
      ...(showDataLabels ? { showDataLabels: true } : {}),
      ...(grouping !== undefined ? { grouping } : {}),
      ...(legendPosition !== undefined ? { legendPosition } : {}),
      ...(xAxisTitle !== undefined ? { xAxisTitle } : {}),
      ...(yAxisTitle !== undefined ? { yAxisTitle } : {}),
      ...(valueFormat !== undefined ? { valueFormat } : {}),
      ...(secondaryKind !== undefined && secondarySeries.length > 0 ? { secondarySeries, secondaryChartKind: secondaryKind } : {}),
      ...(reverseAxis ? { reverseAxis: true } : {}),
      ...(firstSliceAngleDeg !== undefined ? { firstSliceAngleDeg } : {}),
      ...(dispBlanksAs !== undefined ? { dispBlanksAs } : {}),
      ...(logBase !== undefined ? { logBase } : {}),
      ...(axisMin !== undefined ? { axisMin } : {}),
      ...(axisMax !== undefined ? { axisMax } : {}),
      ...(gapWidth !== undefined ? { gapWidth } : {}),
      ...(overlap !== undefined ? { overlap } : {}),
      ...(titleStyle !== undefined ? { titleStyle } : {}),
      ...(categoryAxisLabelStyle !== undefined ? { categoryAxisLabelStyle } : {}),
      ...(valueAxisLabelStyle !== undefined ? { valueAxisLabelStyle } : {}),
      ...(legendLabelStyle !== undefined ? { legendLabelStyle } : {}),
      ...(valueGrid.color !== undefined ? { valueGridColor: valueGrid.color } : {}),
      ...(valueGrid.widthPt !== undefined ? { valueGridWidthPt: valueGrid.widthPt } : {}),
      ...(categoryAxisLine.color !== undefined ? { categoryAxisLineColor: categoryAxisLine.color } : {}),
      ...(categoryLabelOffsetPct !== undefined ? { categoryLabelOffsetPct } : {}),
      ...chrome,
      ...(meta.widthPt !== undefined ? { widthPt: meta.widthPt } : {}),
      ...(meta.heightPt !== undefined ? { heightPt: meta.heightPt } : {}),
      alt,
    },
  };
}

/** See `parseChartPartDetailed`; returns just the `ChartNode`. */
export function parseChartPart(xml: string, theme: Theme | undefined, meta: ChartMeta): ChartNode | undefined {
  return parseChartPartDetailed(xml, theme, meta)?.node;
}

/** Alias for {@link parseChartPart}. */
export const parseChart = parseChartPart;
