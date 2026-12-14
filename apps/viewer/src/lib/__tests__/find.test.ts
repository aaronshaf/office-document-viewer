import { describe, expect, it } from 'vitest';
import { findTextOffsets } from '../find';

describe('findTextOffsets', () => {
  it('returns empty array for empty or whitespace queries', () => {
    expect(findTextOffsets('Academic thesis', '')).toEqual([]);
    expect(findTextOffsets('Academic thesis', '   ')).toEqual([]);
  });

  it('matches case-insensitively by default', () => {
    const matches = findTextOffsets('Apple apple APPLE pineapple', 'apple');
    expect(matches).toEqual([
      { start: 0, end: 5 },
      { start: 6, end: 11 },
      { start: 12, end: 17 },
      { start: 22, end: 27 },
    ]);
  });

  it('honors matchCase option', () => {
    const matches = findTextOffsets('Apple apple APPLE pineapple', 'Apple', { matchCase: true });
    expect(matches).toEqual([{ start: 0, end: 5 }]);
  });

  it('honors wholeWord option with Unicode word boundaries', () => {
    const text = 'The art of chart, part, art-work, art_1, and Art.';
    const wholeInsensitive = findTextOffsets(text, 'art', { wholeWord: true });
    expect(wholeInsensitive.map(({ start, end }) => text.slice(start, end))).toEqual([
      'art',
      'art',
      'Art',
    ]);

    const wholeCaseSensitive = findTextOffsets(text, 'Art', { matchCase: true, wholeWord: true });
    expect(wholeCaseSensitive.map(({ start, end }) => text.slice(start, end))).toEqual(['Art']);
  });

  it('handles Unicode accented letters cleanly at word boundaries', () => {
    const text = 'café cafés decafé (café) CAFÉ';
    const matches = findTextOffsets(text, 'café', { wholeWord: true });
    expect(matches.map(({ start, end }) => text.slice(start, end))).toEqual([
      'café',
      'café',
      'CAFÉ',
    ]);
  });

  it('escapes regex metacharacters safely', () => {
    const text = 'Formula (a+b)*c = [1.0] and $100?';
    expect(findTextOffsets(text, '(a+b)*c')).toEqual([{ start: 8, end: 15 }]);
    expect(findTextOffsets(text, '[1.0]')).toEqual([{ start: 18, end: 23 }]);
    expect(findTextOffsets(text, '$100?')).toEqual([{ start: 28, end: 33 }]);
  });
});
