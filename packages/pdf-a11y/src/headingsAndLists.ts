/**
 * Document-wide semantic block construction from reading-order lines:
 * headings (font-tier clustering across the WHOLE document), lists, code
 * blocks and paragraphs.
 *
 * - Author `/StructTreeRoot` heading roles always win; PDF `/Outlines` bookmarks come next (text + level).
 * - Heading size is clustered relative to the dominant body size; numbering depth spreads levels inside a tier.
 * - Page numbers, running headers/footers, contents rows and captions are never headings.
 * - Heading levels are clamped monotonically (`level <= previous + 1`).
 * - Every bullet/ordered marker line starts a NEW list item; the literal marker
 *   is stripped from the item body and stored in `markerText`.
 * - Code blocks keep newlines + relative indentation and are NEVER dehyphenated.
 */

import {
  isBoldSpan,
  isLineAllBold,
  lineBBox,
  roundSize,
  spanDisplayText,
  unionBBox,
  type VisualLine,
} from './layout.js';
import type { NoteRefInfo } from './footnotesAndArtifacts.js';
import { matchOutlineToLines } from './outline.js';
import { appendScriptProjection, dehyphenateProseJoin, isCjkChar, joinWrappedLines, sanitizeA11yText } from './scripts.js';
import type {
  PdfA11yInlineNode,
  PdfA11yLinkInput,
  PdfA11yListItem,
  PdfA11yBlockNode,
  PdfA11yOutlineEntry,
  PdfA11yPageInput,
  PdfA11yProvenance,
} from './types.js';

export interface SemanticBlockOptions {
  /** Per-page `span.id` → footnote link maps (from `partitionArtifactsAndFootnotes`). */
  readonly noteRefs?: readonly (ReadonlyMap<string, NoteRefInfo> | undefined)[];
  /** Flattened `/Outlines` bookmarks: matching lines are headings at the bookmark's depth. */
  readonly outline?: readonly PdfA11yOutlineEntry[];
}

export interface DocumentSemanticBlocks {
  /** `blocksByPage[i]` belongs to `pages[i]`: headings, paragraphs, lists, code blocks in reading order. */
  readonly blocksByPage: readonly (readonly PdfA11yBlockNode[])[];
  readonly headingsInferred: number;
  readonly listsInferred: number;
  readonly codeBlocksInferred: number;
  /** Heading tiers discovered document-wide, largest first. */
  readonly headingTiers: readonly { readonly size: number; readonly bold: boolean; readonly level: number }[];
}

type Inline = PdfA11yInlineNode;
type TextInline = Extract<PdfA11yInlineNode, { readonly kind: 'text' }>;

// ---------------------------------------------------------------------------
// List markers
// ---------------------------------------------------------------------------

const BULLET_RE = /^(?:[•●▪◦‣▸►○■□–—\-*+]\s+|[・①-⑳]\s*)/;
const ORDERED_RE =
  /^(?:(?:\d{1,3}[.)]|\([a-z0-9]{1,4}\)|[a-z][.)]|[ivxlcdm]{2,}[.)]|[ivxlcdm][.)]\s+|\([ivxlcdm]{1,6}\))\s+|（[一二三四五六七八九十\d]+）\s*)/;
const LIST_ROLES: ReadonlySet<string> = new Set(['LI', 'Lbl', 'LBody']);

interface ListMarker {
  readonly ordered: boolean;
  /** Characters of `line.text` consumed by the marker (marker + trailing whitespace). */
  readonly prefixLen: number;
  readonly markerText: string;
  readonly number?: number;
  readonly author: boolean;
}

const CJK_LETTER_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** Characters that only occur in source code / markup, never in natural-language CJK text. */
const CODE_SYNTAX_RE = /[{}();=<>[\]_\\|`$#@*+/]|\b(?:function|return|import|const|var|def|class|int|void)\b/;

/**
 * CJK natural-language prose set in an embedded font that happens to be fixed-pitch
 * (every full-width CJK face is, in effect). Mono is a font property here, not a code signal.
 */
function isCjkProseLine(line: VisualLine): boolean {
  const compact = line.text.replace(/\s+/g, '');
  if (compact === '') return false;
  let cjk = 0;
  let letters = 0;
  for (const ch of compact) {
    if (CJK_LETTER_RE.test(ch)) {
      cjk++;
      letters++;
    } else if (/\p{L}/u.test(ch)) {
      letters++;
    }
  }
  // Natural-language CJK: mostly CJK letters, or several of them mixed with quoted Latin terms
  // (`2．節のタイトル「Section」`). Code syntax (braces, `=`, `;`, `//`) keeps a line code.
  if (cjk < 2 || cjk / Math.max(1, letters) < 0.3) return false;
  return !CODE_SYNTAX_RE.test(compact);
}

/** Fixed-pitch / `Code` line that really is code (not CJK prose in a fixed-pitch CJK face). */
function isCodeLikeLine(line: VisualLine): boolean {
  if (line.rotated) return false;
  if (line.role === 'Code') return true;
  return line.isMono && !isCjkProseLine(line);
}

function detectListMarker(line: VisualLine, bodySize: number): ListMarker | undefined {
  if (line.rotated || line.role === 'Code' || (line.isMono && !isCjkProseLine(line))) return undefined;
  // Large numbered lines ("1. Introduction" at heading size) are headings, not list items. A modest size
  // step counts too when the whole line is bold and title-shaped ("2. Abstract" in 12 pt bold over 11 pt body).
  if (/^\d{1,3}[.)]\s/.test(line.text)) {
    if (line.size >= bodySize * 1.12) return undefined;
    const t = line.text.trim();
    if (
      line.size >= bodySize * MID_STEP_RATIO &&
      line.size >= bodySize + MID_STEP_PT &&
      isLineAllBold(line) &&
      t.length <= 100 &&
      !/[.,;:!?]$/.test(t)
    ) {
      return undefined;
    }
  }
  const text = sanitizeA11yText(line.text);
  const author = line.role !== undefined && LIST_ROLES.has(line.role);
  const b = BULLET_RE.exec(text);
  if (b && text.length > b[0].length) {
    return { ordered: false, prefixLen: b[0].length, markerText: b[0].trim(), author };
  }
  const o = ORDERED_RE.exec(text);
  if (o && text.length > o[0].length) {
    const marker = o[0].trim();
    const digits = /^\(?(\d{1,3})/.exec(marker);
    const base = { ordered: true, prefixLen: o[0].length, markerText: marker, author };
    return digits?.[1] !== undefined ? { ...base, number: Number(digits[1]) } : base;
  }
  if (author) return { ordered: false, prefixLen: 0, markerText: '', author: true };
  return undefined;
}

// ---------------------------------------------------------------------------
// Inline construction
// ---------------------------------------------------------------------------

interface Para {
  text: string;
  nodes: Inline[];
}

function styleKey(n: TextInline): string {
  return `${n.bold === true ? 'b' : ''}${n.italic === true ? 'i' : ''}${n.mono === true ? 'm' : ''}`;
}

function pushText(nodes: Inline[], text: string, style: Omit<TextInline, 'kind' | 'text'>): void {
  if (text === '') return;
  const node: TextInline = { kind: 'text', text, ...style };
  const last = nodes[nodes.length - 1];
  if (last !== undefined && last.kind === 'text' && styleKey(last) === styleKey(node)) {
    nodes[nodes.length - 1] = { ...last, text: last.text + text };
  } else {
    nodes.push(node);
  }
}

function styleOf(span: { readonly bold?: boolean; readonly italic?: boolean; readonly isMono?: boolean; readonly fontFamily?: string }, fallbackMono: boolean) {
  const style: { bold?: true; italic?: true; mono?: true } = {};
  if (isBoldSpan(span as Parameters<typeof isBoldSpan>[0])) style.bold = true;
  if (span.italic === true) style.italic = true;
  if (span.isMono === true || fallbackMono) style.mono = true;
  return style;
}

function appendToLast(nodes: Inline[], text: string, line: VisualLine): void {
  if (text === '') return;
  const last = nodes[nodes.length - 1];
  if (last !== undefined && last.kind === 'text') nodes[nodes.length - 1] = { ...last, text: last.text + text };
  else pushText(nodes, text, line.isMono ? { mono: true } : {});
}

/** True when two inline link nodes point at the same destination. */
function sameLinkTarget(a: { href?: string; targetPage?: number }, b: PdfA11yLinkInput): boolean {
  return a.href === b.href && a.targetPage === b.targetPage;
}

/**
 * The /Link annotation covering a text span, if any. A span belongs to a link when most of its width
 * (>= 60 %) lies inside the annotation rectangle and its x-height centre is within the rectangle's
 * vertical extent. Spans only partly covered stay plain text (we never split a span).
 */
function linkForSpan(
  span: { readonly xPt: number; readonly yPt: number; readonly fontSizePt: number; readonly widthPt?: number; readonly text: string },
  links: readonly PdfA11yLinkInput[],
): PdfA11yLinkInput | undefined {
  const width = span.widthPt !== undefined && span.widthPt > 0 ? span.widthPt : [...span.text].length * span.fontSizePt * 0.5;
  if (!(width > 0)) return undefined;
  const cy = span.yPt - 0.3 * span.fontSizePt;
  let best: PdfA11yLinkInput | undefined;
  let bestOverlap = 0;
  for (const l of links) {
    if (l.href === undefined && l.targetPage === undefined) continue;
    if (cy < l.rect.y0 || cy > l.rect.y1) continue;
    const overlap = Math.min(span.xPt + width, l.rect.x1) - Math.max(span.xPt, l.rect.x0);
    if (overlap >= 0.6 * width && overlap > bestOverlap) {
      best = l;
      bestOverlap = overlap;
    }
  }
  return best;
}

/** Inline nodes for `line.text.slice(from)`, aligned back onto the line's spans (styles + footnote refs). */
function lineInlines(
  line: VisualLine,
  from: number,
  noteRefs: ReadonlyMap<string, NoteRefInfo> | undefined,
  links?: readonly PdfA11yLinkInput[],
): Inline[] {
  const text = line.text;
  const nodes: Inline[] = [];
  const segs: Array<{ start: number; end: number; span: VisualLine['spans'][number] }> = [];
  const seenActual = new Set<string>();
  let cursor = 0;
  let aligned = true;
  for (const s of line.spans) {
    if (s.actualText !== undefined && s.mcid !== undefined) {
      const key = `${s.mcid}\u0000${s.actualText}`;
      if (seenActual.has(key)) continue;
      seenActual.add(key);
    }
    let t = spanDisplayText(s);
    t = line.isMono ? t.trim() : t.replace(/\s+/g, ' ').trim();
    if (t === '') continue;
    const idx = text.indexOf(t, cursor);
    if (idx < 0) {
      aligned = false;
      break;
    }
    segs.push({ start: idx, end: idx + t.length, span: s });
    cursor = idx + t.length;
  }
  const fallback = (): Inline[] => {
    const out: Inline[] = [];
    pushText(out, text.slice(from), isLineAllBold(line) ? { bold: true } : line.isMono ? { mono: true } : {});
    return out;
  };
  if (!aligned || segs.length === 0) return fallback();

  let prevEnd = from;
  for (const seg of segs) {
    if (seg.end <= from) {
      prevEnd = Math.max(prevEnd, seg.end);
      continue;
    }
    const start = Math.max(seg.start, from);
    const gap = text.slice(Math.max(prevEnd, from), start);
    const ref = noteRefs?.get(seg.span.id);
    if (ref !== undefined) {
      appendToLast(nodes, gap, line);
      nodes.push({ kind: 'note-ref', marker: ref.marker, targetFootnoteId: ref.targetFootnoteId });
    } else {
      const link = links !== undefined && links.length > 0 ? linkForSpan(seg.span, links) : undefined;
      if (link !== undefined) {
        const label = text.slice(start, seg.end);
        const prev = nodes[nodes.length - 1];
        if (prev !== undefined && prev.kind === 'link' && sameLinkTarget(prev, link) && (gap === '' || gap === ' ')) {
          // One /Link annotation spanning several words ("Section" + "10.2.3") stays one anchor.
          nodes[nodes.length - 1] = { ...prev, text: prev.text + gap + label };
        } else {
          pushText(nodes, gap, styleOf(seg.span, line.isMono));
          nodes.push({
            kind: 'link',
            text: label,
            ...(link.href !== undefined ? { href: link.href } : {}),
            ...(link.targetPage !== undefined ? { targetPage: link.targetPage } : {}),
          });
        }
      } else {
        pushText(nodes, gap + text.slice(start, seg.end), styleOf(seg.span, line.isMono));
      }
    }
    prevEnd = seg.end;
  }
  appendToLast(nodes, text.slice(prevEnd), line);
  // Trim outer whitespace.
  const first = nodes[0];
  if (first !== undefined && first.kind === 'text') nodes[0] = { ...first, text: first.text.replace(/^\s+/, '') };
  const lastIdx = nodes.length - 1;
  const last = nodes[lastIdx];
  if (last !== undefined && last.kind === 'text') nodes[lastIdx] = { ...last, text: last.text.replace(/\s+$/, '') };
  return nodes.filter((n) => n.kind !== 'text' || n.text !== '');
}

