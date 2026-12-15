/**
 * @vitest-environment happy-dom
 */
import { describe, expect, it } from 'vitest';
import { extractCleanDocumentCopy, normalizeCopyPlainText } from '../documentCopy';

function mount(html: string): HTMLElement {
  const stage = document.createElement('div');
  stage.setAttribute('data-testid', 'document-stage');
  stage.innerHTML = html;
  document.body.textContent = '';
  document.body.appendChild(stage);
  return stage;
}

function selectText(
  startNode: Node,
  startOffset: number,
  endNode: Node,
  endOffset: number,
): Selection {
  const selection = window.getSelection();
  if (selection === null) {
    throw new Error('selection missing');
  }
  const range = document.createRange();
  if (startNode === endNode && startOffset === 0 && endOffset === startNode.childNodes.length) {
    range.selectNodeContents(startNode);
  } else {
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
  }
  selection.removeAllRanges();
  selection.addRange(range);
  return selection;
}

describe('extractCleanDocumentCopy', () => {
  it('strips dark-mode theme colors/classes and preserves semantic emphasis', () => {
    const stage = mount(`
      <div class="odv-root">
        <p class="odv-paragraph" style="color: rgb(241, 245, 249); font-family: serif; margin: 1em">
          <span style="font-weight: 700">Bold</span> and <span style="font-style: italic">italic</span> words
        </p>
      </div>
    `);
    const p = stage.querySelector('p')!;
    const selection = selectText(p, 0, p, p.childNodes.length);
    const out = extractCleanDocumentCopy(stage, selection);
    expect(out?.text).toBe('Bold and italic words');
    expect(out?.html).not.toMatch(/class=/);
    expect(out?.html).not.toMatch(/rgb\(241,\s*245,\s*249\)/);
    expect(out?.html).not.toMatch(/font-family/);
    const boldSpan = stage.querySelector('span[style*="font-weight"]')!;
    const boldOnly = selectText(boldSpan, 0, boldSpan, boldSpan.childNodes.length);
    const boldOut = extractCleanDocumentCopy(stage, boldOnly);
    expect(boldOut?.html).toMatch(/<strong>Bold<\/strong>/i);
    const italicSpan = stage.querySelector('span[style*="font-style"]')!;
    const italicOnly = selectText(italicSpan, 0, italicSpan, italicSpan.childNodes.length);
    const italicOut = extractCleanDocumentCopy(stage, italicOnly);
    expect(italicOut?.html).toMatch(/<em>italic<\/em>/i);
  });

  it('excludes page chrome across pages, heals split paragraphs, and keeps footnote-only copies', () => {
    const stage = mount(`
      <div class="odv-root">
        <div class="odv-page">
          <header class="odv-page-header">Running Header</header>
          <div class="odv-page-body">
            <p class="odv-paragraph">Sentence continues with many words until the page breaks with hyphen-</p>
          </div>
          <footer class="odv-page-footer">Page 1</footer>
        </div>
        <div class="odv-page">
          <header class="odv-page-header">Running Header</header>
          <div class="odv-page-body">
            <p class="odv-paragraph" data-continuation="true">ation here.</p>
          </div>
          <div class="odv-page-footnotes"><p>Footnote text only.</p></div>
        </div>
      </div>
    `);
    const firstP = stage.querySelector('.odv-page-body p')!;
    const secondP = stage.querySelector('[data-continuation]')!;
    const cross = selectText(
      firstP.firstChild!,
      0,
      secondP.firstChild!,
      (secondP.textContent ?? '').length,
    );
    const crossOut = extractCleanDocumentCopy(stage, cross);
    expect(crossOut?.text).toContain('hyphenation here');
    expect(crossOut?.text).not.toContain('Running Header');
    expect(crossOut?.text).not.toContain('Footnote text');

    const foot = stage.querySelector('.odv-page-footnotes p')!;
    const footSel = selectText(foot.firstChild!, 0, foot.firstChild!, (foot.textContent ?? '').length);
    const footOut = extractCleanDocumentCopy(stage, footSel);
    expect(footOut?.text).toBe('Footnote text only.');
  });

  it('renders tables as TSV plain text and clean table HTML', () => {
    const stage = mount(`
      <div class="odv-root">
        <table class="odv-table">
          <tr><td class="a">col1</td><td>col2</td></tr>
          <tr><td>row2a</td><td>row2b</td></tr>
        </table>
      </div>
    `);
    const cell = stage.querySelector('td')!;
    const selection = selectText(stage, 0, stage, stage.childNodes.length);
    void cell;
    const out = extractCleanDocumentCopy(stage, selection);
    expect(out?.text).toBe('col1\tcol2\nrow2a\trow2b');
    expect(out?.html).toContain('<table>');
    expect(out?.html).toContain('<td>col1</td>');
    expect(out?.html).not.toContain('class=');
  });

  it('avoids doubling MathML annotation text', () => {
    const stage = mount(`
      <div class="odv-root">
        <span class="odv-math">
          <math>
            <mi>x</mi>
            <annotation encoding="application/x-tex">x</annotation>
          </math>
        </span>
      </div>
    `);
    const mi = stage.querySelector('mi')!;
    const selection = selectText(mi, 0, mi, mi.childNodes.length);
    const out = extractCleanDocumentCopy(stage, selection);
    expect(out?.text).toBe('x');
    expect(out?.text).not.toBe('x x');
  });

  it('preserves bold when the selection clones a bare text node inside a styled span', () => {
    const stage = mount(`
      <div class="odv-root">
        <p>
          <span style="font-family: 'Calibri', sans-serif; font-size: 12pt; font-weight: bold">bold</span>
        </p>
      </div>
    `);
    const span = stage.querySelector('span')!;
    const selection = selectText(span, 0, span, span.childNodes.length);
    const out = extractCleanDocumentCopy(stage, selection);
    expect(out?.text).toBe('bold');
    expect(out?.html).toMatch(/<strong>bold<\/strong>/i);
  });

  it('unwraps find/annotation highlight wrappers from copied HTML', () => {
    const stage = mount(`
      <div class="odv-root">
        <p><mark class="odv-find-mark">found</mark> text</p>
      </div>
    `);
    const p = stage.querySelector('p')!;
    const selection = selectText(p, 0, p, p.childNodes.length);
    const out = extractCleanDocumentCopy(stage, selection);
    expect(out?.html).not.toContain('odv-find-mark');
    expect(out?.text).toBe('found text');
  });
});

describe('normalizeCopyPlainText', () => {
  it('normalizes ligatures and strips soft hyphens', () => {
    expect(normalizeCopyPlainText('ﬁle ﬂow')).toBe('file flow');
    expect(normalizeCopyPlainText(`hy\u00ADphen`)).toBe('hyphen');
    expect(normalizeCopyPlainText(`a\u00A0b`)).toBe('a b');
  });
});