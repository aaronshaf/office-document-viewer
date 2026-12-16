import type { ChartNode, ChartSeries, ChartTextStyle } from '@office-document-viewer/core';

/**
 * Zero-dependency SVG chart renderer.
 *
 * Pure string emission: no DOM, safe for SSR. Every piece of document-supplied text
 * (title, categories, series names, alt text, colors) is escaped or validated before it
 * reaches the output, and every numeric coordinate passes through `n()` so the SVG can
 * never contain `NaN` / `Infinity`.
 */

export const CHART_PALETTE: readonly string[] = [
  '#2563eb',
  '#d97706',
  '#059669',
  '#dc2626',
  '#7c3aed',
  '#0891b2',
  '#db2777',
  '#65a30d',
];

const GRID = 'var(--odv-border-color, #e2e8f0)';
const AXIS = 'var(--odv-border-color, #94a3b8)';
const CHART_TEXT = 'var(--odv-text-color, #1e293b)';
const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';
const CHAR_W = 6.2;

/** Legacy SVG user units per point for charts without an exact extent (96 dpi ÷ 72 × the 0.94 zoom of {@link pickSize}). */
const LEGACY_UNITS_PER_PT = 1.25;

/**
 * Stroke user units per point inside the chart's own coordinate space. With an exact host extent (`wp:extent`
 * §20.4.2.7 / `p:xfrm`) the content is laid out in *points* (see {@link renderChartToSvg}), so `a:ln/@w`
 * (§20.1.2.2.24) maps 1:1; without one the legacy px-ish scale applies. Renders are synchronous, so module state is safe.
 */
let strokeUnitsPerPt = LEGACY_UNITS_PER_PT;

/** SVG `viewBox` units per chart layout unit (1 without an extent; `viewBoxWidth / extentWidthPt` with one). */
let viewUnitsPerLayoutUnit = 1;

/** Converts a legacy viewBox-pixel constant into the current layout unit (identity without an extent). */
function lu(viewBoxPx: number): number {
  return viewBoxPx / viewUnitsPerLayoutUnit;
}

/** True while laying out an extent-sized chart, whose layout unit is the point. */
let pointSpace = false;

/** Office's default size of un-styled chart labels (axis tick labels, legend entries) when `c:txPr` has no `sz`. */
const POINT_SPACE_LABEL_PT = 10;

/** Tick / legend label size: authored `sz`, else the 10 pt point-space default (or the legacy pixel default). */
function labelFontUnits(style: ChartTextStyle | undefined, legacyDefault: number): number {
  return fontUnits(style, pointSpace ? POINT_SPACE_LABEL_PT : legacyDefault);
}

/**
 * Effective font size: authored `c:txPr/a:defRPr/@sz` (§21.2.2.216 / §21.1.2.3.2) in points when present, else the
 * renderer default. Chart content is laid out in the same unit as these sizes (points for extent-sized charts).
 */
function fontUnits(style: ChartTextStyle | undefined, fallback: number): number {
  return typeof style?.fontSizePt === 'number' && Number.isFinite(style.fontSizePt) && style.fontSizePt > 0
    ? style.fontSizePt
    : fallback;
}

import { escapeHtml, pt } from './html/escape.js';

function esc(text: string): string {
  return escapeHtml(String(text));
}