/** Appends a PROSE line to a paragraph, dehyphenating wrapped words and CJK-joining without spaces. */
function appendProseLine(para: Para, lineText: string, lineNodes: Inline[], line: VisualLine): void {
  if (para.nodes.length === 0 && para.text === '') {
    para.text = lineText;
    para.nodes = [...lineNodes];
    return;
  }
  const prevTrim = para.text.replace(/\s+$/, '');
  const nextTrim = lineText.replace(/^\s+/, '');
  const d = dehyphenateProseJoin(para.text, lineText);
  // Only the line's FIRST node loses its leading whitespace (the join separator is added above).
  // Stripping every node ate the space before a bold/italic/mono run ("and" + "SHOULD" -> "andSHOULD").
  const nodes = lineNodes.map((n, i) =>
    i === 0 && n.kind === 'text' ? ({ ...n, text: n.text.replace(/^\s+/, '') } as Inline) : n,
  );
  if (d !== undefined) {
    const removedHyphen = d.length === prevTrim.length - 1 + nextTrim.length;
    if (removedHyphen) {
      const lastIdx = para.nodes.length - 1;
      const last = para.nodes[lastIdx];
      if (last !== undefined && (last.kind === 'text' || last.kind === 'link')) {
        para.nodes[lastIdx] = { ...last, text: last.text.replace(/\s+$/, '').slice(0, -1) };
      }
    }
    para.text = d;
  } else {
    const joined = joinWrappedLines(para.text, lineText);
    const sep = joined.slice(prevTrim.length, joined.length - nextTrim.length);
    para.text = joined;
    const lastIdx = para.nodes.length - 1;
    const last = para.nodes[lastIdx];
    if (last !== undefined && last.kind === 'text') {
      para.nodes[lastIdx] = { ...last, text: last.text.replace(/\s+$/, '') + sep };
    } else if (sep !== '') {
      pushText(para.nodes, sep, line.isMono ? { mono: true } : {});
    }
  }
  for (const n of nodes) {
    if (n.kind === 'text') pushText(para.nodes, n.text, n);
    else para.nodes.push(n);
  }
}

function proseOf(
  lines: readonly VisualLine[],
  from: number,
  noteRefs: ReadonlyMap<string, NoteRefInfo> | undefined,
  links?: readonly PdfA11yLinkInput[],
): Para {
  const para: Para = { text: '', nodes: [] };
  lines.forEach((l, idx) => {
    const start = idx === 0 ? from : 0;
    appendProseLine(para, l.text.slice(start).replace(/^\s+/, idx === 0 ? '' : ''), lineInlines(l, start, noteRefs, links), l);
  });
  para.text = appendScriptProjection(para.text.replace(/\s+/g, ' ').trim());
  return para;
}

// ---------------------------------------------------------------------------
// Provenance helpers
// ---------------------------------------------------------------------------

