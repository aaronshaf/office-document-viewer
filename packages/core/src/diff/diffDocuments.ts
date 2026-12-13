import type { BlockNode, FlowDocumentIR, InlineNode, TableBlock } from '../ir/types.js';

export interface DiffToken {
  readonly kind: 'same' | 'ins' | 'del';
  readonly text: string;
}

export interface DiffBlock {
  readonly kind: 'unchanged' | 'added' | 'removed' | 'modified';
  readonly beforeText?: string;
  readonly afterText?: string;
  readonly headingLevel?: number;
  readonly tokens?: readonly DiffToken[];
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

const WORD_RE = /[\p{L}\p{N}]+/gu;
const MAX_DP_CELLS = 250_000;
const MODIFIED_SIMILARITY = 0.25;

interface PlainParagraph {
  readonly text: string;
  readonly headingLevel?: number;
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

function tableRowLines(table: TableBlock): string[] {
  const lines: string[] = [];
  for (const row of table.rows) {
    const cells = row.cells.map((cell) => blocksPlain(cell.blocks).replace(/\s+/g, ' ').trim());
    lines.push(cells.join(' | '));
  }
  return lines;
}

function extractParagraphs(doc: FlowDocumentIR): PlainParagraph[] {
  const out: PlainParagraph[] = [];
  for (const section of doc.sections) {
    walkBlocks(section.blocks, out);
  }
  return out;
}

function walkBlocks(blocks: readonly BlockNode[], out: PlainParagraph[]): void {
  for (const block of blocks) {
    if (block.kind === 'paragraph') {
      const text = finalInlineText(block.children).replace(/\s+/g, ' ').trim();
      if (text === '') continue;
      out.push({
        text,
        ...(block.headingLevel !== undefined ? { headingLevel: block.headingLevel } : {}),
      });
    } else if (block.kind === 'table') {
      for (const line of tableRowLines(block)) {
        if (line.trim() === '') continue;
        out.push({ text: line });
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
      segments.push({ kind: 'same', text: op.value, ...(heading !== undefined ? { headingLevel: heading } : {}) });
      ai += 1;
      bi += 1;
    } else if (op.kind === 'del') {
      const heading = beforeParas[ai]?.headingLevel;
      segments.push({ kind: 'del', text: op.value, ...(heading !== undefined ? { headingLevel: heading } : {}) });
      ai += 1;
    } else {
      const heading = afterParas[bi]?.headingLevel;
      segments.push({ kind: 'ins', text: op.value, ...(heading !== undefined ? { headingLevel: heading } : {}) });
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
        });
        nextIns = best + 1;
      } else {
        blocks.push({
          kind: 'removed',
          beforeText: dels[di]!.text,
          ...(dels[di]!.headingLevel !== undefined ? { headingLevel: dels[di]!.headingLevel } : {}),
        });
      }
    }
    while (nextIns < ins.length) {
      const rest = ins[nextIns]!;
      blocks.push({
        kind: 'added',
        afterText: rest.text,
        ...(rest.headingLevel !== undefined ? { headingLevel: rest.headingLevel } : {}),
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