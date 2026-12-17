/**
 * Non-gameable PDF accessibility metrics. Body 4-gram recall is a hard gate:
 * anything below 0.98 clamps the composite score to 0, as does a PUA codepoint
 * in a predicted figure or label.
 */
import { dehyphenateProseJoin } from '../../../../packages/pdf-a11y/src/scripts.js';
import type {
  PdfA11yBlockNode,
  PdfA11yDocument,
  PdfA11yInlineNode,
  PdfA11yTableRow,
} from '../../../../packages/pdf-a11y/src/types.js';

import {
  normalizeA11yText,
  stripListMarker,
  tokenizeA11yText,
  unionBodyGrams,
  type A11yGroundTruth,
  type A11yHeading,
  type A11yListItem as GtListItem,
  type A11yTableAdjacency,
} from './extractGroundTruth.js';

/** Hard `R_body` floor. Predictions that drop body 4-grams below this score 0. */
export const BODY_PRESERVATION_FLOOR = 0.98;
const HEADING_IOU = 0.8;
const LIST_IOU = 0.8;
const BODY_ALIGN_IOU = 0.7;
const NOTE_IOU = 0.8;
const PUA_RE = /[\uE000-\uF8FF]/u;
const PAGE_NUMBER_RE = /^(?:page\s+)?(?:\d+|[ivxlcdm]+)(?:\s*(?:\/|of)\s*(?:\d+|[ivxlcdm]+))?$/i;
const SECTION_NUMBER_RE =
  /^(?:chapter\s+\d+[.:]?\s+|section\s+\d+(?:\.\d+)*[.:]?\s+|(?:[ivxlcdm]+|\d+(?:\.\d+)*|[a-z])[.)]?\s+)/;

export interface A11yMetrics {
  readonly bodyPreservation: number;
  readonly artifactFalsePositiveRate: number;
  readonly readingOrderTau: number;
  readonly headingF1: number;
  readonly headingLevelAcc: number;
  readonly hierarchyValidRate: number;
  readonly listF1: number;
  readonly tableF1: number;
  readonly footnoteF1: number;
  readonly codeF1: number;
  readonly figurePuaClean: boolean;
  readonly compositeScore: number;
}

export interface MatchPair {
  readonly gtIndex: number;
  readonly predIndex: number;
  readonly score: number;
}

export function tokenIoU(a: string, b: string): number {
  const aTok = new Set(tokenizeA11yText(a));
  const bTok = new Set(tokenizeA11yText(b));
  if (aTok.size === 0 && bTok.size === 0) return 1;
  if (aTok.size === 0 || bTok.size === 0) return 0;
  let inter = 0;
  for (const t of aTok) if (bTok.has(t)) inter += 1;
  return inter / (aTok.size + bTok.size - inter);
}

/** Strips a leading outline/section number only when non-empty text remains. */
export function stripSectionNumber(text: string): string {
  const n = normalizeA11yText(text);
  const stripped = n.replace(SECTION_NUMBER_RE, '');
  return stripped !== '' ? stripped : n;
}

function headingTextSimilarity(gtText: string, predText: string): number {
  return Math.max(tokenIoU(gtText, predText), tokenIoU(stripSectionNumber(gtText), stripSectionNumber(predText)));
}

export function f1FromCounts(tp: number, fp: number, fn: number): number {
  if (tp === 0 && fp === 0 && fn === 0) return 1;
  const precision = tp + fp === 0 ? 0 : tp / (tp + fp);
  const recall = tp + fn === 0 ? 0 : tp / (tp + fn);
  if (precision + recall === 0) return 0;
  return (2 * precision * recall) / (precision + recall);
}

export function greedyBipartiteMatch<T, U>(
  gt: readonly T[],
  pred: readonly U[],
  score: (a: T, b: U) => number,
  threshold: number,
): readonly MatchPair[] {
  const pairs: MatchPair[] = [];
  for (let gi = 0; gi < gt.length; gi++) {
    for (let pi = 0; pi < pred.length; pi++) {
      const s = score(gt[gi]!, pred[pi]!);
      if (s >= threshold) pairs.push({ gtIndex: gi, predIndex: pi, score: s });
    }
  }
  pairs.sort((a, b) => b.score - a.score || a.gtIndex - b.gtIndex || a.predIndex - b.predIndex);
  const usedGt = new Set<number>();
  const usedPred = new Set<number>();
  const matches: MatchPair[] = [];
  for (const pair of pairs) {
    if (usedGt.has(pair.gtIndex) || usedPred.has(pair.predIndex)) continue;
    usedGt.add(pair.gtIndex);
    usedPred.add(pair.predIndex);
    matches.push(pair);
  }
  return matches;
}

