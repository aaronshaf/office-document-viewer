import type { ChartNode, ChartSeries, ChartTextStyle } from '@office-document-viewer/core';
import {
  AXIS,
  AXIS_TITLE_FILL,
  CHART_TEXT,
  FONT,
  GRID,
  clamp,
  effectivePlotValue,
  esc,
  fontUnits,
  getStrokeUnitsPerPt,
  labelFontUnits,
  lu,
  n,
  safeColor,
  seriesColor,
  truncate,
  type Box,
  type LegendItem,
} from './layoutSpace.js';
import { makeValueToCoord, type Scale } from './scales.js';

export function textStyleWeight(style: ChartTextStyle | undefined, fallback?: string): string | undefined {
  if (style?.bold === true) {
    return '600';
  }
  if (style?.bold === false) {
    return '400';
  }
  return fallback;
}

export function styledTextOpts(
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

export function textStyleFill(style: ChartTextStyle | undefined, fallback: string): string {
  return style?.color !== undefined ? safeColor(style.color, fallback) : fallback;
}

export function chartGridStroke(node: ChartNode): string {
  const raw = node.valueGridColor?.trim();
  if (raw !== undefined && raw.length > 0) {
    return safeColor(raw, GRID);
  }
  if (node.backgroundImageAssetId !== undefined) {
    return '#E8E8E8';
  }
  return GRID;
}

export function chartGridStrokeWidth(node: ChartNode): number {
  const ptW =
    typeof node.valueGridWidthPt === 'number' && Number.isFinite(node.valueGridWidthPt) && node.valueGridWidthPt > 0
      ? node.valueGridWidthPt
      : 0.75;
  return clamp(ptW * getStrokeUnitsPerPt(), 0.5, 6);
}

export function chartCategoryAxisStroke(node: ChartNode): string {
  const raw = node.categoryAxisLineColor?.trim();
  if (raw !== undefined && raw.length > 0) {
    return safeColor(raw, AXIS);
  }
  return chartGridStroke(node);
}

export function text(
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
export function legendFontUnits(style: ChartTextStyle | undefined): number {
  return labelFontUnits(style, 11);
}

export function layoutLegend(items: readonly LegendItem[], width: number, f: number): LegendItem[][] {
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

function legendKeyWidth(item: LegendItem, f: number): number {
  return item.line === true ? f * 2.2 : f * 0.65;
}

function legendKeyGap(item: LegendItem, f: number): number {
  return item.line === true ? f * 0.45 : f * 0.3;
}

function legendLabelOffset(item: LegendItem, f: number): number {
  return legendKeyWidth(item, f) + legendKeyGap(item, f);
}

function legendItemWidth(item: LegendItem, f: number): number {
  return legendLabelOffset(item, f) + f * (0.46 * Math.min(item.name.length, 32) + 0.65);
}

function legendKey(item: LegendItem, x: number, cy: number, f: number): string {
  if (item.line === true) {
    const w = legendKeyWidth(item, f);
    const sw = n(2.25 * getStrokeUnitsPerPt());
    let out = `<line x1="${n(x)}" y1="${n(cy)}" x2="${n(x + w)}" y2="${n(cy)}" stroke="${item.color}" stroke-width="${sw}" stroke-linecap="round"/>`;
    if (item.marker === true) {
      out += `<circle cx="${n(x + w / 2)}" cy="${n(cy)}" r="${n(f * 0.32)}" fill="${item.color}" stroke="#ffffff" stroke-width="1"/>`;
    }
    return out;
  }
  const key = f * 0.65;
  return `<rect x="${n(x)}" y="${n(cy - key / 2)}" width="${n(key)}" height="${n(key)}" rx="${n(key * 0.2)}" fill="${item.color}"/>`;
}

export function legendRowHeight(f: number): number {
  return f * (18 / 11);
}

export function legendHeight(items: readonly LegendItem[], width: number, f = 11): number {
  return items.length === 0 ? 0 : layoutLegend(items, width, f).length * legendRowHeight(f) + 8;
}

export function renderLegendHorizontal(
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

export function legendSideWidth(items: readonly LegendItem[], f = 11): number {
  let max = 0;
  for (const item of items) {
    max = Math.max(max, legendLabelOffset(item, f) + f * 0.46 * Math.min(item.name.length, 28));
  }
  return max;
}

export function legendSideGap(f: number): number {
  return f * 1.3;
}

export function renderLegendVertical(items: readonly LegendItem[], x: number, plot: Box, labelStyle?: ChartTextStyle): string {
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

export function effectiveGapWidth(node: ChartNode): number {
  return typeof node.gapWidth === 'number' && Number.isFinite(node.gapWidth) ? clamp(node.gapWidth, 0, 500) : 150;
}

export function effectiveOverlap(node: ChartNode): number {
  if (typeof node.overlap === 'number' && Number.isFinite(node.overlap)) {
    return clamp(node.overlap, -100, 100);
  }
  return node.grouping === 'stacked' || node.grouping === 'percentStacked' ? 100 : 0;
}

/** ECMA-376 §21.2.2.75 / §21.2.2.131 bar pitch within one category band. */
export function clusteredBarLayout(
  bandSize: number,
  seriesCount: number,
  gapWidth: number,
  overlap: number,
): { readonly barWidth: number; readonly seriesOffset: (si: number) => number } {
  const count = Math.max(1, seriesCount);
  const g = gapWidth / 100;
  const o = overlap / 100;
  const groupSpanFactor = 1 + (count - 1) * (1 - o);
  const barWidth = bandSize / (groupSpanFactor + g);
  const groupSpan = barWidth * groupSpanFactor;
  const groupStart = (bandSize - groupSpan) / 2;
  const pitch = barWidth * (1 - o);
  return {
    barWidth,
    seriesOffset: (si) => groupStart + pitch * si,
  };
}

export function stackedBarWidth(bandSize: number, gapWidth: number): number {
  return bandSize / (1 + gapWidth / 100);
}

export function renderAxisTitles(node: ChartNode, plot: Box): string {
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

export function errorBarVertical(cx: number, v: number, err: number, valueToCoord: (val: number) => number): string {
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

export function errorBarHorizontal(cy: number, v: number, err: number, valueToCoord: (val: number) => number): string {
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

export function chartInset(extent: number): number {
  return extent * 0.02;
}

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

export function titleBandHeight(style: ChartTextStyle | undefined, height: number): number {
  return chartInset(height) + 3.1 * fontUnits(style, 14);
}

export function renderTitle(title: string | undefined, width: number, height: number, style?: ChartTextStyle): string {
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

export function emptyState(width: number, height: number, plot: Box): string {
  return (
    `<rect x="${n(plot.x)}" y="${n(plot.y)}" width="${n(plot.w)}" height="${n(plot.h)}" fill="none" stroke="${GRID}"/>` +
    text(width / 2, height / 2, 'No data', { anchor: 'middle', size: 13, opacity: 0.65 })
  );
}

export interface Frame {
  readonly width: number;
  readonly height: number;
  readonly plot: Box;
  readonly legendItems: readonly LegendItem[];
}

const LEGEND_BOTTOM_PT = 4.5;

function bottomLegendLastRowCenter(height: number, legendF: number): number {
  return height - LEGEND_BOTTOM_PT - legendF * 0.5;
}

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

export function makeFrame(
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

export function markerShape(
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

export function lineSegments(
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

function legendItemFor(kind: ChartNode['chartKind'], s: ChartSeries, name: string, color: string): LegendItem {
  const lineKey = kind === 'line' || (kind === 'radar' && s.markerSymbol !== undefined);
  if (!lineKey) {
    return { name, color };
  }
  return { name, color, line: true, ...(s.markerSymbol !== 'none' && (kind === 'line' || s.markerSymbol !== undefined) ? { marker: true } : {}) };
}

export function seriesLegend(node: ChartNode): LegendItem[] {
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

export function renderComboLineOverlay(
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

export function wrap(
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
