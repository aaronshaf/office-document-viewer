/**
 * Find-in-document helpers. Matches are DOM Ranges over the rendered stage, so
 * highlighting and jump-to-match work on whatever the renderer produced.
 */

const HIGHLIGHT_ALL = 'odv-find';
const HIGHLIGHT_ACTIVE = 'odv-find-active';

interface HighlightRegistry {
  set(name: string, highlight: unknown): void;
  delete(name: string): void;
}

type HighlightConstructor = new (...ranges: Range[]) => unknown;

function registry(): HighlightRegistry | null {
  if (typeof CSS === 'undefined') {
    return null;
  }
  const highlights = (CSS as unknown as { highlights?: HighlightRegistry }).highlights;
  return highlights ?? null;
}

function highlightConstructor(): HighlightConstructor | null {
  return (globalThis as unknown as { Highlight?: HighlightConstructor }).Highlight ?? null;
}

/** Returns every case-insensitive occurrence of `query` inside `root`, in document order. */
export function findMatches(root: HTMLElement, query: string): Range[] {
  const needle = query.trim().toLowerCase();
  if (needle === '') {
    return [];
  }

  const ranges: Range[] = [];
  const document = root.ownerDocument;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);

  let node = walker.nextNode();
  while (node !== null) {
    const text = (node.textContent ?? '').toLowerCase();
    let index = text.indexOf(needle);
    while (index !== -1) {
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + needle.length);
      ranges.push(range);
      index = text.indexOf(needle, index + needle.length);
    }
    node = walker.nextNode();
  }

  return ranges;
}

/** Paints all matches, with the active one emphasised. No-op where the Highlight API is missing. */
export function paintHighlights(ranges: readonly Range[], activeIndex: number): void {
  const highlights = registry();
  const Highlight = highlightConstructor();
  if (!highlights || !Highlight) {
    return;
  }

  const active = ranges[activeIndex];
  highlights.set(HIGHLIGHT_ALL, new Highlight(...ranges));
  if (active) {
    highlights.set(HIGHLIGHT_ACTIVE, new Highlight(active));
  }
}

export function clearHighlights(): void {
  const highlights = registry();
  highlights?.delete(HIGHLIGHT_ALL);
  highlights?.delete(HIGHLIGHT_ACTIVE);
}
