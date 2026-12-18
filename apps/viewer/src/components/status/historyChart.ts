import type { LineRoleModelHistoryEntry } from './lineRoleModelHelpers';

export interface HistoryChartDims {
  readonly width: number;
  readonly height: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface HistoryChartPoint {
  readonly index: number;
  readonly x: number;
  readonly yModel: number;
  readonly yHeuristic: number | null;
  readonly model: number;
  readonly heuristic: number | null;
  readonly heading: number | null;
  readonly version: string;
  readonly trainedAt: string;
  readonly splitVersion: number;
  readonly testDocs: number | null;
}

export interface HistoryChartBand {
  readonly splitVersion: number;
  readonly testDocs: number | null;
  readonly x0: number;
  readonly x1: number;
  readonly first: number;
  readonly last: number;
}

export interface HistoryChartTick {
  readonly value: number;
  readonly y: number;
}

export interface HistoryChartModel {
  readonly points: readonly HistoryChartPoint[];
  readonly bands: readonly HistoryChartBand[];
  readonly ticks: readonly HistoryChartTick[];
  /** One path per band: runs measured on different test sets are never joined by a line. */
  readonly modelPaths: readonly string[];
  readonly heuristicPaths: readonly string[];
  readonly domain: { readonly min: number; readonly max: number };
}

export const DEFAULT_HISTORY_DIMS: HistoryChartDims = {
  width: 640,
  height: 250,
  left: 44,
  right: 92,
  top: 30,
  bottom: 44,
};

/** Round outward to a multiple of `step` so the axis starts and ends on a labelled tick. */
function niceDomain(lo: number, hi: number): { min: number; max: number; step: number } {
  const span = Math.max(hi - lo, 0.02);
  const step = span <= 0.12 ? 0.02 : span <= 0.3 ? 0.05 : 0.1;
  const pad = step / 2;
  const min = Math.max(0, Math.floor((lo - pad) / step) * step);
  const max = Math.min(1, Math.ceil((hi + pad) / step) * step);
  return { min: round(min), max: round(max), step };
}

function round(v: number): number {
  return Math.round(v * 1000) / 1000;
}

/**
 * Lay out the model history: oldest run on the left, a zoomed y-axis (a 0–1 axis flattens a 0.5–0.6 line),
 * and one band per test-set version, because scores are only comparable within a version.
 */
export function buildHistoryChart(
  history: readonly LineRoleModelHistoryEntry[],
  dims: HistoryChartDims = DEFAULT_HISTORY_DIMS,
): HistoryChartModel | null {
  const runs = history
    .filter((h) => typeof h.macroF1Model === 'number' && Number.isFinite(h.macroF1Model))
    .sort((a, b) => Date.parse(a.trainedAt) - Date.parse(b.trainedAt));
  if (runs.length < 2) return null;

  const values: number[] = [];
  for (const r of runs) {
    values.push(r.macroF1Model as number);
    if (typeof r.macroF1Heuristic === 'number') values.push(r.macroF1Heuristic);
  }
  const { min, max, step } = niceDomain(Math.min(...values), Math.max(...values));
  const innerW = dims.width - dims.left - dims.right;
  // Keep markers and their value labels off the axis and the right-hand series labels.
  const inset = 30;
  const innerH = dims.height - dims.top - dims.bottom;
  const yOf = (v: number): number => dims.top + (1 - (v - min) / (max - min)) * innerH;

  const n = runs.length;
  const points: HistoryChartPoint[] = runs.map((r, index) => ({
    index,
    x: dims.left + inset + (n === 1 ? 0.5 : index / (n - 1)) * (innerW - inset * 2),
    yModel: yOf(r.macroF1Model as number),
    yHeuristic: typeof r.macroF1Heuristic === 'number' ? yOf(r.macroF1Heuristic) : null,
    model: r.macroF1Model as number,
    heuristic: typeof r.macroF1Heuristic === 'number' ? r.macroF1Heuristic : null,
    heading: typeof r.headingF1Model === 'number' ? r.headingF1Model : null,
    version: r.modelVersion,
    trainedAt: r.trainedAt,
    splitVersion: r.splitVersion ?? 1,
    testDocs: r.testDocs ?? null,
  }));

  const bands: HistoryChartBand[] = [];
  for (const p of points) {
    const last = bands[bands.length - 1];
    if (last && last.splitVersion === p.splitVersion) {
      bands[bands.length - 1] = { ...last, last: p.index, x1: p.x, testDocs: last.testDocs ?? p.testDocs };
    } else {
      bands.push({ splitVersion: p.splitVersion, testDocs: p.testDocs, x0: p.x, x1: p.x, first: p.index, last: p.index });
    }
  }
  // Stretch each band to the midpoint between neighbouring bands so the shading tiles the plot area.
  const stretched = bands.map((b, i) => {
    const prev = bands[i - 1];
    const next = bands[i + 1];
    return {
      ...b,
      x0: prev ? (prev.x1 + b.x0) / 2 : dims.left,
      x1: next ? (b.x1 + next.x0) / 2 : dims.width - dims.right,
    };
  });

  const ticks: HistoryChartTick[] = [];
  for (let v = min; v <= max + 1e-9; v += step) ticks.push({ value: round(v), y: yOf(v) });

  const pathFor = (pick: (p: HistoryChartPoint) => number | null): string[] =>
    stretched
      .map((b) =>
        points
          .slice(b.first, b.last + 1)
          .map((p, i) => {
            const y = pick(p);
            return y === null ? null : `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${y.toFixed(1)}`;
          })
          .filter((s): s is string => s !== null)
          .join(' '),
      )
      .filter((d) => d.includes('L'));

  return {
    points,
    bands: stretched,
    ticks,
    modelPaths: pathFor((p) => p.yModel),
    heuristicPaths: pathFor((p) => p.yHeuristic),
    domain: { min, max },
  };
}