/** Finite-number guard + compact formatting for SVG coordinates. */
function n(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function fmtValue(v: number): string {
  if (!Number.isFinite(v)) {
    return '0';
  }
  const abs = Math.abs(v);
  if (abs >= 1e9) {
    return `${+(v / 1e9).toFixed(2)}B`;
  }
  if (abs >= 1e6) {
    return `${+(v / 1e6).toFixed(2)}M`;
  }
  return String(+v.toFixed(abs < 1 ? 3 : 2));
}

function formatAxisTick(v: number, node: ChartNode): string {
  const asPercent = node.grouping === 'percentStacked' || (node.valueFormat?.includes('%') ?? false);
  if (asPercent) {
    return `${Number.isInteger(v) ? v : +v.toFixed(1)}%`;
  }
  if (node.valueFormat?.startsWith('$')) {
    return `$${fmtValue(v)}`;
  }
  return fmtValue(v);
}

const AXIS_TITLE_FILL = 'var(--odv-text-color, #1f2937)';

/** Compact value for on-chart data labels (no K/M/B compression). */
function formatDataLabelValue(v: number): string {
  if (!Number.isFinite(v)) {
    return '0';
  }
  if (Number.isInteger(v)) {
    return String(v);
  }
  return String(+v.toFixed(2)).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

const DATA_LABEL_FILL = 'var(--odv-text-color, #1f2937)';

function dataLabel(
  x: number,
  y: number,
  content: string,
  opts: { anchor?: 'start' | 'middle' | 'end' } = {},
): string {
  return `<text class="odv-chart-data-label" x="${n(x)}" y="${n(y)}" text-anchor="${opts.anchor ?? 'middle'}" font-size="10" font-family="${esc(FONT)}" fill="${DATA_LABEL_FILL}">${esc(content)}</text>`;
}

function truncate(text: string, maxChars: number): string {
  const max = Math.max(1, Math.floor(maxChars));
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`;
}

function safeColor(color: string | undefined, fallback: string): string {
  return color !== undefined && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(color) ? color : fallback;
}

function seriesColor(series: ChartSeries, index: number): string {
  return safeColor(series.color, CHART_PALETTE[index % CHART_PALETTE.length] as string);
}

function pointColor(series: ChartSeries, seriesIndex: number, pointIndex: number): string {
  return safeColor(series.pointColors?.[pointIndex], seriesColor(series, seriesIndex));
}

function isBlankIndex(series: ChartSeries, i: number): boolean {
  return series.blankIndices?.includes(i) === true;
}

function shouldShowPointLabel(node: ChartNode, series: ChartSeries, i: number): boolean {
  const override = series.pointLabels?.[i];
  if (override === '') {
    return false;
  }
  if (override !== undefined) {
    return true;
  }
  return node.showDataLabels === true;
}

function effectivePlotValue(node: ChartNode, series: ChartSeries, i: number): number | undefined {
  const raw = series.values[i];
  if (isBlankIndex(series, i)) {
    if (node.dispBlanksAs === 'gap' || node.dispBlanksAs === 'span') {
      return undefined;
    }
    return 0;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return undefined;
  }
  return raw;
}

function finiteValues(series: ChartSeries): number[] {
  return series.values.filter((v) => typeof v === 'number' && Number.isFinite(v));
}

// ---------- scales ----------

interface Scale {
  readonly min: number;
  readonly max: number;
  readonly ticks: readonly number[];
}

function niceStep(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) {
    return 1;
  }
  const exp = Math.floor(Math.log10(raw));
  const base = 10 ** exp;
  const f = raw / base;
  const nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nf * base;
}

function niceScale(lo: number, hi: number, target = 5): Scale {
  let a = Number.isFinite(lo) ? lo : 0;
  let b = Number.isFinite(hi) ? hi : 1;
  if (a > b) {
    [a, b] = [b, a];
  }
  if (a === b) {
    if (a === 0) {
      b = 1;
    } else if (a > 0) {
      a = 0;
    } else {
      b = 0;
    }
  }
  const step = niceStep((b - a) / target);
  const min = Math.floor(a / step + 1e-9) * step;
  const max = Math.ceil(b / step - 1e-9) * step;
  const count = clamp(Math.round((max - min) / step), 1, 20);
  const ticks: number[] = [];
  for (let i = 0; i <= count; i += 1) {
    ticks.push(Math.round((min + i * step) * 1e9) / 1e9);
  }
  const first = ticks[0] as number;
  const last = ticks[ticks.length - 1] as number;
  return { min: first, max: last > first ? last : first + 1, ticks };
}

/** Adds one major tick above the data max when it sits on the top gridline (spreadsheet-style headroom). */
function extendValueAxisHeadroom(scale: Scale, dataHi: number): Scale {
  if (scale.ticks.length < 2 || !Number.isFinite(dataHi)) {
    return scale;
  }
  const step = (scale.ticks[1] as number) - (scale.ticks[0] as number);
  if (!(step > 0)) {
    return scale;
  }
  const eps = Math.max(1e-9, Math.abs(step) * 1e-6);
  if (dataHi < scale.max - eps) {
    return scale;
  }
  const newMax = Math.round((scale.max + step) * 1e9) / 1e9;
  return { min: scale.min, max: newMax, ticks: [...scale.ticks, newMax] };
}

function rangeOf(values: readonly number[], includeZero: boolean): [number, number] {
  let lo = includeZero ? 0 : Infinity;
  let hi = includeZero ? 0 : -Infinity;
  for (const v of values) {
    lo = Math.min(lo, v);
    hi = Math.max(hi, v);
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    return [0, 1];
  }
  return [lo, hi];
}

/**
 * Automatic value-axis minimum when `c:scaling/c:min` is absent (automatic scaling is application-defined,
 * Part 1 §21.2 `c:scaling`). Office and
 * LibreOffice anchor an all-positive axis at zero unless the data spans less than one sixth of its maximum.
 */
function autoZeroBaseline(lo: number, hi: number): number {
  return lo > 0 && hi > 0 && (hi - lo) / hi > 1 / 6 ? 0 : lo;
}

function percentStackedScale(): Scale {
  return { min: 0, max: 100, ticks: [0, 25, 50, 75, 100] };
}

function stackedValueRange(node: ChartNode, count: number): [number, number] {
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < count; i += 1) {
    let pos = 0;
    let neg = 0;
    for (const s of node.series) {
      const v = s.values[i];
      if (typeof v === 'number' && Number.isFinite(v)) {
        if (v >= 0) {
          pos += v;
        } else {
          neg += v;
        }
      }
    }
    hi = Math.max(hi, pos);
    lo = Math.min(lo, neg);
  }
  return [lo, hi];
}

function categoryStackTotal(node: ChartNode, i: number): number {
  let total = 0;
  for (const s of node.series) {
    const v = s.values[i];
    if (typeof v === 'number' && Number.isFinite(v)) {
      total += Math.abs(v);
    }
  }
  return total;
}

function stackSegmentValue(node: ChartNode, v: number, categoryIndex: number): number {
  if (node.grouping !== 'percentStacked') {
    return v;
  }
  const total = categoryStackTotal(node, categoryIndex);
  if (total <= 0) {
    return 0;
  }
  return (Math.abs(v) / total) * 100 * (v < 0 ? -1 : 1);
}

// ---------- layout primitives ----------

interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

interface LegendItem {
  readonly name: string;
  readonly color: string;
  /** Draws a horizontal line swatch (line / radar series, `c:legendKey` of a line plot) instead of a filled square. */
  readonly line?: boolean;
  /** Draws a data-marker dot on a line swatch (series whose `c:marker/c:symbol` is not `none`). */
  readonly marker?: boolean;
}

function textStyleWeight(style: ChartTextStyle | undefined, fallback?: string): string | undefined {
  if (style?.bold === true) {
    return '600';
  }
  if (style?.bold === false) {
    return '400';
  }
  return fallback;
}

function styledTextOpts(
  style: ChartTextStyle | undefined,
  defaults: { size: number; weight?: string; fill: string; opacity?: number; anchor?: 'start' | 'middle' | 'end' },
): {
  anchor?: 'start' | 'middle' | 'end';
  size?: number;
  weight?: string;
  opacity?: number;
  fill?: string;
} {
  const weight = textStyleWeight(style, defaults.weight);
  return {
    ...(defaults.anchor !== undefined ? { anchor: defaults.anchor } : {}),
    size: n(fontUnits(style, defaults.size)),
    ...(weight !== undefined ? { weight } : {}),
    fill: textStyleFill(style, defaults.fill),
    ...(defaults.opacity !== undefined ? { opacity: defaults.opacity } : {}),
  };
}

function textStyleFill(style: ChartTextStyle | undefined, fallback: string): string {
  return style?.color !== undefined ? safeColor(style.color, fallback) : fallback;
}

function chartGridStroke(node: ChartNode): string {
  const raw = node.valueGridColor?.trim();
  if (raw !== undefined && raw.length > 0) {
    return safeColor(raw, GRID);
  }
  if (node.backgroundImageAssetId !== undefined) {
    return '#E8E8E8';
  }
  return GRID;
}

function chartGridStrokeWidth(node: ChartNode): number {
  const ptW =
    typeof node.valueGridWidthPt === 'number' && Number.isFinite(node.valueGridWidthPt) && node.valueGridWidthPt > 0
      ? node.valueGridWidthPt
      : 0.75;
  return clamp(ptW * strokeUnitsPerPt, 0.5, 6);
}

function chartCategoryAxisStroke(node: ChartNode): string {
  const raw = node.categoryAxisLineColor?.trim();
  if (raw !== undefined && raw.length > 0) {
    return safeColor(raw, AXIS);
  }
  return chartGridStroke(node);
}

function text(
  x: number,
  y: number,
  content: string,
  opts: {
    anchor?: 'start' | 'middle' | 'end';
    size?: number;
    weight?: string;
    opacity?: number;
    fill?: string;
  } = {},
): string {
  const size = opts.size ?? 11;
  const weight = opts.weight !== undefined ? ` font-weight="${opts.weight}"` : '';
  const opacity = opts.opacity !== undefined ? ` fill-opacity="${opts.opacity}"` : '';
  const fill = opts.fill ?? CHART_TEXT;
  return `<text x="${n(x)}" y="${n(y)}" text-anchor="${opts.anchor ?? 'start'}" font-size="${size}" font-family="${esc(FONT)}"${weight} fill="${fill}"${opacity}>${esc(content)}</text>`;
}

/** Legend label size in SVG units (`c:legend/c:txPr`, §21.2.2.94 / §21.2.2.216), default 11. */
function legendFontUnits(style: ChartTextStyle | undefined): number {
  return labelFontUnits(style, 11);
}

function layoutLegend(items: readonly LegendItem[], width: number, f: number): LegendItem[][] {
  const rows: LegendItem[][] = [];
  let row: LegendItem[] = [];
  let used = 0;
  const avail = width - 24;
  for (const item of items) {
    const w = legendItemWidth(item, f);
    if (row.length > 0 && used + w > avail) {
      rows.push(row);
      row = [];
      used = 0;
    }
    row.push(item);
    used += w;
  }
  if (row.length > 0) {
    rows.push(row);
  }
  return rows;
}

/** Width of a legend key: a 0.65 em square, or a 2.2 em line swatch for line / radar series (LibreOffice / Office legend keys). */
function legendKeyWidth(item: LegendItem, f: number): number {
  return item.line === true ? f * 2.2 : f * 0.65;
}

/** Key→label gap: 0.3 em after a square, 0.45 em after a line swatch. */
function legendKeyGap(item: LegendItem, f: number): number {
  return item.line === true ? f * 0.45 : f * 0.3;
}

/** Offset of the label's start from the key's left edge. */
function legendLabelOffset(item: LegendItem, f: number): number {
  return legendKeyWidth(item, f) + legendKeyGap(item, f);
}

/** Key swatch, key→label gap, estimated label advance and trailing spacing, all proportional to the label size. */
function legendItemWidth(item: LegendItem, f: number): number {
  return legendLabelOffset(item, f) + f * (0.46 * Math.min(item.name.length, 32) + 0.65);
}

/** SVG for one legend key centred on `cy`: a rounded square, or a line swatch with an optional centred marker dot. */
function legendKey(item: LegendItem, x: number, cy: number, f: number): string {
  if (item.line === true) {
    const w = legendKeyWidth(item, f);
    const sw = n(2.25 * strokeUnitsPerPt);
    let out = `<line x1="${n(x)}" y1="${n(cy)}" x2="${n(x + w)}" y2="${n(cy)}" stroke="${item.color}" stroke-width="${sw}" stroke-linecap="round"/>`;
    if (item.marker === true) {
      out += `<circle cx="${n(x + w / 2)}" cy="${n(cy)}" r="${n(f * 0.32)}" fill="${item.color}" stroke="#ffffff" stroke-width="1"/>`;
    }
    return out;
  }
  const key = f * 0.65;
  return `<rect x="${n(x)}" y="${n(cy - key / 2)}" width="${n(key)}" height="${n(key)}" rx="${n(key * 0.2)}" fill="${item.color}"/>`;
}

function legendRowHeight(f: number): number {
  return f * (18 / 11);
}

function legendHeight(items: readonly LegendItem[], width: number, f = 11): number {
  return items.length === 0 ? 0 : layoutLegend(items, width, f).length * legendRowHeight(f) + 8;
}

function renderLegendHorizontal(
  items: readonly LegendItem[],
  width: number,
  topY: number,
  labelStyle?: ChartTextStyle,
): string {
  const f = legendFontUnits(labelStyle);
  const rows = layoutLegend(items, width, f);
  const rowH = legendRowHeight(f);
  let out = '<g class="odv-chart-legend">';
  rows.forEach((row, r) => {
    const total = row.reduce((sum, item) => sum + legendItemWidth(item, f), 0) - f * 0.65;
    let x = Math.max(12, (width - total) / 2);
    const cy = topY + r * rowH + rowH / 2;
    for (const item of row) {
      out += legendKey(item, x, cy, f);
      out += text(x + legendLabelOffset(item, f), cy + f * 0.35, truncate(item.name, 32), styledTextOpts(labelStyle, { size: f, fill: CHART_TEXT }));
      x += legendItemWidth(item, f);
    }
  });
  return `${out}</g>`;
}

/** Width of a left/right legend block (§21.2.2.94): key swatch, gap and the longest label, hugging the plot edge. */
function legendSideWidth(items: readonly LegendItem[], f = 11): number {
  let max = 0;
  for (const item of items) {
    max = Math.max(max, legendLabelOffset(item, f) + f * 0.46 * Math.min(item.name.length, 28));
  }
  return max;
}

/** Gap between a left/right legend block and the plot area. */
function legendSideGap(f: number): number {
  return f * 1.3;
}

function renderLegendVertical(items: readonly LegendItem[], x: number, plot: Box, labelStyle?: ChartTextStyle): string {
  const f = legendFontUnits(labelStyle);
  const rowH = legendRowHeight(f);
  const blockH = items.length * rowH;
  let y = plot.y + Math.max(0, (plot.h - blockH) / 2);
  let out = '<g class="odv-chart-legend">';
  for (const item of items) {
    out += legendKey(item, x, y + rowH / 2, f);
    out += text(x + legendLabelOffset(item, f), y + rowH / 2 + f * 0.35, truncate(item.name, 28), styledTextOpts(labelStyle, { size: legendFontUnits(labelStyle), fill: CHART_TEXT }));
    y += rowH;
  }
  return `${out}</g>`;
}

function effectiveGapWidth(node: ChartNode): number {
  return typeof node.gapWidth === 'number' && Number.isFinite(node.gapWidth) ? clamp(node.gapWidth, 0, 500) : 150;
}

function effectiveOverlap(node: ChartNode): number {
  if (typeof node.overlap === 'number' && Number.isFinite(node.overlap)) {
    return clamp(node.overlap, -100, 100);
  }
  return node.grouping === 'stacked' || node.grouping === 'percentStacked' ? 100 : 0;
}

/** ECMA-376 §21.2.2.75 / §21.2.2.131 bar pitch within one category band. */
function clusteredBarLayout(
  bandSize: number,
  seriesCount: number,
  gapWidth: number,
  overlap: number,
): { readonly barWidth: number; readonly seriesOffset: (si: number) => number } {
  const n = Math.max(1, seriesCount);
  const g = gapWidth / 100;
  const o = overlap / 100;
  const groupSpanFactor = 1 + (n - 1) * (1 - o);
  const barWidth = bandSize / (groupSpanFactor + g);
  const groupSpan = barWidth * groupSpanFactor;
  const groupStart = (bandSize - groupSpan) / 2;
  const pitch = barWidth * (1 - o);
  return {
    barWidth,
    seriesOffset: (si) => groupStart + pitch * si,
  };
}

function stackedBarWidth(bandSize: number, gapWidth: number): number {
  return bandSize / (1 + gapWidth / 100);
}

function renderAxisTitles(node: ChartNode, plot: Box): string {
  let out = '';
  const xt = node.xAxisTitle?.trim();
  if (xt !== undefined && xt.length > 0) {
    out += `<text class="odv-chart-axis-title" x="${n(plot.x + plot.w / 2)}" y="${n(plot.y + plot.h + 36)}" text-anchor="middle" font-size="11" font-family="${esc(FONT)}" fill="${AXIS_TITLE_FILL}">${esc(xt)}</text>`;
  }
  const yt = node.yAxisTitle?.trim();
  if (yt !== undefined && yt.length > 0) {
    const cx = plot.x - 28;
    const cy = plot.y + plot.h / 2;
    out += `<text class="odv-chart-axis-title" x="${n(cx)}" y="${n(cy)}" text-anchor="middle" font-size="11" font-family="${esc(FONT)}" fill="${AXIS_TITLE_FILL}" transform="rotate(-90 ${n(cx)} ${n(cy)})">${esc(yt)}</text>`;
  }
  return out;
}

function errorBarVertical(cx: number, v: number, err: number, valueToCoord: (val: number) => number): string {
  if (!Number.isFinite(err) || err <= 0) {
    return '';
  }
  const yLo = valueToCoord(v - err);
  const yHi = valueToCoord(v + err);
  return (
    `<g class="odv-chart-error-bar">` +
    `<line x1="${n(cx)}" y1="${n(yLo)}" x2="${n(cx)}" y2="${n(yHi)}" stroke="${AXIS_TITLE_FILL}" stroke-width="1"/>` +
    `<line x1="${n(cx - 3)}" y1="${n(yLo)}" x2="${n(cx + 3)}" y2="${n(yLo)}" stroke="${AXIS_TITLE_FILL}" stroke-width="1"/>` +
    `<line x1="${n(cx - 3)}" y1="${n(yHi)}" x2="${n(cx + 3)}" y2="${n(yHi)}" stroke="${AXIS_TITLE_FILL}" stroke-width="1"/>` +
    `</g>`
  );
}

function errorBarHorizontal(cy: number, v: number, err: number, valueToCoord: (val: number) => number): string {
  if (!Number.isFinite(err) || err <= 0) {
    return '';
  }
  const xLo = valueToCoord(v - err);
  const xHi = valueToCoord(v + err);
  return (
    `<g class="odv-chart-error-bar">` +
    `<line x1="${n(xLo)}" y1="${n(cy)}" x2="${n(xHi)}" y2="${n(cy)}" stroke="${AXIS_TITLE_FILL}" stroke-width="1"/>` +
    `<line x1="${n(xLo)}" y1="${n(cy - 3)}" x2="${n(xLo)}" y2="${n(cy + 3)}" stroke="${AXIS_TITLE_FILL}" stroke-width="1"/>` +
    `<line x1="${n(xHi)}" y1="${n(cy - 3)}" x2="${n(xHi)}" y2="${n(cy + 3)}" stroke="${AXIS_TITLE_FILL}" stroke-width="1"/>` +
    `</g>`
  );
}

/**
 * Automatic-layout inset between the chart-space edge and its content (§21.2.2.27 `c:chart` with no
 * `c:layout/c:manualLayout`, §21.2.2.88): 2% of the relevant chart-space dimension.
 */
function chartInset(extent: number): number {
  return extent * 0.02;
}

/**
 * Vertical space from the chart-space top to the plot-area top when a `c:title` (§21.2.2.210) is present and not
 * overlaid: inset + title line box (1.22 em) + half the title box + a 1.22 em gap to the plot.
 */
function chartTitleFontSize(width: number, style: ChartTextStyle | undefined): number {
  if (typeof style?.fontSizePt === 'number' && Number.isFinite(style.fontSizePt) && style.fontSizePt > 0) {
    return clamp(style.fontSizePt, 10.5, 18);
  }
  return clamp(width * 0.028, 10.5, 13.5);
}

function wrapChartTitleLines(title: string, maxCharsPerLine: number, maxLines = 2): string[] {
  const words = title.trim().split(/\s+/).filter((w) => w.length > 0);
  if (words.length === 0) {
    return [];
  }
  const lines: string[] = [];
  let line = '';
  for (const word of words) {
    const candidate = line.length === 0 ? word : `${line} ${word}`;
    if (candidate.length <= maxCharsPerLine) {
      line = candidate;
      continue;
    }
    if (line.length > 0) {
      lines.push(line);
      line = word;
    } else {
      lines.push(truncate(word, maxCharsPerLine));
      line = '';
    }
    if (lines.length >= maxLines) {
      break;
    }
  }
  if (line.length > 0 && lines.length < maxLines) {
    lines.push(line);
  } else if (lines.length === 0) {
    lines.push(truncate(title.trim(), maxCharsPerLine));
  }
  if (lines.length >= maxLines && words.join(' ').length > lines.join(' ').length) {
    const last = lines[lines.length - 1] ?? '';
    lines[lines.length - 1] = truncate(last, maxCharsPerLine);
  }
  return lines;
}

function titleBandHeight(style: ChartTextStyle | undefined, height: number): number {
  return chartInset(height) + 3.1 * fontUnits(style, 14);
}

function renderTitle(title: string | undefined, width: number, height: number, style?: ChartTextStyle): string {
  if (title === undefined || title.trim().length === 0) {
    return '';
  }
  const size = chartTitleFontSize(width, style);
  const pad = 12;
  const maxChars = Math.max(8, Math.floor((width - 2 * pad) / Math.max(size * 0.52, 5.5)));
  const lines = wrapChartTitleLines(title, maxChars, 2);
  if (lines.length === 0) {
    return '';
  }
  const weight = textStyleWeight(style, undefined);
  const linePitch = 1.22 * size;
  const y0 = chartInset(height) + 1.57 * size;
  return lines
    .map((line, i) =>
      text(
        width / 2,
        y0 + i * linePitch,
        line,
        styledTextOpts(style, {
          anchor: 'middle',
          size,
          ...(weight !== undefined ? { weight } : {}),
          fill: textStyleFill(style, CHART_TEXT),
        }),
      ),
    )
    .join('');
}

function emptyState(width: number, height: number, plot: Box): string {
  return (
    `<rect x="${n(plot.x)}" y="${n(plot.y)}" width="${n(plot.w)}" height="${n(plot.h)}" fill="none" stroke="${GRID}"/>` +
    text(width / 2, height / 2, 'No data', { anchor: 'middle', size: 13, opacity: 0.65 })
  );
}

// ---------- chart bodies ----------

interface Frame {
  readonly width: number;
  readonly height: number;
  readonly plot: Box;
  readonly legendItems: readonly LegendItem[];
}

function makeFrame(
  node: ChartNode,
  width: number,
  height: number,
  legendItems: readonly LegendItem[],
  leftMargin: number,
  bottomAxis: number,
  rightMargin = lu(20),
): Frame {
  const legendPos = node.legendPosition ?? 'bottom';
  const showLegend = legendItems.length > 0 && legendPos !== 'none';
  const legendF = legendFontUnits(node.legendLabelStyle);
  // Untitled charts keep a 16 layout-unit top inset (LibreOffice measures 16.4 pt on its own untitled export).
  let top =
    node.title !== undefined && node.title.trim().length > 0 ? titleBandHeight(node.titleStyle, height) : 16;
  let bottom = lu(bottomAxis + 6);
  let left = leftMargin;
  let right = rightMargin;

  if (node.yAxisTitle !== undefined && node.yAxisTitle.trim().length > 0) {
    left += lu(20);
  }
  if (node.xAxisTitle !== undefined && node.xAxisTitle.trim().length > 0) {
    bottom += lu(18);
  }

  if (showLegend) {
    if (legendPos === 'top') {
      top += legendHeight(legendItems, width, legendF) + lu(6);
    } else if (legendPos === 'bottom') {
      const titleExtra = bottom - lu(bottomAxis + 6);
      bottom = Math.max(bottom, legendBottomReserve(node, legendItems, width, legendF) + titleExtra);
    } else if (legendPos === 'left') {
      left += legendSideWidth(legendItems, legendF) + legendSideGap(legendF);
    } else if (legendPos === 'right') {
      right += legendSideWidth(legendItems, legendF) + legendSideGap(legendF);
    }
  }

  const plot: Box = {
    x: left,
    y: top,
    w: Math.max(40, width - left - right),
    h: Math.max(40, height - top - bottom),
  };
  return { width, height, plot, legendItems };
}

/** Legend keys sit this far (in points) above the chart-space bottom edge, plus half the label height. */
const LEGEND_BOTTOM_PT = 4.5;

/** Vertical centre of the last row of a bottom legend (§21.2.2.94 `c:legendPos val="b"`), hugging the bottom edge. */
function bottomLegendLastRowCenter(height: number, legendF: number): number {
  return height - LEGEND_BOTTOM_PT - legendF * 0.5;
}

/**
 * Bottom reserve below the plot area for a bottom legend: the category-label band, a fixed 16 pt gap and the legend
 * rows, which hug the chart-space bottom edge (see {@link bottomLegendLastRowCenter}).
 */
function legendBottomReserve(
  node: ChartNode,
  items: readonly LegendItem[],
  width: number,
  legendF: number,
): number {
  const catF = labelFontUnits(node.categoryAxisLabelStyle, 10.5);
  const rows = layoutLegend(items, width, legendF).length;
  return 17 + 1.585 * (catF + legendF) + (rows - 1) * legendRowHeight(legendF);
}

function categoryCount(node: ChartNode): number {
  let count = node.categories.length;
  for (const s of node.series) {
    count = Math.max(count, s.values.length);
  }
  return count;
}

function categoryLabel(node: ChartNode, i: number): string {
  return node.categories[i] ?? String(i + 1);
}

function tickLabelWidth(scale: Scale, node: ChartNode, fontSize = 11): number {
  let max = 1;
  for (const t of scale.ticks) {
    max = Math.max(max, formatAxisTick(t, node).length);
  }
  return max * fontSize * 0.56;
}

function valuesForScale(node: ChartNode): number[] {
  const vals = allValues(node);
  if (node.secondarySeries !== undefined) {
    vals.push(...node.secondarySeries.flatMap(finiteValues));
  }
  return vals;
}

function logBaseOf(node: ChartNode): number | undefined {
  return typeof node.logBase === 'number' && Number.isFinite(node.logBase) && node.logBase >= 2
    ? node.logBase
    : undefined;
}

function valueFraction(v: number, scale: Scale, node: ChartNode): number {
  const base = logBaseOf(node);
  if (base !== undefined) {
    const toLog = (x: number): number => {
      if (!Number.isFinite(x) || x <= 0) {
        const floor = scale.min > 0 ? scale.min : 1;
        return Math.log(floor) / Math.log(base);
      }
      return Math.log(x) / Math.log(base);
    };
    const a = toLog(scale.min);
    const b = toLog(scale.max);
    const span = b - a || 1;
    return (toLog(v) - a) / span;
  }
  const span = scale.max - scale.min || 1;
  return (v - scale.min) / span;
}

function logScale(lo: number, hi: number, base: number, axisMin?: number, axisMax?: number): Scale {
  let min = typeof axisMin === 'number' && Number.isFinite(axisMin) && axisMin > 0 ? axisMin : lo;
  let max = typeof axisMax === 'number' && Number.isFinite(axisMax) && axisMax > 0 ? axisMax : hi;
  if (!(min > 0)) {
    min = 1;
  }
  if (!(max > min)) {
    max = min * base;
  }
  const ticks: number[] = [];
  let t = base ** Math.floor(Math.log(min) / Math.log(base) + 1e-12);
  if (!Number.isFinite(t) || t <= 0) {
    t = min;
  }
  while (t < min / base) {
    t *= base;
  }
  for (let i = 0; i < 32 && t <= max * 1.0000001; i += 1) {
    if (t >= min / 1.0000001) {
      ticks.push(Number(t.toPrecision(12)));
    }
    t *= base;
  }
  return { min, max, ticks: ticks.length > 0 ? ticks : [min, max] };
}

function valueScale(node: ChartNode, lo: number, hi: number, dataHi?: number): Scale {
  const axisMin = typeof node.axisMin === 'number' && Number.isFinite(node.axisMin) ? node.axisMin : undefined;
  const axisMax = typeof node.axisMax === 'number' && Number.isFinite(node.axisMax) ? node.axisMax : undefined;
  const base = logBaseOf(node);
  if (base !== undefined) {
    return logScale(lo, hi, base, axisMin, axisMax);
  }
  let scale = niceScale(axisMin ?? lo, axisMax ?? hi);
  if (axisMax === undefined && dataHi !== undefined && node.grouping !== 'percentStacked') {
    scale = extendValueAxisHeadroom(scale, dataHi);
  }
  return {
    min: axisMin ?? scale.min,
    max: axisMax ?? scale.max,
    ticks: scale.ticks,
  };
}

function makeValueToCoord(
  plot: Box,
  scale: Scale,
  horizontal: boolean,
  reversed: boolean,
  node: ChartNode,
): (v: number) => number {
  if (horizontal) {
    return reversed
      ? (v: number) => plot.x + plot.w - valueFraction(v, scale, node) * plot.w
      : (v: number) => plot.x + valueFraction(v, scale, node) * plot.w;
  }
  return reversed
    ? (v: number) => plot.y + valueFraction(v, scale, node) * plot.h
    : (v: number) => plot.y + plot.h - valueFraction(v, scale, node) * plot.h;
}

function renderComboLineOverlay(
  node: ChartNode,
  plot: Box,
  bandSize: number,
  bandStart: number,
  count: number,
  scale: Scale,
  horizontal: boolean,
): string {
  const secondary = node.secondarySeries;
  if (secondary === undefined || secondary.length === 0) {
    return '';
  }
  const overlayKind = node.secondaryChartKind ?? 'line';
  if (overlayKind !== 'line') {
    return '';
  }
  if (node.chartKind !== 'column' && node.chartKind !== 'bar') {
    return '';
  }
  const valueToCoord = makeValueToCoord(plot, scale, horizontal, node.reverseAxis === true, node);

  let out = '';
  secondary.forEach((s, si) => {
    const color = seriesColor(s, node.series.length + si);
    const segments = lineSegments(node, s, count, (i, v) => {
      if (horizontal) {
        return { x: valueToCoord(clamp(v, scale.min, scale.max)), y: bandStart + bandSize * (i + 0.5), v, i };
      }
      return { x: bandStart + bandSize * (i + 0.5), y: valueToCoord(clamp(v, scale.min, scale.max)), v, i };
    });
    for (const pts of segments) {
      if (pts.length === 0) {
        continue;
      }
      out += `<polyline points="${pts.map((p) => `${n(p.x)},${n(p.y)}`).join(' ')}" fill="none" stroke="${color}" stroke-width="2.25" stroke-linejoin="round" stroke-linecap="round"/>`;
      for (const p of pts) {
        out += markerShape(s.markerSymbol, p.x, p.y, 3.5, color);
      }
    }
  });
  return out;
}

function lineSegments(
  node: ChartNode,
  series: ChartSeries,
  count: number,
  coord: (i: number, v: number) => { x: number; y: number; v: number; i: number },
): Array<Array<{ x: number; y: number; v: number; i: number }>> {
  const splitOnGap = node.dispBlanksAs === 'gap';
  const segs: Array<Array<{ x: number; y: number; v: number; i: number }>> = [];
  let cur: Array<{ x: number; y: number; v: number; i: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const v = effectivePlotValue(node, series, i);
    if (v === undefined) {
      if (splitOnGap && cur.length > 0) {
        segs.push(cur);
        cur = [];
      }
      continue;
    }
    cur.push(coord(i, v));
  }
  if (cur.length > 0) {
    segs.push(cur);
  }
  return segs;
}

/**
 * Legend entry for one series. Line series (and unfilled radar series, whose `markerSymbol` is always set by the parser)
 * get a line swatch, with a marker dot unless `c:marker/c:symbol` is `none`; every other series keeps the filled square.
 */
function legendItemFor(kind: ChartNode['chartKind'], s: ChartSeries, name: string, color: string): LegendItem {
  const lineKey = kind === 'line' || (kind === 'radar' && s.markerSymbol !== undefined);
  if (!lineKey) {
    return { name, color };
  }
  return { name, color, line: true, ...(s.markerSymbol !== 'none' && (kind === 'line' || s.markerSymbol !== undefined) ? { marker: true } : {}) };
}

function seriesLegend(node: ChartNode): LegendItem[] {
  const items = node.series.map((s, i) =>
    legendItemFor(node.chartKind, s, s.name.length > 0 ? s.name : `Series ${i + 1}`, seriesColor(s, i)),
  );
  const secondary = node.secondarySeries;
  if (secondary !== undefined && secondary.length > 0) {
    secondary.forEach((s, i) => {
      items.push(
        legendItemFor(
          node.secondaryChartKind ?? node.chartKind,
          s,
          s.name.length > 0 ? s.name : `Series ${node.series.length + i + 1}`,
          seriesColor(s, node.series.length + i),
        ),
      );
    });
  }
  return items;
}

/**
 * One data marker (§21.2.2.32 `c:marker/c:symbol`) centred on (`cx`, `cy`). `none` draws nothing; `auto`, `circle` and an
 * unset symbol keep the default white-ringed dot. `inner` is raw SVG (a `<title>` tooltip) placed inside the element.
 */
function markerShape(
  symbol: ChartSeries['markerSymbol'],
  cx: number,
  cy: number,
  r: number,
  fill: string,
  inner = '',
): string {
  const ring = 'stroke="#ffffff" stroke-width="1"';
  const el = (tag: string, attrs: string): string => (inner === '' ? `<${tag} ${attrs}/>` : `<${tag} ${attrs}>${inner}</${tag}>`);
  switch (symbol) {
    case 'none':
      return '';
    case 'square':
      return el('rect', `x="${n(cx - r)}" y="${n(cy - r)}" width="${n(2 * r)}" height="${n(2 * r)}" fill="${fill}" ${ring}`);
    case 'diamond':
      return el('polygon', `points="${n(cx)},${n(cy - r * 1.3)} ${n(cx + r * 1.3)},${n(cy)} ${n(cx)},${n(cy + r * 1.3)} ${n(cx - r * 1.3)},${n(cy)}" fill="${fill}" ${ring}`);
    case 'triangle':
      return el('polygon', `points="${n(cx)},${n(cy - r * 1.25)} ${n(cx + r * 1.2)},${n(cy + r)} ${n(cx - r * 1.2)},${n(cy + r)}" fill="${fill}" ${ring}`);
    case 'x':
      return el('path', `d="M ${n(cx - r)} ${n(cy - r)} L ${n(cx + r)} ${n(cy + r)} M ${n(cx + r)} ${n(cy - r)} L ${n(cx - r)} ${n(cy + r)}" fill="none" stroke="${fill}" stroke-width="1.5"`);
    case 'plus':
      return el('path', `d="M ${n(cx - r)} ${n(cy)} L ${n(cx + r)} ${n(cy)} M ${n(cx)} ${n(cy - r)} L ${n(cx)} ${n(cy + r)}" fill="none" stroke="${fill}" stroke-width="1.5"`);
    case 'dash':
      return el('rect', `x="${n(cx - r * 1.2)}" y="${n(cy - r * 0.3)}" width="${n(r * 2.4)}" height="${n(r * 0.6)}" fill="${fill}"`);
    case 'dot':
      return el('circle', `cx="${n(cx)}" cy="${n(cy)}" r="${n(r * 0.6)}" fill="${fill}"`);
    default:
      return el('circle', `cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}" fill="${fill}" ${ring}`);
  }
}

