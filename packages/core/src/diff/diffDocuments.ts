import type { BlockNode, FlowDocumentIR, InlineNode, TableBlock } from '../ir/types.js';

export interface DiffToken {
  readonly kind: 'same' | 'ins' | 'del';
  readonly text: string;
}

/** One table row of a table-derived diff block. Cells are the plain text of each cell, in column order. */
export interface DiffTableRow {
  readonly status: 'unchanged' | 'added' | 'removed' | 'modified';
  readonly baseCells?: readonly string[];
  readonly revisionCells?: readonly string[];
}

export interface DiffBlock {
  readonly kind: 'unchanged' | 'added' | 'removed' | 'modified';
  readonly beforeText?: string;
  readonly afterText?: string;
  readonly headingLevel?: number;
  readonly tokens?: readonly DiffToken[];
  /** `'table'` when the block is a table row (its text is the row's cells joined by ` | `). */
  readonly blockKind?: 'paragraph' | 'table';
  /** Index of the section (in the revision for added/unchanged/modified blocks, in the base for removed ones). */
  readonly sectionIndex?: number;
  /** Row-level detail for table blocks (one entry per diff block). */
  readonly tableRows?: readonly DiffTableRow[];
}

export interface DocumentDiffStats {
  readonly addedWords: number;
  readonly removedWords: number;
  readonly unchangedParagraphs: number;
  readonly modifiedParagraphs: number;
  readonly addedParagraphs: number;
  readonly removedParagraphs: number;
}

export interface DocumentDiff {
  readonly blocks: readonly DiffBlock[];
  readonly stats: DocumentDiffStats;
}

/** Result of {@link diffFlowDocuments}. */
export type DocumentDiffResult = DocumentDiff;

const WORD_RE = /[\p{L}\p{N}]+/gu;
const MAX_DP_CELLS = 250_000;
const MODIFIED_SIMILARITY = 0.25;

interface PlainParagraph {
  readonly text: string;
  readonly headingLevel?: number;
  readonly blockKind: 'paragraph' | 'table';
  readonly sectionIndex: number;
  /** Plain text of each cell (table rows only). */
  readonly cells?: readonly string[];
}

function countWords(text: string): number {
  const m = text.match(WORD_RE);
  return m === null ? 0 : m.length;
}

function finalInlineText(nodes: readonly InlineNode[]): string {
  let text = '';
  for (const n of nodes) {
    switch (n.kind) {
      case 'text':
        if (n.revision?.kind === 'del') break;
        text += n.text;
        break;
      case 'tab':
      case 'break':
        text += ' ';
        break;
      case 'hyperlink':
        text += finalInlineText(n.children);
        break;
      case 'ruby':
        text += finalInlineText(n.base);
        break;
      case 'math':
      case 'field':
        text += n.fallbackText;
        break;
      default:
        break;
    }
  }
  return text;
}

function blocksPlain(blocks: readonly BlockNode[]): string {
  const parts: string[] = [];
  for (const b of blocks) {
    if (b.kind === 'paragraph') {
      const t = finalInlineText(b.children).replace(/\s+/g, ' ').trim();
      if (t !== '') parts.push(t);
    } else if (b.kind === 'table') {
      parts.push(...tableRowLines(b));
    }
  }
  return parts.join('\n');
}

function tableRowCells(table: TableBlock): string[][] {
  return table.rows.map((row) => row.cells.map((cell) => blocksPlain(cell.blocks).replace(/\s+/g, ' ').trim()));
}

function tableRowLines(table: TableBlock): string[] {
  return tableRowCells(table).map((cells) => cells.join(' | '));
}

function extractParagraphs(doc: FlowDocumentIR): PlainParagraph[] {
  const out: PlainParagraph[] = [];
  doc.sections.forEach((section, sectionIndex) => {
    walkBlocks(section.blocks, out, sectionIndex);
  });
  return out;
}

function walkBlocks(blocks: readonly BlockNode[], out: PlainParagraph[], sectionIndex: number): void {
  for (const block of blocks) {
    if (block.kind === 'paragraph') {
      const text = finalInlineText(block.children).replace(/\s+/g, ' ').trim();
      if (text === '') continue;
      out.push({
        text,
        blockKind: 'paragraph',
        sectionIndex,
        ...(block.headingLevel !== undefined ? { headingLevel: block.headingLevel } : {}),
      });
    } else if (block.kind === 'table') {
      for (const cells of tableRowCells(block)) {
        const line = cells.join(' | ');
        if (line.trim() === '') continue;
        out.push({ text: line, blockKind: 'table', sectionIndex, cells });
      }
    }
  }
}

