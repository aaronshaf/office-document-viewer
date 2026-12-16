import { describe, expect, it } from 'vitest';
import {
  isValidW14ParaId,
  normalizeStoreItemGuid,
  resolveTrackedFormatValue,
  storeItemGuidsMatch,
} from '../src/formats/docx/modern.js';

describe('Modern WordprocessingML helpers (MS-DOCX & ECMA-376)', () => {
  it('validates w14:paraId 8-hex range (0 < id < 0x80000000)', () => {
    expect(isValidW14ParaId('1A2B3C4D')).toBe(true);
    expect(isValidW14ParaId('7fffffff')).toBe(true);
    expect(isValidW14ParaId('00000001')).toBe(true);
    expect(isValidW14ParaId('00000000')).toBe(false);
    expect(isValidW14ParaId('80000000')).toBe(false);
    expect(isValidW14ParaId('FFFFFFFF')).toBe(false);
    expect(isValidW14ParaId('1234')).toBe(false);
  });

  it('matches w:storeItemID GUIDs case-insensitively with or without braces', () => {
    expect(normalizeStoreItemGuid('{ABCDEF01-0000-4000-8000-00000000000A}')).toBe(
      'abcdef01-0000-4000-8000-00000000000a',
    );
    expect(
      storeItemGuidsMatch(
        '{abcdef01-0000-4000-8000-00000000000a}',
        'ABCDEF01-0000-4000-8000-00000000000A',
      ),
    ).toBe(true);
    expect(storeItemGuidsMatch('', '')).toBe(false);
  });

  it('resolves tracked formatting precedence for final vs original views', () => {
    expect(resolveTrackedFormatValue('12pt', '10pt', false)).toBe('12pt');
    expect(resolveTrackedFormatValue('12pt', '10pt', true)).toBe('10pt');
    expect(resolveTrackedFormatValue('12pt', undefined, true)).toBe('12pt');
  });
});