function allValues(node: ChartNode): number[] {
  return node.series.flatMap(finiteValues);
}

/** column / bar / line / area share a category axis. */
function renderCartesianCategory(node: ChartNode, width: number, height: number): string {
  const horizontal = node.chartKind === 'bar';
  const filled = node.chartKind === 'column' || node.chartKind === 'bar' || node.chartKind === 'area';
  const stacking =
    filled &&
    (node.grouping === 'stacked' || node.grouping === 'percentStacked') &&
    (node.chartKind === 'column' || node.chartKind === 'bar' || node.chartKind === 'area');
  const values = valuesForScale(node);
  const count = categoryCount(node);
  const legend = seriesLegend(node);
  const hasData = values.length > 0 && count > 0;
  let scale: Scale;
  if (node.grouping === 'percentStacked' && stacking) {
    scale = percentStackedScale();
  } else if (node.grouping === 'stacked' && stacking) {
    const [sLo, sHi] = stackedValueRange(node, count);
    scale = valueScale(node, sLo, sHi, sHi);
  } else {
    const [dataLo, hi] = rangeOf(values, filled);
    scale = valueScale(node, autoZeroBaseline(dataLo, hi), hi, hi);
  }

  let longestCat = 1;
  for (let i = 0; i < count; i += 1) {
    longestCat = Math.max(longestCat, categoryLabel(node, i).length);
  }

  const valueTickStyle = node.valueAxisLabelStyle;
  const categoryTickStyle = node.categoryAxisLabelStyle;
  const valueTickSize = n(labelFontUnits(valueTickStyle, 10));
  const categoryTickSize = n(labelFontUnits(categoryTickStyle, 10.5));
  const valueTickFill = textStyleFill(valueTickStyle, CHART_TEXT);
  const categoryTickFill = textStyleFill(categoryTickStyle, CHART_TEXT);

  const frame = horizontal
    ? makeFrame(node, width, height, legend, clamp(longestCat, 3, 18) * categoryTickSize * 0.59 + lu(18), lu(22))
    : makeFrame(
        node,
        width,
        height,
        legend,
        chartInset(width) + tickLabelWidth(scale, node, valueTickSize) + 0.3 * valueTickSize,
        lu(24),
        chartInset(width),
      );
  const { plot } = frame;
  const gridStroke = chartGridStroke(node);
  const gridW = n(chartGridStrokeWidth(node));

  let body = '';
  const valueToCoord = makeValueToCoord(plot, scale, horizontal, node.reverseAxis === true, node);

  for (const t of scale.ticks) {
    const c = valueToCoord(t);
    if (horizontal) {
      body += `<line x1="${n(c)}" y1="${n(plot.y)}" x2="${n(c)}" y2="${n(plot.y + plot.h)}" stroke="${gridStroke}" stroke-width="${gridW}"/>`;
      body += text(
        c,
        plot.y + plot.h + 14,
        formatAxisTick(t, node),
        styledTextOpts(valueTickStyle, {
          anchor: 'middle',
          size: valueTickSize,
          fill: valueTickFill,
          ...(valueTickStyle?.color === undefined ? { opacity: 0.8 } : {}),
        }),
      );
    } else {
      body += `<line x1="${n(plot.x)}" y1="${n(c)}" x2="${n(plot.x + plot.w)}" y2="${n(c)}" stroke="${gridStroke}" stroke-width="${gridW}"/>`;
      body += text(
        plot.x - 0.3 * valueTickSize,
        c + 0.35 * valueTickSize,
        formatAxisTick(t, node),
        styledTextOpts(valueTickStyle, {
          anchor: 'end',
          size: valueTickSize,
          fill: valueTickFill,
          ...(valueTickStyle?.color === undefined ? { opacity: 0.8 } : {}),
        }),
      );
    }
  }

  if (!hasData) {
    return wrap(node, width, height, `${body}${emptyState(width, height, plot)}`, legend, plot);
  }

  const zero = valueToCoord(clamp(0, scale.min, scale.max));
  const bandSize = (horizontal ? plot.h : plot.w) / count;
  const bandStart = horizontal ? plot.y : plot.x;

  body += horizontal
    ? `<line x1="${n(zero)}" y1="${n(plot.y)}" x2="${n(zero)}" y2="${n(plot.y + plot.h)}" stroke="${AXIS}" stroke-width="1"/>`
    : `<line x1="${n(plot.x)}" y1="${n(zero)}" x2="${n(plot.x + plot.w)}" y2="${n(zero)}" stroke="${chartCategoryAxisStroke(node)}" stroke-width="${gridW}"/>`;

  const labelStep = horizontal ? Math.max(1, Math.ceil(14 / Math.max(bandSize, 1))) : Math.max(1, Math.ceil(Math.min(longestCat, 12) * CHAR_W / Math.max(bandSize, 1)));
  const maxChars = horizontal ? 18 : Math.max(3, (bandSize * labelStep) / 6.5);
  for (let i = 0; i < count; i += labelStep) {
    const label = truncate(categoryLabel(node, i), maxChars);
    const mid = bandStart + bandSize * (i + 0.5);
    if (horizontal) {
      body += text(
        plot.x - 6,
        mid + 3.5,
        label,
        styledTextOpts(categoryTickStyle, { anchor: 'end', size: categoryTickSize, fill: categoryTickFill }),
      );
    } else {
      const lblOffset = (node.categoryLabelOffsetPct ?? 100) / 100;
      const catY = plot.y + plot.h + categoryTickSize * (0.35 + lblOffset);
      body += text(
        mid,
        catY,
        label,
        styledTextOpts(categoryTickStyle, { anchor: 'middle', size: categoryTickSize, fill: categoryTickFill }),
      );
    }
  }

  const seriesCount = Math.max(1, node.series.length);
  const gapW = effectiveGapWidth(node);
  const overlap = effectiveOverlap(node);

  if ((node.chartKind === 'column' || node.chartKind === 'bar') && stacking) {
    const stackBarSize = stackedBarWidth(bandSize, gapW);
    for (let i = 0; i < count; i += 1) {
      let cumPos = 0;
      let cumNeg = 0;
      const bandMid = bandStart + bandSize * (i + 0.5);
      const offset = horizontal ? bandMid - stackBarSize / 2 : bandMid - stackBarSize / 2;
      node.series.forEach((s, si) => {
        const raw = s.values[i];
        if (typeof raw !== 'number' || !Number.isFinite(raw) || raw === 0) {
          return;
        }
        const v = stackSegmentValue(node, raw, i);
        const color = pointColor(s, si, i);
        const tip = `<title>${esc(`${s.name}, ${categoryLabel(node, i)}: ${fmtValue(raw)}`)}</title>`;
        if (horizontal) {
          if (v >= 0) {
            const x0 = valueToCoord(cumPos);
            const x1 = valueToCoord(cumPos + v);
            const x = Math.min(x0, x1);
            const barW = Math.max(Math.abs(x1 - x0), 0.5);
            body += `<rect x="${n(x)}" y="${n(offset)}" width="${n(barW)}" height="${n(Math.max(stackBarSize - lu(1), lu(1)))}" fill="${color}">${tip}</rect>`;
            cumPos += v;
          } else {
            const x0 = valueToCoord(cumNeg);
            const x1 = valueToCoord(cumNeg + v);
            const x = Math.min(x0, x1);
            const barW = Math.max(Math.abs(x1 - x0), 0.5);
            body += `<rect x="${n(x)}" y="${n(offset)}" width="${n(barW)}" height="${n(Math.max(stackBarSize - lu(1), lu(1)))}" fill="${color}">${tip}</rect>`;
            cumNeg += v;
          }
          body += errorBarHorizontal(bandMid, raw, s.errorBars?.[i] ?? NaN, valueToCoord);
        } else {
          if (v >= 0) {
            const y0 = valueToCoord(cumPos);
            const y1 = valueToCoord(cumPos + v);
            const y = Math.min(y0, y1);
            const barH = Math.max(Math.abs(y1 - y0), 0.5);
            body += `<rect x="${n(offset)}" y="${n(y)}" width="${n(Math.max(stackBarSize - lu(1), lu(1)))}" height="${n(barH)}" fill="${color}">${tip}</rect>`;
            cumPos += v;
          } else {
            const y0 = valueToCoord(cumNeg);
            const y1 = valueToCoord(cumNeg + v);
            const y = Math.min(y0, y1);
            const barH = Math.max(Math.abs(y1 - y0), 0.5);
            body += `<rect x="${n(offset)}" y="${n(y)}" width="${n(Math.max(stackBarSize - lu(1), lu(1)))}" height="${n(barH)}" fill="${color}">${tip}</rect>`;
            cumNeg += v;
          }
          body += errorBarVertical(bandMid, raw, s.errorBars?.[i] ?? NaN, valueToCoord);
        }
      });
    }
  } else if (node.chartKind === 'column' || node.chartKind === 'bar') {
    const clustered = clusteredBarLayout(bandSize, seriesCount, gapW, overlap);
    const barSize = Math.max(1, clustered.barWidth);
    node.series.forEach((s, si) => {
      for (let i = 0; i < count; i += 1) {
        const v = effectivePlotValue(node, s, i);
        if (v === undefined) {
          continue;
        }
        const color = pointColor(s, si, i);
        const offset = bandStart + bandSize * i + clustered.seriesOffset(si);
        const end = valueToCoord(clamp(v, scale.min, scale.max));
        const tip = `<title>${esc(`${s.name}, ${categoryLabel(node, i)}: ${fmtValue(v)}`)}</title>`;
        const barCenter = horizontal ? offset + barSize / 2 : offset + barSize / 2;
        if (horizontal) {
          const x = Math.min(zero, end);
          const barW = Math.max(Math.abs(end - zero), 0.5);
          body += `<rect x="${n(x)}" y="${n(offset)}" width="${n(barW)}" height="${n(Math.max(barSize - lu(1), lu(1)))}" fill="${color}">${tip}</rect>`;
          body += errorBarHorizontal(barCenter, v, s.errorBars?.[i] ?? NaN, valueToCoord);
          if (shouldShowPointLabel(node, s, i)) {
            body += dataLabel(x + barW + 4, offset + barSize / 2 + 3, formatDataLabelValue(v), {
              anchor: 'start',
            });
          }
        } else {
          const y = Math.min(zero, end);
          const barH = Math.max(Math.abs(end - zero), 0.5);
          body += `<rect x="${n(offset)}" y="${n(y)}" width="${n(Math.max(barSize - lu(1), lu(1)))}" height="${n(barH)}" fill="${color}">${tip}</rect>`;
          body += errorBarVertical(barCenter, v, s.errorBars?.[i] ?? NaN, valueToCoord);
          if (shouldShowPointLabel(node, s, i)) {
            body += dataLabel(offset + barSize / 2, y - 4, formatDataLabelValue(v));
          }
        }
      }
    });
  } else if (node.chartKind === 'area' && stacking) {
    const stacks: number[][] = node.series.map(() => []);
    for (let si = 0; si < node.series.length; si += 1) {
      let cum = 0;
      for (let i = 0; i < count; i += 1) {
        const raw = node.series[si]?.values[i];
        const v =
          typeof raw === 'number' && Number.isFinite(raw) ? stackSegmentValue(node, raw, i) : 0;
        cum += v;
        stacks[si]?.push(cum);
      }
    }
    node.series.forEach((s, si) => {
      const color = seriesColor(s, si);
      const lower = si === 0 ? new Array<number>(count).fill(0) : (stacks[si - 1] ?? []);
      const upper = stacks[si] ?? [];
      const topPts: string[] = [];
      const botPts: string[] = [];
      for (let i = 0; i < count; i += 1) {
        const x = plot.x + bandSize * (i + 0.5);
        const yTop = valueToCoord(clamp(upper[i] ?? 0, scale.min, scale.max));
        const yBot = valueToCoord(clamp(lower[i] ?? 0, scale.min, scale.max));
        topPts.push(`${n(x)},${n(yTop)}`);
        botPts.unshift(`${n(x)},${n(yBot)}`);
      }
      if (topPts.length > 0) {
        body += `<polygon points="${topPts.join(' ')} ${botPts.join(' ')}" fill="${color}" fill-opacity="0.45"/>`;
      }
    });
  } else {
    node.series.forEach((s, si) => {
      const color = seriesColor(s, si);
      const segments = lineSegments(node, s, count, (i, v) => ({
        x: plot.x + bandSize * (i + 0.5),
        y: valueToCoord(clamp(v, scale.min, scale.max)),
        v,
        i,
      }));
      if (segments.length === 0) {
        return;
      }
      for (const pts of segments) {
        if (pts.length === 0) {
          continue;
        }
        if (node.chartKind === 'area') {
          const first = pts[0] as { x: number };
          const last = pts[pts.length - 1] as { x: number };
          const poly = [`${n(first.x)},${n(zero)}`, ...pts.map((p) => `${n(p.x)},${n(p.y)}`), `${n(last.x)},${n(zero)}`].join(' ');
          body += `<polygon points="${poly}" fill="${color}" fill-opacity="0.18"/>`;
        }
        body += `<polyline points="${pts.map((p) => `${n(p.x)},${n(p.y)}`).join(' ')}" fill="none" stroke="${color}" stroke-width="2.25" stroke-linejoin="round" stroke-linecap="round"/>`;
        for (const p of pts) {
          const markerColor = pointColor(s, si, p.i);
          body += markerShape(
            s.markerSymbol,
            p.x,
            p.y,
            3.5,
            markerColor,
            `<title>${esc(`${s.name}, ${categoryLabel(node, p.i)}: ${fmtValue(p.v)}`)}</title>`,
          );
          if (node.chartKind === 'line') {
            body += errorBarVertical(p.x, p.v, s.errorBars?.[p.i] ?? NaN, valueToCoord);
          }
          if (shouldShowPointLabel(node, s, p.i)) {
            body += dataLabel(p.x, p.y - 6, formatDataLabelValue(p.v));
          }
        }
      }
    });
  }

  body += renderComboLineOverlay(node, plot, bandSize, bandStart, count, scale, horizontal);

  return wrap(node, width, height, body, legend, plot);
}

