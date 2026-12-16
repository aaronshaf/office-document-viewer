import { describe, expect, it } from 'vitest';
import { getBaseStylesheet } from '../src/css.js';

describe('page accessibility & layout CSS', () => {
  it('does not apply content-visibility auto/hidden on .odv-page so off-screen pages stay in the AX tree', () => {
    const css = getBaseStylesheet('light');
    const screenRule = css.match(/\.odv-page\s*\{[^}]+\}/)?.[0] ?? '';
    expect(screenRule).not.toContain('content-visibility: auto');
    expect(screenRule).not.toContain('content-visibility: hidden');
  });
});
