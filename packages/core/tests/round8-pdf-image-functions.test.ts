import { describe, expect, it } from 'vitest';
import {
  effectiveOcgVisible,
  isColorKeyMasked,
  isValidBitsPerSample,
  jpxSmaskMode,
  selectStitchingSubfunction,
  shadingUsesBackground,
  unmatteChannelMilli,
} from '../src/index.js';

describe('ISO 32000-1 §8.9.6.4 colour-key mask', () => {
  it('masks samples inside the inclusive range only', () => {
    expect(isColorKeyMasked(250, 245, 255)).toBe(true);
    expect(isColorKeyMasked(245, 245, 255)).toBe(true);
    expect(isColorKeyMasked(255, 245, 255)).toBe(true);
    expect(isColorKeyMasked(240, 245, 255)).toBe(false);
    expect(isColorKeyMasked(256, 245, 255)).toBe(false);
  });
});

describe('ISO 32000-1 §11.6.5.3 /Matte un-preblending', () => {
  it('un-preblends at half alpha', () => {
    expect(unmatteChannelMilli(500, 1000, 500)).toBe(0);
  });
  it('is identity at full alpha', () => {
    expect(unmatteChannelMilli(300, 700, 1000)).toBe(300);
  });
  it('returns the matte colour when alpha is zero', () => {
    expect(unmatteChannelMilli(123, 700, 0)).toBe(700);
  });
  it('floors toward negative infinity like the Lean Int model', () => {
    expect(unmatteChannelMilli(0, 1, 3)).toBe(1 + Math.floor(-1000 / 3));
  });
});

describe('ISO 32000-1 §7.10.4 stitching sub-function selection', () => {
  it('selects by sorted bounds', () => {
    expect(selectStitchingSubfunction(0, [250, 750])).toBe(0);
    expect(selectStitchingSubfunction(500, [250, 750])).toBe(1);
    expect(selectStitchingSubfunction(250, [250, 750])).toBe(1);
    expect(selectStitchingSubfunction(1000, [250, 750])).toBe(2);
    expect(selectStitchingSubfunction(5, [])).toBe(0);
  });
});

describe('ISO 32000-1 §7.10.2 Type 0 /BitsPerSample', () => {
  it('accepts only the spec values', () => {
    for (const v of [1, 2, 4, 8, 12, 16, 24, 32]) expect(isValidBitsPerSample(v)).toBe(true);
    for (const v of [0, 3, 5, 10, 64]) expect(isValidBitsPerSample(v)).toBe(false);
  });
});

describe('ISO 32000-1 §8.7.4.3 shading /Background', () => {
  it('applies only to pattern paints, not the sh operator', () => {
    expect(shadingUsesBackground(true)).toBe(true);
    expect(shadingUsesBackground(false)).toBe(false);
  });
});

describe('ISO 32000-1 §8.11.4.4 OCG visibility', () => {
  it('hides when print usage is off while printing', () => {
    expect(effectiveOcgVisible(false, true, true, false, true)).toBe(false);
  });
  it('uses view usage while displaying', () => {
    expect(effectiveOcgVisible(false, true, false, false, true)).toBe(true);
    expect(effectiveOcgVisible(false, true, false, true, false)).toBe(false);
  });
  it('defaults to visible without usage and hides when base is off', () => {
    expect(effectiveOcgVisible(false, true, true, undefined, undefined)).toBe(true);
    expect(effectiveOcgVisible(false, false, true, true, true)).toBe(false);
  });
  it('user override wins over usage', () => {
    expect(effectiveOcgVisible(true, true, true, false, false)).toBe(true);
    expect(effectiveOcgVisible(true, false, false, true, true)).toBe(false);
  });
});

describe('ISO 32000-1 §8.9.5 /SMaskInData', () => {
  it('maps modes', () => {
    expect(jpxSmaskMode(0)).toBe('ignore');
    expect(jpxSmaskMode(1)).toBe('unpremultiplied');
    expect(jpxSmaskMode(2)).toBe('premultiplied');
    expect(jpxSmaskMode(7)).toBe('ignore');
  });
});