function renderScatter(node: ChartNode, width: number, height: number): string {
  const legend = seriesLegend(node);
  const points: Array<{ x: number; y: number; s: number; i: number }> = [];
  node.series.forEach((s, si) => {
    s.values.forEach((v, i) => {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        return;
      }
      const xv = s.xValues?.[i];
      const x = typeof xv === 'number' && Number.isFinite(xv) ? xv : i + 1;
      points.push({ x, y: v, s: si, i });
    });
  });
  const [ylo, yhi] = rangeOf(
    points.map((p) => p.y),
    false,
  );
  const [xlo, xhi] = rangeOf(
    points.map((p) => p.x),
    false,
  );
  const yScale = valueScale(node, ylo, yhi);
  const xScale = niceScale(xlo, xhi);
  const frame = makeFrame(node, width, height, legend, Math.max(lu(36), tickLabelWidth(yScale, node) + lu(18)), lu(24));
  const { plot } = frame;
  const px = (v: number) => plot.x + ((v - xScale.min) / (xScale.max - xScale.min || 1)) * plot.w;
  const py = makeValueToCoord(plot, yScale, false, node.reverseAxis === true, node);

  let body = '';
  for (const t of yScale.ticks) {
    body += `<line x1="${n(plot.x)}" y1="${n(py(t))}" x2="${n(plot.x + plot.w)}" y2="${n(py(t))}" stroke="${GRID}" stroke-width="1"/>`;
    body += text(plot.x - 6, py(t) + 3.5, formatAxisTick(t, node), { anchor: 'end', size: 10, opacity: 0.8 });
  }
  for (const t of xScale.ticks) {
    body += `<line x1="${n(px(t))}" y1="${n(plot.y)}" x2="${n(px(t))}" y2="${n(plot.y + plot.h)}" stroke="${GRID}" stroke-width="1"/>`;
    body += text(px(t), plot.y + plot.h + 16, fmtValue(t), { anchor: 'middle', size: 10, opacity: 0.8 });
  }
  body += `<rect x="${n(plot.x)}" y="${n(plot.y)}" width="${n(plot.w)}" height="${n(plot.h)}" fill="none" stroke="${AXIS}" stroke-width="1"/>`;
  if (points.length === 0) {
    body += text(width / 2, height / 2, 'No data', { anchor: 'middle', size: 13, opacity: 0.65 });
  }
  for (const p of points) {
    const series = node.series[p.s] as ChartSeries;
    const color = pointColor(series, p.s, p.i);
    const cx = px(p.x);
    const cy = py(p.y);
    body += `<circle cx="${n(cx)}" cy="${n(cy)}" r="4" fill="${color}" fill-opacity="0.85" stroke="#ffffff" stroke-width="1"><title>${esc(`${node.series[p.s]?.name ?? ''}: (${fmtValue(p.x)}, ${fmtValue(p.y)})`)}</title></circle>`;
    body += errorBarVertical(cx, p.y, series.errorBars?.[p.i] ?? NaN, py);
    if (shouldShowPointLabel(node, series, p.i)) {
      body += dataLabel(cx, cy - 6, formatDataLabelValue(p.y));
    }
  }
  return wrap(node, width, height, body, legend, plot);
}

