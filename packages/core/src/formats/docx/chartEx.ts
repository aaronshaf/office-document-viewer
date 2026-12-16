import type { ChartKind, ChartNode, ChartSeries, ChartTextStyle } from '../../ir/types.js';
import { childElements, findDescendant, getAttr, parseXml, textContent, type XmlElement } from '../../xml/parser.js';
import type { Theme } from '../ooxml/theme.js';
import { parseSolidFill } from '../pptx/shapes.js';
import type { ChartMeta, ParsedChart } from './chart.js';

/**
 * Native OOXML **ChartEx** (`cx:chartSpace`, MS-ODRAWXML §2.24 / "chartex" 2014 drawing namespace):
 * `boxWhisker`, `waterfall`, `funnel`, `treemap` and `sunburst` series layouts reduced to the shared `ChartNode` IR.
 *
 * IR mapping (no dedicated ChartEx fields exist, so existing optional fields carry the extra semantics):
 * - `boxWhisker`: one `ChartSeries` per `cx:series`; `values` are every raw observation and `observationCategories` the
 *   category label of each observation (several observations share one category). `categories` lists the distinct labels.
 * - `waterfall`: one series of deltas; `pointLabels[idx] === 'subtotal'` marks the `cx:subtotals/cx:idx` totals
 *   (a total bar is drawn from zero to its own value), `pointColors` carry increase / decrease / total colors.
 * - `funnel`: one series of stage sizes over `categories`.
 * - `treemap` / `sunburst`: one series of leaf sizes; `observationCategories[i]` is the root→leaf path of leaf `i` joined by
 *   {@link CHARTEX_PATH_SEPARATOR}, `categories[i]` the leaf label.
 */

/** `xmlns:cx` of ChartEx parts (MS-ODRAWXML §2.24). */
export const CHARTEX_NS = 'http://schemas.microsoft.com/office/drawing/2014/chartex';

/** Joins a hierarchical category path (U+001F UNIT SEPARATOR) in `ChartSeries.observationCategories` of treemap / sunburst series. */
export const CHARTEX_PATH_SEPARATOR = '\u001f';

/** Caps guarding against hostile `cx:pt idx` values that would force huge sparse arrays. */
const MAX_POINTS = 10_000;

const LAYOUT_KIND: Readonly<Record<string, ChartKind>> = {
  boxWhisker: 'boxWhisker',
  waterfall: 'waterfall',
  funnel: 'funnel',
  treemap: 'treemap',
  sunburst: 'sunburst',
};

const LEGEND_POSITIONS: Readonly<Record<string, NonNullable<ChartNode['legendPosition']>>> = {
  t: 'top',
  b: 'bottom',
  l: 'left',
  r: 'right',
};

/**
 * True when `xml`'s root element is `chartSpace` in the ChartEx namespace. A `c:chartSpace` that merely declares
 * `xmlns:cx` on its root is not ChartEx, so the prefix the root itself uses is resolved first.
 */
export function isChartExXml(xml: string): boolean {
  const head = xml.length > 8192 ? xml.slice(0, 8192) : xml;
  const m = /<((?:[\w.-]+:)?)chartSpace\b([^>]*)>/.exec(head);
  if (m === null) return false;
  const prefix = m[1] ?? '';
  const attrs = m[2] ?? '';
  const decl = prefix === '' ? 'xmlns' : `xmlns:${prefix.slice(0, -1)}`;
  const escaped = decl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\s${escaped}\\s*=\\s*["']${CHARTEX_NS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`).test(attrs);
}

function cxChildren(el: XmlElement | undefined, name: string): XmlElement[] {
  return el === undefined ? [] : childElements(el, CHARTEX_NS, name);
}

function cxChild(el: XmlElement | undefined, name: string): XmlElement | undefined {
  return cxChildren(el, name)[0];
}

function boolAttr(el: XmlElement | undefined, name: string): boolean | undefined {
  const raw = getAttr(el, null, name)?.trim().toLowerCase();
  if (raw === '1' || raw === 'true') return true;
  if (raw === '0' || raw === 'false') return false;
  return undefined;
}

function finiteNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw.trim());
  return Number.isFinite(n) ? n : undefined;
}

