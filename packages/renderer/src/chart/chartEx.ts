import type { ChartNode, ChartSeries } from '@office-document-viewer/core';
import {
  AXIS,
  CHART_TEXT,
  FONT,
  clamp,
  dataLabel,
  esc,
  fmtValue,
  formatAxisTick,
  formatDataLabelValue,
  isBlankIndex,
  labelFontUnits,
  lu,
  n,
  polar,
  safeColor,
  truncate,
  type Box,
  type LegendItem,
} from './layoutSpace.js';
import {
  categoryLabel,
  makeValueToCoord,
  rangeOf,
  tickLabelWidth,
  valueScale,
  type Scale,
} from './scales.js';
import {
  chartCategoryAxisStroke,
  chartGridStroke,
  chartGridStrokeWidth,
  chartInset,
  emptyState,
  makeFrame,
  styledTextOpts,
  text,
  textStyleFill,
  titleBandHeight,
  wrap,
  type Frame,
} from './primitives.js';

/** Office 2013+ default accent palette: ChartEx series without theme-resolved colors fall back to it. */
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

export function renderBoxWhisker(node: ChartNode, width: number, height: number): string {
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

export function renderWaterfall(node: ChartNode, width: number, height: number): string {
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

export function renderFunnel(node: ChartNode, width: number, height: number): string {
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

export function renderTreemap(node: ChartNode, width: number, height: number): string {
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

export function renderSunburst(node: ChartNode, width: number, height: number): string {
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
