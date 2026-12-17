import { describe, expect, it } from 'vitest';

import {
  f1Delta,
  formatDelta,
  formatHybridSummary,
  formatMacroHeadline,
  hasHybridMetrics,
  historyChartPoints,
  sortPerClassBySupport,
  type LineRoleModelStatus,
} from '../../components/status/lineRoleModelHelpers';
describe('lineRoleModelHelpers', () => {
  it('sorts per-class rows by support descending', () => {
    const sorted = sortPerClassBySupport([
      { label: 'h1', n: 2, f1Model: 0, f1Heuristic: 0, precision: 0, recall: 0 },
      { label: 'body', n: 100, f1Model: 0.9, f1Heuristic: 0.8, precision: 0, recall: 0 },
    ]);
    expect(sorted[0]!.label).toBe('body');
    expect(sorted[1]!.label).toBe('h1');
  });

  it('formats macro headline and signed delta', () => {
    expect(formatMacroHeadline(0.538, 0.46)).toBe('0.538 vs 0.460 heuristic');
    expect(formatDelta(f1Delta(0.55, 0.44))).toBe('+0.110');
    expect(formatDelta(-0.012)).toBe('-0.012');
  });

  it('builds history chart points when at least two runs exist', () => {
    const pts = historyChartPoints([
      {
        modelVersion: 'b',
        trainedAt: '2026-02-01',
        macroF1Model: 0.5,
        macroF1Heuristic: 0.4,
        headingF1Model: 0.3,
        headingF1Heuristic: 0.35,
      },
      {
        modelVersion: 'a',
        trainedAt: '2026-01-01',
        macroF1Model: 0.48,
        macroF1Heuristic: 0.42,
        headingF1Model: 0.28,
        headingF1Heuristic: 0.33,
      },
    ]);
    expect(pts).toHaveLength(2);
    expect(pts[0]!.x).toBe(0);
    expect(pts[1]!.x).toBe(1);
  });

  it('reports hybrid metrics only when the status carries them', () => {
    const base: LineRoleModelStatus = {
      modelVersion: 'v',
      trainedAt: '2026-12-18T00:00:00Z',
      metrics: { macroF1: { model: 0.6, heuristic: 0.46 }, perClass: [] },
      levelAgnosticHeadingF1: { model: 0.5, heuristic: 0.576 },
      export: { bytes: 1, trees: 1, iterations: 1 },
      parity: { passed: true, maxAbsDiff: 0, rows: 1 },
      flags: { runtimeActive: false, usedFor: [] },
    };
    expect(hasHybridMetrics(base)).toBe(false);
    const withHybrid: LineRoleModelStatus = {
      ...base,
      metrics: { ...base.metrics, macroF1: { ...base.metrics.macroF1, hybrid: 0.62 } },
      levelAgnosticHeadingF1: { model: 0.5, heuristic: 0.576, hybrid: 0.6 },
    };
    expect(hasHybridMetrics(withHybrid)).toBe(true);
    expect(formatHybridSummary(withHybrid)).toEqual({ macro: '0.620', heading: '0.600', headingHeuristic: '0.576' });
  });
});