function trimCommonPrefixSuffix(
  a: readonly string[],
  b: readonly string[],
): { aMid: string[]; bMid: string[]; prefix: number; suffix: number } {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    aMid: a.slice(prefix, a.length - suffix),
    bMid: b.slice(prefix, b.length - suffix),
    prefix,
    suffix,
  };
}

type LcsOp = { readonly kind: 'same' | 'del' | 'ins'; readonly value: string };

function lcsParagraphOps(a: readonly string[], b: readonly string[]): LcsOp[] {
  const { aMid, bMid, prefix, suffix } = trimCommonPrefixSuffix(a, b);
  const ops: LcsOp[] = [];
  for (let i = 0; i < prefix; i++) ops.push({ kind: 'same', value: a[i]! });
  const midOps = lcsMiddle(aMid, bMid);
  ops.push(...midOps);
  for (let i = a.length - suffix; i < a.length; i++) ops.push({ kind: 'same', value: a[i]! });
  return ops;
}

function lcsMiddle(a: string[], b: string[]): LcsOp[] {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return b.map((value) => ({ kind: 'ins' as const, value }));
  if (m === 0) return a.map((value) => ({ kind: 'del' as const, value }));

  if (n * m > MAX_DP_CELLS) {
    return greedyParagraphDiff(a, b);
  }

  const dp = new Uint32Array((n + 1) * (m + 1));
  const stride = m + 1;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const idx = i * stride + j;
      if (a[i - 1] === b[j - 1]) dp[idx] = dp[(i - 1) * stride + (j - 1)]! + 1;
      else dp[idx] = Math.max(dp[(i - 1) * stride + j]!, dp[i * stride + (j - 1)]!);
    }
  }

  const ops: LcsOp[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
      ops.push({ kind: 'same', value: a[i - 1]! });
      i -= 1;
      j -= 1;
    } else if (j > 0 && (i === 0 || dp[(i) * stride + (j - 1)]! >= dp[(i - 1) * stride + j]!)) {
      ops.push({ kind: 'ins', value: b[j - 1]! });
      j -= 1;
    } else {
      ops.push({ kind: 'del', value: a[i - 1]! });
      i -= 1;
    }
  }
  ops.reverse();
  return ops;
}

function greedyParagraphDiff(a: string[], b: string[]): LcsOp[] {
  const ops: LcsOp[] = [];
  const used = new Set<number>();
  for (const line of a) {
    const idx = b.findIndex((x, i) => !used.has(i) && x === line);
    if (idx >= 0) {
      used.add(idx);
      ops.push({ kind: 'same', value: line });
    } else {
      ops.push({ kind: 'del', value: line });
    }
  }
  for (let i = 0; i < b.length; i++) {
    if (!used.has(i)) ops.push({ kind: 'ins', value: b[i]! });
  }
  return ops;
}

function wordSet(text: string): Set<string> {
  const words = text.match(WORD_RE);
  return new Set(words ?? []);
}

function jaccard(a: string, b: string): number {
  const sa = wordSet(a);
  const sb = wordSet(b);
  if (sa.size === 0 && sb.size === 0) return 1;
  let inter = 0;
  for (const w of sa) if (sb.has(w)) inter += 1;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 0 : inter / union;
}

/** Tokenize keeping words, whitespace, and punctuation runs for lossless reconstruction. */
function tokenizeWords(text: string): string[] {
  const tokens: string[] = [];
  const re = /[\p{L}\p{N}]+|\s+|[^\p{L}\p{N}\s]+/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) tokens.push(m[0]!);
  return tokens;
}

