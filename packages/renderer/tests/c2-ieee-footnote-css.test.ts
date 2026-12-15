import { describe, expect, it } from 'vitest';
import { getBaseStylesheet } from '../src/css.js';

describe('Campaign 2 IEEE column-1 footnote CSS', () => {
  it('does not stack extra line-height/padding on page footnotes beyond paragraph styles', () => {
    const css = getBaseStylesheet('light');
    const pageFnBlock = css.slice(
      css.indexOf('.odv-page-footnotes {'),
      css.indexOf('.odv-page-footnotes::before'),
    );
    expect(pageFnBlock).toContain('padding-top: 0');
    expect(pageFnBlock).toContain('line-height: inherit');
    expect(pageFnBlock).not.toContain('line-height: 1.35');
    expect(pageFnBlock).not.toContain('padding-top: 6pt');
  });

  it('keeps a modest separator gap and column-1 footnote column padding', () => {
    const css = getBaseStylesheet('light');
    expect(css).toContain('.odv-page-footnotes::before');
    expect(css).toMatch(/\.odv-page-footnotes::before \{[^}]*margin-bottom: 3pt/);
    expect(css).toContain('.odv-multicol-fn-col1 > .odv-footnotes-col');
    expect(css).toMatch(/\.odv-multicol-fn-col1 > \.odv-footnotes-col \{[^}]*padding-top: 2pt/);
  });

  it('leaves reflow/endnote footnote overrides below primary .odv-paragraph rules', () => {
    const css = getBaseStylesheet('light');
    const paraIdx = css.indexOf('.odv-paragraph {');
    const bookmarkIdx = css.indexOf('.odv-bookmark {');
    const pageFnIdx = css.indexOf('.odv-page-footnotes {');
    const multicolIdx = css.indexOf('.odv-multicol-fn-grid {');
    expect(paraIdx).toBeGreaterThan(-1);
    expect(bookmarkIdx).toBeGreaterThan(paraIdx);
    expect(pageFnIdx).toBeGreaterThan(-1);
    expect(pageFnIdx).toBeLessThan(bookmarkIdx);
    expect(multicolIdx).toBeGreaterThan(pageFnIdx);
    expect(multicolIdx).toBeLessThan(bookmarkIdx);
  });
});