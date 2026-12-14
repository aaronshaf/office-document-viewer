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

export interface FindOptions {
  readonly matchCase?: boolean;
  readonly wholeWord?: boolean;
}

export interface TextMatchOffset {
  readonly start: number;
  readonly end: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSearchPattern(query: string, options: FindOptions = {}): RegExp | null {
  const needle = query.trim();
  if (needle === '') {
    return null;
  }
  const escaped = escapeRegExp(needle);
  const source = options.wholeWord
    ? `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`
    : escaped;
  const flags = options.matchCase ? 'gu' : 'giu';
  return new RegExp(source, flags);
}

/** Pure helper returning UTF-16 [start, end) match spans in `text` for `query`. */
export function findTextOffsets(
  text: string,
  query: string,
  options: FindOptions = {},
): TextMatchOffset[] {
  const pattern = buildSearchPattern(query, options);
  if (pattern === null) {
    return [];
  }
  const offsets: TextMatchOffset[] = [];
  let match = pattern.exec(text);
  while (match !== null) {
    const length = match[0].length;
    if (length > 0) {
      offsets.push({ start: match.index, end: match.index + length });
    } else {
      pattern.lastIndex += 1;
    }
    match = pattern.exec(text);
  }
  return offsets;
}

/** Returns every occurrence of `query` inside `root`, in document order. */
export function findMatches(
  root: HTMLElement,
  query: string,
  options: FindOptions = {},
): Range[] {
  const pattern = buildSearchPattern(query, options);
  if (pattern === null) {
    return [];
  }

  const ranges: Range[] = [];
  const document = root.ownerDocument;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);

  let node = walker.nextNode();
  while (node !== null) {
    const text = node.textContent ?? '';
    pattern.lastIndex = 0;
    let match = pattern.exec(text);
    while (match !== null) {
      const length = match[0].length;
      if (length > 0) {
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + length);
        ranges.push(range);
      } else {
        pattern.lastIndex += 1;
      }
      match = pattern.exec(text);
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