function inlineBodyPlainText(inlines: readonly PdfA11yInlineNode[]): string {
  let out = '';
  for (const node of inlines) {
    if (node.kind === 'note-ref') {
      if (out.length > 0 && !/\s$/.test(out)) out += ' ';
      continue;
    }
    if (node.kind === 'text' || node.kind === 'link') out += node.text;
  }
  return out;
}

function blockPlainText(block: PdfA11yBlockNode): string {
  switch (block.kind) {
    case 'heading':
    case 'paragraph':
      if (block.inlines.some((n) => n.kind === 'note-ref')) {
        return inlineBodyPlainText(block.inlines);
      }
      return block.text;
    case 'code-block':
    case 'footnote':
      return block.text;
    case 'list':
      return block.items.map((item) => stripListMarker(item.text, item.markerText)).join(' ');
    case 'table':
      return block.rows.flatMap((row) => row.cells.map((c) => c.text)).join(' ');
    case 'figure':
      return [block.alt, block.caption ?? ''].join(' ');
    case 'formula':
      return block.ariaLabel;
    default:
      return '';
  }
}

function predContentBlocks(pred: PdfA11yDocument): { readonly kind: string; readonly text: string }[] {
  const out: { kind: string; text: string }[] = [];
  for (const page of pred.pages) {
    for (const block of page.blocks) {
      if (block.kind === 'footnote' || block.kind === 'figure' || block.kind === 'formula') continue;
      if (block.kind === 'list') {
        for (const item of block.items) {
          const text = normalizeA11yText(stripListMarker(item.text, item.markerText));
          if (text !== '') out.push({ kind: 'list', text });
        }
        continue;
      }
      const text = normalizeA11yText(blockPlainText(block));
      if (text === '') continue;
      if (block.kind === 'heading') out.push({ kind: 'heading', text });
      else if (block.kind === 'table') out.push({ kind: 'table', text });
      else if (block.kind === 'code-block') out.push({ kind: 'code', text });
      else out.push({ kind: 'paragraph', text });
    }
  }
  return out;
}

function predHeadings(pred: PdfA11yDocument): A11yHeading[] {
  const out: A11yHeading[] = [];
  for (const page of pred.pages) {
    for (const block of page.blocks) {
      if (block.kind !== 'heading') continue;
      const text = normalizeA11yText(block.text);
      if (text === '') continue;
      out.push({ text, level: block.level });
    }
  }
  return out;
}

interface PredListItem {
  readonly text: string;
  readonly ordered: boolean;
  readonly container: number;
}

function predListItems(pred: PdfA11yDocument): PredListItem[] {
  const out: PredListItem[] = [];
  let container = 0;
  for (const page of pred.pages) {
    for (const block of page.blocks) {
      if (block.kind !== 'list') continue;
      for (const item of block.items) {
        const text = normalizeA11yText(stripListMarker(item.text, item.markerText));
        if (text === '') continue;
        out.push({ text, ordered: block.ordered, container });
      }
      container += 1;
    }
  }
  return out;
}

function predTables(pred: PdfA11yDocument): A11yTableAdjacency[][] {
  const out: A11yTableAdjacency[][] = [];
  for (const page of pred.pages) {
    for (const block of page.blocks) {
      if (block.kind !== 'table') continue;
      out.push(tableRowAdjacencies(block.rows));
    }
  }
  return out;
}

export function tableRowAdjacencies(rows: readonly PdfA11yTableRow[]): A11yTableAdjacency[] {
  const cells: { row: number; col: number; text: string; isHeader: boolean }[] = [];
  rows.forEach((row, r) => {
    let c = 0;
    for (const cell of row.cells) {
      const colSpan = Math.max(1, cell.colSpan ?? 1);
      cells.push({
        row: r,
        col: c,
        text: normalizeA11yText(cell.text),
        isHeader: cell.isHeader || row.isHeaderRow,
      });
      c += colSpan;
    }
  });
  const byRow = new Map<number, typeof cells>();
  const byCol = new Map<number, typeof cells>();
  for (const cell of cells) {
    const row = byRow.get(cell.row) ?? [];
    row.push(cell);
    byRow.set(cell.row, row);
    const col = byCol.get(cell.col) ?? [];
    col.push(cell);
    byCol.set(cell.col, col);
  }
  const pairs: A11yTableAdjacency[] = [];
  for (const row of byRow.values()) {
    row.sort((a, b) => a.col - b.col);
    for (let i = 0; i + 1 < row.length; i++) {
      const a = row[i]!;
      const b = row[i + 1]!;
      pairs.push({ a: a.text, b: b.text, dir: 'east', isHeaderA: a.isHeader });
    }
  }
  for (const col of byCol.values()) {
    col.sort((a, b) => a.row - b.row);
    for (let i = 0; i + 1 < col.length; i++) {
      const a = col[i]!;
      const b = col[i + 1]!;
      pairs.push({ a: a.text, b: b.text, dir: 'south', isHeaderA: a.isHeader });
    }
  }
  return pairs;
}

