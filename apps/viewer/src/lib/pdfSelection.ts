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
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly superscript?: boolean;
  readonly pageH?: number;
  readonly artifact?: boolean;
}

export interface IntelligentPdfSelection {
  /** Reflowed prose: wrapped lines joined, hyphenated words repaired, paragraphs separated by a blank line. */
  readonly cleanText: string;
  /** Theme-neutral semantic HTML (`<p>`, `<em>`, `<strong>`) for clipboard HTML. */
  readonly cleanHtml: string;
  /** Visual lines preserved (`\n`), wide same-line gaps as tabs, blocks separated by a blank line. */
  readonly rawLinesText: string;
  /** `“clean text” (Title, p. 3)` */
  readonly quotedText: string;
  readonly pageNumbers: readonly number[];
  readonly paragraphCount: number;
  readonly dehyphenatedCount: number;
}

const SPAN_SELECTOR = '.odv-pdf-span';
const LOWER_THEN_HYPHEN_END = /[a-z][-\u00AD\u2010]$/i;
const STARTS_LOWER = /^\p{Ll}/u;
const ENDS_PUNCT = /[.,;:!?)\]]$/;
const ENDS_SENTENCE = /[.!?:"""')\]]\s*$/u;
const ENDS_CJK =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]\s*$/u;
const STARTS_CJK = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LONE_PAGE_NUM = /^\d{1,4}$/;
const LONE_ROMAN_PAGE = /^[ivxlcdm]{1,6}$/i;

const LIGATURE_MAP: Readonly<Record<string, string>> = {
  ﬁ: 'fi',
  ﬂ: 'fl',
  ﬀ: 'ff',
  ﬃ: 'ffi',
  ﬄ: 'ffl',
};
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

interface PdfTextRun {
  readonly text: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
}

interface AssembledLine {
  readonly page: number;
  readonly col: number;
  readonly para: number;
  readonly clean: string;
  readonly raw: string;
  readonly runs: readonly PdfTextRun[];
  readonly x: number;
  readonly y: number;
  readonly fs: number;
  readonly allBold: boolean;
  readonly pageH: number;
  readonly artifact: boolean;
}

function normalizePdfPlainText(text: string): string {
  let out = text;
  for (const [lig, repl] of Object.entries(LIGATURE_MAP)) {
    out = out.split(lig).join(repl);
  }
  return out.replace(/\u00AD/g, '').replace(/\u200B/g, '').replace(/\uFEFF/g, '').replace(/\u00A0/g, ' ');
}

function escapePdfHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderPdfRun(run: PdfTextRun): string {
  let html = escapePdfHtml(run.text);
  if (run.italic === true) {
    html = `<em>${html}</em>`;
  }
  if (run.bold === true) {
    html = `<strong>${html}</strong>`;
  }
  return html;
}

function isMarginalLine(line: AssembledLine, multiPage: boolean): boolean {
  if (!multiPage) {
    return false;
  }
  if (line.artifact) {
    return true;
  }
  const trimmed = line.clean.trim();
  if (LONE_PAGE_NUM.test(trimmed) || LONE_ROMAN_PAGE.test(trimmed)) {
    return true;
  }
  if (line.pageH > 0 && (line.y < 0.09 * line.pageH || line.y > 0.91 * line.pageH)) {
    return true;
  }
  return false;
}

function runFromFragment(fragment: PdfSpanFragment, text: string): PdfTextRun {
  return {
    text,
    ...(fragment.bold === true ? { bold: true as const } : {}),
    ...(fragment.italic === true ? { italic: true as const } : {}),
  };
}

function mergeRuns(runs: PdfTextRun[], fragment: PdfSpanFragment, gap: string): PdfTextRun[] {
  const next = runFromFragment(fragment, fragment.text);
  if (runs.length === 0) {
    return [{ ...next, text: gap + next.text }];
  }
  const last = runs[runs.length - 1];
  if (last !== undefined && last.bold === next.bold && last.italic === next.italic) {
    return [...runs.slice(0, -1), { ...last, text: last.text + gap + next.text }];
  }
  if (gap !== '' && (next.bold === true || next.italic === true)) {
    if (last !== undefined && last.bold !== true && last.italic !== true) {
      return [...runs.slice(0, -1), { ...last, text: last.text + gap }, next];
    }
    return [...runs, { text: gap }, next];
  }
  return [...runs, { ...next, text: gap + next.text }];
}

function lineRunsMostlyBold(runs: readonly PdfTextRun[]): boolean {
  const substantive = runs.filter((run) => /[\p{L}\p{N}]/u.test(run.text));
  if (substantive.length === 0) {
    return false;
  }
  return substantive.every((run) => run.bold === true);
}

function assembleLines(fragments: readonly PdfSpanFragment[]): AssembledLine[] {
  const lines: AssembledLine[] = [];
  let current: {
    head: PdfSpanFragment;
    last: PdfSpanFragment;
    clean: string;
    raw: string;
    runs: PdfTextRun[];
    minX: number;
    fsSum: number;
    fsWeight: number;
  } | null = null;
  const flush = () => {
    if (current !== null) {
      const normalizedRuns = current.runs.map((run) => ({
        ...run,
        text: normalizePdfPlainText(run.text),
      }));
      lines.push({
        page: current.head.page,
        col: current.head.col,
        para: current.head.para,
        clean: normalizePdfPlainText(current.clean.replace(/[ \t]+/g, ' ').trim()),
        raw: current.raw.replace(/[ ]+$/g, '').replace(/^[ ]+/, ''),
        runs: normalizedRuns,
        x: current.minX,
        y: current.head.y,
        fs: current.fsWeight > 0 ? current.fsSum / current.fsWeight : current.head.fs,
        allBold: lineRunsMostlyBold(normalizedRuns),
        pageH: current.head.pageH ?? 0,
        artifact: current.head.artifact === true,
      });
    }
    current = null;
  };
  for (const fragment of fragments) {
    if (fragment.text === '') {
      continue;
    }
    const minFs = current !== null ? Math.min(current.head.fs, fragment.fs) : fragment.fs;
    const sameVisualBaseline =
      current !== null &&
      current.last.page === fragment.page &&
      current.last.col === fragment.col &&
      current.head.para === fragment.para &&
      fragment.y > 0 &&
      Math.abs(fragment.y - current.head.y) <= Math.max(2, 0.35 * minFs) &&
      fragment.x >= current.last.x + Math.max(0, current.last.w - 2);
    if (
      current !== null &&
      current.last.page === fragment.page &&
      current.last.col === fragment.col &&
      (current.last.line === fragment.line || sameVisualBaseline)
    ) {
      const gapClean = separatorBetween(current.last, fragment, false);
      const gapRaw = separatorBetween(current.last, fragment, true);
      current.clean += gapClean + fragment.text;
      current.raw += gapRaw + fragment.text;
      current.runs = mergeRuns(current.runs, fragment, gapClean);
      current.minX = Math.min(current.minX, fragment.x);
      const weight = Math.max(1, fragment.text.trim().length);
      current.fsSum += fragment.fs * weight;
      current.fsWeight += weight;
      current.last = fragment;
    } else {
      flush();
      const weight = Math.max(1, fragment.text.trim().length);
      current = {
        head: fragment,
        last: fragment,
        clean: fragment.text,
        raw: fragment.text,
        runs: [runFromFragment(fragment, fragment.text)],
        minX: fragment.x,
        fsSum: fragment.fs * weight,
        fsWeight: weight,
      };
    }
  }
  flush();
  return lines.filter((line) => line.clean !== '');
}

const LIST_ITEM_START = /^(?:[•●▪▸◦‣]\s+|\(\d+\)\s+|\d+[.)]\s+)/;

function computeTypicalLineStep(lines: readonly AssembledLine[]): number {
  const gaps: number[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const a = lines[i - 1]!;
    const b = lines[i]!;
    if (a.page !== b.page || a.col !== b.col) {
      continue;
    }
    const maxFs = Math.max(a.fs, b.fs);
    if (Math.abs(b.fs - a.fs) > 1.2) {
      continue;
    }
    const dy = b.y - a.y;
    if (dy >= 0.85 * maxFs && dy <= 2.3 * maxFs) {
      gaps.push(dy);
    }
  }
  if (gaps.length === 0) {
    return 0;
  }
  gaps.sort((x, y) => x - y);
  const mid = Math.floor(gaps.length / 2);
  return gaps.length % 2 === 1 ? gaps[mid]! : (gaps[mid - 1]! + gaps[mid]!) / 2;
}

function sameParagraph(a: AssembledLine, b: AssembledLine, typicalLineStep: number): boolean {
  if (a.page !== b.page || a.col !== b.col || a.para !== b.para) {
    return false;
  }
  // When geometry is populated (distinct baselines), detect headings, vertical paragraph gaps,
  // first-line indents and list items even when upstream flattened `data-pdf-para`.
  if (a.y !== b.y) {
    const minFs = Math.min(a.fs, b.fs);
    const maxFs = Math.max(a.fs, b.fs);
    const dy = b.y - a.y;
    if (dy < -0.5 * minFs) {
      return false;
    }
    const gapLimit = Math.max(
      1.75 * maxFs,
      typicalLineStep > 0 ? typicalLineStep * 1.32 : 0,
    );
    if (dy > gapLimit) {
      return false;
    }
    if (Math.abs(b.fs - a.fs) >= Math.max(1.2, 0.14 * minFs)) {
      return false;
    }
    if (a.allBold !== b.allBold) {
      if (a.allBold && a.clean.length <= 80 && !/[,;:\-–—]$/.test(a.clean)) {
        return false;
      }
      if (b.allBold && b.clean.length <= 80 && (ENDS_SENTENCE.test(a.clean) || dy > 1.35 * maxFs)) {
        return false;
      }
    }
    if (b.x - a.x > 0.85 * b.fs && ENDS_SENTENCE.test(a.clean)) {
      return false;
    }
    if (LIST_ITEM_START.test(b.clean)) {
      return false;
    }
  }
  return true;
}

function crossPageContinuation(previous: AssembledLine, line: AssembledLine): boolean {
  return (
    previous.page + 1 === line.page &&
    !ENDS_SENTENCE.test(previous.clean) &&
    (STARTS_LOWER.test(line.clean) || STARTS_CJK.test(line.clean))
  );
}

function joinCleanLines(tail: string, head: string): { readonly text: string; readonly dehyphenated: boolean } {
  if (LOWER_THEN_HYPHEN_END.test(tail) && STARTS_LOWER.test(head) && !endsWithCompoundPrefix(tail)) {
    return { text: tail.slice(0, -1) + head, dehyphenated: true };
  }
  if (tail.endsWith('\u00AD')) {
    return {
      text: `${tail.slice(0, -1)}${STARTS_LOWER.test(head) ? '' : ' '}${head}`,
      dehyphenated: false,
    };
  }
  if (/[A-Za-z0-9]-$/.test(tail) && /^[A-Za-z0-9]/.test(head)) {
    return { text: tail + head, dehyphenated: false };
  }
  if (ENDS_CJK.test(tail) && STARTS_CJK.test(head)) {
    return { text: tail + head, dehyphenated: false };
  }
  return { text: `${tail} ${head}`, dehyphenated: false };
}

function joinLineRuns(
  prevRuns: readonly PdfTextRun[],
  nextRuns: readonly PdfTextRun[],
  joinText: { readonly text: string; readonly dehyphenated: boolean },
  tail: string,
  head: string,
): PdfTextRun[] {
  if (joinText.dehyphenated && prevRuns.length > 0 && nextRuns.length > 0) {
    const pr = [...prevRuns];
    const last = pr[pr.length - 1];
    const nr = [...nextRuns];
    const first = nr[0];
    if (last !== undefined && first !== undefined) {
      pr[pr.length - 1] = { ...last, text: last.text.replace(/[-\u00AD\u2010]$/u, '') + first.text };
      nr.shift();
      return [...pr, ...nr];
    }
  }
  const spacer =
    joinText.text.length === tail.length + head.length && joinText.text.startsWith(tail)
      ? joinText.text.slice(tail.length, joinText.text.length - head.length)
      : ' ';
  if (spacer === '' && prevRuns.length > 0 && nextRuns.length > 0) {
    const pr = [...prevRuns];
    const last = pr[pr.length - 1];
    const nr = [...nextRuns];
    const first = nr[0];
    if (
      last !== undefined &&
      first !== undefined &&
      last.bold === first.bold &&
      last.italic === first.italic
    ) {
      pr[pr.length - 1] = { ...last, text: last.text + first.text };
      nr.shift();
      return [...pr, ...nr];
    }
  }
  return [...prevRuns, { text: spacer }, ...nextRuns];
}

function runsToHtml(runs: readonly PdfTextRun[]): string {
  return runs.map(renderPdfRun).join('');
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
  let lines = assembleLines(fragments);
  const pageNumbers = [...new Set(lines.map((line) => line.page))].sort((a, b) => a - b);
  const multiPage = pageNumbers.length >= 2;
  lines = lines.filter((line) => !isMarginalLine(line, multiPage));
  const typicalLineStep = computeTypicalLineStep(lines);

  let clean = '';
  let raw = '';
  let dehyphenated = 0;
  let paragraphs = 0;
  let previous: AssembledLine | null = null;
  let paragraphRuns: PdfTextRun[] = [];
  const htmlParagraphs: string[] = [];

  const flushHtmlParagraph = () => {
    if (paragraphRuns.length > 0) {
      htmlParagraphs.push(`<p>${runsToHtml(paragraphRuns)}</p>`);
      paragraphRuns = [];
    }
  };

  for (const line of lines) {
    if (previous === null) {
      clean = line.clean;
      raw = line.raw;
      paragraphRuns = [...line.runs];
      paragraphs = 1;
    } else if (sameParagraph(previous, line, typicalLineStep)) {
      raw += `\n${line.raw}`;
      const tail = clean;
      const joined = joinCleanLines(tail, line.clean);
      if (joined.dehyphenated) {
        dehyphenated += 1;
      }
      clean = joined.text;
      paragraphRuns = joinLineRuns(paragraphRuns, line.runs, joined, tail, line.clean);
    } else if (crossPageContinuation(previous, line)) {
      raw += `\n${line.raw}`;
      const tail = clean;
      const joined = joinCleanLines(tail, line.clean);
      if (joined.dehyphenated) {
        dehyphenated += 1;
      }
      clean = joined.text;
      paragraphRuns = joinLineRuns(paragraphRuns, line.runs, joined, tail, line.clean);
    } else {
      flushHtmlParagraph();
      clean += `\n\n${line.clean}`;
      raw += `\n\n${line.raw}`;
      paragraphRuns = [...line.runs];
      paragraphs += 1;
    }
    previous = line;
  }
  flushHtmlParagraph();

  const title = (docTitle ?? '').replace(/\.pdf$/i, '').trim();
  const pageRef = formatPdfPageRef(pageNumbers);
  const attribution = [title, pageRef].filter((part) => part !== '').join(', ');
  const quotedText = `“${clean}”${attribution === '' ? '' : ` (${attribution})`}`;
  const cleanHtml = htmlParagraphs.join('\n');
  return {
    cleanText: clean,
    cleanHtml,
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

function pageHeightOf(span: Element): number {
  const pageEl = span.closest('[data-page-number], .odv-pdf-page, .odv-page');
  if (pageEl === null) {
    return 0;
  }
  const dataH = numberAttr(pageEl, 'data-page-height');
  if (dataH !== null) {
    return dataH;
  }
  const style = pageEl.getAttribute('style') ?? '';
  const match = /height:\s*([\d.]+)pt/i.exec(style);
  if (match !== null) {
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : 0;
  }
  return 0;
}

function readStyleFlags(span: Element): Pick<PdfSpanFragment, 'bold' | 'italic' | 'superscript'> {
  const styleAttr = span.getAttribute('style') ?? '';
  const decls = new Map<string, string>();
  for (const part of styleAttr.split(';')) {
    const idx = part.indexOf(':');
    if (idx < 0) {
      continue;
    }
    decls.set(part.slice(0, idx).trim().toLowerCase(), part.slice(idx + 1).trim().toLowerCase());
  }
  let bold = false;
  let italic = false;
  let superscript = false;
  const weight = decls.get('font-weight');
  if (weight !== undefined) {
    bold = weight === 'bold' || weight === 'bolder' || (Number(weight) >= 600 && Number.isFinite(Number(weight)));
  }
  const fstyle = decls.get('font-style');
  if (fstyle === 'italic' || fstyle === 'oblique') {
    italic = true;
  }
  const valign = decls.get('vertical-align');
  if (valign === 'super') {
    superscript = true;
  }
  if (typeof window !== 'undefined' && span instanceof HTMLElement) {
    try {
      const computed = window.getComputedStyle(span);
      if (!bold) {
        const w = computed.fontWeight;
        bold = w === 'bold' || (Number(w) >= 600 && Number.isFinite(Number(w)));
      }
      if (!italic) {
        italic = computed.fontStyle === 'italic' || computed.fontStyle === 'oblique';
      }
      if (!superscript) {
        superscript = computed.verticalAlign === 'super';
      }
    } catch {
      // Non-DOM test environments ignore computed styles.
    }
  }
  return {
    ...(bold ? { bold: true as const } : {}),
    ...(italic ? { italic: true as const } : {}),
    ...(superscript ? { superscript: true as const } : {}),
  };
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
  const styleFlags = readStyleFlags(span);
  const pageH = pageHeightOf(span);
  const artifact = span.getAttribute('data-pdf-artifact') === 'true';
  if (col !== null && para !== null && line !== null && x !== null && y !== null && w !== null && fs !== null) {
    return { text, page, col, para, line, x, y, w, fs, pageH, artifact, ...styleFlags };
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
  return {
    text,
    page,
    col: col ?? 0,
    para: resolvedPara,
    line: resolvedLine,
    x: rx,
    y: ry,
    w: rw,
    fs: rfs,
    pageH,
    artifact,
    ...styleFlags,
  };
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
