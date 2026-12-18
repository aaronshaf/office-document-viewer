/**
 * Adapter: a directory of {pdf, gt-json} pairs (synthetic or arXiv) as a dump corpus.
 *
 * GT JSON is the round-trip A11yGroundTruth shape plus optional `blocks` (role + text + page)
 * and `formulas`. Heading convention matches matchLineGroundTruth titleMode=promote:
 * Word Title → h1; Word Heading N → h(N+1) when a Title exists.
 *
 * Shared with ML-F (ml/latex) if that branch lands the same module first — git fetch and reuse.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { LINE_ROLE_LABELS, isLineRoleLabel, type LineRoleLabel } from '../../../../packages/pdf-a11y/src/model/lineRoleLabels.js';
import {
  normalizeA11yText,
  stripListMarker,
  unionBodyGrams,
  type A11yBodyBlock,
  type A11yGroundTruth,
  type A11yHeading,
  type A11yListItem,
  type A11yTable,
} from './extractGroundTruth.js';
import {
  compactText,
  DocLineLabeler,
  TOC_LEADER_RE,
  type LineLabelContext,
  type LineLabelResult,
} from './matchLineGroundTruth.js';
export interface ExternalGtCandidate {
  readonly id: string;
  readonly file: string;
  readonly sourcePath: string;
  readonly gtPath: string;
}

export interface ExternalGtBlock {
  readonly role: string;
  readonly text: string;
  readonly page?: number | null;
  /** arXiv builder: TeX command the block came from (`section`, `chapter`, `paragraph`, ...). */
  readonly source?: string;
}

export interface ExternalGtJson {
  readonly id?: string;
  readonly bodyBlocks?: readonly (A11yBodyBlock & { readonly page?: number; readonly role?: string })[];
  readonly headings?: readonly A11yHeading[];
  readonly listItems?: readonly A11yListItem[];
  readonly tables?: readonly A11yTable[];
  readonly footnotes?: readonly string[];
  readonly codeBlocks?: readonly string[];
  readonly formulas?: readonly string[];
  readonly headerFooterTemplates?: readonly string[];
  readonly blocks?: readonly ExternalGtBlock[];
  readonly renderer?: string;
  readonly coverage?: number;
  readonly style?: unknown;
}

export interface LineLabeler {
  label(lineText: string, ctx?: LineLabelContext): LineLabelResult;
}

const LONG_LINE = 20;

// --- ML-N label audit: systematic matcher errors (see tools/validation/ml/README.md, "Label audit") ---------------
/** Exact matches of lines this short (or bare numbers) to table-cell / formula blocks are only trusted on the block's page. */
const SHORT_EXACT_MAX = 2;
const SHINGLE = 8;
const SHINGLE_MIN_LINE = 20;
const SHINGLE_MIN_HITS = 8;
const SHINGLE_COVERAGE = 0.5;
const SHINGLE_MAX_BLOCKS_PER_KEY = 6;
const FUZZY_ROLES: ReadonlySet<string> = new Set(['body', 'caption', 'list_item', 'footnote', 'code']);
const ARXIV_STAMP_RE = /^arxiv:\d{4}\.\d{4,5}(?:v\d+)?\s*\[/i;
/** Headings the class / BibTeX generates (never a `\section` in the source), so the TeX parser has no block for them. */
const BIB_HEADING_RE = /^(?:references?|bibliography|literature cited|works cited|references and notes)$/;
const GENERATED_HEADING_RE =
  /^(?:references?|bibliography|literature cited|works cited|references and notes|acknowledge?ments?|acknowledge?ments? and disclosure of funding|appendix|appendices|contents|table of contents|list of figures|list of tables)$/;
/** `[13] Author ...` / `13. Author ...` reference-list markers. */
const REF_MARKER_RE = /^\s*(?:\[\d{1,3}\]|\d{1,3}\.)\s+\S/;
const BULLET_RE = /^[\u2022\u25AA\u25CF\u25E6\u2023\u2219\u25A0]\s*\S/u;
/** Chapter / part / appendix prefixes the TeX source does not carry (`B.5 Proof`, `PART 1 - X`, `Appendix C. X`). */
const HEADING_NUMBER_RE =
  /^(?:(?:chapter|part|appendix|section)\s+(?:[ivxlcdm]+|\d+|[a-z])\b[\s.:\-\u2013\u2014)]*|(?:[a-z]|\d+|[ivxlcdm]+)(?:\.\d+)+\.?\s+|(?:[a-z]|\d+|[ivxlcdm]+)[.)]\s+|(?:[a-z]|\d+)\s+(?=[a-z]))/i;