function wordLcsTokens(before: string, after: string): DiffToken[] {
  const a = tokenizeWords(before);
  const bTok = tokenizeWords(after);
  const n = a.length;
  const m = bTok.length;

  if (n * m > MAX_DP_CELLS) {
    return simpleWordDiff(before, after);
  }

  const dp = new Uint32Array((n + 1) * (m + 1));
  const stride = m + 1;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const idx = i * stride + j;
      if (a[i - 1] === bTok[j - 1]) dp[idx] = dp[(i - 1) * stride + (j - 1)]! + 1;
      else dp[idx] = Math.max(dp[(i - 1) * stride + j]!, dp[i * stride + (j - 1)]!);
    }
  }

  const raw: DiffToken[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === bTok[j - 1]) {
      raw.push({ kind: 'same', text: a[i - 1]! });
      i -= 1;
      j -= 1;
    } else if (j > 0 && (i === 0 || dp[i * stride + (j - 1)]! >= dp[(i - 1) * stride + j]!)) {
      raw.push({ kind: 'ins', text: bTok[j - 1]! });
      j -= 1;
    } else {
      raw.push({ kind: 'del', text: a[i - 1]! });
      i -= 1;
    }
  }
  raw.reverse();
  return coalesceTokens(raw);
}

function simpleWordDiff(before: string, after: string): DiffToken[] {
  if (before === after) return [{ kind: 'same', text: before }];
  return [
    { kind: 'del', text: before },
    { kind: 'ins', text: after },
  ];
}

function coalesceTokens(tokens: DiffToken[]): DiffToken[] {
  const out: DiffToken[] = [];
  for (const t of tokens) {
    const last = out[out.length - 1];
    if (last !== undefined && last.kind === t.kind) {
      out[out.length - 1] = { kind: t.kind, text: last.text + t.text };
    } else {
      out.push(t);
    }
  }
  return out;
}

interface RawSegment {
  readonly kind: 'same' | 'del' | 'ins';
  readonly text: string;
  readonly headingLevel?: number;
  readonly before?: PlainParagraph;
  readonly after?: PlainParagraph;
}

type BlockKind = DiffBlock['kind'];

/** `blockKind` / `sectionIndex` / `tableRows` carried over from the paragraphs a diff block was built from. */
function blockExtras(status: BlockKind, before: PlainParagraph | undefined, after: PlainParagraph | undefined): Pick<DiffBlock, 'blockKind' | 'sectionIndex' | 'tableRows'> {
  const anchor = status === 'removed' ? before : (after ?? before);
  if (anchor === undefined) return {};
  const isTable = (before === undefined || before.blockKind === 'table') && (after === undefined || after.blockKind === 'table') && anchor.blockKind === 'table';
  if (!isTable) return { blockKind: 'paragraph', sectionIndex: anchor.sectionIndex };
  const row: DiffTableRow = {
    status,
    ...(before?.cells !== undefined ? { baseCells: before.cells } : {}),
    ...(after?.cells !== undefined ? { revisionCells: after.cells } : {}),
  };
  return { blockKind: 'table', sectionIndex: anchor.sectionIndex, tableRows: [row] };
}

function opsToSegments(
  ops: LcsOp[],
  beforeParas: readonly PlainParagraph[],
  afterParas: readonly PlainParagraph[],
): RawSegment[] {
  const segments: RawSegment[] = [];
  let ai = 0;
  let bi = 0;
  for (const op of ops) {
    if (op.kind === 'same') {
      const heading = beforeParas[ai]?.headingLevel ?? afterParas[bi]?.headingLevel;
      segments.push({
        kind: 'same',
        text: op.value,
        ...(heading !== undefined ? { headingLevel: heading } : {}),
        ...(beforeParas[ai] !== undefined ? { before: beforeParas[ai]! } : {}),
        ...(afterParas[bi] !== undefined ? { after: afterParas[bi]! } : {}),
      });
      ai += 1;
      bi += 1;
    } else if (op.kind === 'del') {
      const heading = beforeParas[ai]?.headingLevel;
      segments.push({
        kind: 'del',
        text: op.value,
        ...(heading !== undefined ? { headingLevel: heading } : {}),
        ...(beforeParas[ai] !== undefined ? { before: beforeParas[ai]! } : {}),
      });
      ai += 1;
    } else {
      const heading = afterParas[bi]?.headingLevel;
      segments.push({
        kind: 'ins',
        text: op.value,
        ...(heading !== undefined ? { headingLevel: heading } : {}),
        ...(afterParas[bi] !== undefined ? { after: afterParas[bi]! } : {}),
      });
      bi += 1;
    }
  }
  return segments;
}