function provenance(
  lines: readonly VisualLine[],
  pageNumber: number,
  source: PdfA11yProvenance['source'],
  confidence: number,
  rule: string,
): PdfA11yProvenance {
  return {
    source,
    confidence,
    rule,
    pageNumber,
    bbox: unionBBox(lines.map(lineBBox)),
    spanIds: lines.flatMap((l) => l.spans.map((s) => s.id)),
  };
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

interface LineInfo {
  codeGroup?: number;
  list?: ListMarker;
  authorLevel?: number;
  tierKey?: string;
  boldBodyTier?: boolean;
  /** Bookmark depth when the line spells an `/Outlines` entry. */
  outlineLevel?: number;
  /** Flattened bookmark index (lines of one wrapped bookmark title share it). */
  outlineEntry?: number;
}

function authorHeadingLevel(role: string | undefined): number | undefined {
  if (role === undefined) return undefined;
  if (role === 'Title') return 1;
  const m = /^H([1-6])$/.exec(role);
  return m?.[1] !== undefined ? Number(m[1]) : undefined;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? (s[m] ?? 0) : ((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2;
}

interface CodeGroup {
  readonly start: number;
  readonly end: number; // inclusive
}

function findCodeGroups(lines: readonly VisualLine[]): CodeGroup[] {
  const groups: CodeGroup[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i] as VisualLine;
    const isCode = isCodeLikeLine;
    if (!isCode(l)) {
      i++;
      continue;
    }
    let j = i;
    const dys: number[] = [];
    while (j + 1 < lines.length) {
      const a = lines[j] as VisualLine;
      const b = lines[j + 1] as VisualLine;
      if (!isCode(b)) break;
      const dy = b.y - a.y;
      if (dy <= 0.2 * a.size) break; // same row / new column
      const lead = dys.length > 0 ? median(dys) : 1.25 * a.size;
      if (dy > 6 * Math.max(lead, a.size)) break;
      if (dy < 2.2 * Math.max(lead, a.size)) dys.push(dy);
      j++;
    }
    const count = j - i + 1;
    const authorCode = l.role === 'Code';
    if (count >= 2 || authorCode) groups.push({ start: i, end: j });
    i = j + 1;
  }
  return groups;
}

function monoCharWidth(lines: readonly VisualLine[]): number {
  const widths: number[] = [];
  for (const l of lines) {
    let w = 0;
    let n = 0;
    let all = true;
    for (const s of l.spans) {
      const len = [...s.text].length;
      if (s.widthPt === undefined || len === 0) {
        all = false;
        break;
      }
      w += s.widthPt;
      n += len;
    }
    widths.push(all && n > 0 && w > 0 ? w / n : l.size * 0.6);
  }
  const m = median(widths);
  return m > 0 ? m : 6;
}

function buildCodeBlock(
  lines: readonly VisualLine[],
  pageNumber: number,
): Extract<PdfA11yBlockNode, { readonly kind: 'code-block' }> {
  const cw = monoCharWidth(lines);
  const glyphX = (l: VisualLine): number => {
    const lead = /^ */.exec(l.text)?.[0].length ?? 0;
    return l.x0 + lead * cw;
  };
  const minX = Math.min(...lines.map(glyphX));
  const dys: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const dy = (lines[i] as VisualLine).y - (lines[i - 1] as VisualLine).y;
    if (dy > 0 && dy < 2.2 * (lines[i - 1] as VisualLine).size) dys.push(dy);
  }
  const leading = median(dys) || 1.25 * (lines[0] as VisualLine).size;
  const out: string[] = [];
  lines.forEach((l, idx) => {
    if (idx > 0) {
      const dy = l.y - (lines[idx - 1] as VisualLine).y;
      const blanks = Math.min(5, Math.max(0, Math.round(dy / leading) - 1));
      for (let b = 0; b < blanks; b++) out.push('');
    }
    const indent = Math.max(0, Math.round((glyphX(l) - minX) / cw));
    // Newlines and trailing "-" are preserved verbatim: code is never dehyphenated.
    out.push(' '.repeat(indent) + l.text.trimStart());
  });
  const author = lines.every((l) => l.role === 'Code');
  return {
    kind: 'code-block',
    lines: out,
    text: out.join('\n'),
    provenance: provenance(
      lines,
      pageNumber,
      author ? 'author' : 'inferred',
      author ? 1 : lines.length >= 3 ? 0.9 : 0.8,
      author ? 'struct-tree:Code' : 'monospace-run',
    ),
  };
}

// ---------------------------------------------------------------------------
// Public builder
// ---------------------------------------------------------------------------

const ACAD_ROMAN_KEY = 'academic-roman';
const ACAD_LETTER_KEY = 'academic-letter';
const NUMBERED_KEY = 'word-section';

const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec';
const COVER_META_LABEL_RE =
  /^(?:Matriculation|Student\s+ID|Date|E-?mail|Tel|Phone|Fax|Supervisor|(?:1st|2nd|3rd|First|Second)\s+(?:Examiner|Reader|Supervisor)|Examiner)\b/i;
const PURE_DATE_RE = new RegExp(
  `^(?:(?:\\d{1,2}\\s+)?(?:${MONTHS})\\.?(?:\\s+\\d{1,2},?)?\\s+\\d{4}|\\d{1,4}[./-]\\d{1,2}[./-]\\d{1,4})$`,
  'i',
);
const TRAILING_DATE_RE = new RegExp(`,\\s*(?:\\d{1,2}\\s+)?(?:${MONTHS})\\.?\\s+\\d{4}$`, 'i');
const CAPTION_LIKE_RE =
  /^(?:Illustration|Figure|Fig\.|Table|Tab\.|Listing|Algorithm|Tabelle|Abbildung|Abb\.|Graphik|Grafik|Tableau|Figura|Tabla|Tabela|Tavola|Рисунок|Таблица)\s+[A-Z]{0,3}\d+(?:[.:]\d+)*[.:]?\s/i;
/**
 * Metadata `Key: value` rows (`From: …`, `DOI: …`, `Source: …`) and `Published 16 March …`
 * datelines. They are run-in labels, never section headings, however they are styled.
 */
const KEY_VALUE_META_RE =
  /^(?:From|To|Cc|Bcc|Date|Subject|Re|E-?mail|Author|Authors|DOI|Copyright|Source|Sources|Note|Notes|Table|Figure|Fig\.?|Published|Contact|Tel|Telephone|Phone|Fax|Address|URL|ISSN|ISBN|Key\s?words?|Received|Accepted|Revised|Version|Status|Location|Venue|Editors?|Funding|Citation|Licen[cs]e|Participants?)\s*[:：]\s*\S/i;
const DATELINE_RE = /^(?:Published|Posted|Updated|Last\s+updated|Accessed|Retrieved)\s+(?:on\s+)?\d/i;
/** Operators that only occur in equations / formulas. */
const MATH_OPERATOR_RE = /[=∑∫∏√∂∇≈≠≤≥∈∉∝∀∃]/u;
/** `a+b`, `x^2`, `a*b` with no spaces: formula fragments, not title text (`C++` does not match). */
const INFIX_FORMULA_RE = /[\p{L}\p{N})\]][+*^][\p{L}\p{N}([]/u;
const GREEK_LETTER_RE = /[\u0370-\u03FF\u1F00-\u1FFF]/u;
const GREEK_WORD_RE = /[\u0370-\u03FF\u1F00-\u1FFF]{3}/u;
const SENTENCE_BOUNDARY_RE = /(?:^|\s)(\S*[\p{Ll}\p{N})][.!?]["'”’)\]]?)\s+[\p{Lu}“"(]/u;
const DOT_LEADER_RE = /(?:\.\s*){4,}/;
const DOT_LEADER_PAGE_RE = /(?:\.\s*){4,}\s*(?:\d{1,4}|[ivxlcdm]{1,6})\s*$/i;
const TRAILING_PAGE_RE = /^(?:\d{1,4}|[ivxlcdm]{1,6})$/i;
const OUTLINE_ENTRY_RE = /^(?:chapter\s+\d+\b|appendix\s+[a-z0-9]+\b|\d+(?:\.\d+){1,4}\s+\S)/i;
/**
 * A TOC row: dot leaders, or a page number sitting far to the right of the title.
 * The gap is the leader, whether or not the dots were painted.
 */
function lineHasLeaderGap(line: VisualLine): boolean {
  if (DOT_LEADER_PAGE_RE.test(line.text)) return true;
  const spans = line.spans
    .filter((s) => (s.actualText ?? s.text).trim() !== '')
    .sort((a, b) => a.xPt - b.xPt);
  if (spans.length < 2) return false;
  const last = spans[spans.length - 1];
  const prev = spans[spans.length - 2];
  if (last === undefined || prev === undefined) return false;
  if (!TRAILING_PAGE_RE.test((last.actualText ?? last.text).trim())) return false;
  const prevRight = prev.xPt + (prev.widthPt ?? Math.max(8, prev.fontSizePt * 0.5));
  // A real leader is a wide gap out to the right margin, not a 1–2 em tab.
  return last.xPt - prevRight >= Math.max(150, 8 * last.fontSizePt);
}

/**
 * A short outline stub (`2.1 xxx`, `Abstract …… i`). Full-width numbered lines
 * stay eligible to merge with their continuation; only these stubs are atomic.
 */
function isShortOutlineStub(line: VisualLine): boolean {
  const text = line.text.trim();
  // Very short leader rows (`Abstract i`) and dotted stubs (`2.1 xxx`).
  // Longer contents lines stay with their continuation so a contents block
  // that the author stored as one paragraph keeps its crossing 4-grams.
  if (lineHasLeaderGap(line)) {
    const pageTok = text.match(/\s([ivxlcdm]+|\d+)$/i)?.[1] ?? '';
    // Roman-numeral leaders are front-matter contents rows (`Abstract i`).
    if (/^[ivxlcdm]+$/i.test(pageTok) && pageTok.length <= 4 && text.length <= 42) return true;
    if (text.length <= 12) return true;
  }
  if (text.length > 10 || line.x1 - line.x0 > 80) return false;
  return OUTLINE_ENTRY_RE.test(text);
}

/**
 * Same-baseline pair split by a tab: a short label on the left (`2G`) and the
 * phrase it defines on the right. They are one entry, not two paragraphs and
 * not two columns.
 */
function sameBaselineTab(prev: VisualLine, next: VisualLine): boolean {
  if (prev.dir === 'rtl' || next.dir === 'rtl' || prev.rotated || next.rotated) return false;
  if (Math.abs(next.y - prev.y) > Math.max(1.2, 0.25 * Math.max(prev.size, next.size))) return false;
  const left = prev.text.trim();
  const right = next.text.trim();
  const leftCompact = left.replace(/\s+/g, '');
  if (leftCompact.length === 0 || leftCompact.length > 8 || left.split(/\s+/).length > 2 || right.length === 0) {
    return false;
  }
  const acronym = /^[A-Z0-9][A-Z0-9+\-]*$/.test(leftCompact);
  const symbol = /^[\p{L}]\s+[\p{L}\p{N}]+$/u.test(left);
  if (!acronym && !symbol) return false;
  if (next.x0 < prev.x1 - 1) return false;
  return next.x0 - prev.x1 >= Math.max(16, 1.2 * prev.size);
}

/**
 * Cover-page / front-matter lines that must never be promoted to headings: e-mail
 * addresses, URLs, ID / date / contact labels, pure dates, TOC dot-leader rows, figure
 * and table captions, and anything longer than a title can plausibly be (140 chars).
 */
function isNonHeadingMetadata(text: string): boolean {
  const t = text.trim();
  if (t.length > 140) return true;
  if (t.includes('@') || /https?:\/\//i.test(t) || /\bwww\./i.test(t)) return true;
  if (COVER_META_LABEL_RE.test(t) && /[:\d]/.test(t)) return true;
  if (PURE_DATE_RE.test(t) || TRAILING_DATE_RE.test(t)) return true;
  if (DOT_LEADER_RE.test(t)) return true;
  if (CAPTION_LIKE_RE.test(t)) return true;
  if (KEY_VALUE_META_RE.test(t) || DATELINE_RE.test(t)) return true;
  return false;
}

function letterCount(text: string): number {
  return text.match(/\p{L}/gu)?.length ?? 0;
}

/**
 * Equation / formula / variable-label text (`(x+a) = ∑()x a`, `2π`, `Itot –(Ia+Ib)`).
 * Never a heading, however large the glyphs are.
 */
function isMathOrSymbolText(text: string): boolean {
  const t = text.trim();
  if (MATH_OPERATOR_RE.test(t) || INFIX_FORMULA_RE.test(t)) return true;
  // A short run of Greek letters without a real Greek word is a variable (`2π`, `α β`), not a Greek title.
  if (GREEK_LETTER_RE.test(t) && !GREEK_WORD_RE.test(t) && letterCount(t) <= 8) return true;
  return false;
}

/**
 * Natural-language prose, however it is styled: multi-sentence runs, long single
 * sentences that end in terminal punctuation, and anything longer than a title can be.
 */
function isProseText(text: string): boolean {
  const t = text.trim().replace(/\s+/g, ' ');
  if (t === '') return false;
  const words = t.split(' ').length;
  const cjkChars = [...t].filter((ch) => CJK_LETTER_RE.test(ch)).length;
  if (cjkChars >= 24 && /[。．！？]$/.test(t)) return true;
  if (cjkChars >= 48) return true;
  if (words > 18) return true;
  // A sentence of eight or more words that is *closed* is prose, not a title.
  if (words >= 8 && /[.。]["'”’)\]]?$/.test(t) && !/^(?:\d+(?:\.\d+)*\.?|[IVX]+\.|[A-Z]\.)\s/.test(t)) return true;
  // Two sentences glued together ("Text one. Text two"). Abbreviations (`St.`, `Dr.`) are too short to count.
  const m = SENTENCE_BOUNDARY_RE.exec(t);
  if (m !== null) {
    const token = m[1] ?? '';
    const before = t.slice(0, m.index + m[0].indexOf(token) + token.length).split(' ');
    if (before.length >= 3 && token.replace(/[^\p{L}\p{N}]/gu, '').length >= 3) return true;
  }
  return false;
}

interface PagePoint4 {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** Fraction of the line box's area covered by `box` (page points). */
function overlapFraction(line: PagePoint4, box: PagePoint4): number {
  const w = Math.min(line.x1, box.x1) - Math.max(line.x0, box.x0);
  const h = Math.min(line.y1, box.y1) - Math.max(line.y0, box.y0);
  const area = (line.x1 - line.x0) * (line.y1 - line.y0);
  return w > 0 && h > 0 && area > 0 ? (w * h) / area : 0;
}

/** Ink box of a line: padding spaces inside spans (tab / column fillers) are not part of the glyphs. */
function lineBox(l: VisualLine): PagePoint4 {
  let x0 = Infinity;
  let x1 = -Infinity;
  for (const s of l.spans) {
    const t = spanDisplayText(s);
    const n = [...t].length;
    if (n === 0 || t.trim() === '') continue;
    const w = s.widthPt ?? Math.max(0, l.x1 - s.xPt);
    const lead = t.length - t.trimStart().length;
    const trail = t.length - t.trimEnd().length;
    x0 = Math.min(x0, s.xPt + (w * lead) / t.length);
    x1 = Math.max(x1, s.xPt + w - (w * trail) / t.length);
  }
  if (!(x1 > x0)) {
    x0 = l.x0;
    x1 = l.x1;
  }
  return { x0, x1, y0: l.y - 0.85 * l.size, y1: l.y + 0.25 * l.size };
}

/**
 * Picture and dense-vector-drawing regions of a page (charts, circuits, diagrams). Text inside
 * one is a figure label, not a heading. A region that is only a backdrop behind running prose
 * (watermark, shaded text panel) is dropped.
 */
function figureRegionsForPage(page: PdfA11yPageInput | undefined, lines: readonly VisualLine[]): PagePoint4[] {
  if (page === undefined) return [];
  const regions: PagePoint4[] = [];
  for (const img of page.images ?? []) {
    const iw = img.bbox.x1 - img.bbox.x0;
    const ih = img.bbox.y1 - img.bbox.y0;
    if (iw >= 0.9 * page.widthPt && ih >= 0.9 * page.heightPt) continue; // full-page backdrop / scan
    regions.push(img.bbox);
  }
  // Vector clusters: small strokes / boxes rasterised onto a coarse grid, connected components >= 5 prims.
  const cell = 14;
  const cols = Math.ceil(page.widthPt / cell) + 2;
  const grid = new Map<number, number[]>();
  const prims: PagePoint4[] = [];
  for (const g of page.graphics ?? []) {
    const b = g.bbox;
    // Rules, frames and page backgrounds do not make a figure; small strokes and boxes do.
    if (b.x1 - b.x0 > 0.6 * page.widthPt || b.y1 - b.y0 > 0.4 * page.heightPt) continue;
    const id = prims.length;
    prims.push(b);
    const cx0 = Math.floor(b.x0 / cell);
    const cx1 = Math.floor(b.x1 / cell);
    const cy0 = Math.floor(b.y0 / cell);
    const cy1 = Math.floor(b.y1 / cell);
    for (let cy = cy0; cy <= cy1 && cy - cy0 < 64; cy++) {
      for (let cx = cx0; cx <= cx1 && cx - cx0 < 64; cx++) {
        const k = cy * cols + cx;
        const arr = grid.get(k);
        if (arr) arr.push(id);
        else grid.set(k, [id]);
      }
    }
  }
  if (prims.length >= 5) {
    const comp = new Int32Array(prims.length).fill(-1);
    let nComp = 0;
    const members: number[][] = [];
    for (let start = 0; start < prims.length; start++) {
      if (comp[start] !== -1) continue;
      const stack = [start];
      comp[start] = nComp;
      const mem: number[] = [];
      while (stack.length > 0) {
        const cur = stack.pop() as number;
        mem.push(cur);
        const b = prims[cur] as PagePoint4;
        const cx0 = Math.floor(b.x0 / cell) - 1;
        const cx1 = Math.floor(b.x1 / cell) + 1;
        const cy0 = Math.floor(b.y0 / cell) - 1;
        const cy1 = Math.floor(b.y1 / cell) + 1;
        for (let cy = cy0; cy <= cy1 && cy - cy0 < 66; cy++) {
          for (let cx = cx0; cx <= cx1 && cx - cx0 < 66; cx++) {
            for (const nb of grid.get(cy * cols + cx) ?? []) {
              if (comp[nb] === -1) {
                comp[nb] = nComp;
                stack.push(nb);
              }
            }
          }
        }
      }
      members.push(mem);
      nComp++;
    }
    for (const mem of members) {
      if (mem.length < 5) continue;
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      for (const id of mem) {
        const b = prims[id] as PagePoint4;
        x0 = Math.min(x0, b.x0);
        y0 = Math.min(y0, b.y0);
        x1 = Math.max(x1, b.x1);
        y1 = Math.max(y1, b.y1);
      }
      regions.push({ x0, y0, x1, y1 });
    }
  }
  // Drop regions that merely sit behind running prose.
  return regions.filter((r) => {
    let longLines = 0;
    for (const l of lines) {
      if (l.text.trim().length >= 40 && overlapFraction(lineBox(l), r) >= 0.6 && ++longLines >= 3) return false;
    }
    return true;
  });
}

const ROMAN_HEADING_RE = /^[IVX]+\.\s+\S/;
const LETTER_HEADING_RE = /^[A-Z]\.\s+\S/;
const AUTHOR_INITIALS_RE = /^[A-Z]\.\s+(?:[A-Z]\.?\s+)+[A-Z][a-z]+/;
const SECTION_START_RE = /^(?:\d+(?:\.\d+)*\.?\s|[IVX]+\.\s|[A-Z]\.\s|Abstract\b|Chapter\b|Part\b|Appendix\b|Section\b)/i;
const TITLE_CONTINUATION_RE = /(?:\b(?:and|of|for|in|on|to|with|the|a)|[:\-–])$/i;

/**
 * Same-size academic section headings (IEEE style): `I. INTRODUCTION` / `A. Abbreviations`.
 * Standalone short lines with a Roman / single-letter prefix, set off by a vertical gap and
 * distinguished by all-caps, italic, bold or centring.
 */
function academicHeadingKind(
  l: VisualLine,
  prev: VisualLine | undefined,
  body: number,
  pageWidth: number | undefined,
): 'roman' | 'letter' | undefined {
  const text = l.text.trim();
  if (text.length > 90 || text.length < 4 || /\.$/.test(text)) return undefined;
  const roman = ROMAN_HEADING_RE.test(text);
  if (!roman && !LETTER_HEADING_RE.test(text)) return undefined;
  // Reference / author lines ("V. P Ting, Controlled …", "A. B. Smith") are not section headings.
  if (AUTHOR_INITIALS_RE.test(text) || (text.match(/,\s/g)?.length ?? 0) >= 2) return undefined;
  const maxSize = Math.max(...l.spans.map((s) => s.fontSizePt));
  if (maxSize < body * 0.95 || maxSize >= body * 1.12) return undefined;
  const letters = text.replace(/[^\p{L}]/gu, '');
  const caps = letters.length >= 4 && letters === letters.toUpperCase();
  const visible = l.spans.filter((s) => s.text.trim() !== '');
  const italic = visible.length > 0 && visible.every((s) => s.italic === true);
  const bold = isLineAllBold(l);
  const centered =
    pageWidth !== undefined && pageWidth > 0 && Math.abs((l.x0 + l.x1) / 2 - pageWidth / 2) <= 0.03 * pageWidth;
  if (!(caps || italic || bold || centered)) return undefined;
  // Single-letter prefixes are ambiguous ("A. Author"): they need an emphasis style, not just centring.
  if (!roman && !(caps || italic || bold)) return undefined;
  // "I. Using Labels" in italic mixed case is the 9th LETTER heading, not Roman section I.
  if (roman && italic && !caps) return LETTER_HEADING_RE.test(text) ? 'letter' : undefined;
  // Vertical gap above (a line in another column / first on the page counts as spaced).
  if (prev !== undefined && l.y > prev.y && l.y - prev.y < 1.35 * body) return undefined;
  return roman ? 'roman' : 'letter';
}

/**
 * Same-size, same-weight ALL-CAPS short line standing alone as its own block (a heading set with
 * small-caps / caps formatting): `HEADING 2`, `RESULTS`. Needs real air above and below, so caps
 * words inside running text, captions and table cells do not qualify.
 */
function isStandaloneCapsLine(
  l: VisualLine,
  prev: VisualLine | undefined,
  next: VisualLine | undefined,
  body: number,
): boolean {
  const text = l.text.trim();
  if (l.size < 0.98 * body || l.size >= 1.12 * body) return false;
  // Cased capitals only: caseless scripts (Hebrew, CJK, Arabic) mixed with a Latin acronym are not "caps".
  if ((text.match(/\p{Lu}/gu)?.length ?? 0) < 5 || /[\p{Ll}\p{Lo}\p{Lm}\p{Lt}]/u.test(text)) return false;
  if (text.split(/\s+/).length > 6 || text.length > 48) return false;
  if (/[.,;:!?。]$/.test(text) || /^[^\p{L}\p{N}(]/u.test(text)) return false;
  const air = 1.5 * l.size;
  const gapAbove = prev === undefined || prev.rotated || l.y <= prev.y || l.y - prev.y >= air || Math.abs(prev.x0 - l.x0) > 4 * l.size;
  const gapBelow = next === undefined || next.rotated || next.y <= l.y || next.y - l.y >= air || Math.abs(next.x0 - l.x0) > 4 * l.size;
  return gapAbove && gapBelow;
}

/**
 * True when another line of at most `maxLen` characters sits on the same baseline (table cell /
 * figure label row). Body text in the neighbouring column is long and does not count.
 */
function hasSiblingOnBaseline(lines: readonly VisualLine[], index: number, maxLen = 30): boolean {
  const l = lines[index] as VisualLine;
  const tol = Math.max(1.2, 0.3 * l.size);
  for (let j = 0; j < lines.length; j++) {
    if (j === index) continue;
    const m = lines[j] as VisualLine;
    if (m.rotated || Math.abs(m.y - l.y) > tol) continue;
    if (m.x1 > l.x0 - 1 && m.x0 < l.x1 + 1) continue;
    const t = m.text.trim();
    if (t !== '' && t.length <= maxLen) return true;
  }
  return false;
}

interface HeadingUnit {
  readonly kind: 'heading';
  readonly lines: VisualLine[];
  readonly authorLevel: number | undefined;
  readonly outlineLevel: number | undefined;
  readonly tierKey: string | undefined;
  readonly boldBody: boolean;
  level: number;
}
interface CodeUnit {
  readonly kind: 'code';
  readonly lines: VisualLine[];
}
interface ItemUnit {
  readonly kind: 'item';
  readonly lines: VisualLine[];
  readonly marker: ListMarker;
}
interface ParaUnit {
  readonly kind: 'para';
  readonly lines: VisualLine[];
}
type Unit = HeadingUnit | CodeUnit | ItemUnit | ParaUnit;

function sentenceEnd(text: string): boolean {
  return /[.!?:;。！？：；”"')\]]$/.test(text.trim());
}

/**
 * A short label row (`שער חליפין –`, `בית – 09-7425733`). These are their own
 * paragraphs in the author document; merging them into the next row destroys
 * the 2–3 token body grams the benchmark records for a short block.
 */
function shortLabelLine(line: VisualLine): boolean {
  const text = line.text.trim();
  const tokens = text.split(/\s+/).filter((w) => w !== '');
  return tokens.length >= 1 && tokens.length <= 5 && /[–—]/.test(text);
}

function isListContinuation(
  prev: VisualLine,
  next: VisualLine,
  start: VisualLine,
  looseRatio: number,
): boolean {
  const dy = next.y - prev.y;
  const limit = Math.max(1.7, looseRatio);
  if (dy <= 0 || dy > limit * next.size) return false;
  if (Math.abs(next.size - prev.size) > 1.2) return false;
  if (next.x0 > start.x0 + 0.5 * start.size) return true;
  if (Math.abs(next.x0 - start.x0) <= 0.5 * start.size) {
    return !sentenceEnd(prev.text) && dy <= Math.max(1.35, looseRatio) * next.size;
  }
  return false;
}

/**
 * Median baseline-gap / font-size of same-size, same-indent neighbours.
 * Single spacing sits near 1.15; double spacing near 2.0. Blank lines (ratio > 3)
 * are excluded so they do not pull the median up.
 */
function dominantBaselineRatio(lines: readonly VisualLine[]): number {
  const ratios: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    const a = lines[i - 1];
    const b = lines[i];
    if (a === undefined || b === undefined || a.rotated || b.rotated) continue;
    if (Math.abs(a.size - b.size) > 1.2) continue;
    const dy = b.y - a.y;
    if (dy <= 0.55 * b.size || dy > 2.85 * b.size) continue;
    if (Math.abs(a.x0 - b.x0) > 1.6 * b.size) continue;
    ratios.push(dy / b.size);
  }
  if (ratios.length < 3) return 1.15;
  ratios.sort((x, y) => x - y);
  return ratios[ratios.length >> 1] ?? 1.15;
}

/**
 * Column left/right for `lines[index]`, from same-size lines that share its
 * horizontal band. First-line indents (within 4 em) stay in the column; a
 * neighbour whose ink starts past this line's right edge is the other column.
 */
function columnEdges(lines: readonly VisualLine[], index: number): { left: number; right: number } {
  const seed = lines[index] as VisualLine;
  const size = Math.max(1, seed.size);
  const seedL = lineBox(seed).x0;
  const seedR = seed.x1;
  let left = seedL;
  let right = seedR;
  for (const o of lines) {
    if (o.rotated || o.dir !== seed.dir) continue;
    if (Math.abs(o.size - seed.size) > 3.5) continue;
    const ol = lineBox(o).x0;
    const or = o.x1;
    // A line that starts well to the left is the other column or a spanning
    // banner. Overlap with it must not drag this column's margin across the gutter.
    if (ol < seedL - 4 * size) continue;
    if (ol > seedR - size) continue;
    if (or < seedL - size) continue;
    const overlap = Math.min(seedR, or) - Math.max(seedL, ol);
    const near =
      overlap > 8 ||
      (ol >= seedL - 4 * size && ol <= seedL + 4 * size && or > seedL + size) ||
      (seedL >= ol - 4 * size && seedL <= ol + 4 * size && seedR > ol + size);
    if (!near) continue;
    if (ol < left) left = ol;
    if (or > right) right = or;
  }
  return { left, right };
}

/** First non-empty span opens with an ideographic space (CJK first-line indent). */
function hasIdeographicIndent(line: VisualLine): boolean {
  if (line.text.startsWith('\u3000')) return true;
  for (const s of line.spans) {
    const raw = s.actualText ?? s.text;
    if (raw.trim() === '') continue;
    return /^[ \t\u00a0]*\u3000/.test(raw);
  }
  return false;
}

function endsWithWrapHyphen(text: string): boolean {
  return /[-‐­]$/.test(text.trim());
}

/** Width of the first wrap token: one CJK em, or the first Latin word. */
function firstTokenWidth(line: VisualLine): number {
  const text = line.text.replace(/^\s+/, '');
  if (text === '') return line.size;
  const glyphs = [...line.text.trim()];
  const lineW = Math.max(line.size * 0.4, line.x1 - lineBox(line).x0);
  const avg = glyphs.length > 0 ? lineW / glyphs.length : line.size * 0.5;
  const first = [...text][0] ?? '';
  if (isCjkChar(first) && first !== '\u3000') return Math.max(line.size * 0.9, avg);
  const word = /^[\p{L}\p{N}\p{M}'’.-]+/u.exec(text)?.[0] ?? first;
  return Math.max(line.size * 0.45, avg * Math.max(1, [...word].length));
}

/**
 * Real family name, ignoring PDF subset ids (`odv-pdf-emb-4`, `ABCDEF+Times`).
 * Embedding ids differ per span and must not split a paragraph.
 */
function familyKey(name: string | undefined): string | undefined {
  if (name === undefined || name === '') return undefined;
  const stripped = name.replace(/^[A-Z]{6}\+/, '');
  if (/emb|subset|identity|cidfont|glyph/i.test(stripped)) return undefined;
  const key = stripped.toLowerCase().replace(/bold|italic|oblique|regular|medium|semibold|black|heavy|mt|ps/g, '').replace(/[^a-z]/g, '');
  return key.length >= 4 ? key : undefined;
}

function dominantFamilyKey(line: VisualLine): string | undefined {
  const weights = new Map<string, number>();
  for (const s of line.spans) {
    const key = familyKey(s.fontFamily);
    if (key === undefined) continue;
    const n = (s.actualText ?? s.text).replace(/\s+/g, '').length;
    if (n === 0) continue;
    weights.set(key, (weights.get(key) ?? 0) + n);
  }
  let best: string | undefined;
  let bestW = 0;
  for (const [k, w] of weights) {
    if (w > bestW) {
      best = k;
      bestW = w;
    }
  }
  return best;
}

type LineAlign = 'left' | 'center' | 'right';

function lineAlign(line: VisualLine, left: number, right: number): LineAlign {
  const width = right - left;
  const size = Math.max(1, line.size);
  if (!(width > 10 * size)) return 'left';
  const slackL = lineBox(line).x0 - left;
  const slackR = right - line.x1;
  if (slackL > 0.12 * width && slackR > 0.12 * width && Math.abs(slackL - slackR) <= 0.08 * width) return 'center';
  const inkW = line.x1 - lineBox(line).x0;
  if (slackR <= 0.5 * size && slackL > 0.18 * width && inkW < 0.8 * width) return 'right';
  return 'left';
}

/** Lines that actually sit on `left`. A centered island has only one or two. */
function marginSupport(lines: readonly VisualLine[], left: number, size: number, dir: VisualLine['dir']): number {
  let n = 0;
  for (const l of lines) {
    if (l.rotated || l.dir !== dir || Math.abs(l.size - size) > 3.5) continue;
    if (lineBox(l).x0 - left <= 0.5 * size) n++;
  }
  return n;
}

/**
 * True when `next` opens a new paragraph under zero paragraph spacing.
 * First-line indents, a hard break whose next word would have fit, a hanging
 * indent that returns to the margin, and a center/right ↔ left alignment
 * change. Wrapped prose (the next word does not fit, or the line is hyphenated)
 * stays in the same paragraph.
 */
function startsNewParagraph(
  prev: VisualLine,
  next: VisualLine,
  group: readonly VisualLine[],
  lines: readonly VisualLine[],
  prevIndex: number,
): boolean {
  if (prev.dir === 'rtl' || next.dir === 'rtl') return false;
  const size = Math.max(prev.size, next.size, 1);
  const edges = columnEdges(lines, prevIndex);
  let left = edges.left;
  let right = edges.right;
  for (const l of group) {
    const x = lineBox(l).x0;
    if (x < left) left = x;
    if (l.x1 > right) right = l.x1;
  }
  const width = right - left;
  if (!(width > 4 * size)) return false;
  const prevInk = lineBox(prev).x0;
  const nextInk = lineBox(next).x0;
  const firstInk = lineBox(group[0] as VisualLine).x0;
  const ideo = hasIdeographicIndent(next);
  // A centered title island has no shared left margin. Splitting it drops 4-grams.
  if (!ideo && marginSupport(lines, left, size, prev.dir) < 2) return false;
  const prevUsed = prev.x1 - left;
  const prevShort = prevUsed < 0.78 * width;
  const nextShort = next.x1 - nextInk < 0.78 * width;
  const hyphen = endsWithWrapHyphen(prev.text);
  const prevAlign = lineAlign(prev, left, right);
  const nextAlign = lineAlign(next, left, right);
  // A lowercase continuation is a wrap ("… and" / "then …"), not a new paragraph.
  const lowerCont = /^\p{Ll}/u.test(next.text.trim());
  // Alignment is only meaningful on a real shared margin. A centered title's
  // longest line looks left-aligned against its own ink, and the next centered
  // line then looks like a different alignment.
  const alignedMargin = marginSupport(lines, left, size, prev.dir) >= 4;
  if (prevAlign !== nextAlign && !lowerCont && alignedMargin) return true;

  const famP = dominantFamilyKey(prev);
  const famN = dominantFamilyKey(next);
  if (famP !== undefined && famN !== undefined && famP !== famN && prevShort && nextShort) return true;

  // Bibliography / definition continuation outdents back to the left margin.
  const prevIsContinuation = prevInk > firstInk + 0.5 * size && prevInk > left + 0.5 * size;
  if (nextInk < prevInk - 0.5 * size && prevIsContinuation && nextInk <= left + 0.45 * size) return true;

  const indentMin = 0.65 * size;
  const nextIndented = ideo || nextInk - left >= indentMin;
  const sameIndent = !ideo && Math.abs(nextInk - prevInk) <= 0.35 * size;
  const prevFlush = prevInk <= left + 0.45 * size;
  const space = isCjkChar([...next.text.trim()][0] ?? '') ? 0 : 0.33 * size;
  const wordFits = !hyphen && prev.x1 + space + firstTokenWidth(next) < right - 0.5 * size;
  // Deeper than the block's first line, and the next word did not fit: hanging wrap.
  const hangingWrap =
    !ideo &&
    !hyphen &&
    nextInk > firstInk + 0.8 * size &&
    nextInk > prevInk + 0.45 * size &&
    !wordFits;

  if (ideo && !hasIdeographicIndent(prev)) return true;
  if (nextIndented && !hangingWrap && !hyphen && !(lowerCont && !ideo)) {
    const prevEnded = sentenceEnd(prev.text) || prevShort;
    if (!sameIndent && (prevFlush || prevEnded)) return true;
    if (sameIndent && prevShort && (sentenceEnd(prev.text) || ideo)) return true;
  }

  // The next word would have fitted, so the short line is a hard break.
  // Centered stacks, hyphen wraps, caption wraps and a lowercase continuation
  // inside a narrow measure stay together.
  if (!hyphen && !lowerCont && prevAlign !== 'center' && nextAlign !== 'center' && width > 12 * size && prevShort && wordFits) {
    const opener = (group[0] as VisualLine).text.trim();
    const captionCont = CAPTION_LIKE_RE.test(opener) && Math.abs(nextInk - firstInk) <= 0.8 * size && !sentenceEnd(prev.text);
    const narrowLower = nextShort && prevUsed < 0.55 * width && /^\p{Ll}/u.test(next.text.trim()) && !sentenceEnd(prev.text);
    if (!captionCont && !narrowLower) return true;
  }
  return false;
}
// ---------------------------------------------------------------------------
// Same-size word-pattern section headings, numbering depth, and false-heading rejection
// ---------------------------------------------------------------------------

/** `Chapter 3`, `CHAPTER IV`, `Appendix A`, `Part II`, `Kapitel 2`, `Anhang B` (optionally followed by a title). */
const CHAPTER_WORD_RE =
  /^(?:chapter|chapitre|kapitel|cap[ií]tulo|capitolo|part|partie|teil|parte|appendix|annex|anhang|ap[eé]ndice|appendice)\s+(?:\d{1,3}|[IVXLC]{1,6}|[A-Z])(?![\p{L}\p{N}])/iu;
/** Whole-line section names that head a block of text in nearly every thesis / paper. */
const SECTION_KEYWORD_RE = new RegExp(
  '^(?:\\d{1,2}\\.?\\s+)?(?:abstract|summary|executive summary|introduction|background|literature review|related work|methods?|methodology|materials and methods|results?|results and discussion|discussion|conclusions?|concluding remarks|references|bibliography|acknowledge?ments?|acknowledgements?|appendix|appendices|contents|table of contents|list of figures|list of tables|preface|foreword|glossary|index|declaration|' +
    'zusammenfassung|einleitung|literaturverzeichnis|inhaltsverzeichnis|fazit|' +
    'resumen|introducci[oó]n|conclusi[oó]n|conclusiones|bibliograf[ií]a|referencias|' +
    'r[eé]sum[eé]|conclusion|bibliographie|remerciements|sommaire|' +
    'riassunto|introduzione|conclusioni|bibliografia|sommario|' +
    'resumo|introdu[cç][aã]o|conclus[aã]o|refer[eê]ncias|sum[aá]rio)$',
  'iu',
);

export interface NumberedHeadingInfo {
  /** Always top level: `Chapter 4`, `Appendix A`, `Abstract` open a section. */
  readonly depth: 1;
  readonly kind: 'chapter' | 'keyword';
}

const HEADING_NUMBER_RE = /^(\d{1,2}(?:\.\d{1,2})*)\.?[:)]?\s+\p{L}/u;
/** Depth of a section number at the start of a heading (`1 Intro` → 1, `2.1.1. Foo` → 3), else undefined. */
export function headingNumberDepth(text: string): number | undefined {
  const m = HEADING_NUMBER_RE.exec(text.trim());
  return m?.[1] !== undefined ? m[1].split('.').length : undefined;
}

/**
 * Word-pattern top-level heading for a line set in BODY size and weight (so no font tier can find it):
 * `Chapter 3`, `Appendix A`, `Abstract`, `References`. It must stand alone as a short block with real
 * vertical air above it (a heading is never run into the paragraph above), must not read as a sentence
 * or a TOC row, and must not share a baseline with other text.
 *
 * Same-size DECIMAL numbering (`2.1.1 Scope`) is deliberately not promoted here: at body size and weight it is
 * indistinguishable from numbered body text (auto-numbered notes, pasted outlines), and on the round-trip corpus
 * promoting it cost more F1 than it won. Decimal numbering still sets heading LEVELS (`headingNumberDepth`).
 */
export function numberedHeadingInfo(
  l: VisualLine,
  prev: VisualLine | undefined,
  next: VisualLine | undefined,
  leading: number,
): NumberedHeadingInfo | undefined {
  if (l.rotated || l.isMono) return undefined;
  const text = l.text.trim().replace(/\s+/g, ' ');
  if (text.length < 3 || text.length > 110) return undefined;
  const words = text.split(' ').length;
  if (words > 14) return undefined;
  // Terminal punctuation (other than a label colon) marks a sentence, not a title.
  if (/[.,;!?。]$/.test(text) || /^[^\p{L}\p{N}]/u.test(text)) return undefined;
  if (lineHasLeaderGap(l) || DOT_LEADER_RE.test(text)) return undefined;
  let info: NumberedHeadingInfo | undefined;
  // `Chapter 3`, `Appendix A: Survey`: the word + number + at most a short title. A longer tail
  // (`Chapter 3: Some experiments were performed with …`) is a sentence that merely starts that way.
  if (CHAPTER_WORD_RE.test(text) && words <= 7 && !isProseText(text) && !/\.\s+\S/.test(text)) {
    info = { depth: 1, kind: 'chapter' };
  } else if (SECTION_KEYWORD_RE.test(text)) {
    info = { depth: 1, kind: 'keyword' };
  }
  if (info === undefined) return undefined;
  // Alone on its baseline: `Table 1 | Method | Score` rows and tab-split glossary rows are not headings.
  const sameRow = (m: VisualLine | undefined): boolean =>
    m !== undefined && !m.rotated && Math.abs(m.y - l.y) <= Math.max(1.2, 0.3 * l.size);
  if (sameRow(prev) || sameRow(next)) return undefined;
  // Vertical air: more space above than the page's own leading, or the first thing in its column.
  const normal = Math.max(1.05, leading) * l.size;
  const airAbove = prev === undefined || prev.rotated || l.y <= prev.y || l.y - prev.y >= 1.22 * normal || Math.abs(prev.x0 - l.x0) > 6 * l.size;
  if (!airAbove) return undefined;
  return info;
}

/** Smallest relative / absolute size step over the body that can mark a heading tier. */
const MID_STEP_RATIO = 1.045;
const MID_STEP_PT = 0.9;
/** A tier above the usual line cap is still headings when it holds at most this share of the document's characters. */
const DENSE_TIER_MAX_CHAR_SHARE = 0.1;
/** Top / bottom fraction of the page height that holds running headers and footers. */
const MARGIN_BAND = 0.09;

const PAGE_NUMBER_RE = /^(?:(?:page|p\.|pag\.?|seite|página|pagina)\s*)?\d{1,4}(?:\s*(?:of|\/|von|de|sur)\s*\d{1,4})?$/i;
const ROMAN_NUMERAL_RE = /^(?=[ivxlcdm])m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/i;

/**
 * `3`, `Page 3 of 10`, `iv`, `- 12 -`: a folio, not a heading. Roman numerals only count in the page margin,
 * where folios live (a `XXX` placeholder title in the body is not page 30).
 */
export function isPageNumberText(text: string, inMargin = false): boolean {
  const t = text.trim().replace(/^[-–—\s]+|[-–—\s]+$/g, '');
  if (t === '') return false;
  if (PAGE_NUMBER_RE.test(t)) return true;
  if (!inMargin) return false;
  // Page numerals are set in one case (`iv` / `IV`); `Mix` is a word.
  if (t !== t.toLowerCase() && t !== t.toUpperCase()) return false;
  return t.length <= 7 && /^[ivxlcdm]+$/i.test(t) && ROMAN_NUMERAL_RE.test(t) && !/^[mdcl]$/i.test(t);
}

const TOC_ROW_RE = /^\S.{1,90}?[\s.…]\s*\d{1,4}$/;

/**
 * Indices of lines that sit in a run of at least three consecutive rows each ending in a bare page
 * number (`1.6.1: Content scope 5`, `Chapter Two 9`): a table of contents, whose rows are not headings
 * even when they are set in a heading size. A single title that happens to end in a number is not a run.
 */
export function findContentsRows(lines: readonly VisualLine[]): ReadonlySet<number> {
  const out = new Set<number>();
  let run: number[] = [];
  const flush = (): void => {
    if (run.length >= 3) for (const i of run) out.add(i);
    run = [];
  };
  lines.forEach((l, i) => {
    const t = l.text.trim().replace(/\s+/g, ' ');
    const prev = run.length > 0 ? (lines[run[run.length - 1] as number] as VisualLine) : undefined;
    const rowish = !l.rotated && TOC_ROW_RE.test(t) && /\p{L}/u.test(t.replace(/\d+$/, ''));
    if (rowish && (prev === undefined || (l.y > prev.y && l.y - prev.y <= 4 * l.size))) run.push(i);
    else {
      flush();
      if (rowish) run.push(i);
    }
  });
  flush();
  return out;
}

/**
 * A page number at either edge collapses so `Thesis title | 14` and `Thesis title | 15` read as the same
 * running line, while section numbers inside the text (`2.1 Methods` vs `3.1 Methods`) stay distinct.
 */
function runningTextKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\d{1,4}(?![.\d])(?=\s|$)/, '#')
    .replace(/(?<=^|\s)\d{1,4}$/, '#');
}

/**
 * Lines (`"page:index"`) that repeat verbatim (digits collapsed) at the same vertical position on at
 * least 3 pages and a quarter of the pages: running headers / footers that survived artifact
 * filtering. A real heading does not recur at a fixed offset page after page.
 */
export function findRunningTextLines(
  pages: readonly PdfA11yPageInput[],
  pageLines: readonly (readonly VisualLine[])[],
  bodySize: number,
): ReadonlySet<string> {
  const out = new Set<string>();
  if (pageLines.length < 4) return out;
  const groups = new Map<string, { inMargin: boolean; members: Array<{ p: number; i: number }> }>();
  pageLines.forEach((lines, p) => {
    const height = pages[p]?.heightPt ?? 0;
    lines.forEach((l, i) => {
      const t = l.text.trim();
      if (t.length < 3 || t.length > 120 || l.rotated) return;
      const key = `${Math.round(l.y / 3)}|${runningTextKey(t)}`;
      // Headers / footers are set at or below body size; a display-size line in the margin is a chapter opener.
      const inMargin =
        height > 0 && l.size <= 1.15 * bodySize && (l.y < MARGIN_BAND * height || l.y > (1 - MARGIN_BAND) * height);
      const g = groups.get(key);
      if (g) g.members.push({ p, i });
      else groups.set(key, { inMargin, members: [{ p, i }] });
    });
  });
  const minPages = Math.max(3, Math.ceil(0.25 * pageLines.length));
  for (const g of groups.values()) {
    const distinct = new Set(g.members.map((m) => m.p));
    // Chapter-titled headers only span the pages of one chapter: in the top / bottom margin band two
    // pages at the same height are already a running line.
    if (distinct.size < (g.inMargin ? 2 : minPages)) continue;
    for (const m of g.members) out.add(`${m.p}:${m.i}`);
  }
  return out;
}

export function buildDocumentSemanticBlocks(
  pages: readonly PdfA11yPageInput[],
  pageLines: readonly (readonly VisualLine[])[],
  bodySize: number,
  options: SemanticBlockOptions = {},
): DocumentSemanticBlocks {
  const body = bodySize > 0 ? bodySize : 10;

  // Bookmarks name headings exactly: they are matched against the lines first and win over every geometric cue.
  const outlineMatches = matchOutlineToLines(
    options.outline,
    pages.map((pg) => pg.pageNumber),
    pageLines,
  );

  // ---- Pass 1: per-line classification -------------------------------------------------
  const infos: LineInfo[][] = [];
  let totalTextLines = 0;
  let totalTextChars = 0;
  let boldBodyChars = 0;
  let bodyChars = 0;
  for (let p = 0; p < pages.length; p++) {
    const lines = pageLines[p] ?? [];
    const info: LineInfo[] = lines.map(() => ({}));
    infos.push(info);
    findCodeGroups(lines).forEach((g, gi) => {
      for (let k = g.start; k <= g.end; k++) (info[k] as LineInfo).codeGroup = gi;
    });
    lines.forEach((l, i) => {
      const inf = info[i] as LineInfo;
      if (inf.codeGroup !== undefined) return;
      const al = authorHeadingLevel(l.role);
      if (al !== undefined) {
        inf.authorLevel = al;
        return;
      }
      const om = outlineMatches.get(`${p}:${i}`);
      if (om !== undefined) {
        inf.outlineLevel = om.level;
        inf.outlineEntry = om.entry;
      }
      const lm = om === undefined ? detectListMarker(l, body) : undefined;
      if (lm !== undefined) {
        inf.list = lm;
        return;
      }
      totalTextLines++;
      totalTextChars += l.text.length;
      if (!l.rotated && Math.abs(l.size - body) <= 0.75) {
        const chars = l.text.replace(/\s+/g, '').length;
        bodyChars += chars;
        if (isLineAllBold(l)) boldBodyChars += chars;
      }
    });
  }
  const boldBodyAllowed = bodyChars === 0 || boldBodyChars / bodyChars < 0.25;

  const runningTextKeys = findRunningTextLines(pages, pageLines, body);
  // Heading-tier candidates (document-wide).
  interface Tier {
    size: number;
    bold: boolean;
  }
  interface Candidate {
    readonly p: number;
    readonly i: number;
    readonly key: string;
    readonly boldBody: boolean;
    readonly reject: string | undefined;
  }
  const tiers = new Map<string, Tier>();
  /** Every styled line per tier, including the ones rejected below: a style used this often is body styling. */
  const tierTotals = new Map<string, number>();
  let academicCount = 0;
  let numberedCount = 0;
  const candidates: Candidate[] = [];
  for (let p = 0; p < pages.length; p++) {
    const lines = pageLines[p] ?? [];
    const figureRegions = figureRegionsForPage(pages[p], lines);
    const leading = dominantBaselineRatio(lines);
    const contentsRows = findContentsRows(lines);
    lines.forEach((l, i) => {
      const inf = (infos[p] as LineInfo[])[i] as LineInfo;
      if (inf.codeGroup !== undefined || inf.list !== undefined || inf.authorLevel !== undefined) return;
      if (l.rotated || (l.isMono && !isCjkProseLine(l))) return;
      if (!/\p{L}/u.test(l.text) || isNonHeadingMetadata(l.text)) return;
      const trimmed = l.text.trim();
      // Page numbers ("Page 3 of 10", `iv`) and running header/footer text repeated at the same
      // position on many pages are never section headings.
      const pageHeight = pages[p]?.heightPt ?? 0;
      const inMarginBand = pageHeight > 0 && (l.y < MARGIN_BAND * pageHeight || l.y > (1 - MARGIN_BAND) * pageHeight);
      if (isPageNumberText(trimmed, inMarginBand) || runningTextKeys.has(`${p}:${i}`) || contentsRows.has(i)) return;
      // Terminal punctuation that landed at the start is a wrapped RTL sentence, not a title.
      if (trimmed.length > 48 && /^[^\p{L}\p{N}]{0,4}[.!?。]/u.test(trimmed)) return;
      const bold = isLineAllBold(l);
      const sizeRatio = l.size / body;
      // A mid-step line is only trusted when it is short, starts like a title and is not a `Label:` run-in.
      const compactTitle =
        trimmed.length <= 80 &&
        trimmed.split(/\s+/).length <= 10 &&
        /^[\p{Lu}\p{N}\p{Lo}"“(\[]/u.test(trimmed) &&
        !/:$/.test(trimmed);
      // Heading size is relative to the document's dominant body size: a clear step up (>= 12 %),
      // or a smaller but measurable step (>= MID_STEP_RATIO and >= MID_STEP_PT, e.g. 13 pt over
      // 12 pt body) that is only trusted for short, title-shaped lines.
      const big =
        l.size >= body * 1.12 ||
        (l.size >= body * MID_STEP_RATIO && l.size >= body + MID_STEP_PT && compactTitle && !/[.,;]$/.test(trimmed));
      // Bold lines at body size qualify as headings; slightly smaller bold lines (a 10 pt bold
      // region label over 11 pt body text) only when they are short standalone labels.
      const compactLabel = l.text.length <= 48 && trimmed.split(/\s+/).length <= 6;
      const boldBodyShape =
        !big &&
        bold &&
        boldBodyAllowed &&
        (sizeRatio >= 0.98 || (sizeRatio >= 0.88 && compactLabel)) &&
        l.text.length <= 80 &&
        !/^[^\p{L}\p{N}(]/u.test(trimmed);
      const closed = /[.,;:!?。]$/.test(trimmed);
      const boldBody = boldBodyShape && !closed;
      // A styled line that ends like a sentence is not itself a candidate, but it still dooms the
      // adjacent same-style lines it belongs to (a bold paragraph wrapped over several lines).
      const orphanClosed = (boldBodyShape && closed) || (big && /[.。]$/.test(trimmed) && l.text.length > 60);
      if (!big && !boldBody && !orphanClosed) {
        const numbered = sizeRatio >= 0.85 && sizeRatio < 1.12 ? numberedHeadingInfo(l, lines[i - 1], lines[i + 1], leading) : undefined;
        if (numbered !== undefined && !figureRegions.some((r) => overlapFraction(lineBox(l), r) >= 0.6)) {
          inf.tierKey = NUMBERED_KEY;
          inf.boldBodyTier = false;
          numberedCount++;
          return;
        }
        const kind = academicHeadingKind(l, lines[i - 1], body, pages[p]?.widthPt);
        if (kind !== undefined) {
          inf.tierKey = kind === 'roman' ? ACAD_ROMAN_KEY : ACAD_LETTER_KEY;
          inf.boldBodyTier = false;
          academicCount++;
          return;
        }
        if (!bold && isStandaloneCapsLine(l, lines[i - 1], lines[i + 1], body)) {
          if (isMathOrSymbolText(trimmed)) return;
          if (figureRegions.some((r) => overlapFraction(lineBox(l), r) >= 0.6)) return;
          // Alone on its baseline: `ATDMA <tab> Advanced Time Division …` is a glossary row, not a heading.
          if (hasSiblingOnBaseline(lines, i, Infinity)) return;
          candidates.push({ p, i, key: `${roundSize(l.size)}|0|caps`, boldBody: true, reject: undefined });
        }
        return;
      }
      // Equations / variable labels, text inside a picture or vector drawing, and short fragments
      // sharing a baseline with other short fragments (table / figure cells) are never headings.
      let reject: string | undefined;
      if (orphanClosed) reject = 'terminal';
      else if (isMathOrSymbolText(trimmed)) reject = 'math';
      else if (figureRegions.some((r) => overlapFraction(lineBox(l), r) >= 0.6)) reject = 'figure';
      else if (trimmed.length <= 30 && hasSiblingOnBaseline(lines, i)) reject = 'sibling';
      candidates.push({ p, i, key: `${roundSize(l.size)}|${bold ? 1 : 0}`, boldBody, reject });
    });
  }

  /** Characters carried by each styled tier, rejected lines included (same population as `tierTotals`). */
  const tierChars = new Map<string, number>();
  for (const c of candidates) {
    if (c.reject === 'terminal') continue;
    tierTotals.set(c.key, (tierTotals.get(c.key) ?? 0) + 1);
    const cl = (pageLines[c.p] as readonly VisualLine[])[c.i] as VisualLine;
    tierChars.set(c.key, (tierChars.get(c.key) ?? 0) + cl.text.length);
  }
  // A run of adjacent same-style candidate lines is ONE heading block (a wrapped title). If the
  // run reads as prose / an equation, or any of its lines is not heading material, the whole
  // run is a large-print / bold paragraph and none of it is a heading.
  const proseRuns = new Set<Candidate>();
  {
    let run: Candidate[] = [];
    const flushRun = (): void => {
      if (run.length > 0) {
        const text = run.map((c) => ((pageLines[c.p] as readonly VisualLine[])[c.i] as VisualLine).text.trim()).join(' ');
        const bad =
          run.find((c) => c.reject !== undefined)?.reject ??
          (isMathOrSymbolText(text)
            ? 'math'
            : isProseText(text)
              ? 'prose'
              : // A styled block that opens in lower case continues a sentence from the line above.
                /^[^\p{L}\p{N}]{0,3}\p{Ll}/u.test(text) && !/^\p{Ll}(?:[.)]\s|\d)/u.test(text)
                ? 'continuation'
                : undefined);
        if (bad !== undefined) {
          for (const c of run) proseRuns.add(c);
        }
      }
      run = [];
    };
    for (const c of candidates) {
      const prev = run[run.length - 1];
      if (prev !== undefined) {
        const a = (pageLines[prev.p] as readonly VisualLine[])[prev.i] as VisualLine;
        const b = (pageLines[c.p] as readonly VisualLine[])[c.i] as VisualLine;
        const adjacent = c.p === prev.p && c.i === prev.i + 1 && c.key === prev.key;
        const dy = b.y - a.y;
        if (!(adjacent && dy > 0 && dy <= 2.4 * Math.max(a.size, b.size))) flushRun();
      }
      run.push(c);
    }
    flushRun();
  }
  // Verbatim-repeated short labels are template fields (`Opening`, `Argumentation`, `Conclusion`
  // recurring per item), not section headings: real headings do not recur dozens of times.
  const labelKey = (c: Candidate): string =>
    ((pageLines[c.p] as readonly VisualLine[])[c.i] as VisualLine).text.toLowerCase().replace(/\s+/g, ' ').trim();
  const labelCounts = new Map<string, number>();
  for (const c of candidates) {
    if (proseRuns.has(c)) continue;
    const k = labelKey(c);
    labelCounts.set(k, (labelCounts.get(k) ?? 0) + 1);
  }
  for (const c of candidates) {
    if (proseRuns.has(c)) continue;
    const k = labelKey(c);
    const text = ((pageLines[c.p] as readonly VisualLine[])[c.i] as VisualLine).text.trim();
    if (text.length <= 40 && (labelCounts.get(k) ?? 0) >= (c.boldBody ? 5 : 10)) continue;
    const inf = (infos[c.p] as LineInfo[])[c.i] as LineInfo;
    inf.tierKey = c.key;
    inf.boldBodyTier = c.boldBody;
    const l = (pageLines[c.p] as readonly VisualLine[])[c.i] as VisualLine;
    if (!tiers.has(c.key)) tiers.set(c.key, { size: roundSize(l.size), bold: isLineAllBold(l) });
  }
  // Tiers carrying too many lines are body styling, not headings.
  const maxTierLines = Math.max(15, Math.floor(0.15 * Math.max(1, totalTextLines)));
  const validTiers = [...tiers.entries()]
    .filter(([key]) => {
      const n = tierTotals.get(key) ?? 0;
      if (n <= maxTierLines) return true;
      // A short document can legitimately hold many headings of one style (a 7-page paper with 21 numbered
      // 24 pt section titles). Body styling is told apart by weight: it carries a large share of the text.
      const share = (tierChars.get(key) ?? 0) / Math.max(1, totalTextChars);
      return share <= DENSE_TIER_MAX_CHAR_SHARE && n <= 0.35 * Math.max(1, totalTextLines);
    })
    .sort((a, b) => b[1].size - a[1].size || Number(b[1].bold) - Number(a[1].bold));
  const tierLevel = new Map<string, number>();
  validTiers.forEach(([key], idx) => tierLevel.set(key, Math.min(idx + 1, 4)));
  // Same-size academic headings sit below a large document title (if any): `I.` one tier above `A.`.
  if (academicCount > 0 && academicCount <= Math.max(40, Math.floor(0.15 * Math.max(1, totalTextLines)))) {
    const romanLevel = validTiers.some(([, t]) => t.size >= body * 1.25) ? 2 : 1;
    tierLevel.set(ACAD_ROMAN_KEY, romanLevel);
    tierLevel.set(ACAD_LETTER_KEY, romanLevel + 1);
  }
  // Same-size `Chapter N` / `Appendix A` / `Abstract` headings are top-level, below any document-title tier.
  if (numberedCount > 0 && numberedCount <= Math.max(60, Math.floor(0.2 * Math.max(1, totalTextLines)))) {
    tierLevel.set(NUMBERED_KEY, validTiers.some(([, t]) => t.size >= body * 1.25) ? 2 : 1);
  }
  // A tier whose members are bookmarked takes the bookmarks' level, so its unbookmarked siblings agree.
  {
    const votes = new Map<string, Map<number, number>>();
    for (const info of infos) {
      for (const inf of info) {
        if (inf.outlineLevel === undefined || inf.tierKey === undefined || !tierLevel.has(inf.tierKey)) continue;
        const v = votes.get(inf.tierKey) ?? new Map<number, number>();
        v.set(inf.outlineLevel, (v.get(inf.outlineLevel) ?? 0) + 1);
        votes.set(inf.tierKey, v);
      }
    }
    for (const [key, v] of votes) {
      let best = 0;
      let bestN = 0;
      let total = 0;
      for (const [lvl, n] of v) {
        total += n;
        if (n > bestN) {
          best = lvl;
          bestN = n;
        }
      }
      if (total >= 2 && bestN / total >= 0.6) tierLevel.set(key, Math.min(best, 6));
    }
  }
  const headingTiers = validTiers.map(([key, t]) => ({
    size: t.size,
    bold: t.bold,
    level: tierLevel.get(key) ?? 4,
  }));

  // ---- Pass 2: units per page ----------------------------------------------------------
  const unitsByPage: Unit[][] = [];
  let headingUnitsSoFar = 0;
  for (let p = 0; p < pages.length; p++) {
    const lines = pageLines[p] ?? [];
    const info = infos[p] as LineInfo[];
    const units: Unit[] = [];
    const lineGap = dominantBaselineRatio(lines);
    const looseGap = Math.min(2.55, Math.max(1.15, lineGap * 1.28));
    const isHeadingLine = (i: number): boolean => {
      const inf = info[i] as LineInfo | undefined;
      if (inf === undefined) return false;
      if (inf.authorLevel !== undefined || inf.outlineLevel !== undefined) return true;
      return inf.tierKey !== undefined && tierLevel.has(inf.tierKey);
    };
    let i = 0;
    while (i < lines.length) {
      const l = lines[i] as VisualLine;
      const inf = info[i] as LineInfo;

      if (inf.codeGroup !== undefined) {
        const g = inf.codeGroup;
        const grp: VisualLine[] = [];
        while (i < lines.length && (info[i] as LineInfo).codeGroup === g) grp.push(lines[i++] as VisualLine);
        units.push({ kind: 'code', lines: grp });
        continue;
      }

      if (isHeadingLine(i)) {
        const grp: VisualLine[] = [l];
        let j = i;
        while (j + 1 < lines.length && isHeadingLine(j + 1)) {
          const a = lines[j] as VisualLine;
          const b = lines[j + 1] as VisualLine;
          const ai = info[j] as LineInfo;
          const bi = info[j + 1] as LineInfo;
          const sameTier =
            ai.authorLevel !== undefined || bi.authorLevel !== undefined
              ? ai.authorLevel === bi.authorLevel && a.role === b.role
              : ai.outlineEntry !== undefined || bi.outlineEntry !== undefined
                ? ai.outlineEntry === bi.outlineEntry
                : ai.tierKey === bi.tierKey;
          const dy = b.y - a.y;
          // Adjacent TOC stubs are separate blocks. A single leader row may still
          // join a continuation line that is not itself a stub.
          if (isShortOutlineStub(a) || isShortOutlineStub(b)) break;
          // Numbered / keyword headings are one line each; the next numbered line is a new section.
          if (ai.tierKey === NUMBERED_KEY || bi.tierKey === NUMBERED_KEY) break;
          // A multi-line document title split across two tiers (e.g. "… TRANSACTIONS and" / "JOURNALS (2022)").
          const titleMerge =
            !sameTier &&
            ai.authorLevel === undefined &&
            bi.authorLevel === undefined &&
            ai.tierKey !== undefined &&
            bi.tierKey !== undefined &&
            ai.tierKey !== ACAD_ROMAN_KEY &&
            ai.tierKey !== ACAD_LETTER_KEY &&
            bi.tierKey !== ACAD_ROMAN_KEY &&
            bi.tierKey !== ACAD_LETTER_KEY &&
            tierLevel.get(ai.tierKey) === 1 &&
            b.size >= 0.6 * a.size &&
            !SECTION_START_RE.test(b.text.trim()) &&
            dy > 0 &&
            dy <= 1.8 * Math.max(a.size, b.size) &&
            (TITLE_CONTINUATION_RE.test(a.text.trim()) ||
              // Two big adjacent lines only merge when they open the document (its title block).
              (headingUnitsSoFar === 0 && a.size >= 1.25 * body && b.size >= 1.25 * body));
          const headingGap = Math.max(1.45, looseGap) * Math.max(a.size, b.size);
          if (!(sameTier || titleMerge) || !(dy > 0 && dy <= headingGap || titleMerge)) break;
          if (ai.authorLevel !== undefined) {
            const am = a.spans[a.spans.length - 1]?.mcid;
            const bm = b.spans[0]?.mcid;
            if (am !== undefined && bm !== undefined && am !== bm) break;
          }
          grp.push(b);
          j++;
        }
        headingUnitsSoFar++;
        units.push({
          kind: 'heading',
          lines: grp,
          authorLevel: inf.authorLevel,
          outlineLevel: inf.outlineLevel,
          tierKey: inf.tierKey,
          boldBody: inf.boldBodyTier === true,
          level:
            inf.authorLevel ??
            inf.outlineLevel ??
            (inf.tierKey !== undefined ? (tierLevel.get(inf.tierKey) ?? 1) : 1),
        });
        i = j + 1;
        continue;
      }

      if (inf.list !== undefined) {
        const grp: VisualLine[] = [l];
        let j = i;
        while (j + 1 < lines.length) {
          const ni = info[j + 1] as LineInfo;
          if (ni.codeGroup !== undefined || ni.list !== undefined || isHeadingLine(j + 1)) break;
          const prev = lines[j] as VisualLine;
          const next = lines[j + 1] as VisualLine;
          if (next.rotated || !isListContinuation(prev, next, l, looseGap)) break;
          grp.push(next);
          j++;
        }
        units.push({ kind: 'item', lines: grp, marker: inf.list });
        i = j + 1;
        continue;
      }

      // Paragraph.
      const grp: VisualLine[] = [l];
      let j = i;
      let maxX1 = l.x1;
      while (j + 1 < lines.length) {
        const ni = info[j + 1] as LineInfo;
        if (ni.codeGroup !== undefined || ni.list !== undefined || isHeadingLine(j + 1)) break;
        const prev = lines[j] as VisualLine;
        const next = lines[j + 1] as VisualLine;
        if (next.rotated !== prev.rotated) break;
        // A tab-split glossary row (`2G` | `Second Generation`) is one entry.
        // The next row must not join it, or every 2–3 token gram disappears.
        if (sameBaselineTab(prev, next)) {
          grp.push(next);
          if (next.x1 > maxX1) maxX1 = next.x1;
          j++;
          continue;
        }
        if (grp.some((line, idx) => idx > 0 && sameBaselineTab(grp[idx - 1] as VisualLine, line))) break;
        if (isShortOutlineStub(prev) || isShortOutlineStub(next)) break;
        if (shortLabelLine(prev) || shortLabelLine(next)) break;
        const dy = next.y - prev.y;
        const alignedWrap =
          Math.abs(next.x0 - grp[0]!.x0) <= 0.35 * next.size &&
          !sentenceEnd(prev.text) &&
          next.text.length < 64;
        // Follow the page's own leading. Double-spaced body (ratio ≈ 2) still
        // splits on a blank line (ratio ≳ 3) and on a short sentence-final line.
        const maxParaGap =
          Math.max(alignedWrap ? 1.95 : 1.6, looseGap) * Math.max(prev.size, next.size);
        if (dy <= 0.2 * prev.size || dy > maxParaGap) break;
        if (Math.abs(next.size - prev.size) > 1.2) break;
        if (prev.role !== undefined && next.role !== undefined && prev.role !== next.role) break;
        if (startsNewParagraph(prev, next, grp, lines, j)) break;
        // Short, sentence-final previous line ends the paragraph.
        if (sentenceEnd(prev.text) && prev.x1 < maxX1 - 4 * prev.size) break;
        grp.push(next);
        if (next.x1 > maxX1) maxX1 = next.x1;
        j++;
      }
      units.push({ kind: 'para', lines: grp });
      i = j + 1;
    }
    unitsByPage.push(units);
  }

  // ---- Heading levels -------------------------------------------------------------------
  // Numbering depth (`2.1.1` → 3) is the author's own statement of nesting. Headings that share one font tier
  // but differ in numbering depth (every section title set in the same bold 13 pt) are spread over consecutive
  // levels, relative to the shallowest numbered heading of the tier.
  {
    const byTier = new Map<string, Array<{ u: HeadingUnit; depth: number }>>();
    for (const units of unitsByPage) {
      for (const u of units) {
        if (u.kind !== 'heading' || u.authorLevel !== undefined || u.outlineLevel !== undefined) continue;
        if (u.tierKey === undefined) continue;
        const depth = headingNumberDepth((u.lines[0] as VisualLine).text);
        if (depth === undefined) continue;
        const group = byTier.get(u.tierKey) ?? [];
        group.push({ u, depth });
        byTier.set(u.tierKey, group);
      }
    }
    for (const group of byTier.values()) {
      const minDepth = Math.min(...group.map((g) => g.depth));
      const maxDepth = Math.max(...group.map((g) => g.depth));
      if (group.length < 3 || maxDepth === minDepth) continue;
      for (const { u, depth } of group) u.level = Math.min(6, u.level + (depth - minDepth));
    }
  }
  let prevLevel = 0;
  for (const units of unitsByPage) {
    for (const u of units) {
      if (u.kind !== 'heading') continue;
      if (u.authorLevel !== undefined || u.outlineLevel !== undefined) {
        u.level = (u.authorLevel ?? u.outlineLevel) as number;
      } else {
        u.level = Math.max(1, Math.min(u.level, prevLevel + 1));
      }
      prevLevel = u.level;
    }
  }

  // ---- Pass 3: emit blocks -------------------------------------------------------------
  let headingsInferred = 0;
  let listsInferred = 0;
  let codeBlocksInferred = 0;
  const blocksByPage: PdfA11yBlockNode[][] = [];

  for (let p = 0; p < pages.length; p++) {
    const page = pages[p] as PdfA11yPageInput;
    const noteRefs = options.noteRefs?.[p];
    const units = unitsByPage[p] as Unit[];
    const blocks: PdfA11yBlockNode[] = [];
    let pendingItems: ItemUnit[] = [];

    const flushList = (): void => {
      if (pendingItems.length === 0) return;
      const items = pendingItems;
      pendingItems = [];
      const first = items[0] as ItemUnit;
      const startsX = items.map((u) => (u.lines[0] as VisualLine).x0).sort((a, b) => a - b);
      const tol = Math.max(3, 0.4 * (first.lines[0] as VisualLine).size);
      const clusters: number[] = [];
      for (const x of startsX) {
        if (clusters.length === 0 || x - (clusters[clusters.length - 1] as number) > tol) clusters.push(x);
      }
      const levelOf = (x: number): number => {
        let best = 0;
        let bestD = Infinity;
        clusters.forEach((c, idx) => {
          const d = Math.abs(c - x);
          if (d < bestD) {
            bestD = d;
            best = idx;
          }
        });
        return best;
      };
      const listItems: PdfA11yListItem[] = items.map((u) => {
        const l0 = u.lines[0] as VisualLine;
        const para = proseOf(u.lines, u.marker.prefixLen, noteRefs, page.links);
        const author = u.marker.author;
        return {
          level: levelOf(l0.x0),
          ...(u.marker.markerText !== '' ? { markerText: u.marker.markerText } : {}),
          inlines: para.nodes,
          text: para.text,
          provenance: provenance(
            u.lines,
            page.pageNumber,
            author ? 'author' : 'inferred',
            author ? 1 : 0.85,
            author ? 'struct-tree:LI' : 'list-marker',
          ),
        };
      });
      const allAuthor = items.every((u) => u.marker.author);
      const firstNumber = first.marker.number;
      const l0 = first.lines[0] as VisualLine;
      blocks.push({
        kind: 'list',
        ordered: first.marker.ordered,
        ...(first.marker.ordered && firstNumber !== undefined && firstNumber !== 1 ? { start: firstNumber } : {}),
        items: listItems,
        dir: l0.dir,
        provenance: provenance(
          items.flatMap((u) => u.lines),
          page.pageNumber,
          allAuthor ? 'author' : 'inferred',
          allAuthor ? 1 : 0.85,
          allAuthor ? 'struct-tree:L' : 'list-marker-group',
        ),
      });
      listsInferred += allAuthor ? 0 : 1;
    };

    for (const u of units) {
      if (u.kind === 'item') {
        const prev = pendingItems[pendingItems.length - 1];
        if (prev !== undefined) {
          const l0 = u.lines[0] as VisualLine;
          const baseX = (pendingItems[0]!.lines[0] as VisualLine).x0;
          const prevX = (prev.lines[0] as VisualLine).x0;
          const x = l0.x0;
          const sameKind = prev.marker.ordered === u.marker.ordered;
          const nested = x > baseX + 0.5 * l0.size;
          const prevNested = prevX > baseX + 0.5 * l0.size;
          const tol = Math.max(3, 0.35 * l0.size);
          // Mixed kinds only continue one container when nested deeper (e.g. 1. → • sub-bullets).
          if (!sameKind && !nested) flushList();
          // Sibling at margin after a nested sub-list starts a new `L` container (matches separate Word lists).
          if (prevNested && x <= baseX + tol && !nested) flushList();
        }
        pendingItems.push(u);
        continue;
      }
      flushList();
      if (u.kind === 'code') {
        blocks.push(buildCodeBlock(u.lines, page.pageNumber));
        codeBlocksInferred++;
      } else if (u.kind === 'heading') {
        const para = proseOf(u.lines, 0, noteRefs, page.links);
        const author = u.authorLevel !== undefined;
        const l0 = u.lines[0] as VisualLine;
        const ratio = l0.size / body;
        const confidence = author
          ? 1
          : u.boldBody
            ? 0.62
            : Math.min(0.95, 0.6 + Math.min(0.3, (ratio - 1) * 0.5) + (isLineAllBold(l0) ? 0.05 : 0));
        blocks.push({
          kind: 'heading',
          level: Math.max(1, Math.min(6, u.level)) as 1 | 2 | 3 | 4 | 5 | 6,
          text: para.text,
          inlines: para.nodes,
          dir: l0.dir,
          provenance: provenance(
            u.lines,
            page.pageNumber,
            author ? 'author' : u.outlineLevel !== undefined ? 'hybrid' : 'inferred',
            u.outlineLevel !== undefined ? 0.95 : confidence,
            author
              ? `struct-tree:${l0.role}`
              : u.outlineLevel !== undefined
                ? 'pdf-outline'
                : u.tierKey === NUMBERED_KEY
                ? 'numbered-section'
                : u.tierKey?.endsWith('|caps') === true
                ? 'caps-line-tier'
                : u.boldBody
                  ? 'bold-line-tier'
                  : 'font-tier-cluster',
          ),
        });
        if (!author) headingsInferred++;
      } else {
        const para = proseOf(u.lines, 0, noteRefs, page.links);
        if (para.text === '') continue;
        const l0 = u.lines[0] as VisualLine;
        const author = u.lines.every((l) => l.role === 'P');
        blocks.push({
          kind: 'paragraph',
          text: para.text,
          inlines: para.nodes,
          dir: l0.dir,
          provenance: provenance(
            u.lines,
            page.pageNumber,
            author ? 'author' : 'inferred',
            author ? 1 : 0.8,
            author ? 'struct-tree:P' : 'line-grouping',
          ),
        });
      }
    }
    flushList();
    blocksByPage.push(blocks);
  }

  // ---- Cross-page paragraph continuation -----------------------------------------------
  for (let p = 1; p < blocksByPage.length; p++) {
    const blocks = blocksByPage[p] as PdfA11yBlockNode[];
    const prevBlocks = blocksByPage[p - 1] as PdfA11yBlockNode[];
    const first = blocks[0];
    const prevLast = prevBlocks[prevBlocks.length - 1];
    if (first?.kind !== 'paragraph' || prevLast?.kind !== 'paragraph') continue;
    const prevText = prevLast.text.trim();
    const startsLower = /^\p{Ll}/u.test(first.text) || (isCjkChar(first.text.charAt(0)) && !sentenceEnd(prevText));
    if (startsLower && !sentenceEnd(prevText)) {
      blocks[0] = { ...first, continuedFromPrevPage: true };
    }
  }

  return { blocksByPage, headingsInferred, listsInferred, codeBlocksInferred, headingTiers };
}