function predFootnotes(pred: PdfA11yDocument): string[] {
  const out: string[] = [];
  for (const page of pred.pages) {
    for (const note of page.footnotes) {
      const text = normalizeA11yText(note.text);
      if (text !== '') out.push(text);
    }
    for (const block of page.blocks) {
      if (block.kind !== 'footnote') continue;
      const text = normalizeA11yText(block.text);
      if (text !== '' && !out.includes(text)) out.push(text);
    }
  }
  return out;
}

function predCodeBlocks(pred: PdfA11yDocument): string[] {
  const out: string[] = [];
  for (const page of pred.pages) {
    for (const block of page.blocks) {
      if (block.kind !== 'code-block') continue;
      const text = normalizeA11yText(block.text);
      if (text !== '') out.push(text);
    }
  }
  return out;
}

function adjacencyKey(pair: A11yTableAdjacency): string {
  return `${pair.dir}\0${pair.a}\0${pair.b}\0${pair.isHeaderA ? '1' : '0'}`;
}

function setF1(gtKeys: ReadonlySet<string>, predKeys: ReadonlySet<string>): number {
  if (gtKeys.size === 0 && predKeys.size === 0) return 1;
  let tp = 0;
  for (const k of predKeys) if (gtKeys.has(k)) tp += 1;
  return f1FromCounts(tp, predKeys.size - tp, gtKeys.size - tp);
}

export function isStandalonePageNumber(text: string): boolean {
  return PAGE_NUMBER_RE.test(normalizeA11yText(text));
}

export function matchesHeaderFooterTemplate(text: string, templates: readonly RegExp[]): boolean {
  const n = normalizeA11yText(text);
  if (n === '') return false;
  return templates.some((re) => re.test(n));
}

export function isTrueArtifact(text: string, templates: readonly RegExp[]): boolean {
  return isStandalonePageNumber(text) || matchesHeaderFooterTemplate(text, templates);
}

function figureCaptionTexts(pred: PdfA11yDocument): string[] {
  const out: string[] = [];
  for (const page of pred.pages) {
    for (const fig of page.figures) {
      const caption = fig.caption;
      if (caption === undefined) continue;
      const text = normalizeA11yText(caption);
      if (text !== '') out.push(text);
    }
    for (const block of page.blocks) {
      if (block.kind !== 'figure' || block.caption === undefined) continue;
      const text = normalizeA11yText(block.caption);
      if (text !== '') out.push(text);
    }
  }
  return out;
}

function predictedBodyBlockTexts(pred: PdfA11yDocument): string[] {
  const out: string[] = [];
  for (const page of pred.pages) {
    for (const block of page.blocks) {
      if (block.kind === 'footnote' || block.kind === 'figure' || block.kind === 'formula') continue;
      if (block.kind === 'list') {
        for (const item of block.items) {
          const text = normalizeA11yText(stripListMarker(item.text, item.markerText));
          if (text !== '') out.push(text);
        }
        continue;
      }
      let text = normalizeA11yText(blockPlainText(block));
      if (text === '') continue;
      if (block.kind === 'paragraph' && block.continuedFromPrevPage === true && out.length > 0) {
        const prev = out[out.length - 1]!;
        out.pop();
        text = normalizeA11yText(dehyphenateProseJoin(prev, text) ?? `${prev} ${text}`);
      }
      out.push(text);
    }
  }
  return [...out, ...figureCaptionTexts(pred).map((t) => normalizeA11yText(t))];
}

export function bodyPreservation(gt: A11yGroundTruth, pred: PdfA11yDocument): number {
  if (gt.body4Grams.size === 0) return 1;
  const predGrams = unionBodyGrams(predictedBodyBlockTexts(pred));
  let hit = 0;
  for (const gram of gt.body4Grams) if (predGrams.has(gram)) hit += 1;
  return hit / gt.body4Grams.size;
}

