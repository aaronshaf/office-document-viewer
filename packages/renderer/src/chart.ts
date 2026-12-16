import type { ChartNode, ChartSeries } from '@office-document-viewer/core';
import {
  renderBoxWhisker,
  renderFunnel,
  renderSunburst,
  renderTreemap,
  renderWaterfall,
} from './chart/chartEx.js';
import {
  AXIS,
  CHART_PALETTE,
  CHART_TEXT,
  CHAR_W,
  GRID,
  LEGACY_UNITS_PER_PT,
  clamp,
  dataLabel,
  effectivePlotValue,
  esc,
  fmtValue,
  formatAxisTick,
  formatDataLabelValue,
  getViewUnitsPerLayoutUnit,
  isPointSpace,
  labelFontUnits,
  lu,
  n,
  pointColor,
  polar,
  safeColor,
  seriesColor,
  shouldShowPointLabel,
  truncate,
  withChartLayoutSpace,
  type Box,
  type LegendItem,
} from './chart/layoutSpace.js';
import {
  chartCategoryAxisStroke,
  chartGridStroke,
  chartGridStrokeWidth,
  chartInset,
  clusteredBarLayout,
  effectiveGapWidth,
  effectiveOverlap,
  emptyState,
  errorBarHorizontal,
  errorBarVertical,
  legendFontUnits,
  legendHeight,
  lineSegments,
  makeFrame,
  markerShape,
  renderComboLineOverlay,
  renderTitle,
  seriesLegend,
  stackedBarWidth,
  styledTextOpts,
  text,
  textStyleFill,
  wrap,
} from './chart/primitives.js';
import {
  autoZeroBaseline,
  categoryCount,
  categoryLabel,
  logBaseOf,
  makeValueToCoord,
  niceScale,
  percentStackedScale,
  rangeOf,
  stackSegmentValue,
  stackedValueRange,
  tickLabelWidth,
  valueFraction,
  valueScale,
  valuesForScale,
  type Scale,
} from './chart/scales.js';
import { pt } from './html/escape.js';

export { CHART_PALETTE };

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

  const labelStep = horizontal
    ? Math.max(1, Math.ceil(14 / Math.max(bandSize, 1)))
    : Math.max(1, Math.ceil((Math.min(longestCat, 12) * CHAR_W) / Math.max(bandSize, 1)));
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
      const offset = bandMid - stackBarSize / 2;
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
        const barCenter = offset + barSize / 2;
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
  const spokeSin = Array.from({ length: count }, (_, i) => Math.sin(angleAt(i)));
  const spokeCos = Array.from({ length: count }, (_, i) => Math.abs(Math.cos(angleAt(i))));
  const lowest = Math.max(...spokeSin);
  const widest = Math.max(...spokeCos);
  const labelBand = isPointSpace() ? 23 : 28;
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
  const sideLegend = width * getViewUnitsPerLayoutUnit() >= 440;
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
 */
export function renderChartToSvg(node: ChartNode, options?: RenderChartOptions): string {
  const { width, height } = pickSize(node);
  const extent = hasWpExtent(node);
  const k = extent ? Math.min(width / (node.widthPt as number), height / (node.heightPt as number)) : 1;
  return withChartLayoutSpace(extent, k, () => renderChartToSvgSized(node, options, width, height, k));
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