function renderBubble(node: ChartNode, width: number, height: number): string {
  const legend = seriesLegend(node);
  const points: Array<{ x: number; y: number; size: number; s: number; i: number }> = [];
  let maxSize = 1;
  node.series.forEach((s, si) => {
    s.values.forEach((v, i) => {
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        return;
      }
      const xv = s.xValues?.[i];
      const x = typeof xv === 'number' && Number.isFinite(xv) ? xv : i + 1;
      const rawSize = s.bubbleSizes?.[i];
      const size = typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize > 0 ? rawSize : 1;
      maxSize = Math.max(maxSize, size);
      points.push({ x, y: v, size, s: si, i });
    });
  });
  const [ylo, yhi] = rangeOf(
    points.map((p) => p.y),
    false,
  );
  const [xlo, xhi] = rangeOf(
    points.map((p) => p.x),
    false,
  );
  const yScale = valueScale(node, ylo, yhi);
  const xScale = niceScale(xlo, xhi);
  const frame = makeFrame(node, width, height, legend, Math.max(lu(36), tickLabelWidth(yScale, node) + lu(18)), lu(24));
  const { plot } = frame;
  const px = (v: number) => plot.x + ((v - xScale.min) / (xScale.max - xScale.min || 1)) * plot.w;
  const py = makeValueToCoord(plot, yScale, false, node.reverseAxis === true, node);

  let body = '<g class="odv-chart-bubble">';
  for (const t of yScale.ticks) {
    body += `<line x1="${n(plot.x)}" y1="${n(py(t))}" x2="${n(plot.x + plot.w)}" y2="${n(py(t))}" stroke="${GRID}" stroke-width="1"/>`;
    body += text(plot.x - 6, py(t) + 3.5, formatAxisTick(t, node), { anchor: 'end', size: 10, opacity: 0.8 });
  }
  for (const t of xScale.ticks) {
    body += `<line x1="${n(px(t))}" y1="${n(plot.y)}" x2="${n(px(t))}" y2="${n(plot.y + plot.h)}" stroke="${GRID}" stroke-width="1"/>`;
    body += text(px(t), plot.y + plot.h + 16, fmtValue(t), { anchor: 'middle', size: 10, opacity: 0.8 });
  }
  body += `<rect x="${n(plot.x)}" y="${n(plot.y)}" width="${n(plot.w)}" height="${n(plot.h)}" fill="none" stroke="${AXIS}" stroke-width="1"/>`;
  if (points.length === 0) {
    body += text(width / 2, height / 2, 'No data', { anchor: 'middle', size: 13, opacity: 0.65 });
  }
  const maxR = Math.min(plot.w, plot.h) * 0.12;
  for (const p of points) {
    const series = node.series[p.s] as ChartSeries;
    const color = pointColor(series, p.s, p.i);
    const cx = px(p.x);
    const cy = py(p.y);
    const r = clamp(4 + (p.size / maxSize) * maxR, 3, maxR);
    body += `<circle cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}" fill="${color}" fill-opacity="0.45" stroke="${color}" stroke-width="1"><title>${esc(`${series.name}: (${fmtValue(p.x)}, ${fmtValue(p.y)}, ${fmtValue(p.size)})`)}</title></circle>`;
    if (shouldShowPointLabel(node, series, p.i)) {
      body += dataLabel(cx, cy - r - 4, formatDataLabelValue(p.y));
    }
  }
  body += '</g>';
  return wrap(node, width, height, body, legend, plot);
}

function renderRadar(node: ChartNode, width: number, height: number): string {
  const legend = seriesLegend(node);
  const count = Math.max(categoryCount(node), 3);
  const values = valuesForScale(node);
  const [lo, hi] = rangeOf(values, true);
  const scale = valueScale(node, lo, hi);
  const frame = makeFrame(node, width, height, legend, lu(28), lu(24));
  const { plot } = frame;
  const angleAt = (i: number): number => -Math.PI / 2 + (i / count) * Math.PI * 2;
  // LibreOffice / Office fit the polygon *and* its category labels into the plot band: a top vertex always exists, the
  // lowest vertex sits at `max(sin)` of the spokes, and each label needs a ~23 pt band beyond its vertex.
  const spokeSin = Array.from({ length: count }, (_, i) => Math.sin(angleAt(i)));
  const spokeCos = Array.from({ length: count }, (_, i) => Math.abs(Math.cos(angleAt(i))));
  const lowest = Math.max(...spokeSin);
  const widest = Math.max(...spokeCos);
  const labelBand = pointSpace ? 23 : 28;
  const legendAtTop = legend.length > 0 && (node.legendPosition ?? 'bottom') === 'top';
  const legendAtBottom = legend.length > 0 && (node.legendPosition ?? 'bottom') === 'bottom';
  const areaTop = legendAtTop ? plot.y - lu(9) : plot.y;
  const areaBottom = legendAtBottom ? plot.y + plot.h : height - chartInset(height) - lu(2);
  const areaH = Math.max(40, areaBottom - areaTop);
  const radius = Math.max(
    20,
    Math.min((areaH - 2 * labelBand) / (1 + lowest), (plot.w - 2 * labelBand * 2) / (2 * widest || 1)),
  );
  const cx = plot.x + plot.w / 2;
  // Centre the label-inclusive bounding box (top = R + band above the centre, bottom = lowest·R + band below it).
  const cy = areaTop + areaH / 2 - (radius * (lowest - 1)) / 2;
  const span = scale.max - scale.min || 1;
  const rAt = (v: number): number => {
    const frac = logBaseOf(node) !== undefined ? valueFraction(v, scale, node) : (v - scale.min) / span;
    return clamp(frac, 0, 1) * radius;
  };
  const xy = (i: number, v: number): { x: number; y: number } => {
    const a = angleAt(i);
    const r = rAt(v);
    return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
  };

  let body = '<g class="odv-chart-radar">';
  // Rings keep at least ~28 layout units between them (LibreOffice drops every other ring of a small radar).
  const allRings = scale.ticks.length > 0 ? scale.ticks : [scale.min, scale.max];
  const ringGap = radius / Math.max(1, allRings.length - 1);
  const ringStride = ringGap < 28 && (allRings.length - 1) % 2 === 0 ? 2 : 1;
  const rings = allRings.filter((_, i) => i % ringStride === 0);
  const valueTickStyle = node.valueAxisLabelStyle;
  const valueTickSize = n(labelFontUnits(valueTickStyle, 9));
  const valueTickFill = textStyleFill(valueTickStyle, CHART_TEXT);
  for (const t of rings) {
    const pts = Array.from({ length: count }, (_, i) => {
      const p = xy(i, t);
      return `${n(p.x)},${n(p.y)}`;
    });
    body += `<polygon points="${pts.join(' ')}" fill="none" stroke="${GRID}" stroke-width="1"/>`;
    // Value labels sit just right of the vertical spoke, centred on their ring (LibreOffice radar axis).
    const tip = xy(0, t);
    body += text(
      tip.x + 4,
      tip.y + valueTickSize * 0.35,
      formatAxisTick(t, node),
      styledTextOpts(valueTickStyle, { anchor: 'start', size: valueTickSize, fill: valueTickFill, opacity: 0.85 }),
    );
  }
  for (let i = 0; i < count; i += 1) {
    const outer = xy(i, scale.max);
    body += `<line x1="${n(cx)}" y1="${n(cy)}" x2="${n(outer.x)}" y2="${n(outer.y)}" stroke="${GRID}" stroke-width="1"/>`;
    const labelR = radius + 18;
    const a = angleAt(i);
    const lx = cx + labelR * Math.cos(a);
    const ly = cy + labelR * Math.sin(a);
    const anchor = Math.abs(Math.cos(a)) < 0.2 ? 'middle' : Math.cos(a) > 0 ? 'start' : 'end';
    body += text(
      lx,
      ly + 4,
      truncate(categoryLabel(node, i), 12),
      styledTextOpts(node.categoryAxisLabelStyle, { anchor, size: 10.5, fill: CHART_TEXT }),
    );
  }
  node.series.forEach((s, si) => {
    const color = seriesColor(s, si);
    const pts: Array<{ x: number; y: number; v: number; i: number }> = [];
    for (let i = 0; i < count; i += 1) {
      const v = effectivePlotValue(node, s, i) ?? 0;
      const p = xy(i, clamp(v, scale.min, scale.max));
      pts.push({ ...p, v, i });
    }
    if (pts.length === 0) {
      return;
    }
    // The parser sets `markerSymbol` on every `standard` / `marker` radar series and leaves it unset for `filled` radars
    // (§21.2.2.146 `c:radarStyle`), so an unset symbol means a translucent filled polygon and a set one a line-only series.
    const polyPts = pts.map((p) => `${n(p.x)},${n(p.y)}`).join(' ');
    body +=
      s.markerSymbol === undefined
        ? `<polygon points="${polyPts}" fill="${color}" fill-opacity="0.22" stroke="${color}" stroke-width="2"/>`
        : `<polygon points="${polyPts}" fill="none" stroke="${color}" stroke-width="2.25" stroke-linejoin="round"/>`;
    for (const p of pts) {
      const markerColor = pointColor(s, si, p.i);
      body += markerShape(s.markerSymbol, p.x, p.y, 3, markerColor);
      if (shouldShowPointLabel(node, s, p.i)) {
        body += dataLabel(p.x, p.y - 8, formatDataLabelValue(p.v));
      }
    }
  });
  body += '</g>';
  return wrap(node, width, height, body, legend, plot);
}

function pctLabel(v: number, sum: number): string {
  return `${+((v / sum) * 100).toFixed(1)}%`;
}

function polar(cx: number, cy: number, r: number, angle: number): string {
  return `${n(cx + r * Math.cos(angle))} ${n(cy + r * Math.sin(angle))}`;
}

