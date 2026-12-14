#!/usr/bin/env node
/**
 * Performance & memory benchmark gate.
 *
 * Times the three hot paths a viewer pays for on every open of a large academic document:
 * `parseDocument`, `paginateDocument` (heuristic measure adapter), and `renderDocumentToHtml` in
 * both `page-sheet` and `paginated` modes. Run it directly (`pnpm validate:bench`) for a Markdown
 * table plus an `ODV_BENCH_JSON=` line, or import {@link runBenchmarks} from the unit test gate.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeDocumentIntegrity, parseDocument } from '@office-document-viewer/core';
import { renderDocumentToHtml } from '@office-document-viewer/renderer';

// The paginator is not a declared dependency of tools/validation, so it is imported from source
// (same convention as runSpecCompliance.ts and corpusConservation.test.ts).
import {
  createHeuristicMeasureAdapter,
  paginateDocument,
} from '../../../../packages/paginator/dist/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const corpusDir = join(here, '../../corpus');

/** Five large real academic documents, ordered by the word count they are documented to carry. */
export const BENCH_DOCUMENTS = [
  'academic/maehr-academic-thesis.docx',
  'academic/tika-endnote-table.docx',
  'academic/ieee-access-template.docx',
  'academic/ieee-transactions-two-column.docx',
  'academic/ucl-thesis-template.docx',
] as const;

/** A single document may not spend more than this in `parseDocument`. */
export const PARSE_BUDGET_MS = 2000;
/** The whole suite (reads, parse, paginate, both renders, every document) must finish within this. */
export const SUITE_BUDGET_MS = 10000;

const MB = 1024 * 1024;

export interface BenchRow {
  readonly label: string;
  readonly words: number;
  readonly pages: number;
  readonly parseMs: number;
  readonly paginateMs: number;
  readonly renderPageSheetMs: number;
  readonly renderPaginatedMs: number;
  /** Sum of the four timed phases for this document. */
  readonly totalMs: number;
}

export interface BenchTotals {
  readonly words: number;
  readonly pages: number;
  readonly parseMs: number;
  readonly paginateMs: number;
  readonly renderPageSheetMs: number;
  readonly renderPaginatedMs: number;
  readonly totalMs: number;
}

export interface BenchResult {
  readonly docs: readonly BenchRow[];
  readonly totals: BenchTotals;
  /** Wall-clock time for the whole measured loop, including file reads and integrity counting. */
  readonly suiteMs: number;
  /** `heapUsed` after the suite finished (no forced GC, so this includes garbage not yet collected). */
  readonly heapUsedMb: number;
  /** Highest `heapUsed` sampled while a document's IR and renders were still alive. */
  readonly peakHeapUsedMb: number;
  readonly budgets: { readonly parseMs: number; readonly suiteMs: number };
  /** Budget violations; empty when the gate passes. */
  readonly failures: readonly string[];
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function timed<T>(fn: () => T): { value: T; ms: number } {
  const start = performance.now();
  const value = fn();
  return { value, ms: performance.now() - start };
}

/** Budget violations for a finished run. Pure, so the gate logic is testable without timing noise. */
export function benchBudgetFailures(result: Pick<BenchResult, 'docs' | 'suiteMs'>): string[] {
  const failures: string[] = [];
  for (const row of result.docs) {
    if (row.parseMs >= PARSE_BUDGET_MS) {
      failures.push(`${row.label}: parseDocument took ${row.parseMs.toFixed(1)}ms (budget < ${PARSE_BUDGET_MS}ms)`);
    }
  }
  if (result.suiteMs > SUITE_BUDGET_MS) {
    failures.push(`suite took ${result.suiteMs.toFixed(1)}ms (budget ${SUITE_BUDGET_MS}ms)`);
  }
  return failures;
}

/**
 * Parses, paginates and renders each benchmark document once after an untimed warm-up, and returns
 * structured timings. Files are read outside the per-phase timers.
 */
export function runBenchmarks(labels: readonly string[] = BENCH_DOCUMENTS): BenchResult {
  // Untimed warm-up: the first parse pays module initialisation and JIT costs that are not the
  // document's own cost, so they must not be charged to the first benchmark row.
  if (labels.length > 0) {
    renderDocumentToHtml(parseDocument(readFileSync(join(corpusDir, labels[0]!))), { mode: 'page-sheet' });
  }

  let peakHeap = process.memoryUsage().heapUsed;
  const rows: BenchRow[] = [];
  const suiteStart = performance.now();

  for (const label of labels) {
    const bytes = readFileSync(join(corpusDir, label));

    const parsed = timed(() => parseDocument(bytes));
    const doc = parsed.value;
    if (doc.kind !== 'flow') {
      throw new Error(`${label}: benchmark expects a flow (word-processing) document, got ${doc.kind}`);
    }
    const integrity = computeDocumentIntegrity(doc);

    const paginatedRun = timed(() => paginateDocument(doc, createHeuristicMeasureAdapter()));
    const paginated = paginatedRun.value;

    const sheet = timed(() => renderDocumentToHtml(doc, { mode: 'page-sheet' }));
    const paged = timed(() => renderDocumentToHtml(doc, { mode: 'paginated', paginated }));

    peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);

    const parseMs = round1(parsed.ms);
    const paginateMs = round1(paginatedRun.ms);
    const renderPageSheetMs = round1(sheet.ms);
    const renderPaginatedMs = round1(paged.ms);
    rows.push({
      label,
      words: integrity.wordCount,
      pages: paginated.pages.length,
      parseMs,
      paginateMs,
      renderPageSheetMs,
      renderPaginatedMs,
      totalMs: round1(parseMs + paginateMs + renderPageSheetMs + renderPaginatedMs),
    });
  }

