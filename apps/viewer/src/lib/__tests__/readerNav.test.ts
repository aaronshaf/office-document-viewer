// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n, { changeLanguage } from '../../i18n/index';
import {
  READER_NAV_SELECTORS,
  collectStructuralTargets,
  findNextStructuralTarget,
  isReaderNavEditableTarget,
  resolveReaderNavKey,
  type ReaderNavMessages,
} from '../readerNav';

let container: HTMLElement;
let scrollSpy: ReturnType<typeof vi.fn>;

const DOC = `
  <h1 id="h1">Introduction</h1>
  <p>Body with <a class="odv-fnref" role="doc-noteref" href="#odv-fn-1" id="r1">1</a> and
     <a class="odv-fnref" role="doc-noteref" href="#odv-fn-2" id="r2">2</a>.</p>
  <h2 id="h2">Methodology</h2>
  <table id="t1"><caption>Results</caption><tr><td>1</td></tr></table>
  <figure id="f1"><img alt="A red dot" src="x.png"><figcaption>Figure 1: dot</figcaption></figure>
  <p><img id="solo" alt="Standalone chart" src="y.png"></p>
  <p><img id="deco" alt="" src="z.png"></p>
  <span class="odv-math" id="m1" role="math" aria-label="x equals one half"><math><mi>x</mi></math></span>
  <div role="heading" aria-level="3" id="h3">Aria heading</div>
  <table id="t2"><tr><td id="t2c">cell</td></tr></table>
  <span class="odv-math" id="m2" role="math"><math alttext="y"><mi>y</mi></math></span>
  <aside class="odv-footnotes"><ol>
    <li id="odv-fn-1">First note text</li>
    <li id="odv-fn-2">Second note text</li>
  </ol></aside>
  <div hidden><h2 id="hidden-h">Hidden</h2></div>
`;

