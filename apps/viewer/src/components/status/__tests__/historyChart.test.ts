import { describe, expect, it } from 'vitest';
import { buildHistoryChart } from '../historyChart';
import type { LineRoleModelHistoryEntry } from '../lineRoleModelHelpers';

const run = (v: string, at: string, model: number, split?: number, docs?: number): LineRoleModelHistoryEntry => ({
  modelVersion: v,
  trainedAt: at,
  ...(split !== undefined ? { splitVersion: split } : {}),
  ...(docs !== undefined ? { testDocs: docs } : {}),
  macroF1Model: model,
  macroF1Heuristic: 0.35,
  headingF1Model: 0.6,
  headingF1Heuristic: 0.6,
});

describe('buildHistoryChart', () => {
  it('needs at least two runs', () => {
    expect(buildHistoryChart([run('a', '2026-12-17T00:00:00Z', 0.5)])).toBeNull();
  });

  it('orders by trainedAt, not by array order', () => {
    const c = buildHistoryChart([
      run('new', '2026-12-18T00:00:00Z', 0.59, 2, 91),
      run('old', '2026-12-17T00:00:00Z', 0.54, 1),
    ]);
    expect(c?.points.map((p) => p.version)).toEqual(['old', 'new']);
    expect((c?.points[0]?.x ?? 0) < (c?.points[1]?.x ?? 0)).toBe(true);
  });

  it('zooms the axis to the data and keeps every point inside the plot', () => {
    const c = buildHistoryChart([run('a', '2026-12-17T00:00:00Z', 0.54), run('b', '2026-12-18T00:00:00Z', 0.59)]);
    expect(c).not.toBeNull();
    const d = c!.domain;
    expect(d.min).toBeGreaterThan(0.2);
    expect(d.max).toBeLessThan(0.8);
    for (const p of c!.points) {
      expect(p.yModel).toBeGreaterThanOrEqual(30);
      expect(p.yModel).toBeLessThanOrEqual(250 - 44);
    }
    // A visible slope: a +0.05 gain moves the line by a meaningful number of pixels.
    expect(Math.abs(c!.points[0]!.yModel - c!.points[1]!.yModel)).toBeGreaterThan(15);
  });

  it('never joins runs measured on different test sets', () => {
    const c = buildHistoryChart([
      run('a', '2026-12-17T00:00:00Z', 0.54, 1),
      run('b', '2026-12-17T06:00:00Z', 0.57, 1),
      run('c', '2026-12-18T00:00:00Z', 0.59, 2, 91),
      run('d', '2026-12-18T06:00:00Z', 0.53, 3, 169),
    ]);
    expect(c?.bands.map((b) => b.splitVersion)).toEqual([1, 2, 3]);
    // Only the v1 band has two points, so only it draws a line segment.
    expect(c?.modelPaths).toHaveLength(1);
    expect(c?.bands[1]?.testDocs).toBe(91);
  });
});