function renderPie(node: ChartNode, width: number, height: number): string {
  const doughnut = node.chartKind === 'doughnut';
  const first = node.series[0];
  const slices: Array<{ name: string; value: number; color: string }> = [];
  if (first !== undefined) {
    first.values.forEach((v, i) => {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        slices.push({
          name: categoryLabel(node, i),
          value: v,
          color: safeColor(first.pointColors?.[i], CHART_PALETTE[i % CHART_PALETTE.length] as string),
        });
      }
    });
  }
  const sum = slices.reduce((acc, s) => acc + s.value, 0);
  const hasTitle = node.title !== undefined && node.title.trim().length > 0;
  const top = hasTitle ? 38 : 16;
  const sideLegend = width * viewUnitsPerLayoutUnit >= 440;
  const legendItems: LegendItem[] = slices.map((s) => ({
    name: `${s.name} (${pctLabel(s.value, sum)})`,
    color: s.color,
  }));

  const bottomLegendH = sideLegend ? 0 : legendHeight(legendItems, width, legendFontUnits(node.legendLabelStyle));
  const areaW = sideLegend ? width * 0.5 : width;
  const areaH = height - top - bottomLegendH - 12;
  const cx = sideLegend ? areaW / 2 + 8 : width / 2;
  const cy = top + areaH / 2;
  const r = Math.max(20, Math.min(areaW / 2, areaH / 2) - 8);
  const inner = r * 0.55;
  const piePlot: Box = { x: 12, y: top, w: width - 24, h: Math.max(40, areaH) };

  let body = '';
  if (sum <= 0) {
    body += `<circle cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}" fill="none" stroke="${GRID}" stroke-width="${doughnut ? n(r - inner) : 1}"/>`;
    body += text(cx, cy + 4, 'No data', { anchor: 'middle', size: 13, opacity: 0.65 });
    return wrap(node, width, height, body, [], piePlot);
  }

  const startDeg =
    typeof node.firstSliceAngleDeg === 'number' && Number.isFinite(node.firstSliceAngleDeg)
      ? node.firstSliceAngleDeg
      : 0;
  let angle = ((startDeg - 90) * Math.PI) / 180;
  for (const s of slices) {
    const frac = s.value / sum;
    const tip = `<title>${esc(`${s.name}: ${fmtValue(s.value)} (${pctLabel(s.value, sum)})`)}</title>`;
    if (frac >= 0.99999) {
      if (doughnut) {
        body += `<path d="M ${n(cx - r)} ${n(cy)} A ${n(r)} ${n(r)} 0 1 1 ${n(cx + r)} ${n(cy)} A ${n(r)} ${n(r)} 0 1 1 ${n(cx - r)} ${n(cy)} Z M ${n(cx - inner)} ${n(cy)} A ${n(inner)} ${n(inner)} 0 1 0 ${n(cx + inner)} ${n(cy)} A ${n(inner)} ${n(inner)} 0 1 0 ${n(cx - inner)} ${n(cy)} Z" fill-rule="evenodd" fill="${s.color}">${tip}</path>`;
      } else {
        body += `<circle cx="${n(cx)}" cy="${n(cy)}" r="${n(r)}" fill="${s.color}">${tip}</circle>`;
      }
      break;
    }
    const sweep = frac * Math.PI * 2;
    const end = angle + sweep;
    const large = sweep > Math.PI ? 1 : 0;
    const d = doughnut
      ? `M ${polar(cx, cy, r, angle)} A ${n(r)} ${n(r)} 0 ${large} 1 ${polar(cx, cy, r, end)} L ${polar(cx, cy, inner, end)} A ${n(inner)} ${n(inner)} 0 ${large} 0 ${polar(cx, cy, inner, angle)} Z`
      : `M ${n(cx)} ${n(cy)} L ${polar(cx, cy, r, angle)} A ${n(r)} ${n(r)} 0 ${large} 1 ${polar(cx, cy, r, end)} Z`;
    body += `<path d="${d}" fill="${s.color}" stroke="#ffffff" stroke-width="1.5">${tip}</path>`;
    if (node.showDataLabels === true && frac >= 0.05) {
      const mid = angle + sweep / 2;
      const labelR = doughnut ? (r + inner) / 2 : r * 0.62;
      body += dataLabel(
        cx + labelR * Math.cos(mid),
        cy + labelR * Math.sin(mid) + 3.5,
        formatDataLabelValue(s.value),
      );
    }
    angle = end;
  }

  if (sideLegend) {
    const rowH = 20;
    const maxRows = Math.max(1, Math.floor((height - top - 12) / rowH));
    const shown = legendItems.slice(0, maxRows);
    const blockH = shown.length * rowH;
    const x0 = width * 0.55;
    let y = cy - blockH / 2;
    body += '<g class="odv-chart-legend">';
    for (const item of shown) {
      body += `<rect x="${n(x0)}" y="${n(y + 4)}" width="10" height="10" rx="2" fill="${item.color}"/>`;
      body += text(x0 + 16, y + 13, truncate(item.name, Math.floor((width - x0 - 24) / CHAR_W)));
      y += rowH;
    }
    body += '</g>';
    return wrap(node, width, height, body, [], piePlot);
  }
  return wrap(node, width, height, body, legendItems, piePlot);
}

// ---------- ChartEx (cx:chartSpace) bodies ----------

/** Office 2013+ default accent palette: ChartEx series without theme-resolved colors fall back to it (not {@link CHART_PALETTE}). */
const OFFICE_ACCENTS: readonly string[] = ['#5b9bd5', '#ed7d31', '#a5a5a5', '#ffc000', '#4472c4', '#70ad47'];

/** Separator of hierarchical category paths in `ChartSeries.observationCategories` (mirrors core `CHARTEX_PATH_SEPARATOR`). */
const CHARTEX_PATH_SEPARATOR = '\u001f';

function accent(i: number): string {
  return OFFICE_ACCENTS[((i % OFFICE_ACCENTS.length) + OFFICE_ACCENTS.length) % OFFICE_ACCENTS.length] as string;
}

function exSeriesColor(series: ChartSeries, index: number): string {
  return safeColor(series.color, accent(index));
}

/** Darkens a `#rrggbb` color by `amount` (0..1) for box outlines and median lines. */
function shade(color: string, amount: number): string {
  const m = /^#([0-9a-fA-F]{2})([0-9a-fA-F]{2})([0-9a-fA-F]{2})$/.exec(color);
  if (m === null) {
    return color;
  }
  const f = (h: string | undefined): string =>
    clamp(Math.round(parseInt(h ?? '0', 16) * (1 - amount)), 0, 255)
      .toString(16)
      .padStart(2, '0');
  return `#${f(m[1])}${f(m[2])}${f(m[3])}`;
}

/** Linear-interpolated percentile of a sorted array: Excel `QUARTILE.EXC` (`exclusive`) positions, `p·(n+1)`. */
function exclusivePercentile(sorted: readonly number[], p: number): number {
  const count = sorted.length;
  if (count === 0) {
    return 0;
  }
  const pos = clamp(p * (count + 1), 1, count);
  const lo = Math.floor(pos);
  const hi = Math.min(count, lo + 1);
  const a = sorted[lo - 1] as number;
  const b = sorted[hi - 1] as number;
  return a + (b - a) * (pos - lo);
}

interface BoxStats {
  readonly q1: number;
  readonly median: number;
  readonly q3: number;
  readonly mean: number;
  readonly whiskerLo: number;
  readonly whiskerHi: number;
  readonly outliers: readonly number[];
}

/** Box-and-whisker statistics (quartile method `exclusive`, 1.5×IQR fences, MS-ODRAWXML `cx:statistics`). */
function boxStats(values: readonly number[]): BoxStats | undefined {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (sorted.length === 0) {
    return undefined;
  }
  const q1 = exclusivePercentile(sorted, 0.25);
  const median = exclusivePercentile(sorted, 0.5);
  const q3 = exclusivePercentile(sorted, 0.75);
  const fenceLo = q1 - 1.5 * (q3 - q1);
  const fenceHi = q3 + 1.5 * (q3 - q1);
  const inside = sorted.filter((v) => v >= fenceLo && v <= fenceHi);
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  return {
    q1,
    median,
    q3,
    mean,
    whiskerLo: inside[0] ?? q1,
    whiskerHi: inside[inside.length - 1] ?? q3,
    outliers: sorted.filter((v) => v < fenceLo || v > fenceHi),
  };
}

/** Shared value-axis gridlines + tick labels for the ChartEx cartesian layouts; returns the SVG and the value→y mapping. */
function exValueAxis(node: ChartNode, plot: Box, scale: Scale): { svg: string; toY: (v: number) => number } {
  const toY = makeValueToCoord(plot, scale, false, node.reverseAxis === true, node);
  const style = node.valueAxisLabelStyle;
  const size = n(labelFontUnits(style, 10));
  let svg = '';
  for (const t of scale.ticks) {
    const y = toY(t);
    svg += `<line x1="${n(plot.x)}" y1="${n(y)}" x2="${n(plot.x + plot.w)}" y2="${n(y)}" stroke="${chartGridStroke(node)}" stroke-width="${n(chartGridStrokeWidth(node))}"/>`;
    svg += text(
      plot.x - 0.3 * size,
      y + 0.35 * size,
      formatAxisTick(t, node),
      styledTextOpts(style, { anchor: 'end', size, fill: textStyleFill(style, CHART_TEXT), ...(style?.color === undefined ? { opacity: 0.8 } : {}) }),
    );
  }
  return { svg, toY };
}

function exCartesianFrame(node: ChartNode, width: number, height: number, legend: readonly LegendItem[], scale: Scale): Frame {
  const size = n(labelFontUnits(node.valueAxisLabelStyle, 10));
  return makeFrame(node, width, height, legend, chartInset(width) + tickLabelWidth(scale, node, size) + 0.3 * size, lu(24), chartInset(width));
}

function exCategoryLabels(node: ChartNode, plot: Box, labels: readonly string[], bandSize: number): string {
  const size = n(labelFontUnits(node.categoryAxisLabelStyle, 10.5));
  const maxChars = Math.max(3, bandSize / (size * 0.55));
  let svg = '';
  labels.forEach((label, i) => {
    svg += text(
      plot.x + bandSize * (i + 0.5),
      plot.y + plot.h + size * 1.35,
      truncate(label, maxChars),
      styledTextOpts(node.categoryAxisLabelStyle, { anchor: 'middle', size, fill: textStyleFill(node.categoryAxisLabelStyle, CHART_TEXT) }),
    );
  });
  return svg;
}

function renderBoxWhisker(node: ChartNode, width: number, height: number): string {
  const series = node.series;
  const labelsOf = (s: ChartSeries): readonly string[] => s.observationCategories ?? s.values.map(() => '');
  const categories: string[] = node.categories.length > 0 ? [...node.categories] : [];
  for (const s of series) {
    for (const c of labelsOf(s)) {
      if (!categories.includes(c)) {
        categories.push(c);
      }
    }
  }
  if (categories.length === 0) {
    categories.push('');
  }
  // stats[s][c]
  const stats = series.map((s) => {
    const labels = labelsOf(s);
    return categories.map((cat) => boxStats(s.values.filter((_, i) => (labels[i] ?? '') === cat)));
  });
  const extremes: number[] = [];
  for (const row of stats) {
    for (const st of row) {
      if (st !== undefined) {
        extremes.push(st.whiskerLo, st.whiskerHi, ...st.outliers);
      }
    }
  }
  const legend: LegendItem[] = series.map((s, i) => ({ name: s.name.length > 0 ? s.name : `Series ${i + 1}`, color: exSeriesColor(s, i) }));
  if (extremes.length === 0) {
    const frame = makeFrame(node, width, height, legend, lu(36), lu(24));
    return wrap(node, width, height, emptyState(width, height, frame.plot), legend, frame.plot);
  }
  const [lo, hi] = rangeOf(extremes, false);
  const scale = valueScale(node, lo, hi);
  const { plot } = exCartesianFrame(node, width, height, legend, scale);
  const axis = exValueAxis(node, plot, scale);
  let body = axis.svg;
  const bandSize = plot.w / categories.length;
  const clusterW = bandSize * 0.5;
  const boxW = clusterW / Math.max(1, series.length);
  stats.forEach((row, si) => {
    const color = exSeriesColor(series[si] as ChartSeries, si);
    const edge = shade(color, 0.12);
    row.forEach((st, ci) => {
      if (st === undefined) {
        return;
      }
      const x0 = plot.x + bandSize * ci + (bandSize - clusterW) / 2 + si * boxW;
      const xm = x0 + boxW / 2;
      const yQ1 = axis.toY(clamp(st.q1, scale.min, scale.max));
      const yQ3 = axis.toY(clamp(st.q3, scale.min, scale.max));
      const yMed = axis.toY(clamp(st.median, scale.min, scale.max));
      const yLo = axis.toY(clamp(st.whiskerLo, scale.min, scale.max));
      const yHi = axis.toY(clamp(st.whiskerHi, scale.min, scale.max));
      const cap = boxW * 0.25;
      const tip = `<title>${esc(`${series[si]?.name ?? ''}, ${categories[ci] ?? ''}: Q1 ${fmtValue(st.q1)}, median ${fmtValue(st.median)}, Q3 ${fmtValue(st.q3)}`)}</title>`;
      body += `<g class="odv-chart-box">`;
      body += `<line x1="${n(xm)}" y1="${n(yQ3)}" x2="${n(xm)}" y2="${n(yHi)}" stroke="${edge}" stroke-width="1"/>`;
      body += `<line x1="${n(xm)}" y1="${n(yQ1)}" x2="${n(xm)}" y2="${n(yLo)}" stroke="${edge}" stroke-width="1"/>`;
      body += `<line x1="${n(xm - cap)}" y1="${n(yHi)}" x2="${n(xm + cap)}" y2="${n(yHi)}" stroke="${edge}" stroke-width="1"/>`;
      body += `<line x1="${n(xm - cap)}" y1="${n(yLo)}" x2="${n(xm + cap)}" y2="${n(yLo)}" stroke="${edge}" stroke-width="1"/>`;
      body += `<rect x="${n(x0)}" y="${n(Math.min(yQ1, yQ3))}" width="${n(boxW)}" height="${n(Math.max(Math.abs(yQ1 - yQ3), 0.5))}" fill="${color}" stroke="${edge}" stroke-width="1">${tip}</rect>`;
      body += `<line x1="${n(x0)}" y1="${n(yMed)}" x2="${n(x0 + boxW)}" y2="${n(yMed)}" stroke="${shade(color, 0.45)}" stroke-width="1"/>`;
      const yMean = axis.toY(clamp(st.mean, scale.min, scale.max));
      const m = Math.min(3, boxW * 0.18);
      body += `<path d="M ${n(xm - m)} ${n(yMean - m)} L ${n(xm + m)} ${n(yMean + m)} M ${n(xm + m)} ${n(yMean - m)} L ${n(xm - m)} ${n(yMean + m)}" fill="none" stroke="${shade(color, 0.5)}" stroke-width="1"/>`;
      for (const o of st.outliers) {
        body += `<circle cx="${n(xm)}" cy="${n(axis.toY(clamp(o, scale.min, scale.max)))}" r="1.6" fill="${color}"/>`;
      }
      body += '</g>';
    });
  });
  body += `<line x1="${n(plot.x)}" y1="${n(plot.y + plot.h)}" x2="${n(plot.x + plot.w)}" y2="${n(plot.y + plot.h)}" stroke="${chartCategoryAxisStroke(node)}" stroke-width="${n(chartGridStrokeWidth(node))}"/>`;
  body += exCategoryLabels(node, plot, categories, bandSize);
  return wrap(node, width, height, body, series.length > 1 || node.legendPosition !== 'none' ? legend : [], plot);
}

