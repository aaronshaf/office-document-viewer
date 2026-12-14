import { beforeAll, describe, expect, it } from 'vitest';

import {
  BENCH_DOCUMENTS,
  PARSE_BUDGET_MS,
  SUITE_BUDGET_MS,
  benchBudgetFailures,
  runBenchmarks,
  type BenchResult,
} from '../src/bench/runBench.js';
import {
  escapeHtml,
  parsePdfPageCount,
  renderVisualReportHtml,
  summarizeVisual,
  visualInvariantFailures,
  VISUAL_DOCUMENTS,
  type VisualRow,
  type VisualTools,
} from '../src/visual/runVisualDiff.js';

describe('performance & memory benchmark gate', () => {
  // Measured once: the suite itself is the expensive part, and every assertion reads the same run.
  let result: BenchResult;
  beforeAll(() => {
    result = runBenchmarks();
  }, 120_000);

  it('benchmarks the five flagship academic documents', () => {
    expect(result.docs.map((d) => d.label)).toEqual([...BENCH_DOCUMENTS]);
  });

  it.each([...BENCH_DOCUMENTS])('%s parses within the per-document budget and paginates', (label) => {
    const row = result.docs.find((d) => d.label === label);
    expect(row, `missing benchmark row for ${label}`).toBeDefined();
    expect(row!.parseMs, `${label} parseMs`).toBeLessThan(PARSE_BUDGET_MS);
    expect(row!.pages, `${label} pages`).toBeGreaterThanOrEqual(1);
    expect(row!.words, `${label} words`).toBeGreaterThan(0);
  });

  it(`completes the whole suite within the CI budget of ${SUITE_BUDGET_MS}ms`, () => {
    expect(result.suiteMs).toBeLessThan(SUITE_BUDGET_MS);
  });

  it('reports consistent aggregate totals and a positive heap reading', () => {
    const sumOf = (pick: (r: (typeof result.docs)[number]) => number): number =>
      Math.round(result.docs.reduce((acc, r) => acc + pick(r), 0) * 10) / 10;
    expect(result.totals.parseMs).toBe(sumOf((r) => r.parseMs));
    expect(result.totals.totalMs).toBe(sumOf((r) => r.totalMs));
    expect(result.totals.pages).toBe(result.docs.reduce((acc, r) => acc + r.pages, 0));
    expect(result.heapUsedMb).toBeGreaterThan(0);
    expect(result.peakHeapUsedMb).toBeGreaterThan(0);
    expect(result.failures).toEqual([]);
  });
});

