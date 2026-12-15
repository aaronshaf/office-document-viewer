/**
 * Intelligent PDF text selection.
 *
 * A fixed-layout PDF is rendered as absolutely positioned `.odv-pdf-span` runs. Raw DOM selection
 * text therefore loses word spaces between runs, keeps hard line-wrap hyphens and has no notion of
 * paragraphs. This module rebuilds clean prose (and a line-faithful variant, and a citation-ready
 * quote) from the selected runs using their `data-pdf-*` geometry. Every DOM reader falls back to
 * bounding rectangles when the attributes are absent, so older renders still work.
 */

export interface PdfSpanFragment {
  readonly text: string;
  readonly page: number;
  readonly col: number;
  readonly para: number;
  readonly line: number;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly fs: number;
}

export interface IntelligentPdfSelection {
  /** Reflowed prose: wrapped lines joined, hyphenated words repaired, paragraphs separated by a blank line. */
  readonly cleanText: string;
  /** Visual lines preserved (`\n`), wide same-line gaps as tabs, blocks separated by a blank line. */
  readonly rawLinesText: string;
  /** `“clean text” (Title, p. 3)` */
  readonly quotedText: string;
  readonly pageNumbers: readonly number[];
  readonly paragraphCount: number;
  readonly dehyphenatedCount: number;
}

const SPAN_SELECTOR = '.odv-pdf-span';
const LOWER_THEN_HYPHEN_END = /[a-z][-\u00AD\u2010]$/;
const STARTS_LOWER = /^[a-z]/;
const ENDS_PUNCT = /[.,;:!?)\]]$/;
const STARTS_ALNUM = /^[\p{L}\p{N}]/u;
const WORD_END = /[A-Za-z0-9]$/;
const WORD_START = /^[A-Za-z0-9]/;
const COMPOUND_PREFIXES: ReadonlySet<string> = new Set([
  'self',
  'non',
  'well',
  'cross',
  'semi',
  'anti',
  'half',
  'ill',
  'all',
  'ex',
]);

/** Gap-based separator between two runs on the same visual line: `''`, `' '`, or (raw mode) `'\t'`. */
function separatorBetween(prev: PdfSpanFragment, next: PdfSpanFragment, raw: boolean): string {
  if (/\s$/.test(prev.text) || /^\s/.test(next.text)) {
    return '';
  }
  const gap = next.x - (prev.x + prev.w);
  const minFs = Math.min(prev.fs, next.fs);
  const maxFs = Math.max(prev.fs, next.fs);
  if (raw && gap > 2.5 * maxFs) {
    return '\t';
  }
  if (gap > 0.14 * minFs) {
    return ' ';
  }
  if (ENDS_PUNCT.test(prev.text) && STARTS_ALNUM.test(next.text) && gap > 0.08 * minFs) {
    return ' ';
  }
  return '';
}

interface AssembledLine {
  readonly page: number;
  readonly col: number;
  readonly para: number;
  readonly clean: string;
  readonly raw: string;
}

function assembleLines(fragments: readonly PdfSpanFragment[]): AssembledLine[] {
  const lines: AssembledLine[] = [];
  let current: { head: PdfSpanFragment; last: PdfSpanFragment; clean: string; raw: string } | null = null;
  const flush = () => {
    if (current !== null) {
      lines.push({
        page: current.head.page,
        col: current.head.col,
        para: current.head.para,
        clean: current.clean.replace(/[ \t]+/g, ' ').trim(),
        raw: current.raw.replace(/[ ]+$/g, '').replace(/^[ ]+/, ''),
      });
    }
    current = null;
  };
  for (const fragment of fragments) {
    if (fragment.text === '') {
      continue;
    }
    if (
      current !== null &&
      current.last.page === fragment.page &&
      current.last.col === fragment.col &&
      current.last.line === fragment.line
    ) {
      current.clean += separatorBetween(current.last, fragment, false) + fragment.text;
      current.raw += separatorBetween(current.last, fragment, true) + fragment.text;
      current.last = fragment;
    } else {
      flush();
      current = { head: fragment, last: fragment, clean: fragment.text, raw: fragment.text };
    }
  }
  flush();
  return lines.filter((line) => line.clean !== '');
}