function renderWaterfall(node: ChartNode, width: number, height: number): string {
  const s = node.series[0];
  const count = s === undefined ? 0 : Math.max(s.values.length, node.categories.length);
  const legendF = [
    { name: 'Increase', color: accent(0) },
    { name: 'Decrease', color: accent(1) },
    { name: 'Total', color: accent(2) },
  ];
  if (s === undefined || count === 0) {
    const frame = makeFrame(node, width, height, [], lu(36), lu(24));
    return wrap(node, width, height, emptyState(width, height, frame.plot), [], frame.plot);
  }
  // Running totals: a `subtotal` point is drawn from zero to its own value and resets the running total to it.
  const bars: Array<{ from: number; to: number; total: boolean; delta: number }> = [];
  let running = 0;
  for (let i = 0; i < count; i += 1) {
    const raw = s.values[i];
    const v = typeof raw === 'number' && Number.isFinite(raw) && !isBlankIndex(s, i) ? raw : 0;
    if (s.pointLabels?.[i] === 'subtotal') {
      bars.push({ from: 0, to: v, total: true, delta: v });
      running = v;
    } else {
      bars.push({ from: running, to: running + v, total: false, delta: v });
      running += v;
    }
  }
  const [lo, hi] = rangeOf(
    bars.flatMap((b) => [b.from, b.to]),
    true,
  );
  const scale = valueScale(node, lo, hi);
  const legend: LegendItem[] = node.legendPosition === 'none' ? [] : legendF;
  const { plot } = exCartesianFrame(node, width, height, legend, scale);
  const axis = exValueAxis(node, plot, scale);
  let body = axis.svg;
  const bandSize = plot.w / count;
  const barW = bandSize / 1.5;
  const colorOf = (b: (typeof bars)[number], i: number): string =>
    safeColor(s.pointColors?.[i], b.total ? accent(2) : b.delta < 0 ? accent(1) : accent(0));
  bars.forEach((b, i) => {
    const x = plot.x + bandSize * i + (bandSize - barW) / 2;
    const y0 = axis.toY(clamp(b.from, scale.min, scale.max));
    const y1 = axis.toY(clamp(b.to, scale.min, scale.max));
    const next = bars[i + 1];
    if (next !== undefined) {
      const yc = axis.toY(clamp(b.to, scale.min, scale.max));
      body += `<line x1="${n(x + barW)}" y1="${n(yc)}" x2="${n(x + bandSize)}" y2="${n(yc)}" stroke="${AXIS}" stroke-width="1"/>`;
    }
    body += `<rect x="${n(x)}" y="${n(Math.min(y0, y1))}" width="${n(barW)}" height="${n(Math.max(Math.abs(y1 - y0), 0.5))}" fill="${colorOf(b, i)}"><title>${esc(`${categoryLabel(node, i)}: ${fmtValue(b.total ? b.to : b.delta)}`)}</title></rect>`;
    if (node.showDataLabels === true) {
      body += dataLabel(x + barW / 2, Math.min(y0, y1) - 4, formatDataLabelValue(b.total ? b.to : b.delta));
    }
  });
  const zero = axis.toY(clamp(0, scale.min, scale.max));
  body += `<line x1="${n(plot.x)}" y1="${n(zero)}" x2="${n(plot.x + plot.w)}" y2="${n(zero)}" stroke="${chartCategoryAxisStroke(node)}" stroke-width="${n(chartGridStrokeWidth(node))}"/>`;
  body += exCategoryLabels(
    node,
    plot,
    bars.map((_, i) => categoryLabel(node, i)),
    bandSize,
  );
  return wrap(node, width, height, body, legend, plot);
}

function renderFunnel(node: ChartNode, width: number, height: number): string {
  const s = node.series[0];
  const stages: Array<{ name: string; value: number }> = [];
  if (s !== undefined) {
    s.values.forEach((v, i) => {
      if (Number.isFinite(v) && v >= 0 && !isBlankIndex(s, i)) {
        stages.push({ name: categoryLabel(node, i), value: v });
      }
    });
  }
  const top = node.title !== undefined && node.title.trim().length > 0 ? titleBandHeight(node.titleStyle, height) : 16;
  const size = n(labelFontUnits(node.categoryAxisLabelStyle, 10.5));
  const longest = stages.reduce((m, st) => Math.max(m, Math.min(st.name.length, 18)), 1);
  const left = chartInset(width) + longest * size * 0.55 + 0.6 * size;
  const legend: LegendItem[] = node.legendPosition === 'none' || s === undefined ? [] : [{ name: s.name, color: exSeriesColor(s, 0) }];
  const frame = makeFrame(node, width, height, legend, left, lu(8));
  const plot: Box = { ...frame.plot, y: Math.max(frame.plot.y, top) };
  const max = Math.max(...stages.map((st) => st.value), 0);
  if (stages.length === 0 || !(max > 0)) {
    return wrap(node, width, height, emptyState(width, height, plot), legend, plot);
  }
  const band = plot.h / stages.length;
  const barH = band * 0.9;
  const cx = plot.x + plot.w / 2;
  let body = '';
  stages.forEach((st, i) => {
    const w = (st.value / max) * plot.w;
    const y = plot.y + band * i + (band - barH) / 2;
    const color = safeColor(s?.pointColors?.[i], s === undefined ? accent(0) : exSeriesColor(s, 0));
    body += `<rect x="${n(cx - w / 2)}" y="${n(y)}" width="${n(Math.max(w, 0.5))}" height="${n(barH)}" fill="${color}"><title>${esc(`${st.name}: ${fmtValue(st.value)}`)}</title></rect>`;
    body += text(plot.x - 0.3 * size, y + barH / 2 + size * 0.35, truncate(st.name, 18), styledTextOpts(node.categoryAxisLabelStyle, { anchor: 'end', size, fill: textStyleFill(node.categoryAxisLabelStyle, CHART_TEXT) }));
    if (node.showDataLabels === true) {
      body += text(cx, y + barH / 2 + 3.5, formatDataLabelValue(st.value), { anchor: 'middle', size: 10, fill: '#ffffff' });
    }
  });
  return wrap(node, width, height, body, legend, plot);
}

interface HierNode {
  readonly name: string;
  value: number;
  /** Order of first appearance among its siblings; the top-level index picks the branch color. */
  readonly order: number;
  readonly children: Map<string, HierNode>;
}

/** Builds the root→leaf tree of a hierarchical ChartEx series; non-positive and non-finite sizes are dropped. */
function buildHierarchy(node: ChartNode): HierNode {
  const root: HierNode = { name: '', value: 0, order: 0, children: new Map() };
  const s = node.series[0];
  if (s === undefined) {
    return root;
  }
  s.values.forEach((v, i) => {
    if (!Number.isFinite(v) || v <= 0) {
      return;
    }
    const raw = s.observationCategories?.[i] ?? node.categories[i] ?? '';
    const path = raw.split(CHARTEX_PATH_SEPARATOR).filter((p) => p !== '');
    const labels = path.length > 0 ? path : [categoryLabel(node, i)];
    let cur = root;
    cur.value += v;
    for (const label of labels) {
      let next = cur.children.get(label);
      if (next === undefined) {
        next = { name: label, value: 0, order: cur.children.size, children: new Map() };
        cur.children.set(label, next);
      }
      next.value += v;
      cur = next;
    }
  });
  return root;
}

function sortedChildren(node: HierNode): HierNode[] {
  return [...node.children.values()].sort((a, b) => b.value - a.value || a.order - b.order);
}

interface TreemapRect {
  readonly node: HierNode;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** Squarified treemap (Bruls et al.): lays `items` (sorted by size, descending) into `box` with near-square tiles. */
function squarify(items: readonly HierNode[], box: Box): TreemapRect[] {
  const out: TreemapRect[] = [];
  const total = items.reduce((a, b) => a + b.value, 0);
  if (!(total > 0) || !(box.w > 0) || !(box.h > 0)) {
    return out;
  }
  const scaleArea = (box.w * box.h) / total;
  let { x, y, w, h } = box;
  let i = 0;
  const worst = (row: readonly HierNode[], side: number): number => {
    const sum = row.reduce((a, b) => a + b.value * scaleArea, 0);
    const max = Math.max(...row.map((r) => r.value * scaleArea));
    const min = Math.min(...row.map((r) => r.value * scaleArea));
    return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));
  };
  while (i < items.length) {
    const side = Math.min(w, h);
    const row: HierNode[] = [items[i] as HierNode];
    let j = i + 1;
    while (j < items.length && worst([...row, items[j] as HierNode], side) <= worst(row, side)) {
      row.push(items[j] as HierNode);
      j += 1;
    }
    const rowArea = row.reduce((a, b) => a + b.value * scaleArea, 0);
    if (w >= h) {
      const rowW = rowArea / h;
      let cy = y;
      for (const r of row) {
        const rh = (r.value * scaleArea) / rowW;
        out.push({ node: r, x, y: cy, w: rowW, h: rh });
        cy += rh;
      }
      x += rowW;
      w -= rowW;
    } else {
      const rowH = rowArea / w;
      let cx = x;
      for (const r of row) {
        const rw = (r.value * scaleArea) / rowH;
        out.push({ node: r, x: cx, y, w: rw, h: rowH });
        cx += rw;
      }
      y += rowH;
      h -= rowH;
    }
    i = j;
  }
  return out;
}

/** Colors of the top-level branches in data order (cycling accents), with `pointColors` of the first leaf of a branch as an override. */
function branchColors(node: ChartNode, root: HierNode): Map<string, string> {
  const colors = new Map<string, string>();
  const s = node.series[0];
  for (const branch of root.children.values()) {
    colors.set(branch.name, accent(branch.order));
  }
  if (s !== undefined && root.children.size > 1) {
    return colors;
  }
  if (s !== undefined && root.children.size === 1) {
    const only = [...root.children.values()][0] as HierNode;
    colors.set(only.name, exSeriesColor(s, 0));
  }
  return colors;
}

function hierarchyLegend(node: ChartNode, root: HierNode, colors: ReadonlyMap<string, string>): LegendItem[] {
  if (node.legendPosition === 'none') {
    return [];
  }
  return [...root.children.values()].map((b) => ({ name: b.name, color: colors.get(b.name) ?? accent(b.order) }));
}

function renderTreemap(node: ChartNode, width: number, height: number): string {
  const root = buildHierarchy(node);
  const colors = branchColors(node, root);
  const legend = hierarchyLegend(node, root, colors);
  const frame = makeFrame(node, width, height, legend, chartInset(width) + 8, lu(8), chartInset(width) + 8);
  const plot = frame.plot;
  if (root.children.size === 0) {
    return wrap(node, width, height, emptyState(width, height, plot), legend, plot);
  }
  let body = '';
  const labelSize = 10;
  const walk = (parent: HierNode, box: Box, depth: number, color: string | undefined): void => {
    for (const r of squarify(sortedChildren(parent), box)) {
      const c = color ?? colors.get(r.node.name) ?? accent(r.node.order);
      const hasKids = r.node.children.size > 0;
      const inset = hasKids ? 1.5 : 0;
      if (!hasKids) {
        body += `<rect x="${n(r.x)}" y="${n(r.y)}" width="${n(r.w)}" height="${n(r.h)}" fill="${c}" stroke="#ffffff" stroke-width="1"><title>${esc(`${r.node.name}: ${fmtValue(r.node.value)}`)}</title></rect>`;
        if (r.w > 26 && r.h > labelSize + 4) {
          body += text(r.x + r.w / 2, r.y + r.h / 2 + labelSize * 0.35, truncate(r.node.name, Math.floor(r.w / (labelSize * 0.55))), { anchor: 'middle', size: labelSize, fill: '#ffffff' });
        }
        continue;
      }
      // Parent group: a banner (label strip) across the top, children laid out in the rest.
      const banner = depth === 0 && r.h > labelSize * 3 && r.w > 30 ? labelSize + 6 : 0;
      body += `<rect x="${n(r.x)}" y="${n(r.y)}" width="${n(r.w)}" height="${n(r.h)}" fill="${c}" stroke="#ffffff" stroke-width="1.5"/>`;
      if (banner > 0) {
        body += text(r.x + 4, r.y + labelSize + 1, truncate(r.node.name, Math.floor((r.w - 8) / (labelSize * 0.55))), { size: labelSize, fill: '#ffffff', weight: '600' });
      }
      walk(
        r.node,
        { x: r.x + inset, y: r.y + inset + banner, w: Math.max(0, r.w - 2 * inset), h: Math.max(0, r.h - 2 * inset - banner) },
        depth + 1,
        shade(c, 0),
      );
    }
  };
  walk(root, plot, 0, undefined);
  return wrap(node, width, height, body, legend, plot);
}