  const suiteMs = round1(performance.now() - suiteStart);
  const sum = (pick: (r: BenchRow) => number): number => round1(rows.reduce((acc, r) => acc + pick(r), 0));
  const totals: BenchTotals = {
    words: rows.reduce((acc, r) => acc + r.words, 0),
    pages: rows.reduce((acc, r) => acc + r.pages, 0),
    parseMs: sum((r) => r.parseMs),
    paginateMs: sum((r) => r.paginateMs),
    renderPageSheetMs: sum((r) => r.renderPageSheetMs),
    renderPaginatedMs: sum((r) => r.renderPaginatedMs),
    totalMs: sum((r) => r.totalMs),
  };

  const partial = { docs: rows, suiteMs };
  return {
    docs: rows,
    totals,
    suiteMs,
    heapUsedMb: round1(process.memoryUsage().heapUsed / MB),
    peakHeapUsedMb: round1(peakHeap / MB),
    budgets: { parseMs: PARSE_BUDGET_MS, suiteMs: SUITE_BUDGET_MS },
    failures: benchBudgetFailures(partial),
  };
}

/** Markdown table for terminal and CI logs. */
export function formatBenchMarkdown(result: BenchResult): string {
  const lines = [
    '| Document | Words | Pages | Parse ms | Paginate ms | Render page-sheet ms | Render paginated ms | Total ms |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const r of result.docs) {
    lines.push(
      `| ${r.label} | ${r.words} | ${r.pages} | ${r.parseMs} | ${r.paginateMs} | ${r.renderPageSheetMs} | ${r.renderPaginatedMs} | ${r.totalMs} |`,
    );
  }
  const t = result.totals;
  lines.push(
    `| **Total** | ${t.words} | ${t.pages} | ${t.parseMs} | ${t.paginateMs} | ${t.renderPageSheetMs} | ${t.renderPaginatedMs} | ${t.totalMs} |`,
  );
  lines.push('');
  lines.push(
    `BENCH_SUMMARY docs=${result.docs.length} suiteMs=${result.suiteMs} ` +
      `heapUsedMb=${result.heapUsedMb} peakHeapUsedMb=${result.peakHeapUsedMb} ` +
      `budgets: parse<${PARSE_BUDGET_MS}ms suite<${SUITE_BUDGET_MS}ms ` +
      `result=${result.failures.length === 0 ? 'PASS' : 'FAIL'}`,
  );
  return lines.join('\n');
}

export function main(): number {
  const result = runBenchmarks();
  console.log(formatBenchMarkdown(result));
  console.log(`ODV_BENCH_JSON=${JSON.stringify(result)}`);
  if (result.failures.length > 0) {
    console.error('FAILED: performance budget exceeded:');
    for (const failure of result.failures) console.error(`  ${failure}`);
    return 1;
  }
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('runBench.ts')) {
  process.exit(main());
}
