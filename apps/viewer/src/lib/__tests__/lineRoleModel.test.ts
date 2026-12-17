import { describe, expect, it } from 'vitest';

import {
  f1Delta,
  formatDelta,
  formatMacroHeadline,
  historyChartPoints,
  sortPerClassBySupport,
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
});