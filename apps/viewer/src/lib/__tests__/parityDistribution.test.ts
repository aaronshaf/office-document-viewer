import { describe, expect, it } from 'vitest';
import {
  computeFormatDistributions,
  percentileSorted,
} from '../../components/status/ParityDistributionChart';
import type { ParityDocument } from '../../components/status/statusHelpers';

function doc(format: string, meanSsim: number | null, pageMatch = true): ParityDocument {
  return {
    file: `/samples/${format}-${meanSsim}.bin`,
    title: `${format} ${meanSsim}`,
    format,
    odvPages: 5,
    refPages: pageMatch ? 5 : 6,
    pageDelta: pageMatch ? 0 : -1,
    pageMatch,
    meanSsim,
  };
}

describe('ParityDistributionChart statistics', () => {
  it('computes exact linear-interpolated percentiles on sorted arrays', () => {
    expect(percentileSorted([], 0.5)).toBe(0);
    expect(percentileSorted([0.75], 0.25)).toBe(0.75);
    expect(percentileSorted([0.2, 0.4, 0.6, 0.8, 1.0], 0.5)).toBeCloseTo(0.6, 6);
    expect(percentileSorted([0.2, 0.4, 0.6, 0.8, 1.0], 0.25)).toBeCloseTo(0.4, 6);
    expect(percentileSorted([0.2, 0.4, 0.6, 0.8, 1.0], 0.75)).toBeCloseTo(0.8, 6);
  });

  it('groups formats, ignores null SSIM in quantiles, and sorts descending by mean SSIM', () => {
    const rows = computeFormatDistributions([
      doc('docx', 0.5, false),
      doc('docx', 0.7, true),
      doc('docx', null, false),
      doc('pdf', 0.9, true),
      doc('pdf', 0.96, true),
      doc('pdf', 0.84, true),
      doc('odt', 0.72, true),
    ]);

    expect(rows.map((r) => r.format)).toEqual(['pdf', 'odt', 'docx']);
    const pdf = rows[0]!;
    expect(pdf.total).toBe(3);
    expect(pdf.measured).toBe(3);
    expect(pdf.pageMatches).toBe(3);
    expect(pdf.mean).toBeCloseTo(0.9, 6);
    expect(pdf.median).toBeCloseTo(0.9, 6);
    expect(pdf.p25).toBeCloseTo(0.87, 6);
    expect(pdf.p75).toBeCloseTo(0.93, 6);

    const docx = rows[2]!;
    expect(docx.total).toBe(3);
    expect(docx.measured).toBe(2);
    expect(docx.pageMatches).toBe(1);
    expect(docx.mean).toBeCloseTo(0.6, 6);
  });

  it('buckets all eight chart formats and folds OXPS into XPS', () => {
    const rows = computeFormatDistributions([
      doc('DOCX', 0.8),
      doc('ODT', 0.75),
      doc('PAGES', 0.7),
      doc('PDF', 0.95),
      doc('XPS', 0.88),
      doc('OXPS', 0.82),
      doc('PPTX', 0.77),
      doc('ODP', 0.76),
      doc('KEY', 0.74),
    ]);

    expect(rows.map((r) => r.format).sort()).toEqual(
      ['docx', 'key', 'odp', 'odt', 'pages', 'pdf', 'pptx', 'xps'].sort(),
    );
    const xps = rows.find((r) => r.format === 'xps')!;
    expect(xps.total).toBe(2);
    expect(xps.measured).toBe(2);
    expect(xps.mean).toBeCloseTo(0.85, 6);
  });
});