beforeEach(() => {
  document.body.innerHTML = `<div id="root">${DOC}</div>`;
  container = document.getElementById('root') as HTMLElement;
  scrollSpy = vi.fn();
  for (const el of Array.from(container.querySelectorAll('*'))) {
    (el as HTMLElement).scrollIntoView = scrollSpy as never;
  }
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

const el = (id: string): Element => document.getElementById(id) as Element;

describe('collectStructuralTargets', () => {
  it('collects headings (including role=heading) in document order and skips hidden subtrees', () => {
    expect(collectStructuralTargets(container, 'heading').map((e) => e.id)).toEqual(['h1', 'h2', 'h3']);
  });

  it('collects note references and footnote bodies, tables, figures (no double counting) and equations', () => {
    expect(collectStructuralTargets(container, 'footnote').map((e) => e.id)).toEqual(['r1', 'r2', 'odv-fn-1', 'odv-fn-2']);
    expect(collectStructuralTargets(container, 'table').map((e) => e.id)).toEqual(['t1', 't2']);
    // The <img> inside <figure> is not a separate stop; decorative alt="" images are ignored.
    expect(collectStructuralTargets(container, 'figure').map((e) => e.id)).toEqual(['f1', 'solo']);
    // The <math> inside .odv-math is not a separate stop.
    expect(collectStructuralTargets(container, 'math').map((e) => e.id)).toEqual(['m1', 'm2']);
  });

  it('exposes the documented selectors', () => {
    expect(READER_NAV_SELECTORS.heading).toBe('h1,h2,h3,h4,h5,h6,[role="heading"]');
    expect(READER_NAV_SELECTORS.figure).toBe('figure,img[alt]:not([alt=""])');
    expect(READER_NAV_SELECTORS.math).toBe('math,.odv-math');
  });
});

describe('findNextStructuralTarget', () => {
  it('without an anchor jumps to the first / last target and announces "N of M: text"', () => {
    expect(findNextStructuralTarget(container, 'heading', 1)).toBe('Heading 1 of 3: Introduction');
    expect(document.activeElement).toBe(el('h1'));
    expect(findNextStructuralTarget(container, 'heading', -1)).toBe('Heading 3 of 3: Aria heading');
    expect(document.activeElement).toBe(el('h3'));
  });

  it('moves forward and backward relative to the active element', () => {
    expect(findNextStructuralTarget(container, 'heading', 1, el('h1'))).toBe('Heading 2 of 3: Methodology');
    expect(findNextStructuralTarget(container, 'heading', 1, el('h2'))).toBe('Heading 3 of 3: Aria heading');
    expect(findNextStructuralTarget(container, 'heading', -1, el('h3'))).toBe('Heading 2 of 3: Methodology');
    expect(findNextStructuralTarget(container, 'heading', -1, el('h2'))).toBe('Heading 1 of 3: Introduction');
  });

  it('works from arbitrary anchors (paragraph text) and from inside a table', () => {
    expect(findNextStructuralTarget(container, 'table', 1, el('h2'))).toBe('Table 1 of 2: Results');
    expect(findNextStructuralTarget(container, 'table', 1, el('t1'))).toBe('Table 2 of 2');
    // From inside table 2 the enclosing table counts as "previous".
    expect(findNextStructuralTarget(container, 'table', -1, el('t2c'))).toBe('Table 2 of 2');
    expect(findNextStructuralTarget(container, 'table', -1, el('t2'))).toBe('Table 1 of 2: Results');
  });

  it('stays put and says so at the ends', () => {
    expect(findNextStructuralTarget(container, 'heading', 1, el('h3'))).toBe('No next heading');
    expect(findNextStructuralTarget(container, 'heading', -1, el('h1'))).toBe('No previous heading');
    expect(document.activeElement).not.toBe(el('h1'));
  });

  it('reports an absent structure kind', () => {
    document.getElementById('root')!.querySelectorAll('table').forEach((t) => t.remove());
    expect(findNextStructuralTarget(container, 'table', 1)).toBe('No tables in this document');
  });

  it('labels footnotes with the linked note text, figures with captions and equations with speech text', () => {
    expect(findNextStructuralTarget(container, 'footnote', 1)).toBe('Note 1 of 4: First note text');
    expect(findNextStructuralTarget(container, 'footnote', 1, el('r2'))).toBe('Note 3 of 4: First note text');
    expect(findNextStructuralTarget(container, 'figure', 1)).toBe('Figure 1 of 2: Figure 1: dot');
    expect(findNextStructuralTarget(container, 'figure', 1, el('f1'))).toBe('Figure 2 of 2: Standalone chart');
    expect(findNextStructuralTarget(container, 'math', 1)).toBe('Equation 1 of 2: x equals one half');
    expect(findNextStructuralTarget(container, 'math', 1, el('m1'))).toBe('Equation 2 of 2: y');
  });

  it('makes non-focusable targets focusable (tabindex=-1), focuses them and scrolls smoothly', () => {
    expect(el('h2').getAttribute('tabindex')).toBeNull();
    findNextStructuralTarget(container, 'heading', 1, el('h1'));
    expect(el('h2').getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(el('h2'));
    expect(scrollSpy).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth', block: 'center' }));
  });

  it('does not add tabindex to natively focusable links', () => {
    findNextStructuralTarget(container, 'footnote', 1);
    expect(el('r1').getAttribute('tabindex')).toBeNull();
    expect(document.activeElement).toBe(el('r1'));
  });

  it('uses instant scrolling when the user prefers reduced motion', () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('reduce'), media: q }));
    (window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({ matches: q.includes('reduce'), media: q });
    findNextStructuralTarget(container, 'heading', 1);
    expect(scrollSpy).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'auto' }));
    vi.unstubAllGlobals();
  });

  it('accepts localized message templates', () => {
    const messages = {
      heading: { found: 'T{{index}}/{{total}}', foundText: 'Titre {{index}} sur {{total}} : {{text}}', none: 'Aucun titre', noNext: 'Pas de titre suivant', noPrev: 'Pas de titre précédent' },
    } as unknown as ReaderNavMessages;
    expect(findNextStructuralTarget(container, 'heading', 1, el('h1'), messages)).toBe('Titre 2 sur 3 : Methodology');
    expect(findNextStructuralTarget(container, 'heading', 1, el('h3'), messages)).toBe('Pas de titre suivant');
  });
});

