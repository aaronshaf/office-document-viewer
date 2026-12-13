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
  if (el === undefined) return false;
  const raw = getAttr(el, null, 'val');
  if (raw === undefined) return true;
  const v = raw.trim().toLowerCase();
  return v !== '0' && v !== 'false';
}

/** `c:dLbls` (§21.2.2.49) shows value or percent labels, and is not suppressed by a sibling `c:delete`. */
function dLblsShowValues(dLbls: XmlElement | undefined): boolean {
  if (dLbls === undefined) return false;
  if (chartBool(cChild(dLbls, 'delete'))) return false;
  return chartBool(cChild(dLbls, 'showVal')) || chartBool(cChild(dLbls, 'showPercent'));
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

/** Resolves a `c:cat` / `c:val` / `c:xVal` / `c:yVal` holder to its cached cells. */
function cacheOf(holder: XmlElement | undefined): { cache: XmlElement | undefined; numeric: boolean } {
  if (holder === undefined) return { cache: undefined, numeric: false };
  const strRef = cChild(holder, 'strRef');
  if (strRef !== undefined) return { cache: cChild(strRef, 'strCache'), numeric: false };
  const numRef = cChild(holder, 'numRef');
  if (numRef !== undefined) return { cache: cChild(numRef, 'numCache'), numeric: true };
  const strLit = cChild(holder, 'strLit');
  if (strLit !== undefined) return { cache: strLit, numeric: false };
  const numLit = cChild(holder, 'numLit');
  if (numLit !== undefined) return { cache: numLit, numeric: true };
  const multi = cChild(holder, 'multiLvlStrRef');
  if (multi !== undefined) {
    // Multi-level categories: the first `c:lvl` is the innermost (leaf) level.
    const lvl = cChild(cChild(multi, 'multiLvlStrCache'), 'lvl');
    return { cache: lvl, numeric: false };
  }
  return { cache: undefined, numeric: false };
}

function readStrings(holder: XmlElement | undefined): string[] {
  return readPoints(cacheOf(holder).cache, toText, '');
}

function readNumbers(holder: XmlElement | undefined): number[] {
  return readPoints(cacheOf(holder).cache, toNumber, 0);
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

function chartTitle(chart: XmlElement): string | undefined {
  const title = cChild(chart, 'title');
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
 * Parses a ChartML part (`c:chartSpace`) into a `ChartNode` from the cached series data.
 * Returns `undefined` for malformed XML or chart types without a mapped `ChartKind`.
 * Combo charts keep the first chart type and merge the series of every recognized chart element.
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
  let categories: string[] | undefined;
  let showDataLabels = false;

  for (const el of childElements(plotArea, NS.c)) {
    const mapped = CHART_ELEMENT_KIND[el.localName];
    if (mapped === undefined) continue;
    const kind: ChartKind =
      mapped === 'bar-or-column' ? (getAttr(cChild(el, 'barDir'), null, 'val') === 'bar' ? 'bar' : 'column') : mapped;
    if (!kinds.includes(kind)) kinds.push(kind);
    if (dLblsShowValues(cChild(el, 'dLbls'))) showDataLabels = true;

    for (const ser of childElements(el, NS.c, 'ser')) {
      const index = series.length;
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
      series.push({
        name: seriesName(ser, index),
        values,
        ...(isScatter && xValues.length > 0 ? { xValues } : {}),
        ...(color !== undefined ? { color } : {}),
      });
    }
  }
  const first = kinds[0];
  if (first === undefined) return undefined;

  const title = chartTitle(chart) ?? (meta.title !== undefined && meta.title !== '' ? meta.title : undefined);
  const alt = meta.alt !== undefined && meta.alt !== '' ? meta.alt : (title ?? 'Chart');
  return {
    kinds,
    node: {
      kind: 'chart',
      chartKind: first,
      ...(title !== undefined ? { title } : {}),
      categories: categories ?? [],
      series,
      ...(showDataLabels ? { showDataLabels: true } : {}),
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