function sameParagraph(a: AssembledLine, b: AssembledLine): boolean {
  return a.page === b.page && a.col === b.col && a.para === b.para;
}

/** Whether a trailing hyphen is a compound-word hyphen (`self-`) rather than a wrap artefact. */
function endsWithCompoundPrefix(text: string): boolean {
  const match = /([A-Za-z]+)-$/.exec(text);
  return match !== null && COMPOUND_PREFIXES.has((match[1] ?? '').toLowerCase());
}

/** `3` -> `p. 3`, `[2,3]` -> `pp. 2–3`, `[3,5]` -> `pp. 3, 5`. Empty when there are no pages. */
export function formatPdfPageRef(pages: readonly number[]): string {
  const sorted = [...new Set(pages)].sort((a, b) => a - b);
  if (sorted.length === 0) {
    return '';
  }
  if (sorted.length === 1) {
    return `p. ${sorted[0]}`;
  }
  const parts: string[] = [];
  let runStart = sorted[0] as number;
  let previous = runStart;
  const close = () => {
    parts.push(runStart === previous ? `${runStart}` : `${runStart}–${previous}`);
  };
  for (let index = 1; index < sorted.length; index += 1) {
    const value = sorted[index] as number;
    if (value === previous + 1) {
      previous = value;
    } else {
      close();
      runStart = value;
      previous = value;
    }
  }
  close();
  return `pp. ${parts.join(', ')}`;
}

export function assembleIntelligentPdfText(
  fragments: readonly PdfSpanFragment[],
  docTitle?: string,
): IntelligentPdfSelection {
  const lines = assembleLines(fragments);
  let clean = '';
  let raw = '';
  let dehyphenated = 0;
  let paragraphs = 0;
  let previous: AssembledLine | null = null;
  for (const line of lines) {
    if (previous === null) {
      clean = line.clean;
      raw = line.raw;
      paragraphs = 1;
    } else if (!sameParagraph(previous, line)) {
      clean += `\n\n${line.clean}`;
      raw += `\n\n${line.raw}`;
      paragraphs += 1;
    } else {
      raw += `\n${line.raw}`;
      const tail = clean;
      if (LOWER_THEN_HYPHEN_END.test(tail) && STARTS_LOWER.test(line.clean) && !endsWithCompoundPrefix(tail)) {
        // Wrap artefact (`in-` + `structions`): drop the hyphen and rejoin the word.
        clean = tail.slice(0, -1) + line.clean;
        dehyphenated += 1;
      } else if (tail.endsWith('\u00AD')) {
        // A discretionary hyphen never belongs in the text.
        clean = `${tail.slice(0, -1)}${STARTS_LOWER.test(line.clean) ? '' : ' '}${line.clean}`;
      } else if (/[A-Za-z0-9]-$/.test(tail) && /^[A-Za-z0-9]/.test(line.clean)) {
        // Intentional compound (`UTF-` + `8`, `TCP-` + `IP`, `self-` + `contained`): keep the hyphen.
        clean = tail + line.clean;
      } else {
        clean = `${tail} ${line.clean}`;
      }
    }
    previous = line;
  }
  const pageNumbers = [...new Set(lines.map((line) => line.page))].sort((a, b) => a - b);
  const title = (docTitle ?? '').replace(/\.pdf$/i, '').trim();
  const pageRef = formatPdfPageRef(pageNumbers);
  const attribution = [title, pageRef].filter((part) => part !== '').join(', ');
  const quotedText = `“${clean}”${attribution === '' ? '' : ` (${attribution})`}`;
  return {
    cleanText: clean,
    rawLinesText: raw,
    quotedText,
    pageNumbers,
    paragraphCount: paragraphs,
    dehyphenatedCount: dehyphenated,
  };
}