function buildBlocks(beforeParas: readonly PlainParagraph[], afterParas: readonly PlainParagraph[]): DiffBlock[] {
  const beforeTexts = beforeParas.map((p) => p.text);
  const afterTexts = afterParas.map((p) => p.text);
  const ops = lcsParagraphOps(beforeTexts, afterTexts);
  const segments = opsToSegments(ops, beforeParas, afterParas);
  const blocks: DiffBlock[] = [];
  let i = 0;
  while (i < segments.length) {
    const s = segments[i]!;
    if (s.kind === 'same') {
      blocks.push({
        kind: 'unchanged',
        beforeText: s.text,
        afterText: s.text,
        ...(s.headingLevel !== undefined ? { headingLevel: s.headingLevel } : {}),
        ...blockExtras('unchanged', s.before, s.after),
      });
      i += 1;
      continue;
    }
    const dels: RawSegment[] = [];
    const ins: RawSegment[] = [];
    while (i < segments.length && segments[i]!.kind === 'del') {
      dels.push(segments[i]!);
      i += 1;
    }
    while (i < segments.length && segments[i]!.kind === 'ins') {
      ins.push(segments[i]!);
      i += 1;
    }

    // Order-preserving monotonic pairing: guarantees both `before` (dels) and `after` (ins)
    // reconstruct docA and docB in exact reading order.
    let nextIns = 0;
    for (let di = 0; di < dels.length; di++) {
      let best = -1;
      let bestScore = MODIFIED_SIMILARITY;
      for (let ii = nextIns; ii < ins.length; ii++) {
        const score = jaccard(dels[di]!.text, ins[ii]!.text);
        if (score >= bestScore) {
          bestScore = score;
          best = ii;
        }
      }
      if (best >= 0) {
        while (nextIns < best) {
          const skipped = ins[nextIns]!;
          blocks.push({
            kind: 'added',
            afterText: skipped.text,
            ...(skipped.headingLevel !== undefined ? { headingLevel: skipped.headingLevel } : {}),
            ...blockExtras('added', undefined, skipped.after),
          });
          nextIns += 1;
        }
        const d = dels[di]!;
        const n = ins[best]!;
        const tokens = wordLcsTokens(d.text, n.text);
        blocks.push({
          kind: 'modified',
          beforeText: d.text,
          afterText: n.text,
          tokens,
          ...(d.headingLevel !== undefined
            ? { headingLevel: d.headingLevel }
            : n.headingLevel !== undefined
              ? { headingLevel: n.headingLevel }
              : {}),
          ...blockExtras('modified', d.before, n.after),
        });
        nextIns = best + 1;
      } else {
        blocks.push({
          kind: 'removed',
          beforeText: dels[di]!.text,
          ...(dels[di]!.headingLevel !== undefined ? { headingLevel: dels[di]!.headingLevel } : {}),
          ...blockExtras('removed', dels[di]!.before, undefined),
        });
      }
    }
    while (nextIns < ins.length) {
      const rest = ins[nextIns]!;
      blocks.push({
        kind: 'added',
        afterText: rest.text,
        ...(rest.headingLevel !== undefined ? { headingLevel: rest.headingLevel } : {}),
        ...blockExtras('added', undefined, rest.after),
      });
      nextIns += 1;
    }
  }
  return blocks;
}

function computeStats(blocks: readonly DiffBlock[]): DocumentDiffStats {
  let addedWords = 0;
  let removedWords = 0;
  let unchangedParagraphs = 0;
  let modifiedParagraphs = 0;
  let addedParagraphs = 0;
  let removedParagraphs = 0;

  for (const b of blocks) {
    switch (b.kind) {
      case 'unchanged':
        unchangedParagraphs += 1;
        break;
      case 'added':
        addedParagraphs += 1;
        addedWords += countWords(b.afterText ?? '');
        break;
      case 'removed':
        removedParagraphs += 1;
        removedWords += countWords(b.beforeText ?? '');
        break;
      case 'modified':
        modifiedParagraphs += 1;
        if (b.tokens !== undefined) {
          for (const t of b.tokens) {
            if (t.kind === 'ins') addedWords += countWords(t.text);
            else if (t.kind === 'del') removedWords += countWords(t.text);
          }
        } else {
          addedWords += countWords(b.afterText ?? '');
          removedWords += countWords(b.beforeText ?? '');
        }
        break;
      default:
        break;
    }
  }

  return {
    addedWords,
    removedWords,
    unchangedParagraphs,
    modifiedParagraphs,
    addedParagraphs,
    removedParagraphs,
  };
}