/** Dense `cx:pt` array of a `cx:lvl` (gaps and non-finite entries become `fill`), bounded by {@link MAX_POINTS}. */
function levelPoints<T>(lvl: XmlElement, map: (raw: string) => T, fill: T): T[] {
  const out: T[] = [];
  let seq = 0;
  for (const pt of cxChildren(lvl, 'pt')) {
    const rawIdx = Number(getAttr(pt, null, 'idx'));
    const idx = Number.isInteger(rawIdx) && rawIdx >= 0 ? rawIdx : seq;
    seq = idx + 1;
    if (idx >= MAX_POINTS) continue;
    while (out.length < idx) out.push(fill);
    out[idx] = map(textContent(pt));
  }
  return out;
}

interface DataBlock {
  /** `cx:strDim` levels, innermost (leaf) level first, as MS-ODRAWXML lists them. */
  readonly levels: readonly (readonly string[])[];
  /** Primary numeric dimension (`cx:numDim type="val"`, else `"size"`), `undefined` cells for blanks. */
  readonly numbers: readonly (number | undefined)[];
  readonly formatCode?: string;
}

function readDataBlock(data: XmlElement): DataBlock {
  const levels: string[][] = [];
  for (const dim of cxChildren(data, 'strDim')) {
    const type = getAttr(dim, null, 'type');
    if (type !== undefined && type !== 'cat') continue;
    for (const lvl of cxChildren(dim, 'lvl')) levels.push(levelPoints(lvl, (raw) => raw.trim(), ''));
  }
  const numDims = cxChildren(data, 'numDim');
  const dim = numDims.find((d) => getAttr(d, null, 'type') === 'val') ?? numDims.find((d) => getAttr(d, null, 'type') === 'size') ?? numDims[0];
  const lvl = cxChild(dim, 'lvl');
  const numbers = lvl === undefined ? [] : levelPoints<number | undefined>(lvl, finiteNumber, undefined);
  const format = getAttr(lvl, null, 'formatCode')?.trim();
  return {
    levels,
    numbers,
    ...(format !== undefined && format !== '' && format.toLowerCase() !== 'general' ? { formatCode: format } : {}),
  };
}

function dataBlocksById(chartData: XmlElement | undefined): Map<string, DataBlock> {
  const map = new Map<string, DataBlock>();
  for (const data of cxChildren(chartData, 'data')) {
    map.set(getAttr(data, null, 'id') ?? String(map.size), readDataBlock(data));
  }
  return map;
}