export function artifactFalsePositiveRate(gt: A11yGroundTruth, pred: PdfA11yDocument): number {
  const bodyLines = gt.bodyBlocks.map((b) => b.text).filter((t) => t !== '' && !isTrueArtifact(t, gt.headerFooterTemplates));
  if (bodyLines.length === 0) return 0;
  let misplaced = 0;
  for (const line of bodyLines) {
    let found = false;
    for (const page of pred.pages) {
      for (const art of page.artifacts) {
        if (isTrueArtifact(art.text, gt.headerFooterTemplates)) continue;
        const n = normalizeA11yText(art.text);
        if (tokenIoU(line, n) >= BODY_ALIGN_IOU) {
          found = true;
          break;
        }
      }
      if (found) break;
    }
    if (found) misplaced += 1;
  }
  return misplaced / bodyLines.length;
}

export function readingOrderTau(gt: A11yGroundTruth, pred: PdfA11yDocument): number {
  const M = gt.bodyBlocks.length;
  if (M === 0) return 1;
  const predBlocks = predContentBlocks(pred);
  const matches = greedyBipartiteMatch(gt.bodyBlocks, predBlocks, (a, b) => tokenIoU(a.text, b.text), BODY_ALIGN_IOU);
  const Mp = matches.length;
  if (Mp === 0) return 0;
  if (Mp === 1) return Mp / M;
  let inversions = 0;
  for (let i = 0; i < matches.length; i++) {
    for (let j = i + 1; j < matches.length; j++) {
      const a = matches[i]!;
      const b = matches[j]!;
      const gtOrder = a.gtIndex < b.gtIndex;
      const predOrder = a.predIndex < b.predIndex;
      if (gtOrder !== predOrder) inversions += 1;
    }
  }
  const kendall = 1 - (2 * inversions) / (Mp * (Mp - 1));
  return kendall * (Mp / M);
}

export function headingF1(gt: A11yGroundTruth, pred: PdfA11yDocument): number {
  const predicted = predHeadings(pred);
  if (gt.headings.length === 0 && predicted.length === 0) return 1;
  const matches = greedyBipartiteMatch(
    gt.headings,
    predicted,
    (a, b) => headingTextSimilarity(a.text, b.text),
    HEADING_IOU,
  );
  return f1FromCounts(matches.length, predicted.length - matches.length, gt.headings.length - matches.length);
}

export function headingLevelAcc(gt: A11yGroundTruth, pred: PdfA11yDocument): number {
  const predicted = predHeadings(pred);
  if (gt.headings.length === 0 && predicted.length === 0) return 1;
  const matches = greedyBipartiteMatch(
    gt.headings,
    predicted,
    (a, b) => headingTextSimilarity(a.text, b.text),
    HEADING_IOU,
  );
  if (matches.length === 0) return 0;
  let ok = 0;
  for (const m of matches) {
    if (gt.headings[m.gtIndex]!.level === predicted[m.predIndex]!.level) ok += 1;
  }
  return ok / matches.length;
}

export function hierarchyValidRate(pred: PdfA11yDocument): number {
  const predicted = predHeadings(pred);
  if (predicted.length <= 1) return 1;
  let valid = 0;
  for (let i = 1; i < predicted.length; i++) {
    const prev = predicted[i - 1]!.level;
    const next = predicted[i]!.level;
    if (next <= prev + 1) valid += 1;
  }
  return valid / (predicted.length - 1);
}

function groupingPurity(gt: readonly GtListItem[], pred: readonly PredListItem[], matches: readonly MatchPair[]): number {
  if (pred.length === 0) return gt.length === 0 ? 1 : 0;
  const containers = new Map<number, number[]>();
  for (const m of matches) {
    const p = pred[m.predIndex]!;
    const list = containers.get(p.container) ?? [];
    list.push(m.gtIndex);
    containers.set(p.container, list);
  }
  const containerIds = new Set(pred.map((p) => p.container));
  if (containerIds.size === 0) return 1;
  let sum = 0;
  for (const id of containerIds) {
    const size = pred.filter((p) => p.container === id).length;
    const gtIdxs = containers.get(id) ?? [];
    if (size === 0) continue;
    const counts = new Map<string, number>();
    for (const gi of gtIdxs) {
      const listId = gt[gi]!.listId;
      counts.set(listId, (counts.get(listId) ?? 0) + 1);
    }
    let majority = 0;
    for (const n of counts.values()) majority = Math.max(majority, n);
    sum += majority / size;
  }
  return sum / containerIds.size;
}

