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
  readonly page?: number;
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
      const rb: RoleBlock = { text: b.text, compact, label, idx: blocks.length };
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

  label(lineText: string, ctx: LineLabelContext = {}): LineLabelResult {
    if (this.blocks.length === 0) return this.fallback.label(lineText, ctx);
    const v = compactText(lineText);
    if (v === '') return { label: 'artifact', matched: true, reason: 'empty' };

    const exact = this.byCompact.get(v);
    if (exact !== undefined && exact.length > 0) {
      const b = this.nearest(exact.map((x) => x.idx));
      if (b !== undefined) return this.hit(b, 'exact');
    }
    if (v.length >= 3) {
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
      if (occ.length > 0) {
        const near =
          v.length >= LONG_LINE
            ? occ
            : occ.filter((idx) => idx >= this.cursor - 3 && idx <= this.cursor + 10);
        const pick = this.nearest(near.length > 0 ? near : occ);
        if (pick !== undefined) return this.hit(pick, 'contained');
      }
    }
    return this.fallback.label(lineText, ctx);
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