// ---------------------------------------------------------------------------
// DOM readers
// ---------------------------------------------------------------------------

function numberAttr(el: Element, name: string): number | null {
  const raw = el.getAttribute(name);
  if (raw === null || raw.trim() === '') {
    return null;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function pageOf(span: Element): number {
  const own = numberAttr(span, 'data-pdf-page');
  if (own !== null) {
    return own;
  }
  const pageEl = span.closest('[data-page-number]');
  const fromPage = pageEl === null ? null : numberAttr(pageEl, 'data-page-number');
  return fromPage ?? 1;
}

/** Geometry fallback state for spans lacking `data-pdf-*`: derives lines and paragraphs from rects. */
interface FallbackState {
  line: number;
  para: number;
  lastPage: number;
  lastY: number;
  lastFs: number;
}

function readFragment(span: Element, text: string, fallback: FallbackState): PdfSpanFragment {
  const page = pageOf(span);
  const col = numberAttr(span, 'data-pdf-col');
  const para = numberAttr(span, 'data-pdf-para');
  const line = numberAttr(span, 'data-pdf-line');
  const x = numberAttr(span, 'data-pdf-x');
  const y = numberAttr(span, 'data-pdf-y');
  const w = numberAttr(span, 'data-pdf-w');
  const fs = numberAttr(span, 'data-pdf-fs');
  if (col !== null && para !== null && line !== null && x !== null && y !== null && w !== null && fs !== null) {
    return { text, page, col, para, line, x, y, w, fs };
  }
  const rect = span.getBoundingClientRect();
  const rx = x ?? rect.left;
  const ry = y ?? rect.top;
  const rw = w ?? rect.width;
  const rfs = fs ?? (rect.height > 0 ? rect.height : 12);
  let resolvedLine = line;
  let resolvedPara = para;
  if (resolvedLine === null || resolvedPara === null) {
    const newPage = page !== fallback.lastPage;
    const dy = Math.abs(ry - fallback.lastY);
    if (newPage) {
      fallback.line += 1;
      fallback.para += 1;
    } else if (dy > 0.5 * Math.max(fallback.lastFs, rfs)) {
      fallback.line += 1;
      if (dy > 1.8 * Math.max(fallback.lastFs, rfs)) {
        fallback.para += 1;
      }
    }
    fallback.lastPage = page;
    fallback.lastY = ry;
    fallback.lastFs = rfs;
    resolvedLine = line ?? fallback.line;
    resolvedPara = para ?? fallback.para;
  }
  return { text, page, col: col ?? 0, para: resolvedPara, line: resolvedLine, x: rx, y: ry, w: rw, fs: rfs };
}

function newFallbackState(): FallbackState {
  return { line: 0, para: 0, lastPage: -1, lastY: Number.NEGATIVE_INFINITY, lastFs: 12 };
}

/** The part of a span's text covered by `range`, using text-node offsets at the range ends. */
function sliceSpanText(span: Element, range: Range): string {
  const full = span.textContent ?? '';
  const len = full.length;
  let start = 0;
  let end = len;
  if (span.contains(range.startContainer)) {
    start = range.startContainer === span ? (range.startOffset > 0 ? len : 0) : range.startOffset;
  }
  if (span.contains(range.endContainer)) {
    end = range.endContainer === span ? (range.endOffset > 0 ? len : 0) : range.endOffset;
  }
  return full.slice(Math.max(0, Math.min(start, len)), Math.max(0, Math.min(end, len)));
}

export function extractIntelligentPdfSelection(
  stage: HTMLElement,
  selection: Selection | null,
  docTitle?: string,
): IntelligentPdfSelection | null {
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
    return null;
  }
  if (!stage.contains(selection.anchorNode) || !stage.contains(selection.focusNode)) {
    return null;
  }
  const range = selection.getRangeAt(0);
  const fallback = newFallbackState();
  const fragments: PdfSpanFragment[] = [];
  for (const span of Array.from(stage.querySelectorAll(SPAN_SELECTOR))) {
    if (!range.intersectsNode(span)) {
      continue;
    }
    const text = sliceSpanText(span, range);
    if (text === '') {
      continue;
    }
    fragments.push(readFragment(span, text, fallback));
  }
  if (fragments.every((fragment) => fragment.text.trim() === '')) {
    return null;
  }
  return assembleIntelligentPdfText(fragments, docTitle);
}

function setSelectionAcross(selection: Selection, first: Element, last: Element): boolean {
  const firstText = first.firstChild;
  const lastText = last.lastChild;
  if (firstText === null || lastText === null) {
    return false;
  }
  const doc = first.ownerDocument;
  const range = doc.createRange();
  range.setStart(firstText, 0);
  range.setEnd(lastText, lastText.textContent?.length ?? 0);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}

/** Triple-click: select every run of the visual paragraph the target belongs to. */
export function expandPdfSelectionToParagraph(
  stage: HTMLElement,
  target: Element,
  selection: Selection,
): boolean {
  const span = target.closest(SPAN_SELECTOR);
  if (span === null || !stage.contains(span)) {
    return false;
  }
  const para = span.getAttribute('data-pdf-para');
  if (para === null) {
    return false;
  }
  const page = String(pageOf(span));
  const members = Array.from(stage.querySelectorAll(SPAN_SELECTOR)).filter(
    (candidate) => candidate.getAttribute('data-pdf-para') === para && String(pageOf(candidate)) === page,
  );
  const first = members[0];
  const last = members[members.length - 1];
  if (first === undefined || last === undefined) {
    return false;
  }
  return setSelectionAcross(selection, first, last);
}

function touching(prev: Element, next: Element): boolean {
  if (!WORD_END.test(prev.textContent ?? '') || !WORD_START.test(next.textContent ?? '')) {
    return false;
  }
  const fallback = newFallbackState();
  const a = readFragment(prev, '', fallback);
  const b = readFragment(next, '', fallback);
  if (a.page !== b.page || a.col !== b.col) {
    return false;
  }
  if (numberAttr(prev, 'data-pdf-line') !== null && numberAttr(next, 'data-pdf-line') !== null) {
    if (a.line !== b.line) {
      return false;
    }
  } else if (Math.abs(a.y - b.y) > 0.5 * Math.max(a.fs, b.fs)) {
    return false;
  }
  return b.x - (a.x + a.w) < 0.12 * Math.min(a.fs, b.fs);
}

/** Double-click: grow the browser's word selection across kerning-split runs that form one word. */
export function expandPdfSelectionToWord(stage: HTMLElement, target: Element, selection: Selection): boolean {
  const span = target.closest(SPAN_SELECTOR);
  if (span === null || !stage.contains(span) || selection.rangeCount === 0) {
    return false;
  }
  const range = selection.getRangeAt(0);
  const spans = Array.from(stage.querySelectorAll(SPAN_SELECTOR));
  const index = spans.indexOf(span);
  if (index < 0) {
    return false;
  }
  const spanLen = (span.textContent ?? '').length;
  const startsAtEdge = span.contains(range.startContainer) && range.startOffset === 0;
  const endsAtEdge = span.contains(range.endContainer) && range.endOffset >= spanLen;
  let firstIdx = index;
  let lastIdx = index;
  if (startsAtEdge) {
    while (firstIdx > 0 && touching(spans[firstIdx - 1] as Element, spans[firstIdx] as Element)) {
      firstIdx -= 1;
    }
  }
  if (endsAtEdge) {
    while (lastIdx < spans.length - 1 && touching(spans[lastIdx] as Element, spans[lastIdx + 1] as Element)) {
      lastIdx += 1;
    }
  }
  if (firstIdx === index && lastIdx === index) {
    return false;
  }
  return setSelectionAcross(selection, spans[firstIdx] as Element, spans[lastIdx] as Element);
}
