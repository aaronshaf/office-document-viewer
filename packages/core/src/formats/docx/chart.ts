import type { ChartKind, ChartNode, ChartSeries } from '../../ir/types.js';
import { NS } from '../../xml/namespaces.js';
import { childElements, findDescendant, getAttr, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import type { Theme } from '../ooxml/theme.js';
import { parseSolidFill } from '../pptx/shapes.js';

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
  return multi === undefined ? undefined : cChild(cChild(multi, 'multiLvlStrCache'), 'lvl');
}

function readStrings(holder: XmlElement | undefined): string[] {
  return readPoints(cacheOf(holder), toText, '');
}

function readNumbers(holder: XmlElement | undefined): number[] {
  return readPoints(cacheOf(holder), toNumber, 0);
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
  if (/^#[0-9a-f]{6}$/.test(css)) return css;
  const m = /^rgba\((\d{1,3}), (\d{1,3}), (\d{1,3}),/.exec(css);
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

function chartTitle(chart: XmlElement): string | undefined {
  return titleText(cChild(chart, 'title'));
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
function legendPositionOf(chart: XmlElement): ChartNode['legendPosition'] {
  const legend = cChild(chart, 'legend');
  if (legend === undefined) return undefined;
  if (chartBool(cChild(legend, 'delete'))) return 'none';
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
    if (!kinds.includes(kind)) kinds.push(kind);
    if (kinds.length === 1 && grouping === undefined) grouping = groupingOf(el);
    // Series of the first chart type are primary; every other chart type in the plot area is the combo overlay.
    const target = kind === kinds[0] ? series : secondarySeries;
    if (dLblsShowValues(cChild(el, 'dLbls'))) showDataLabels = true;

    for (const ser of childElements(el, NS.c, 'ser')) {
      const index = seriesCount++;
      if (dLblsShowValues(cChild(ser, 'dLbls'))) showDataLabels = true;
      const isScatter = kind === 'scatter';
      const values = readNumbers(cChild(ser, 'val') ?? cChild(ser, 'yVal'));
      const xValues = isScatter ? readNumbers(cChild(ser, 'xVal')) : [];
      if (categories === undefined) {
        let cats = readStrings(cChild(ser, 'cat'));
        if (cats.length === 0 && isScatter) {
          const xHolder = cChild(ser, 'xVal');
          cats = readStrings(xHolder);
        }
        categories = cats;
      }
      const color = seriesColor(ser, theme);
      const errorBars = errorBarsOf(ser, values);
      target.push({
        name: seriesName(ser, index),
        values,
        ...(isScatter && xValues.length > 0 ? { xValues } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(errorBars !== undefined ? { errorBars } : {}),
      });
    }
  }
  const first = kinds[0];
  if (first === undefined) return undefined;

  const title = chartTitle(chart) ?? (meta.title !== undefined && meta.title !== '' ? meta.title : undefined);
  const alt = meta.alt !== undefined && meta.alt !== '' ? meta.alt : (title ?? 'Chart');
  const legendPosition = legendPositionOf(chart);
  const axes = axesOf(plotArea);
  const yScaling = cChild(axes.y, 'scaling');
  const reverseAxis = getAttr(cChild(yScaling, 'orientation'), null, 'val') === 'maxMin';
  const xAxisTitle = titleText(cChild(axes.x, 'title'));
  const yAxisTitle = titleText(cChild(axes.y, 'title'));
  const formatCode = getAttr(cChild(axes.y, 'numFmt'), null, 'formatCode')?.trim();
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
