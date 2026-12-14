import { describe, expect, it } from 'vitest';
import { getBaseStylesheet } from '../src/css.js';

describe('page virtualization CSS', () => {
  it('applies content-visibility auto on screen and visible when printing', () => {
    const css = getBaseStylesheet('light');
    const screenRule = css.match(/\.odv-page\s*\{[^}]+\}/)?.[0] ?? '';
    expect(screenRule).toContain('content-visibility: auto');
    expect(screenRule).toContain('contain-intrinsic-size: auto 792pt');

    const printBlock = css.slice(css.indexOf('@media print'));
    expect(printBlock).toMatch(/\.odv-page\s*\{[^}]*content-visibility:\s*visible/s);
  });
});