/** `#rrggbb` from a CSS color produced by the DrawingML helpers (alpha dropped). */
function toHex(css: string | undefined): string | undefined {
  if (css === undefined) return undefined;
  if (/^#[0-9a-fA-F]{6}$/.test(css)) return css.toLowerCase();
  const m = /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,/.exec(css);
  if (m === null) return undefined;
  const h = (s: string | undefined): string => Math.min(255, Number(s)).toString(16).padStart(2, '0');
  return `#${h(m[1])}${h(m[2])}${h(m[3])}`;
}

/** Theme accent `n` (1-based, cycling through the six accents) as `#rrggbb`. */
function accentColor(theme: Theme | undefined, n: number): string | undefined {
  const hex = theme?.colors[`accent${(((n - 1) % 6) + 6) % 6 + 1}`];
  return hex !== undefined && /^[0-9a-fA-F]{6}$/.test(hex) ? `#${hex.toLowerCase()}` : undefined;
}

function spPrColor(spPr: XmlElement | undefined, theme: Theme | undefined): string | undefined {
  return spPr === undefined ? undefined : toHex(parseSolidFill(spPr, theme));
}

/** `cx:dataPt idx` fill overrides of a series, aligned by point index. */
function dataPointColors(series: XmlElement, theme: Theme | undefined): (string | undefined)[] {
  const colors: (string | undefined)[] = [];
  for (const dPt of cxChildren(series, 'dataPt')) {
    const idx = Number(getAttr(dPt, null, 'idx'));
    if (!Number.isInteger(idx) || idx < 0 || idx >= MAX_POINTS) continue;
    const color = spPrColor(cxChild(dPt, 'spPr'), theme);
    if (color !== undefined) colors[idx] = color;
  }
  return colors;
}

function richText(tx: XmlElement | undefined): string | undefined {
  const rich = cxChild(tx, 'rich');
  if (rich !== undefined) {
    const paragraphs = childElements(rich, 'http://schemas.openxmlformats.org/drawingml/2006/main', 'p');
    const text = paragraphs
      .map((p) => {
        let s = '';
        const walk = (el: XmlElement): void => {
          for (const child of el.children) {
            if (child.type !== 'element') continue;
            if (child.localName === 't' && child.ns === 'http://schemas.openxmlformats.org/drawingml/2006/main') s += textContent(child);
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
  const v = cxChild(cxChild(tx, 'txData'), 'v');
  const direct = v === undefined ? '' : textContent(v).trim();
  return direct === '' ? undefined : direct;
}

/** First `a:defRPr` / `a:rPr` size in a title's rich text, as a chart text style (`sz` in 1/100 pt). */
function titleStyleOf(tx: XmlElement | undefined, theme: Theme | undefined): ChartTextStyle | undefined {
  const rich = cxChild(tx, 'rich');
  const rPr = rich === undefined ? undefined : findDescendant(rich, 'http://schemas.openxmlformats.org/drawingml/2006/main', 'rPr') ?? findDescendant(rich, 'http://schemas.openxmlformats.org/drawingml/2006/main', 'defRPr');
  if (rPr === undefined) return undefined;
  const szRaw = Number(getAttr(rPr, null, 'sz'));
  const fontSizePt = Number.isFinite(szRaw) && szRaw > 0 ? Math.round(szRaw) / 100 : undefined;
  const b = getAttr(rPr, null, 'b')?.trim().toLowerCase();
  const bold = b === '1' || b === 'true' ? true : b === '0' || b === 'false' ? false : undefined;
  const color = toHex(parseSolidFill(rPr, theme));
  if (fontSizePt === undefined && bold === undefined && color === undefined) return undefined;
  return {
    ...(fontSizePt !== undefined ? { fontSizePt } : {}),
    ...(bold !== undefined ? { bold } : {}),
    ...(color !== undefined ? { color } : {}),
  };
}

function seriesNameOf(series: XmlElement, index: number): string {
  const v = cxChild(cxChild(cxChild(series, 'tx'), 'txData'), 'v');
  const name = v === undefined ? '' : textContent(v).trim();
  return name !== '' ? name : `Series ${index + 1}`;
}

/** Root→leaf label path of observation `i` from innermost-first `levels`; empty cells are skipped (ragged hierarchies). */
function hierarchyPath(levels: readonly (readonly string[])[], i: number): string[] {
  const path: string[] = [];
  for (let l = levels.length - 1; l >= 0; l--) {
    const label = levels[l]?.[i] ?? '';
    if (label !== '') path.push(label);
  }
  return path;
}

interface BuiltSeries {
  readonly series: ChartSeries;
  readonly categories: readonly string[];
  readonly formatCode?: string;
}

function buildSeries(
  layout: ChartKind,
  seriesEl: XmlElement,
  index: number,
  data: DataBlock | undefined,
  theme: Theme | undefined,
): BuiltSeries {
  const numbers = data?.numbers ?? [];
  const levels = data?.levels ?? [];
  const leafLabels = levels[0] ?? [];
  const name = seriesNameOf(seriesEl, index);
  const seriesFill = spPrColor(cxChild(seriesEl, 'spPr'), theme) ?? accentColor(theme, index + 1);
  const overrides = dataPointColors(seriesEl, theme);
  const hierarchical = layout === 'treemap' || layout === 'sunburst';

  const count = hierarchical
    ? Math.max(numbers.length, ...levels.map((l) => l.length))
    : Math.max(numbers.length, layout === 'boxWhisker' ? 0 : leafLabels.length);
  const blank: number[] = [];
  const values: number[] = [];
  for (let i = 0; i < count; i++) {
    const v = numbers[i];
    if (v === undefined) blank.push(i);
    values.push(v ?? 0);
  }

  if (hierarchical) {
    const paths: string[][] = [];
    for (let i = 0; i < count; i++) paths.push(hierarchyPath(levels, i));
    const categories = paths.map((p) => p[p.length - 1] ?? '');
    return {
      categories,
      ...(data?.formatCode !== undefined ? { formatCode: data.formatCode } : {}),
      series: {
        name,
        values,
        observationCategories: paths.map((p) => p.join(CHARTEX_PATH_SEPARATOR)),
        ...(seriesFill !== undefined ? { color: seriesFill } : {}),
        ...(blank.length > 0 ? { blankIndices: blank } : {}),
        ...(overrides.length > 0 ? { pointColors: overrides } : {}),
      },
    };
  }

  if (layout === 'boxWhisker') {
    const observed: number[] = [];
    const cats: string[] = [];
    for (let i = 0; i < count; i++) {
      const v = numbers[i];
      if (v === undefined) continue;
      observed.push(v);
      cats.push(leafLabels[i] ?? '');
    }
    return {
      categories: [...new Set(cats)],
      ...(data?.formatCode !== undefined ? { formatCode: data.formatCode } : {}),
      series: {
        name,
        values: observed,
        observationCategories: cats,
        ...(seriesFill !== undefined ? { color: seriesFill } : {}),
      },
    };
  }

  if (layout === 'waterfall') {
    const subtotals = new Set<number>();
    const subtotalsEl = cxChild(cxChild(seriesEl, 'layoutPr'), 'subtotals');
    for (const idx of cxChildren(subtotalsEl, 'idx')) {
      const n = Number(getAttr(idx, null, 'val'));
      if (Number.isInteger(n) && n >= 0 && n < MAX_POINTS) subtotals.add(n);
    }
    const increase = accentColor(theme, 1);
    const decrease = accentColor(theme, 2);
    const total = accentColor(theme, 3);
    const pointColors: (string | undefined)[] = [];
    const pointLabels: (string | undefined)[] = [];
    let anyColor = false;
    for (let i = 0; i < count; i++) {
      const isTotal = subtotals.has(i);
      if (isTotal) pointLabels[i] = 'subtotal';
      const color = overrides[i] ?? (isTotal ? total : (values[i] ?? 0) < 0 ? decrease : increase);
      if (color !== undefined) {
        pointColors[i] = color;
        anyColor = true;
      }
    }
    return {
      categories: leafLabels.slice(0, count),
      ...(data?.formatCode !== undefined ? { formatCode: data.formatCode } : {}),
      series: {
        name,
        values,
        ...(blank.length > 0 ? { blankIndices: blank } : {}),
        ...(anyColor ? { pointColors } : {}),
        ...(subtotals.size > 0 ? { pointLabels } : {}),
      },
    };
  }

  // funnel
  return {
    categories: leafLabels.slice(0, count),
    ...(data?.formatCode !== undefined ? { formatCode: data.formatCode } : {}),
    series: {
      name,
      values,
      ...(seriesFill !== undefined ? { color: seriesFill } : {}),
      ...(blank.length > 0 ? { blankIndices: blank } : {}),
      ...(overrides.length > 0 ? { pointColors: overrides } : {}),
    },
  };
}

function dataLabelsShown(series: readonly XmlElement[]): boolean {
  return series.some((s) => {
    const labels = cxChild(s, 'dataLabels');
    if (labels === undefined) return false;
    const vis = cxChild(labels, 'visibility');
    return vis === undefined ? true : boolAttr(vis, 'value') === true;
  });
}

/**
 * Parses a ChartEx part (`cx:chartSpace`) into a `ChartNode`. Returns `undefined` for malformed XML or layouts without a
 * `ChartKind` (`clusteredColumn`, `paretoLine`, `regionMap`, ...), so the caller can fall back to the `mc:Fallback` picture.
 */
export function parseChartExPartDetailed(xml: string, theme: Theme | undefined, meta: ChartMeta): ParsedChart | undefined {
  let root: XmlElement;
  try {
    root = parseXml(xml, meta.partPath);
  } catch {
    return undefined;
  }
  if (root.ns !== CHARTEX_NS || root.localName !== 'chartSpace') return undefined;

  const chart = cxChild(root, 'chart');
  const region = cxChild(cxChild(chart, 'plotArea'), 'plotAreaRegion');
  const seriesEls = cxChildren(region, 'series').filter((s) => Object.hasOwn(LAYOUT_KIND, getAttr(s, null, 'layoutId') ?? ''));
  const first = seriesEls[0];
  if (chart === undefined || first === undefined) return undefined;
  const layout = LAYOUT_KIND[getAttr(first, null, 'layoutId') as string] as ChartKind;
  // ChartEx has no combo charts: only series of the first layout are drawn.
  const sameLayout = seriesEls.filter((s) => getAttr(s, null, 'layoutId') === getAttr(first, null, 'layoutId'));

  const blocks = dataBlocksById(cxChild(root, 'chartData'));
  const built = sameLayout.map((el, i) => {
    const dataId = getAttr(cxChild(el, 'dataId'), null, 'val');
    const block = dataId !== undefined ? blocks.get(dataId) : [...blocks.values()][i];
    return buildSeries(layout, el, i, block, theme);
  });

  const categories: string[] = [];
  if (layout === 'boxWhisker') {
    for (const b of built) for (const c of b.categories) if (!categories.includes(c)) categories.push(c);
  } else {
    categories.push(...(built[0]?.categories ?? []));
  }

  const titleEl = cxChild(chart, 'title');
  const titleTx = cxChild(titleEl, 'tx');
  const title = richText(titleTx);
  const titleStyle = titleStyleOf(titleTx, theme);
  const metaTitle = meta.title !== undefined && meta.title !== '' ? meta.title : undefined;
  const resolvedTitle = title ?? metaTitle;
  const alt = meta.alt !== undefined && meta.alt !== '' ? meta.alt : (resolvedTitle ?? 'Chart');

  const legendEl = cxChild(chart, 'legend');
  const legendPosition: ChartNode['legendPosition'] =
    legendEl === undefined ? 'none' : (LEGEND_POSITIONS[getAttr(legendEl, null, 'pos') ?? 'r'] ?? 'right');

  const axes = cxChildren(cxChild(chart, 'plotArea'), 'axis');
  const valAxis = axes.find((a) => cxChild(a, 'valScaling') !== undefined);
  const scaling = cxChild(valAxis, 'valScaling');
  const axisMin = finiteNumber(getAttr(scaling, null, 'min'));
  const axisMax = finiteNumber(getAttr(scaling, null, 'max'));
  const formatCode = built.find((b) => b.formatCode !== undefined)?.formatCode;

  const node: ChartNode = {
    kind: 'chart',
    chartKind: layout,
    ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
    categories,
    series: built.map((b) => b.series),
    ...(dataLabelsShown(sameLayout) ? { showDataLabels: true } : {}),
    legendPosition,
    ...(formatCode !== undefined ? { valueFormat: formatCode } : {}),
    ...(axisMin !== undefined ? { axisMin } : {}),
    ...(axisMax !== undefined ? { axisMax } : {}),
    ...(titleStyle !== undefined ? { titleStyle } : {}),
    ...(meta.widthPt !== undefined ? { widthPt: meta.widthPt } : {}),
    ...(meta.heightPt !== undefined ? { heightPt: meta.heightPt } : {}),
    alt,
  };
  return { kinds: [layout], node };
}

/** See {@link parseChartExPartDetailed}; returns just the `ChartNode`. */
export function parseChartExPart(xml: string, theme: Theme | undefined, meta: ChartMeta): ChartNode | undefined {
  return parseChartExPartDetailed(xml, theme, meta)?.node;
}
