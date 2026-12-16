import { describe, expect, it } from 'vitest';
import { loadingProgressBarScale, mergeMonotonicProgressFraction } from '../../App';
import { needsEagerWasmMediaWarm, shouldEmitProgress } from '../parseWorker';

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

  it('needsEagerWasmMediaWarm matches PDF magic and skips Office packages', () => {
    expect(needsEagerWasmMediaWarm(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31]))).toBe(true);
    expect(needsEagerWasmMediaWarm(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))).toBe(false);
    expect(needsEagerWasmMediaWarm(new Uint8Array([0x25, 0x50, 0x44]))).toBe(false);
  });

  it('shouldEmitProgress throttles same-phase updates but always passes completion', () => {
    expect(shouldEmitProgress('parse', 0.2, undefined, 0)).toBe(true);
    expect(shouldEmitProgress('parse', 0.3, 'parse', 8)).toBe(false);
    expect(shouldEmitProgress('parse', 0.3, 'parse', 16)).toBe(true);
    expect(shouldEmitProgress('render', 0.5, 'parse', 0)).toBe(true);
    expect(shouldEmitProgress('parse', 1, 'parse', 0)).toBe(true);
  });
});