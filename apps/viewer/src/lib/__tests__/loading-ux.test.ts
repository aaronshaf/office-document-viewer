import { describe, expect, it } from 'vitest';
import { loadingProgressBarScale, mergeMonotonicProgressFraction } from '../../App';

describe('loading UX helpers', () => {
  it('mergeMonotonicProgressFraction never decreases during a load', () => {
    expect(mergeMonotonicProgressFraction(0.4, 0.25)).toBe(0.4);
    expect(mergeMonotonicProgressFraction(0.4, 0.55)).toBe(0.55);
    expect(mergeMonotonicProgressFraction(1, 0.9)).toBe(1);
  });

  it('mergeMonotonicProgressFraction clamps incoming values to [0, 1]', () => {
    expect(mergeMonotonicProgressFraction(0.2, -0.5)).toBe(0.2);
    expect(mergeMonotonicProgressFraction(0.2, 1.5)).toBe(1);
  });

  it('loadingProgressBarScale enforces a visible minimum and caps at 1', () => {
    expect(loadingProgressBarScale(0)).toBe(0.08);
    expect(loadingProgressBarScale(0.02)).toBe(0.08);
    expect(loadingProgressBarScale(0.5)).toBe(0.5);
    expect(loadingProgressBarScale(2)).toBe(1);
  });
});