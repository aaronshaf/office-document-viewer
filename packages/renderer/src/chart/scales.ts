import type { ChartNode } from '@office-document-viewer/core';
import { clamp, finiteValues, formatAxisTick, type Box } from './layoutSpace.js';

export interface Scale {
  readonly min: number;
  readonly max: number;
  readonly ticks: readonly number[];
}

export function niceStep(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) {
    return 1;
  }
  const exp = Math.floor(Math.log10(raw));
  const base = 10 ** exp;
  const f = raw / base;
  const nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nf * base;
}

export function niceScale(lo: number, hi: number, target = 5): Scale {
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
export function extendValueAxisHeadroom(scale: Scale, dataHi: number): Scale {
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

export function rangeOf(values: readonly number[], includeZero: boolean): [number, number] {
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
 * Part 1 §21.2 `c:scaling`). Office and LibreOffice anchor an all-positive axis at zero unless the data spans
 * less than one sixth of its maximum.
 */
export function autoZeroBaseline(lo: number, hi: number): number {
  return lo > 0 && hi > 0 && (hi - lo) / hi > 1 / 6 ? 0 : lo;
}

export function percentStackedScale(): Scale {
  return { min: 0, max: 100, ticks: [0, 25, 50, 75, 100] };
}

export function stackedValueRange(node: ChartNode, count: number): [number, number] {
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

export function categoryStackTotal(node: ChartNode, i: number): number {
  let total = 0;
  for (const s of node.series) {
    const v = s.values[i];
    if (typeof v === 'number' && Number.isFinite(v)) {
      total += Math.abs(v);
    }
  }
  return total;
}

export function stackSegmentValue(node: ChartNode, v: number, categoryIndex: number): number {
  if (node.grouping !== 'percentStacked') {
    return v;
  }
  const total = categoryStackTotal(node, categoryIndex);
  if (total <= 0) {
    return 0;
  }
  return (Math.abs(v) / total) * 100 * (v < 0 ? -1 : 1);
}

export function categoryCount(node: ChartNode): number {
  let count = node.categories.length;
  for (const s of node.series) {
    count = Math.max(count, s.values.length);
  }
  return count;
}

export function categoryLabel(node: ChartNode, i: number): string {
  return node.categories[i] ?? String(i + 1);
}

export function tickLabelWidth(scale: Scale, node: ChartNode, fontSize = 11): number {
  let max = 1;
  for (const t of scale.ticks) {
    max = Math.max(max, formatAxisTick(t, node).length);
  }
  return max * fontSize * 0.56;
}

export function allValues(node: ChartNode): number[] {
  return node.series.flatMap(finiteValues);
}

export function valuesForScale(node: ChartNode): number[] {
  const vals = allValues(node);
  if (node.secondarySeries !== undefined) {
    vals.push(...node.secondarySeries.flatMap(finiteValues));
  }
  return vals;
}

export function logBaseOf(node: ChartNode): number | undefined {
  return typeof node.logBase === 'number' && Number.isFinite(node.logBase) && node.logBase >= 2
    ? node.logBase
    : undefined;
}

export function valueFraction(v: number, scale: Scale, node: ChartNode): number {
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

export function logScale(lo: number, hi: number, base: number, axisMin?: number, axisMax?: number): Scale {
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

export function valueScale(node: ChartNode, lo: number, hi: number, dataHi?: number): Scale {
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

export function makeValueToCoord(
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