describe('benchmark budget logic', () => {
  it('flags a document whose parse exceeds the per-document budget', () => {
    const failures = benchBudgetFailures({
      suiteMs: 100,
      docs: [{ label: 'slow.docx', words: 1, pages: 1, parseMs: PARSE_BUDGET_MS + 1, paginateMs: 0, renderPageSheetMs: 0, renderPaginatedMs: 0, totalMs: 0 }],
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('slow.docx');
  });

  it('flags a suite that exceeds the total budget', () => {
    expect(benchBudgetFailures({ suiteMs: SUITE_BUDGET_MS + 1, docs: [] })).toEqual([
      expect.stringContaining(`budget ${SUITE_BUDGET_MS}ms`),
    ]);
  });
});

describe('visual & page-count parity report', () => {
  const tools: VisualTools = { soffice: null, pdfinfo: false, pdftoppm: false };
  const structure = { headings: 1, tables: 0, figures: 0, equations: 0, words: 100 };

  it('exposes the curated eight-document flagship set', () => {
    expect(VISUAL_DOCUMENTS.length).toBeGreaterThanOrEqual(8);
    expect(VISUAL_DOCUMENTS).toContain('academic/oxpt-hebrew-01.docx');
  });

  it('reads the Pages line from pdfinfo output and rejects garbage', () => {
    expect(parsePdfPageCount('Title:          x\nPages:          12\nPage size:      595 x 842 pts\n')).toBe(12);
    expect(parsePdfPageCount('Title: x\nNo pages here\n')).toBeNull();
    expect(parsePdfPageCount('')).toBeNull();
  });

  it('summarises matches, mismatches and absolute deltas, ignoring rows without a LibreOffice count', () => {
    const rows: VisualRow[] = [
      { label: 'a.docx', odvPages: 10, odvContentPages: 10, loPages: 10, pageDelta: 0, contentPageDelta: 0, pageMatch: true, structure, hasPreview: false },
      { label: 'b.docx', odvPages: 7, odvContentPages: 7, loPages: 9, pageDelta: -2, contentPageDelta: 2, pageMatch: false, structure, hasPreview: false },
      { label: 'c.docx', odvPages: 3, odvContentPages: 3, loPages: null, pageDelta: null, contentPageDelta: null, pageMatch: null, structure, hasPreview: false, note: 'soffice not installed' },
    ];
    expect(summarizeVisual(rows)).toEqual({
      total: 3,
      measured: 2,
      pageMatches: 1,
      pageMismatches: 1,
      meanAbsPageDelta: 1,
      maxAbsPageDelta: 2,
    });
    expect(visualInvariantFailures(rows)).toEqual([]);
  });

  it('reports null aggregates when nothing could be measured (soffice absent)', () => {
    const rows: VisualRow[] = [
      { label: 'a.docx', odvPages: 4, odvContentPages: 4, loPages: null, pageDelta: null, contentPageDelta: null, pageMatch: null, structure, hasPreview: false, note: 'soffice not installed' },
    ];
    expect(summarizeVisual(rows)).toEqual({
      total: 1,
      measured: 0,
      pageMatches: 0,
      pageMismatches: 0,
      meanAbsPageDelta: null,
      maxAbsPageDelta: null,
    });
    expect(visualInvariantFailures(rows)).toEqual([]);
  });

  it('catches inconsistent rows', () => {
    const bad: VisualRow[] = [
      { label: 'x.docx', odvPages: 5, odvContentPages: 5, loPages: 6, pageDelta: 0, contentPageDelta: 0, pageMatch: true, structure, hasPreview: false },
      { label: 'y.docx', odvPages: 0, odvContentPages: 2, loPages: null, pageDelta: null, contentPageDelta: null, pageMatch: null, structure, hasPreview: false },
    ];
    const failures = visualInvariantFailures(bad);
    expect(failures.some((f) => f.includes('x.docx') && f.includes('pageDelta'))).toBe(true);
    expect(failures.some((f) => f.includes('x.docx') && f.includes('contentPageDelta'))).toBe(true);
    expect(failures.some((f) => f.includes('y.docx') && f.includes('>= 1'))).toBe(true);
    expect(failures.some((f) => f.includes('y.docx') && f.includes('odvContentPages'))).toBe(true);
    expect(failures.some((f) => f.includes('y.docx') && f.includes('note'))).toBe(true);
  });

  it('accepts double-sided recto rows where odvContentPages < odvPages', () => {
    const rows: VisualRow[] = [
      { label: 'thesis.docx', odvPages: 56, odvContentPages: 38, loPages: 38, pageDelta: 18, contentPageDelta: 0, pageMatch: false, structure, hasPreview: false },
    ];
    expect(visualInvariantFailures(rows)).toEqual([]);
  });

  it('renders a self-contained HTML report that escapes labels and explains a missing soffice', () => {
    const rows: VisualRow[] = [
      {
        label: 'academic/<script>x</script>.docx',
        odvPages: 4,
        odvContentPages: 4,
        loPages: null,
        pageDelta: null,
        contentPageDelta: null,
        pageMatch: null,
        structure,
        hasPreview: false,
        note: 'soffice not installed',
      },
    ];
    const html = renderVisualReportHtml(rows, tools, summarizeVisual(rows));
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).not.toContain('<script>x</script>');
    expect(html).toContain(escapeHtml('academic/<script>x</script>.docx'));
    expect(html).toContain('soffice not installed');
    expect(html).toContain('no LO count');
    expect(html).not.toMatch(/<script/i);
  });

  it('escapes the HTML metacharacters', () => {
    expect(escapeHtml(`<a href="x">&'`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  });
});
