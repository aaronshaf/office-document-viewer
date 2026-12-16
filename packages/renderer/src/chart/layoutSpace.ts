import type { ChartNode, ChartSeries, ChartTextStyle } from '@office-document-viewer/core';
import { escapeHtml } from '../html/escape.js';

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

export const GRID = 'var(--odv-border-color, #e2e8f0)';
export const AXIS = 'var(--odv-border-color, #94a3b8)';
export const CHART_TEXT = 'var(--odv-text-color, #1e293b)';
export const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif';
export const CHAR_W = 6.2;
export const AXIS_TITLE_FILL = 'var(--odv-text-color, #1f2937)';
export const DATA_LABEL_FILL = 'var(--odv-text-color, #1f2937)';

/** Legacy SVG user units per point for charts without an exact extent (96 dpi ÷ 72 × the 0.94 zoom of `pickSize`). */
export const LEGACY_UNITS_PER_PT = 1.25;

/** Office's default size of un-styled chart labels (axis tick labels, legend entries) when `c:txPr` has no `sz`. */
const POINT_SPACE_LABEL_PT = 10;

let strokeUnitsPerPt = LEGACY_UNITS_PER_PT;
let viewUnitsPerLayoutUnit = 1;
let pointSpace = false;

/** Current stroke user units per point inside the chart's coordinate space. */
export function getStrokeUnitsPerPt(): number {
  return strokeUnitsPerPt;
}

/** Current SVG `viewBox` units per chart layout unit. */
export function getViewUnitsPerLayoutUnit(): number {
  return viewUnitsPerLayoutUnit;
}

/** True while laying out an extent-sized chart, whose layout unit is the point. */
export function isPointSpace(): boolean {
  return pointSpace;
}

/** Temporarily configures synchronous chart layout-space scaling for a render pass. */
export function withChartLayoutSpace<T>(extent: boolean, k: number, fn: () => T): T {
  const previousStroke = strokeUnitsPerPt;
  const previousView = viewUnitsPerLayoutUnit;
  const previousPointSpace = pointSpace;
  strokeUnitsPerPt = extent ? 1 : LEGACY_UNITS_PER_PT;
  viewUnitsPerLayoutUnit = k;
  pointSpace = extent;
  try {
    return fn();
  } finally {
    strokeUnitsPerPt = previousStroke;
    viewUnitsPerLayoutUnit = previousView;
    pointSpace = previousPointSpace;
  }
}

/** Converts a legacy viewBox-pixel constant into the current layout unit (identity without an extent). */
export function lu(viewBoxPx: number): number {
  return viewBoxPx / viewUnitsPerLayoutUnit;
}

/**
 * Effective font size: authored `c:txPr/a:defRPr/@sz` (§21.2.2.216 / §21.1.2.3.2) in points when present, else the
 * renderer default. Chart content is laid out in the same unit as these sizes (points for extent-sized charts).
 */
export function fontUnits(style: ChartTextStyle | undefined, fallback: number): number {
  return typeof style?.fontSizePt === 'number' && Number.isFinite(style.fontSizePt) && style.fontSizePt > 0
    ? style.fontSizePt
    : fallback;
}

/** Tick / legend label size: authored `sz`, else the 10 pt point-space default (or the legacy pixel default). */
export function labelFontUnits(style: ChartTextStyle | undefined, legacyDefault: number): number {
  return fontUnits(style, pointSpace ? POINT_SPACE_LABEL_PT : legacyDefault);
}

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface LegendItem {
  readonly name: string;
  readonly color: string;
  /** Draws a horizontal line swatch (line / radar series, `c:legendKey` of a line plot) instead of a filled square. */
  readonly line?: boolean;
  /** Draws a data-marker dot on a line swatch (series whose `c:marker/c:symbol` is not `none`). */
  readonly marker?: boolean;
}

export function esc(text: string): string {
  return escapeHtml(String(text));
}

/** Finite-number guard + compact formatting for SVG coordinates. */
export function n(v: number): number {
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export function fmtValue(v: number): string {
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

export function formatAxisTick(v: number, node: ChartNode): string {
  const asPercent = node.grouping === 'percentStacked' || (node.valueFormat?.includes('%') ?? false);
  if (asPercent) {
    return `${Number.isInteger(v) ? v : +v.toFixed(1)}%`;
  }
  if (node.valueFormat?.startsWith('$')) {
    return `$${fmtValue(v)}`;
  }
  return fmtValue(v);
}

/** Compact value for on-chart data labels (no K/M/B compression). */
export function formatDataLabelValue(v: number): string {
  if (!Number.isFinite(v)) {
    return '0';
  }
  if (Number.isInteger(v)) {
    return String(v);
  }
  return String(+v.toFixed(2)).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
}

export function dataLabel(
  x: number,
  y: number,
  content: string,
  opts: { anchor?: 'start' | 'middle' | 'end' } = {},
): string {
  return `<text class="odv-chart-data-label" x="${n(x)}" y="${n(y)}" text-anchor="${opts.anchor ?? 'middle'}" font-size="10" font-family="${esc(FONT)}" fill="${DATA_LABEL_FILL}">${esc(content)}</text>`;
}

export function truncate(text: string, maxChars: number): string {
  const max = Math.max(1, Math.floor(maxChars));
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`;
}

export function safeColor(color: string | undefined, fallback: string): string {
  return color !== undefined && /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(color) ? color : fallback;
}

export function seriesColor(series: ChartSeries, index: number): string {
  return safeColor(series.color, CHART_PALETTE[index % CHART_PALETTE.length] as string);
}

export function pointColor(series: ChartSeries, seriesIndex: number, pointIndex: number): string {
  return safeColor(series.pointColors?.[pointIndex], seriesColor(series, seriesIndex));
}

export function isBlankIndex(series: ChartSeries, i: number): boolean {
  return series.blankIndices?.includes(i) === true;
}

export function shouldShowPointLabel(node: ChartNode, series: ChartSeries, i: number): boolean {
  const override = series.pointLabels?.[i];
  if (override === '') {
    return false;
  }
  if (override !== undefined) {
    return true;
  }
  return node.showDataLabels === true;
}

export function effectivePlotValue(node: ChartNode, series: ChartSeries, i: number): number | undefined {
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

export function finiteValues(series: ChartSeries): number[] {
  return series.values.filter((v) => typeof v === 'number' && Number.isFinite(v));
}

export function polar(cx: number, cy: number, r: number, angle: number): string {
  return `${n(cx + r * Math.cos(angle))} ${n(cy + r * Math.sin(angle))}`;
}