// Citation / cross-reference strippers, same idea as latex_corpus/align.py (the TeX flattener drops `\cite`/`\ref`).
const CITE_NUM_RE = /\[\s*\d+(?:\s*[,\u2013-]\s*\d+)*\s*\]/g;
const CITE_FULL_RE = /[[(][^[\]()]{0,240}?(?:et al\.?|\b(?:19|20)\d\d[a-z]?)[^[\]()]{0,120}?[\])]/g;
const CITE_TAIL_RE = /[[(][^[\]()]*(?:et al\.?|\b(?:19|20)\d\d[a-z]?)[^[\]()]*$/;
const CITE_HEAD_RE = /^[^[\]()]*(?:et al\.?|\b(?:19|20)\d\d[a-z]?)[^[\]()]*[\])]/;
const REF_RE =
  /\b(?:Figures?|Figs?\.|Tables?|Sections?|Secs?\.|Eqs?\.|Equations?|Appendix|Appendices|Theorems?|Lemmas?|Algorithms?|Definitions?|Propositions?|Corollar(?:y|ies)|Chapters?|Listings?|Examples?|Remarks?|Assumptions?)\s*\(?[A-Z]?\d+(?:\.\d+)*[a-z]?(?:\s*(?:and|,|\u2013|-)\s*\(?[A-Z]?\d+(?:\.\d+)*[a-z]?)*\)?/g;

export function stripCitesAndRefs(text: string): string {
  let t = text.replace(CITE_NUM_RE, ' ');
  for (let i = 0; i < 3; i++) {
    const n = t.replace(CITE_FULL_RE, ' ');
    if (n === t) break;
    t = n;
  }
  return t.replace(CITE_TAIL_RE, ' ').replace(CITE_HEAD_RE, ' ').replace(REF_RE, ' ');
}

export function stripHeadingNumber(text: string): string {
  const n = normalizeA11yText(text);
  const out = n.replace(HEADING_NUMBER_RE, '');
  return out !== '' ? out : n;
}

function isHeadingLabel(label: string): boolean {
  return /^h[1-6]$/.test(label);
}

function mathLike(text: string): boolean {
  const letters = (text.match(/\p{L}/gu) ?? []).length;
  return text.length >= 8 && letters / text.length < 0.5;
}

function asLevel(n: unknown): 1 | 2 | 3 | 4 | 5 | 6 {
  const v = typeof n === 'number' ? n : 1;
  const c = Math.max(1, Math.min(6, Math.round(v)));
  return c as 1 | 2 | 3 | 4 | 5 | 6;
}

function templatesFromJson(raw: readonly string[] | undefined): RegExp[] {
  const out: RegExp[] = [];
  for (const s of raw ?? []) {
    if (typeof s !== 'string' || s === '') continue;
    try {
      out.push(new RegExp(s, 'i'));
    } catch {
      out.push(new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    }
  }
  return out;
}

/** Round-trip A11yGroundTruth (body4Grams filled; headerFooterTemplates as RegExp). */
export function a11yGroundTruthFromExternalJson(raw: ExternalGtJson): A11yGroundTruth {
  const bodyBlocks: A11yBodyBlock[] = (raw.bodyBlocks ?? []).map((b) => ({
    kind: b.kind,
    text: b.text,
    ...(b.isTitle === true ? { isTitle: true } : {}),
  }));
  const headings: A11yHeading[] = (raw.headings ?? []).map((h) => ({
    text: h.text,
    level: asLevel(h.level),
  }));
  const listItems: A11yListItem[] = (raw.listItems ?? []).map((it) => ({
    text: it.text,
    ordered: Boolean(it.ordered),
    level: typeof it.level === 'number' ? it.level : 0,
    listId: it.listId ?? 'list',
  }));
  const tables: A11yTable[] = (raw.tables ?? []).map((t) => ({
    cells: t.cells ?? [],
    adjacencies: t.adjacencies ?? [],
  }));
  const footnotes = [...(raw.footnotes ?? [])];
  const codeBlocks = [...(raw.codeBlocks ?? [])];
  return {
    bodyBlocks,
    body4Grams: unionBodyGrams(bodyBlocks.map((b) => b.text)),
    headings,
    listItems,
    tables,
    footnotes,
    codeBlocks,
    headerFooterTemplates: templatesFromJson(raw.headerFooterTemplates),
  };
}

interface RoleBlock {
  readonly text: string;
  readonly compact: string;
  readonly label: LineRoleLabel;
  readonly idx: number;
  /** 1-based page of the first PDF line the arXiv builder aligned to this block (absent when it never aligned). */
  readonly page?: number;
}

/**
 * Containment labeler over explicit {role, text} blocks (includes formula / caption / artifact).
 * Used when the JSON `blocks` array is present; otherwise DocLineLabeler on the round-trip shape.
 */
export class ExternalBlockLabeler implements LineLabeler {
  private readonly blocks: RoleBlock[];
  private readonly haystack: string;
  private readonly starts: number[];
  private readonly byCompact = new Map<string, RoleBlock[]>();
  private cursor = 0;
  private readonly fallback: DocLineLabeler;
  private readonly shingles = new Map<string, number[]>();
  /** Role of the document's top-level sectioning command (chapter > section): what generated headings get. */
  private readonly topHeadingRole: LineRoleLabel;
  /** True between a bibliography heading and the next heading: unmatched lines there are reference entries. */
  private inBibliography = false;

  constructor(raw: ExternalGtJson, gt: A11yGroundTruth) {
    this.fallback = new DocLineLabeler(gt);
    const blocks: RoleBlock[] = [];
    const src = raw.blocks ?? [];
    // The synthetic generator tags code blocks `role: 'other'` in `blocks` but lists them in `codeBlocks` /
    // `bodyBlocks[kind=code]`; align them with the `code` class (label-set v2).
    const codeCompact = new Set<string>();
    for (const t of raw.codeBlocks ?? []) codeCompact.add(compactText(t));
    for (const b of raw.bodyBlocks ?? []) if (b.kind === 'code') codeCompact.add(compactText(b.text));
    codeCompact.delete('');
    for (const b of src) {
      if (!isLineRoleLabel(b.role)) continue;
      const compact = compactText(b.text);
      if (compact === '') continue;
      const label: LineRoleLabel = b.role === 'other' && codeCompact.has(compact) ? 'code' : b.role;
      const rb: RoleBlock = {
        text: b.text,
        compact,
        label,
        idx: blocks.length,
        ...(typeof b.page === 'number' ? { page: b.page } : {}),
      };
      blocks.push(rb);
      const list = this.byCompact.get(compact) ?? [];
      list.push(rb);
      this.byCompact.set(compact, list);
    }
    this.blocks = blocks;
    const parts: string[] = [];
    this.starts = [];
    let offset = 0;
    for (const b of blocks) {
      this.starts.push(offset);
      parts.push(b.compact);
      offset += b.compact.length + 1;
    }
    this.haystack = parts.join('|');
    for (const b of blocks) {
      if (!FUZZY_ROLES.has(b.label) || b.compact.length < SHINGLE_MIN_LINE) continue;
      for (let i = 0; i + SHINGLE <= b.compact.length; i++) {
        const key = b.compact.slice(i, i + SHINGLE);
        const list = this.shingles.get(key);
        if (list === undefined) this.shingles.set(key, [b.idx]);
        else if (list.length < SHINGLE_MAX_BLOCKS_PER_KEY && list[list.length - 1] !== b.idx) list.push(b.idx);
      }
    }
    const roleOf = (source: string): LineRoleLabel | undefined => {
      const counts = new Map<LineRoleLabel, number>();
      for (const b of src) {
        if (b.source !== source || !isLineRoleLabel(b.role)) continue;
        counts.set(b.role, (counts.get(b.role) ?? 0) + 1);
      }
      return [...counts.entries()].sort((a, c) => c[1] - a[1])[0]?.[0];
    };
    this.topHeadingRole = roleOf('chapter') ?? roleOf('section') ?? 'h2';
  }

  /** Line text that a block can contain: citations and cross-references (dropped from the TeX text) removed. */
  private shingleMatch(lineText: string): RoleBlock | undefined {
    const stripped = normalizeA11yText(stripCitesAndRefs(lineText));
    if (mathLike(stripped)) return undefined;
    const c = compactText(stripped);
    const n = c.length - SHINGLE + 1;
    if (c.length < SHINGLE_MIN_LINE || n < SHINGLE_MIN_HITS) return undefined;
    const hits = new Map<number, number>();
    for (let i = 0; i < n; i++) {
      const list = this.shingles.get(c.slice(i, i + SHINGLE));
      if (list === undefined) continue;
      for (const idx of list) hits.set(idx, (hits.get(idx) ?? 0) + 1);
    }
    let best = 0;
    for (const v of hits.values()) if (v > best) best = v;
    if (best < SHINGLE_MIN_HITS || best / n < SHINGLE_COVERAGE) return undefined;
    let cands = [...hits.entries()].filter(([, v]) => v >= 0.9 * best).map(([idx]) => idx);
    if (REF_MARKER_RE.test(lineText)) {
      const items = cands.filter((idx) => this.blocks[idx]!.label === 'list_item');
      if (items.length > 0) cands = items;
    }
    return this.nearest(cands);
  }

  /** Short exact hits on table cells / formulas are page furniture or figure text unless the block lives on this page. */
  private shortExactOk(b: RoleBlock, v: string, ctx: LineLabelContext): boolean {
    if (v.length > SHORT_EXACT_MAX && !/^\d{1,4}$/.test(v)) return true;
    if (b.label !== 'table_cell' && b.label !== 'formula') return true;
    return b.page !== undefined && ctx.pageIndex !== undefined && b.page === ctx.pageIndex + 1;
  }

  private nearest(idxs: readonly number[]): RoleBlock | undefined {
    let best: RoleBlock | undefined;
    let bestD = Infinity;
    for (const idx of idxs) {
      const b = this.blocks[idx]!;
      const d = idx - this.cursor;
      const dist = d >= 0 ? d : -d * 2 + 1;
      if (dist < bestD) {
        bestD = dist;
        best = b;
      }
    }
    return best;
  }

  private hit(b: RoleBlock, reason: LineLabelResult['reason']): LineLabelResult {
    this.cursor = b.idx;
    return { label: b.label, matched: true, reason };
  }

  /** Compact-text containment anywhere (long lines) or near the cursor (short lines): the original external matcher. */
  private containedMatch(v: string): RoleBlock | undefined {
    if (v.length < 3) return undefined;
    const occ: number[] = [];
    let from = 0;
    while (occ.length < 40) {
      const at = this.haystack.indexOf(v, from);
      if (at < 0) break;
      let lo = 0;
      let hi = this.starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (this.starts[mid]! <= at) lo = mid;
        else hi = mid - 1;
      }
      occ.push(lo);
      from = at + 1;
    }
    if (occ.length === 0) return undefined;
    const near =
      v.length >= LONG_LINE ? occ : occ.filter((idx) => idx >= this.cursor - 3 && idx <= this.cursor + 10);
    return this.nearest(near.length > 0 ? near : occ);
  }

  private track(res: LineLabelResult, lineText: string): LineLabelResult {
    if (isHeadingLabel(res.label)) this.inBibliography = BIB_HEADING_RE.test(stripHeadingNumber(lineText));
    // A long line that a body / caption / code block explains is running text again (an appendix after the
    // references): the reference list is over.
    else if (this.inBibliography && res.matched && compactText(lineText).length >= 30 && /^(?:body|caption|code|footnote)$/.test(res.label)) {
      this.inBibliography = false;
    }
    return res;
  }

  private generatedHeading(lineText: string): boolean {
    const n = stripHeadingNumber(lineText).replace(/[^\p{L}\p{N} ]+/gu, '').replace(/\s+/g, ' ').trim();
    return n.length <= 45 && GENERATED_HEADING_RE.test(n);
  }

  label(lineText: string, ctx: LineLabelContext = {}): LineLabelResult {
    if (this.blocks.length === 0) return this.fallback.label(lineText, ctx);
    const v = compactText(lineText);
    if (v === '') return { label: 'artifact', matched: true, reason: 'empty' };
    if (ARXIV_STAMP_RE.test(lineText.trim())) return { label: 'artifact', matched: true, reason: 'artifact-template' };
    // TOC entries (`4.8 Tracking the change ....... 20`) are body paragraphs, never the headings they list; the
    // number / page-number stripping below would otherwise turn them into exact heading hits.
    if (TOC_LEADER_RE.test(lineText.trim())) return this.fallback.label(lineText, ctx);

    let exactBlock: RoleBlock | undefined;
    const exact = this.byCompact.get(v);
    if (exact !== undefined && exact.length > 0) {
      const ok = exact.filter((x) => this.shortExactOk(x, v, ctx));
      exactBlock = this.nearest(ok.map((x) => x.idx));
    }
    if (exactBlock !== undefined && isHeadingLabel(exactBlock.label)) return this.track(this.hit(exactBlock, 'exact'), lineText);

    // Generated headings (References, Acknowledgments, Contents, ...) have no source block: never a body line.
    if (this.generatedHeading(lineText)) {
      return this.track({ label: this.topHeadingRole, matched: true, reason: 'generated-heading' }, lineText);
    }
    if (exactBlock !== undefined) return this.track(this.hit(exactBlock, 'exact'), lineText);

    // Heading numbers the TeX source does not carry (`B.5 Proof of X`, `PART 1 - X`, `Appendix C. X`).
    const stripped = compactText(stripHeadingNumber(lineText));
    if (stripped !== v && stripped.length >= 4) {
      const cands = (this.byCompact.get(stripped) ?? []).filter((b) => isHeadingLabel(b.label));
      const b = this.nearest(cands.map((x) => x.idx));
      if (b !== undefined) return this.track(this.hit(b, 'exact'), lineText);
    }

    const contained = this.containedMatch(v);
    if (contained !== undefined) return this.track(this.hit(contained, 'contained'), lineText);
    const unmarked = compactText(stripListMarker(lineText));
    if (unmarked !== v && unmarked.length >= 8) {
      const c2 = this.containedMatch(unmarked);
      if (c2 !== undefined) return this.track(this.hit(c2, 'contained'), lineText);
    }

    const fuzzy = this.shingleMatch(lineText);
    if (fuzzy !== undefined) return this.track(this.hit(fuzzy, 'tokens'), lineText);

    // Page furniture inside the reference list (page numbers, running headers) keeps its artifact label: only lines
    // no ground-truth block explains become reference entries.
    const fb = this.fallback.label(lineText, ctx);
    if (!fb.matched && this.inBibliography) return { label: 'list_item', matched: true, reason: 'bibliography' };
    if (!fb.matched && BULLET_RE.test(lineText.trim())) return { label: 'list_item', matched: true, reason: 'bullet' };
    return this.track(fb, lineText);
  }
}

export function createExternalLineLabeler(raw: ExternalGtJson, gt: A11yGroundTruth): LineLabeler {
  if (raw.blocks !== undefined && raw.blocks.length > 0) {
    return new ExternalBlockLabeler(raw, gt);
  }
  return new DocLineLabeler(gt);
}

export function loadExternalGtJson(gtPath: string): ExternalGtJson {
  return JSON.parse(readFileSync(gtPath, 'utf8')) as ExternalGtJson;
}

/**
 * Pair `pdf/*.pdf` with `gt/*.json` (same stem), or sibling `name.pdf` + `name.json`.
 * `manifest.json` is ignored as a GT file.
 */
export function collectExternalGtCandidates(dir: string): ExternalGtCandidate[] {
  if (!existsSync(dir)) return [];
  const pdfDir = existsSync(join(dir, 'pdf')) ? join(dir, 'pdf') : dir;
  const gtDir = existsSync(join(dir, 'gt')) ? join(dir, 'gt') : dir;
  const pdfs = readdirSync(pdfDir).filter((f) => f.toLowerCase().endsWith('.pdf'));
  const out: ExternalGtCandidate[] = [];
  for (const file of pdfs.sort()) {
    const stem = basename(file, '.pdf');
    const gtPath = join(gtDir, `${stem}.json`);
    if (!existsSync(gtPath)) continue;
    out.push({
      id: stem,
      file,
      sourcePath: join(pdfDir, file),
      gtPath,
    });
  }
  return out;
}

export const EXTERNAL_GT_LABELS: readonly LineRoleLabel[] = LINE_ROLE_LABELS;
