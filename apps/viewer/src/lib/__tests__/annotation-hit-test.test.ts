import { describe, expect, it } from 'vitest';
import { findAnnotationAtPoint } from '../annotations';

function fakeRange(...rects: Array<[number, number, number, number]>): Range {
  const list = rects.map(([left, top, width, height]) => ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  }));
  return { getClientRects: () => list } as unknown as Range;
}

describe('findAnnotationAtPoint', () => {
  it('returns null when nothing is under the point', () => {
    const ranges = new Map([['a', fakeRange([10, 10, 100, 20])]]);
    expect(findAnnotationAtPoint(500, 500, ranges)).toBeNull();
  });

  it('hits inside a rect and within the padding, but not beyond it', () => {
    const ranges = new Map([['a', fakeRange([10, 10, 100, 20])]]);
    expect(findAnnotationAtPoint(50, 20, ranges)).toBe('a');
    expect(findAnnotationAtPoint(112, 20, ranges)).toBe('a');
    expect(findAnnotationAtPoint(130, 20, ranges)).toBeNull();
  });

  it('matches any line box of a multi-line range and ignores empty rects', () => {
    const ranges = new Map([['a', fakeRange([0, 0, 0, 0], [10, 10, 100, 20], [10, 40, 60, 20])]]);
    expect(findAnnotationAtPoint(30, 50, ranges)).toBe('a');
    expect(findAnnotationAtPoint(0, 0, ranges, 0)).toBeNull();
  });

  it('prefers the innermost of overlapping ranges', () => {
    const ranges = new Map([
      ['outer', fakeRange([0, 0, 400, 20])],
      ['inner', fakeRange([50, 0, 60, 20])],
    ]);
    expect(findAnnotationAtPoint(70, 10, ranges)).toBe('inner');
    expect(findAnnotationAtPoint(300, 10, ranges)).toBe('outer');
  });
});
