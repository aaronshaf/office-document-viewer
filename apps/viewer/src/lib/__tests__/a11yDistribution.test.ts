import { describe, expect, it } from 'vitest';
import { computeA11yMetricDistributions } from '../../components/status/A11yDistributionChart';
import type { A11yDoc } from '../../components/status/statusHelpers';

function doc(file: string, partial: Partial<A11yDoc> = {}): A11yDoc {
  return {
    file,
    bodyPreservation: null,
    readingOrderTau: null,
    headingF1: null,
    tableF1: null,
    footnoteF1: null,
    ...partial,
  };
}

describe('computeA11yMetricDistributions', () => {
  it('returns the six metrics in display order, even for an empty corpus', () => {
    const rows = computeA11yMetricDistributions([]);
    expect(rows.map((r) => r.metric)).toEqual([
      'bodyPreservation',
      'readingOrderTau',
      'headingF1',
      'listF1',
      'tableF1',
      'footnoteF1',
    ]);
    for (const r of rows) {
      expect(r.measured).toBe(0);
      expect(r.scores).toEqual([]);
      expect(r.mean).toBe(0);
      expect(r.median).toBe(0);
    }
  });

  it('sorts scores and computes mean, median and IQR with linear interpolation', () => {
    const rows = computeA11yMetricDistributions([
      doc('a.pdf', { bodyPreservation: 1.0 }),
      doc('b.pdf', { bodyPreservation: 0.2 }),
      doc('c.pdf', { bodyPreservation: 0.6 }),
      doc('d.pdf', { bodyPreservation: 0.4 }),
      doc('e.pdf', { bodyPreservation: 0.8 }),
    ]);
    const body = rows[0]!;
    expect(body.scores).toEqual([0.2, 0.4, 0.6, 0.8, 1.0]);
    expect(body.measured).toBe(5);
    expect(body.mean).toBeCloseTo(0.6, 6);
    expect(body.median).toBeCloseTo(0.6, 6);
    expect(body.p25).toBeCloseTo(0.4, 6);
    expect(body.p75).toBeCloseTo(0.8, 6);
    expect(body.min).toBe(0.2);
    expect(body.max).toBe(1.0);
  });

  it('counts only PDFs that contain the structure and ignores null / non-finite scores', () => {
    const rows = computeA11yMetricDistributions([
      doc('a.pdf', { bodyPreservation: 0.99, tableF1: 0.9 }),
      doc('b.pdf', { bodyPreservation: 0.97, tableF1: null }),
      doc('c.pdf', { bodyPreservation: Number.NaN, tableF1: Number.POSITIVE_INFINITY }),
    ]);
    const byMetric = Object.fromEntries(rows.map((r) => [r.metric, r]));
    expect(byMetric.bodyPreservation!.measured).toBe(2);
    expect(byMetric.tableF1!.measured).toBe(1);
    expect(byMetric.tableF1!.mean).toBeCloseTo(0.9, 6);
    expect(byMetric.footnoteF1!.measured).toBe(0);
  });

  it('clamps scores into [0, 1] (e.g. negative Kendall tau)', () => {
    const rows = computeA11yMetricDistributions([
      doc('a.pdf', { readingOrderTau: -0.4 }),
      doc('b.pdf', { readingOrderTau: 1.3 }),
      doc('c.pdf', { readingOrderTau: 0.5 }),
    ]);
    const tau = rows.find((r) => r.metric === 'readingOrderTau')!;
    expect(tau.scores).toEqual([0, 0.5, 1]);
    expect(tau.min).toBe(0);
    expect(tau.max).toBe(1);
  });

  it('sorts measured metrics descending by mean with unmeasured metrics last', () => {
    const rows = computeA11yMetricDistributions([
      doc('a.pdf', {
        bodyPreservation: 0.94,
        readingOrderTau: 0.73,
        headingF1: 0.54,
        tableF1: 0.65,
        footnoteF1: null,
      }),
    ]);
    expect(rows.map((r) => r.metric)).toEqual([
      'bodyPreservation',
      'readingOrderTau',
      'tableF1',
      'headingF1',
      'listF1',
      'footnoteF1',
    ]);
  });
});