export function listF1(gt: A11yGroundTruth, pred: PdfA11yDocument): number {
  const predicted = predListItems(pred);
  if (gt.listItems.length === 0 && predicted.length === 0) return 1;
  const matches = greedyBipartiteMatch(
    gt.listItems,
    predicted,
    (a, b) => (a.ordered === b.ordered ? tokenIoU(a.text, b.text) : 0),
    LIST_IOU,
  );
  const item = f1FromCounts(matches.length, predicted.length - matches.length, gt.listItems.length - matches.length);
  const purity = groupingPurity(gt.listItems, predicted, matches);
  return item * purity;
}

export function tableF1(gt: A11yGroundTruth, pred: PdfA11yDocument): number {
  const gtPairs = gt.tables.flatMap((t) => t.adjacencies);
  const predPairs = predTables(pred).flat();
  if (gtPairs.length === 0 && predPairs.length === 0) return 1;
  const gtKeys = new Set(gtPairs.map(adjacencyKey));
  const predKeys = new Set(predPairs.map(adjacencyKey));
  return setF1(gtKeys, predKeys);
}

function stringF1(gt: readonly string[], pred: readonly string[], threshold: number): number {
  if (gt.length === 0 && pred.length === 0) return 1;
  const matches = greedyBipartiteMatch(gt, pred, (a, b) => tokenIoU(a, b), threshold);
  return f1FromCounts(matches.length, pred.length - matches.length, gt.length - matches.length);
}

export function footnoteF1(gt: A11yGroundTruth, pred: PdfA11yDocument): number {
  return stringF1(gt.footnotes, predFootnotes(pred), NOTE_IOU);
}

export function codeF1(gt: A11yGroundTruth, pred: PdfA11yDocument): number {
  return stringF1(gt.codeBlocks, predCodeBlocks(pred), NOTE_IOU);
}

function figureLabelTexts(pred: PdfA11yDocument): string[] {
  const out: string[] = [];
  for (const page of pred.pages) {
    for (const fig of page.figures) {
      out.push(fig.alt, fig.caption ?? '');
    }
    for (const block of page.blocks) {
      if (block.kind === 'figure') out.push(block.alt, block.caption ?? '');
    }
    for (const widget of page.widgets) out.push(widget.label, widget.groupLabel ?? '');
  }
  return out;
}

export function figurePuaClean(pred: PdfA11yDocument): boolean {
  return figureLabelTexts(pred).every((t) => !PUA_RE.test(t));
}

const COMPOSITE_KEYS = [
  'bodyPreservation',
  'artifactScore',
  'readingOrderTau',
  'headingF1',
  'headingLevelAcc',
  'hierarchyValidRate',
  'listF1',
  'tableF1',
  'footnoteF1',
  'codeF1',
] as const;

export function compositeScore(metrics: Omit<A11yMetrics, 'compositeScore'>): number {
  if (metrics.bodyPreservation < BODY_PRESERVATION_FLOOR || !metrics.figurePuaClean) return 0;
  const values: Record<(typeof COMPOSITE_KEYS)[number], number> = {
    bodyPreservation: metrics.bodyPreservation,
    artifactScore: 1 - metrics.artifactFalsePositiveRate,
    readingOrderTau: metrics.readingOrderTau,
    headingF1: metrics.headingF1,
    headingLevelAcc: metrics.headingLevelAcc,
    hierarchyValidRate: metrics.hierarchyValidRate,
    listF1: metrics.listF1,
    tableF1: metrics.tableF1,
    footnoteF1: metrics.footnoteF1,
    codeF1: metrics.codeF1,
  };
  let sum = 0;
  for (const key of COMPOSITE_KEYS) sum += values[key];
  return sum / COMPOSITE_KEYS.length;
}

/** Scores a predicted accessibility AST against DOCX/ODT ground truth. */
export function evaluateA11y(gt: A11yGroundTruth, pred: PdfA11yDocument): A11yMetrics {
  const metrics = {
    bodyPreservation: bodyPreservation(gt, pred),
    artifactFalsePositiveRate: artifactFalsePositiveRate(gt, pred),
    readingOrderTau: readingOrderTau(gt, pred),
    headingF1: headingF1(gt, pred),
    headingLevelAcc: headingLevelAcc(gt, pred),
    hierarchyValidRate: hierarchyValidRate(pred),
    listF1: listF1(gt, pred),
    tableF1: tableF1(gt, pred),
    footnoteF1: footnoteF1(gt, pred),
    codeF1: codeF1(gt, pred),
    figurePuaClean: figurePuaClean(pred),
  };
  return { ...metrics, compositeScore: compositeScore(metrics) };
}