describe('resolveReaderNavKey', () => {
  const ev = (key: string, mods: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> = {}) => ({
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...mods,
  });

  it('maps h/t/f/g/m to forward and Shift+key to backward', () => {
    expect(resolveReaderNavKey(ev('h'))).toEqual({ kind: 'heading', direction: 1 });
    expect(resolveReaderNavKey(ev('H', { shiftKey: true }))).toEqual({ kind: 'heading', direction: -1 });
    expect(resolveReaderNavKey(ev('t'))).toEqual({ kind: 'table', direction: 1 });
    expect(resolveReaderNavKey(ev('T', { shiftKey: true }))).toEqual({ kind: 'table', direction: -1 });
    expect(resolveReaderNavKey(ev('f'))).toEqual({ kind: 'footnote', direction: 1 });
    expect(resolveReaderNavKey(ev('g'))).toEqual({ kind: 'figure', direction: 1 });
    expect(resolveReaderNavKey(ev('M', { shiftKey: true }))).toEqual({ kind: 'math', direction: -1 });
  });

  it('ignores Ctrl/Meta/Alt chords and unrelated keys', () => {
    expect(resolveReaderNavKey(ev('h', { ctrlKey: true }))).toBeNull();
    expect(resolveReaderNavKey(ev('f', { metaKey: true }))).toBeNull();
    expect(resolveReaderNavKey(ev('t', { altKey: true }))).toBeNull();
    expect(resolveReaderNavKey(ev('x'))).toBeNull();
    expect(resolveReaderNavKey(ev('Enter'))).toBeNull();
    expect(resolveReaderNavKey(ev('ArrowDown'))).toBeNull();
  });
});

describe('isReaderNavEditableTarget', () => {
  it('flags text-entry controls but not ordinary elements or buttons', () => {
    expect(isReaderNavEditableTarget(document.createElement('input'))).toBe(true);
    expect(isReaderNavEditableTarget(document.createElement('textarea'))).toBe(true);
    expect(isReaderNavEditableTarget(document.createElement('select'))).toBe(true);
    const ce = document.createElement('div');
    Object.defineProperty(ce, 'isContentEditable', { value: true });
    expect(isReaderNavEditableTarget(ce)).toBe(true);
    const tb = document.createElement('div');
    tb.setAttribute('role', 'textbox');
    expect(isReaderNavEditableTarget(tb)).toBe(true);
    expect(isReaderNavEditableTarget(document.createElement('button'))).toBe(false);
    expect(isReaderNavEditableTarget(document.createElement('div'))).toBe(false);
    expect(isReaderNavEditableTarget(null)).toBe(false);
  });
});

describe('locale-driven announcements', () => {
  const kinds = ['heading', 'table', 'footnote', 'figure', 'math'] as const;
  const fromLocale = (): ReaderNavMessages =>
    Object.fromEntries(
      kinds.map((kind) => [
        kind,
        Object.fromEntries(
          ['found', 'foundText', 'none', 'noNext', 'noPrev'].map((k) => [k, i18n.t(`viewer.readerNav.${kind}.${k}`)]),
        ),
      ]),
    ) as unknown as ReaderNavMessages;

  afterEach(async () => {
    await changeLanguage('en');
  });

  it('keeps {{index}}/{{total}}/{{text}} placeholders intact when keys are resolved without options', async () => {
    await changeLanguage('en');
    expect(findNextStructuralTarget(container, 'heading', 1, el('h1'), fromLocale())).toBe('Heading 2 of 3: Methodology');
  });

  it('announces in the active UI language', async () => {
    await changeLanguage('de');
    expect(findNextStructuralTarget(container, 'heading', 1, el('h1'), fromLocale())).toBe('Überschrift 2 von 3: Methodology');
    await changeLanguage('ja');
    expect(findNextStructuralTarget(container, 'table', 1, null, fromLocale())).toBe('表 1 / 2：Results');
    await changeLanguage('es');
    document.querySelectorAll('table').forEach((t) => t.remove());
    expect(findNextStructuralTarget(container, 'table', 1, null, fromLocale())).toBe('No hay tablas en este documento');
  });
});