/** Annular sector path from angle `a0` to `a1` (radians, 0 = +x axis) between radii `r0` and `r1`; a full ring splits into two arcs. */
function annularSector(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const sweep = Math.min(a1 - a0, Math.PI * 2 - 1e-4);
  const end = a0 + sweep;
  const large = sweep > Math.PI ? 1 : 0;
  const inner = r0 > 0.01 ? `L ${polar(cx, cy, r0, end)} A ${n(r0)} ${n(r0)} 0 ${large} 0 ${polar(cx, cy, r0, a0)} Z` : `L ${n(cx)} ${n(cy)} Z`;
  return `M ${polar(cx, cy, r1, a0)} A ${n(r1)} ${n(r1)} 0 ${large} 1 ${polar(cx, cy, r1, end)} ${inner}`;
}

function renderSunburst(node: ChartNode, width: number, height: number): string {
  const root = buildHierarchy(node);
  const colors = branchColors(node, root);
  const legend = hierarchyLegend(node, root, colors);
  const frame = makeFrame(node, width, height, legend, chartInset(width) + 8, lu(8), chartInset(width) + 8);
  const plot = frame.plot;
  const depthOf = (nd: HierNode): number => 1 + Math.max(0, ...[...nd.children.values()].map(depthOf));
  const rings = depthOf(root) - 1;
  if (root.children.size === 0 || rings < 1) {
    return wrap(node, width, height, emptyState(width, height, plot), legend, plot);
  }
  const cx = plot.x + plot.w / 2;
  const cy = plot.y + plot.h / 2;
  const radius = Math.max(20, Math.min(plot.w, plot.h) / 2 - 2);
  const hole = radius * 0.18;
  const ringW = (radius - hole) / rings;
  const labelSize = clamp(ringW * 0.25, 5.5, 9);
  let body = '';
  const walk = (parent: HierNode, depth: number, a0: number, a1: number, color: string | undefined): void => {
    let a = a0;
    for (const child of sortedChildren(parent)) {
      const sweep = ((a1 - a0) * child.value) / (parent.value || 1);
      const c = color ?? colors.get(child.name) ?? accent(child.order);
      const r0 = hole + ringW * depth;
      const r1 = r0 + ringW;
      body += `<path d="${annularSector(cx, cy, r0, r1, a, a + sweep)}" fill="${c}" stroke="#ffffff" stroke-width="1"><title>${esc(`${child.name}: ${fmtValue(child.value)}`)}</title></path>`;
      const arc = sweep * (r0 + r1) * 0.5;
      if (arc > labelSize * 1.4 && sweep < Math.PI * 2 - 1e-3) {
        const mid = a + sweep / 2;
        const deg = (mid * 180) / Math.PI;
        const flip = Math.cos(mid) < 0;
        const lx = cx + ((r0 + r1) / 2) * Math.cos(mid);
        const ly = cy + ((r0 + r1) / 2) * Math.sin(mid);
        const rot = flip ? deg + 180 : deg;
        body += `<text x="${n(lx)}" y="${n(ly + labelSize * 0.35)}" text-anchor="middle" font-size="${n(labelSize)}" font-family="${esc(FONT)}" fill="#ffffff" transform="rotate(${n(rot)} ${n(lx)} ${n(ly)})">${esc(truncate(child.name, Math.max(2, Math.floor((ringW * 0.95) / (labelSize * 0.5)))))}</text>`;
      }
      walk(child, depth + 1, a, a + sweep, c);
      a += sweep;
    }
  };
  walk(root, 0, -Math.PI / 2, (3 * Math.PI) / 2, undefined);
  return wrap(node, width, height, body, legend, plot);
}

// ---------- wrapper ----------

function wrap(
  node: ChartNode,
  width: number,
  height: number,
  body: string,
  legend: readonly LegendItem[],
  plot: Box,
): string {
  const pos = node.legendPosition ?? 'bottom';
  const legendStyle = node.legendLabelStyle;
  let out = body;
  out += renderAxisTitles(node, plot);
  if (legend.length === 0 || pos === 'none') {
    return out;
  }
  const legendF = legendFontUnits(legendStyle);
  if (pos === 'top') {
    const blockH = legendHeight(legend, width, legendF);
    out = `${renderLegendHorizontal(legend, width, plot.y - blockH - 4, legendStyle)}${out}`;
  } else if (pos === 'bottom') {
    const isRadial = node.chartKind === 'pie' || node.chartKind === 'doughnut';
    if (isRadial) {
      out += renderLegendHorizontal(legend, width, plot.y + plot.h + 10, legendStyle);
    } else {
      const rowH = legendRowHeight(legendF);
      const rows = layoutLegend(legend, width, legendF).length;
      const topY = bottomLegendLastRowCenter(height, legendF) - (rows - 1) * rowH - rowH / 2;
      out += renderLegendHorizontal(legend, width, topY, legendStyle);
    }
  } else if (pos === 'left') {
    out += renderLegendVertical(
      legend,
      plot.x - legendSideWidth(legend, legendF) - legendSideGap(legendF),
      plot,
      legendStyle,
    );
  } else if (pos === 'right') {
    out += renderLegendVertical(legend, plot.x + plot.w + legendSideGap(legendF), plot, legendStyle);
  }
  return out;
}

function chartLabel(node: ChartNode): string {
  if (node.alt.trim().length > 0) {
    return node.alt;
  }
  if (node.title !== undefined && node.title.trim().length > 0) {
    return node.title;
  }
  return `${node.chartKind} chart`;
}

function pickSize(node: ChartNode): { width: number; height: number } {
  const PX_PER_PT = 1.25;
  const minW = 320;
  const minH = 220;
  const maxW = 680;
  const maxH = 440;
  const ptW =
    typeof node.widthPt === 'number' && Number.isFinite(node.widthPt) && node.widthPt > 0 ? node.widthPt : undefined;
  const ptH =
    typeof node.heightPt === 'number' && Number.isFinite(node.heightPt) && node.heightPt > 0 ? node.heightPt : undefined;
  if (ptW === undefined && ptH === undefined) {
    return { width: 520, height: 300 };
  }
  let w = Math.round((ptW ?? 416) * PX_PER_PT);
  let h = Math.round((ptH ?? 240) * PX_PER_PT);
  if (ptW !== undefined && ptH !== undefined && (w > maxW || h > maxH)) {
    const scaleDown = Math.min(maxW / w, maxH / h, 1);
    w = Math.round(w * scaleDown);
    h = Math.round(h * scaleDown);
  }
  return { width: clamp(w, minW, maxW), height: clamp(h, minH, maxH) };
}

function hasWpExtent(node: ChartNode): boolean {
  return (
    typeof node.widthPt === 'number' &&
    Number.isFinite(node.widthPt) &&
    node.widthPt > 0 &&
    typeof node.heightPt === 'number' &&
    Number.isFinite(node.heightPt) &&
    node.heightPt > 0
  );
}

function chartHasOoxmlFrame(node: ChartNode): boolean {
  const bg = node.backgroundColor?.trim();
  const border = node.borderColor?.trim();
  return (
    node.backgroundImageAssetId !== undefined ||
    (bg !== undefined && bg.length > 0) ||
    (border !== undefined && border.length > 0)
  );
}

export interface RenderChartOptions {
  /** Resolves an IR asset ID (e.g. `c:chartSpace/c:spPr/a:blipFill`) to a safe image URL. */
  readonly resolveAssetUrl?: (assetId: string) => string | undefined;
}

/**
 * Render a {@link ChartNode} as an inline-safe, accessible SVG wrapped in a `<span class="odv-chart">`.
 *
 * With an exact host extent (`wp:extent` §20.4.2.7 / `p:xfrm` `a:ext`) the chart body is laid out in **points** inside a
 * `<g transform="scale(k)">` (k = viewBox width ÷ extent width), so every DrawingML size (`a:defRPr/@sz`,
 * `a:ln/@w`) is a true point value at any chart size. The outer `viewBox` keeps {@link pickSize}'s pixel-ish extent.
 */
export function renderChartToSvg(node: ChartNode, options?: RenderChartOptions): string {
  const { width, height } = pickSize(node);
  const previousStroke = strokeUnitsPerPt;
  const previousView = viewUnitsPerLayoutUnit;
  const previousPointSpace = pointSpace;
  const extent = hasWpExtent(node);
  const k = extent ? Math.min(width / (node.widthPt as number), height / (node.heightPt as number)) : 1;
  strokeUnitsPerPt = extent ? 1 : LEGACY_UNITS_PER_PT;
  viewUnitsPerLayoutUnit = k;
  pointSpace = extent;
  try {
    return renderChartToSvgSized(node, options, width, height, k);
  } finally {
    strokeUnitsPerPt = previousStroke;
    viewUnitsPerLayoutUnit = previousView;
    pointSpace = previousPointSpace;
  }
}

function renderChartToSvgSized(
  node: ChartNode,
  options: RenderChartOptions | undefined,
  width: number,
  height: number,
  k: number,
): string {
  const label = chartLabel(node);
  const extent = hasWpExtent(node);
  const layoutW = width / k;
  const layoutH = height / k;

  let inner: string;
  switch (node.chartKind) {
    case 'pie':
    case 'doughnut':
      inner = renderPie(node, layoutW, layoutH);
      break;
    case 'scatter':
      inner = renderScatter(node, layoutW, layoutH);
      break;
    case 'bubble':
      inner = renderBubble(node, layoutW, layoutH);
      break;
    case 'radar':
      inner = renderRadar(node, layoutW, layoutH);
      break;
    case 'boxWhisker':
      inner = renderBoxWhisker(node, layoutW, layoutH);
      break;
    case 'waterfall':
      inner = renderWaterfall(node, layoutW, layoutH);
      break;
    case 'funnel':
      inner = renderFunnel(node, layoutW, layoutH);
      break;
    case 'treemap':
      inner = renderTreemap(node, layoutW, layoutH);
      break;
    case 'sunburst':
      inner = renderSunburst(node, layoutW, layoutH);
      break;
    case 'column':
    case 'bar':
    case 'line':
    case 'area':
    default:
      inner = renderCartesianCategory(node, layoutW, layoutH);
      break;
  }

  const bgImageUrl =
    node.backgroundImageAssetId !== undefined
      ? options?.resolveAssetUrl?.(node.backgroundImageAssetId)
      : undefined;
  let bgLayer = '';
  if (bgImageUrl !== undefined && bgImageUrl !== '') {
    bgLayer = `<image class="odv-chart-bg-image" href="${esc(bgImageUrl)}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="none"/>`;
  } else if (node.backgroundColor !== undefined && node.backgroundColor.trim() !== '') {
    bgLayer = `<rect class="odv-chart-bg" x="0" y="0" width="${width}" height="${height}" fill="${esc(node.backgroundColor)}"/>`;
  }

  let borderLayer = '';
  if (node.borderColor !== undefined && node.borderColor.trim() !== '') {
    const sw =
      typeof node.borderWidthPt === 'number' && Number.isFinite(node.borderWidthPt) && node.borderWidthPt > 0
        ? clamp(node.borderWidthPt * (extent ? k : LEGACY_UNITS_PER_PT), 0.75, 8)
        : 1;
    borderLayer = `<rect class="odv-chart-border" x="${n(sw / 2)}" y="${n(sw / 2)}" width="${n(width - sw)}" height="${n(height - sw)}" fill="none" stroke="${esc(node.borderColor)}" stroke-width="${n(sw)}"/>`;
  }

  const extraAttrs =
    (node.reverseAxis === true ? ' data-reverse-axis="true"' : '') +
    (typeof node.firstSliceAngleDeg === 'number' && Number.isFinite(node.firstSliceAngleDeg)
      ? ` data-first-slice-angle="${n(node.firstSliceAngleDeg)}"`
      : '') +
    (node.dispBlanksAs !== undefined ? ` data-disp-blanks="${esc(node.dispBlanksAs)}"` : '') +
    (logBaseOf(node) !== undefined ? ` data-log-base="${n(logBaseOf(node) as number)}"` : '');

  const frameAttr = chartHasOoxmlFrame(node) ? ' data-ooxml-frame="true"' : '';
  const extentAttrs = extent
    ? ` data-wp-extent="true" style="width:${pt(node.widthPt as number)};height:${pt(node.heightPt as number)}"`
    : '';
  const svgSizeAttrs = extent ? 'width="100%" height="100%"' : `width="${width}" height="${height}"`;

  return (
    `<span class="odv-chart" role="img" aria-label="${esc(label)}"${frameAttr}${extentAttrs}>` +
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" ${svgSizeAttrs} class="odv-chart-svg"${extraAttrs}>` +
    `<title>${esc(label)}</title>` +
    bgLayer +
    (extent ? `<g class="odv-chart-content" transform="scale(${+k.toFixed(6)})">` : '') +
    renderTitle(node.title, layoutW, layoutH, node.titleStyle) +
    inner +
    (extent ? '</g>' : '') +
    borderLayer +
    `</svg></span>`
  );
}

/** Alias for {@link renderChartToSvg}. */
export const renderChartSvg = renderChartToSvg;