export function diffFlowDocuments(before: FlowDocumentIR, after: FlowDocumentIR): DocumentDiff {
  const beforeParas = extractParagraphs(before);
  const afterParas = extractParagraphs(after);
  const blocks = buildBlocks(beforeParas, afterParas);
  const stats = computeStats(blocks);
  return { blocks, stats };
}

// ---------------------------------------------------------------------------
// Redline HTML report
// ---------------------------------------------------------------------------

export interface DiffHtmlReportOptions {
  readonly baseTitle?: string;
  readonly revisionTitle?: string;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function tokensHtml(tokens: readonly DiffToken[]): string {
  return tokens
    .map((t) => {
      const text = escapeHtml(t.text);
      if (t.kind === 'ins') return `<ins>${text}</ins>`;
      if (t.kind === 'del') return `<del>${text}</del>`;
      return text;
    })
    .join('');
}

function cellHtml(base: string | undefined, revision: string | undefined, status: DiffTableRow['status']): string {
  if (status === 'added') return escapeHtml(revision ?? '');
  if (status === 'removed') return `<del>${escapeHtml(base ?? '')}</del>`;
  if (base === undefined || revision === undefined || base === revision) return escapeHtml(revision ?? base ?? '');
  return tokensHtml(wordLcsTokens(base, revision));
}

function tableRowHtml(row: DiffTableRow): string {
  const base = row.baseCells ?? [];
  const revision = row.revisionCells ?? [];
  const cols = Math.max(base.length, revision.length);
  const cells: string[] = [];
  for (let i = 0; i < cols; i++) {
    cells.push(`<td>${cellHtml(base[i], revision[i], row.status)}</td>`);
  }
  return `<tr class="row-${row.status}">${cells.join('')}</tr>`;
}

function blockHtml(block: DiffBlock): string {
  const level = block.headingLevel !== undefined ? Math.min(6, Math.max(1, Math.trunc(block.headingLevel))) : undefined;
  const tag = level !== undefined ? `h${level}` : 'p';
  let inner: string;
  switch (block.kind) {
    case 'unchanged':
      inner = escapeHtml(block.afterText ?? block.beforeText ?? '');
      break;
    case 'added':
      inner = `<ins>${escapeHtml(block.afterText ?? '')}</ins>`;
      break;
    case 'removed':
      inner = `<del>${escapeHtml(block.beforeText ?? '')}</del>`;
      break;
    default:
      inner = block.tokens !== undefined ? tokensHtml(block.tokens) : `<del>${escapeHtml(block.beforeText ?? '')}</del><ins>${escapeHtml(block.afterText ?? '')}</ins>`;
      break;
  }
  return `<${tag} class="block block-${block.kind}">${inner}</${tag}>`;
}

const REPORT_CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1d2327;--muted:#5c6770;--line:#d8dee3;--card:#f6f8fa;--ins-bg:#d6f5dc;--ins-fg:#0b5d1e;--del-bg:#fddcdc;--del-fg:#8a1c1c;--mod-bg:#fff4cc}
@media (prefers-color-scheme:dark){:root{--bg:#14181c;--fg:#e6e9ec;--muted:#9aa5ae;--line:#2f3a43;--card:#1c2228;--ins-bg:#14391f;--ins-fg:#8be3a0;--del-bg:#4a1c1c;--del-fg:#ff9d9d;--mod-bg:#3d3414}}
*{box-sizing:border-box}
body{margin:0;padding:24px 16px;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:860px;margin:0 auto}
h1.report-title{font-size:1.5rem;margin:0 0 4px}
.subtitle{color:var(--muted);margin:0 0 20px}
.telemetry{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:0 0 24px;padding:0;list-style:none}
.telemetry li{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px}
.telemetry .value{display:block;font-size:1.4rem;font-weight:650;font-variant-numeric:tabular-nums}
.telemetry .label{color:var(--muted);font-size:.8rem}
.legend{margin:0 0 20px;color:var(--muted);font-size:.9rem}
ins{background:var(--ins-bg);color:var(--ins-fg);text-decoration:none;border-radius:2px;padding:0 1px}
del{background:var(--del-bg);color:var(--del-fg);text-decoration:line-through;border-radius:2px;padding:0 1px}
.block{margin:0 0 .7em;padding-left:10px;border-left:3px solid transparent;overflow-wrap:anywhere}
.block-added{border-left-color:var(--ins-fg)}
.block-removed{border-left-color:var(--del-fg)}
.block-modified{border-left-color:#d9a400;background:var(--mod-bg)}
table.redline{border-collapse:collapse;width:100%;margin:0 0 1em;font-size:.95rem}
table.redline td{border:1px solid var(--line);padding:4px 8px;vertical-align:top;overflow-wrap:anywhere}
tr.row-added td{background:var(--ins-bg)}
tr.row-removed td{background:var(--del-bg)}
tr.row-modified td{background:var(--mod-bg)}
.empty{color:var(--muted);font-style:italic}
@media print{body{padding:0;background:#fff;color:#000;font-size:11pt}main{max-width:none}.telemetry li{break-inside:avoid}table.redline,.block{break-inside:avoid}ins{background:none;color:#0b5d1e;text-decoration:underline}del{background:none;color:#8a1c1c}tr.row-added td,tr.row-removed td,tr.row-modified td,.block-modified{background:none}}
`;

/**
 * Renders a diff as a self-contained redline HTML document: summary telemetry, then the document in reading order with
 * insertions (`<ins>`), deletions (`<del>`) and row-aligned table changes. All text is HTML-escaped; the page contains
 * no scripts, no external resources, and carries a locked-down CSP.
 */
export function exportDiffToHtmlReport(diff: DocumentDiffResult, options: DiffHtmlReportOptions = {}): string {
  const baseTitle = options.baseTitle ?? 'Base document';
  const revisionTitle = options.revisionTitle ?? 'Revision';
  const { stats } = diff;

  const body: string[] = [];
  let pendingRows: string[] = [];
  const flushTable = (): void => {
    if (pendingRows.length === 0) return;
    body.push(`<table class="redline"><tbody>${pendingRows.join('')}</tbody></table>`);
    pendingRows = [];
  };
  let tableSection: number | undefined;
  for (const block of diff.blocks) {
    if (block.blockKind === 'table' && block.tableRows !== undefined && block.tableRows.length > 0) {
      if (tableSection !== undefined && block.sectionIndex !== tableSection) flushTable();
      tableSection = block.sectionIndex;
      for (const row of block.tableRows) pendingRows.push(tableRowHtml(row));
      continue;
    }
    flushTable();
    tableSection = undefined;
    body.push(blockHtml(block));
  }
  flushTable();

  const changedBlocks = diff.blocks.filter((b) => b.kind !== 'unchanged').length;
  const density = diff.blocks.length === 0 ? 0 : Math.round((changedBlocks / diff.blocks.length) * 1000) / 10;
  const telemetry: ReadonlyArray<readonly [string, number | string]> = [
    ['Words added', stats.addedWords],
    ['Words removed', stats.removedWords],
    ['Paragraphs added', stats.addedParagraphs],
    ['Paragraphs removed', stats.removedParagraphs],
    ['Paragraphs modified', stats.modifiedParagraphs],
    ['Paragraphs unchanged', stats.unchangedParagraphs],
    ['Change density', `${density}%`],
  ];
  const cards = telemetry.map(([label, value]) => `<li><span class="value">${escapeHtml(String(value))}</span><span class="label">${escapeHtml(label)}</span></li>`).join('');

  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">",
    `<title>${escapeHtml(`Redline: ${baseTitle} → ${revisionTitle}`)}</title>`,
    `<style>${REPORT_CSS}</style>`,
    '</head>',
    '<body>',
    '<main>',
    '<h1 class="report-title">Redline comparison</h1>',
    `<p class="subtitle">${escapeHtml(baseTitle)} → ${escapeHtml(revisionTitle)}</p>`,
    `<ul class="telemetry">${cards}</ul>`,
    '<p class="legend"><ins>Inserted</ins> · <del>Deleted</del></p>',
    body.length === 0 ? '<p class="empty">Both documents are empty.</p>' : body.join('\n'),
    '</main>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
