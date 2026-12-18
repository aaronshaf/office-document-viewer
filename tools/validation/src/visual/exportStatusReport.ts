/**
 * Runs the visual parity benchmark across both the core 15-doc academic/office corpus and the
 * 16-doc gnarly stress suite, runs the closed-loop PDF accessibility round-trip benchmark
 * (`runPdfA11yBench.ts`), merges Lean conformance & fact-ledger telemetry, and exports
 * `apps/viewer/public/status/parity-report.json` for the `/status/` dashboard.
 *
 * `documents[]` is ONE unified listing: the core suites, the cached external open-access
 * dissertations, and the cached PDF.js regression fixtures are merged into the same row shape
 * (users do not care which corpus a document came from). `summary` / `byFormat` cover all rows.
 *
 * Usage: bun tools/validation/src/visual/exportStatusReport.ts [--no-deep-pages]
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFactsConformance, type SuiteRunResult } from '../facts/viewerOracle.js';
import { verifyFactsLedger } from '../facts/factsLedger.js';
import { checkAllWasmSizeBudgets, WASM_ISLAND_BUDGETS } from '../ci/wasmSizeBudget.js';
import { selectSamplePageIndices } from './runVisualDiff.js';

const ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const TEST_DOCS = resolve(ROOT, 'apps/viewer/public/test-documents');
const UPSTREAM_PATH = resolve(ROOT, 'tools/validation/vendor/office-format-facts/UPSTREAM.json');
const OUT_PATH = resolve(ROOT, 'apps/viewer/public/status/parity-report.json');
const MODEL_STATUS_PATH = resolve(ROOT, 'apps/viewer/public/status/model-status.json');
const MODEL_RELEASE_POINTER_PATH = resolve(ROOT, 'tools/validation/ml/model-release.json');
const SEQ_RELEASE_POINTER_PATH = resolve(ROOT, 'tools/validation/ml/model-release-seq.json');
const PDFJS_BASELINE_PATH = resolve(ROOT, 'tools/validation/.cache/pdfjs-baseline.json');
const EXTERNAL_PARITY_PATH = resolve(ROOT, 'tools/validation/.cache/external-corpus/parity-summary.json');
const EXTERNAL_A11Y_SUMMARY_PATH = resolve(ROOT, 'tools/validation/.cache/external-corpus/a11y-summary.json');
const EXTERNAL_MANIFEST_PATH = resolve(ROOT, 'tools/validation/corpus/external-dissertations.json');

/** Flagship long documents sampled at first, mid, and last pages for whole-book stability. */
export const DEEP_PAGE_FLAGSHIP_FILES: readonly string[] = [
  'hart-natural-law-thesis.docx',
  'bme-engineering-thesis.docx',
  'libreoffice-thesis.odt',
  'ucl-thesis-template.docx',
  'ntu-dissertation-bilingual.docx',
  'arxiv-2411-12035-dns-parsing.pdf',
  'pdfjs-tracemonkey.pdf',
];

export interface StatusPdfjsCategoryRow {
  readonly category: string;
  readonly documents: number;
  readonly pagesCompared: number;
  readonly meanSsim: number | null;
  readonly minSsim: number | null;
}

export interface StatusPdfjsParity {
  readonly meanSsim: number | null;
  readonly minSsim: number | null;
  readonly total: number;
  readonly pageMatches: number;
  readonly upstreamCommit: string;
  readonly upstreamLicense: string;
  readonly byCategory: readonly StatusPdfjsCategoryRow[];
}

export interface StatusExternalFormatRow {
  readonly format: string;
  readonly total: number;
  readonly parseOk: number;
  readonly irClean: number;
  readonly ssimMeasured: number;
  readonly exactPageMatches: number;
  readonly meanSsim: number | null;
  readonly minSsim: number | null;
}

export interface StatusExternalDissertations {
  readonly generatedAt: string;
  readonly total: number;
  readonly parsedOk: number;
  readonly irClean: number;
  readonly ssimMeasured: number;
  readonly exactPageMatches: number;
  readonly meanSsim: number | null;
  readonly minSsim: number | null;
  readonly licenses: readonly string[];
  readonly byFormat: readonly StatusExternalFormatRow[];
}

export interface StatusWasmIsland {
  readonly id: string;
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly brotliBytes: number;
  readonly rawBudgetBytes: number;
  readonly brotliBudgetBytes: number;
  readonly ok: boolean;
  readonly skipped: boolean;
}

export interface DeepPageSample {
  readonly file: string;
  readonly format: string;
  readonly totalPages: number;
  readonly sampledPages: readonly number[];
  readonly pageSsim: readonly number[];
  readonly meanSsim: number;
}

/** Deep-page SSIM samples (first · mid · last) attached inline onto a document row. */
export interface StatusDeepPageInline {
  readonly sampledPages: readonly number[];
  readonly pageSsim: readonly number[];
}

/**
 * One row of the unified Document Parity listing. `odvPages` / `refPages` are `null` when the
 * upstream baseline does not record page counts (PDF.js fixtures); `pageMatch` is still honest.
 * `openable` is true only when `file` is a demo document served under `/test-documents/`.
 */
export interface StatusDocumentRow {
  readonly file: string;
  readonly title: string;
  readonly format: string;
  readonly odvPages: number | null;
  readonly refPages: number | null;
  readonly pageDelta: number;
  readonly pageMatch: boolean;
  readonly meanSsim: number | null;
  readonly pageSsim: readonly number[];
  readonly openable: boolean;
  readonly deepPageSamples?: StatusDeepPageInline;
}

interface SuiteEntry {
  readonly file: string;
  readonly title: string;
  readonly suite: 'benchmark' | 'stress';
}

const CORPUS: readonly SuiteEntry[] = [
  // Core 15-doc parity benchmark
  { file: 'ieee-transactions-two-column.docx', title: 'IEEE Transactions Two-Column', suite: 'benchmark' },
  { file: 'hart-natural-law-thesis.docx', title: 'Jurisprudence Thesis (77 Footnotes)', suite: 'benchmark' },
  { file: 'hart-natural-law-thesis.odt', title: 'Jurisprudence Thesis (ODT)', suite: 'benchmark' },
  { file: 'bme-engineering-thesis.docx', title: 'BME Engineering Thesis', suite: 'benchmark' },
  { file: 'ucl-thesis-template.docx', title: 'UCL PhD Thesis', suite: 'benchmark' },
  { file: 'libreoffice-thesis.odt', title: 'LibreOffice Thesis (ODT)', suite: 'benchmark' },
  { file: 'lo-docx-chart.docx', title: 'Embedded Word Chart', suite: 'benchmark' },
  { file: 'lo-equation-captions.docx', title: 'STEM Equations & Captions', suite: 'benchmark' },
  { file: 'sample-deck.pptx', title: 'Sample Presentation Deck', suite: 'benchmark' },
  { file: 'poi-themes.pptx', title: 'Multi-Theme Master Deck (10 Slides)', suite: 'benchmark' },
  { file: 'poi-chart-picture-bg.pptx', title: 'Embedded Chart Slide (Picture Bg)', suite: 'benchmark' },
  { file: 'lo-shapes-test.odp', title: 'Impress Vector Shapes & Tables (8 Slides)', suite: 'benchmark' },
  { file: 'lo-slides-cellspan.odp', title: 'OpenDocument Table Cell-Span Slide', suite: 'benchmark' },
  { file: 'rfc9457-problem-details.pdf', title: 'IETF RFC 9457 — Problem Details', suite: 'benchmark' },
  { file: 'arxiv-2411-12035-dns-parsing.pdf', title: 'arXiv CS Paper — DNS Parsing', suite: 'benchmark' },
  { file: 'irs-form-w9.pdf', title: 'IRS Form W-9 — Tax Form & AcroForm', suite: 'benchmark' },
  // 16 gnarly stress & edge-case documents
  { file: 'irs-form-1040.pdf', title: 'IRS Form 1040 (207 Fillable Fields)', suite: 'stress' },
  { file: 'pdfjs-tracemonkey.pdf', title: 'TraceMonkey PLDI Paper (14pp, Charts)', suite: 'stress' },
  { file: 'pdfjs-blendmode.pdf', title: 'PDF Transparency & Blend Modes (32 Imgs)', suite: 'stress' },
  { file: 'pdfjs-colorkeymask.pdf', title: 'Color-Key Image Masking & Tiling Pattern', suite: 'stress' },
  { file: 'pdfjs-canvas-vectors.pdf', title: 'Vector Canvas Curves, Paths & Clipping', suite: 'stress' },
  { file: 'pdfjs-rotation-mixed.pdf', title: 'Mixed Page Rotations (0°/90°/180°/270°)', suite: 'stress' },
  { file: 'pdfjs-cmyk-jpeg.pdf', title: 'DeviceCMYK JPEG Color Space Conversion', suite: 'stress' },
  { file: 'poi-keyframes-shapes.pptx', title: '28-Slide Vector & Shape Deck (1,149 Els)', suite: 'stress' },
  { file: 'poi-placeholder-colors.pptx', title: 'Master & Layout Placeholder Colors', suite: 'stress' },
  { file: 'lo-odp-tile-background.odp', title: 'ODP Tiled Bitmap Background & Shapes', suite: 'stress' },
  { file: 'lo-slides-table-fill.odp', title: 'ODP Slide Table Cell Fills & Borders', suite: 'stress' },
  { file: 'lo-odt-floating-wrap.odt', title: 'ODT Floating Header Wrap', suite: 'stress' },
  { file: 'lo-odt-contextual-sections.odt', title: 'ODT Contextual Spacing & Sections', suite: 'stress' },
  { file: 'oxpt-complicated-layout.docx', title: 'Complex Multi-Section Layout (TOC/Tables)', suite: 'stress' },
  { file: 'lo-exotic-rotated-textframe.docx', title: 'Rotated Text Frame & Floating Anchor', suite: 'stress' },
  { file: 'poi-chartex-modern.docx', title: 'Modern Extended ChartEx Document', suite: 'stress' },
];

interface VisualJsonDoc {
  readonly label: string;
  readonly odvPages: number;
  readonly odvContentPages?: number;
  readonly loPages: number;
  readonly pageDelta: number;
  readonly pageMatch: boolean;
  readonly pageSsim?: readonly number[];
  readonly structure?: { readonly words?: number };
}

interface VisualJsonPayload {
  readonly tools: { readonly soffice?: string; readonly pdftoppm?: boolean };
  readonly summary: {
    readonly total: number;
    readonly measured: number;
    readonly pageMatches: number;
    readonly pageMismatches: number;
    readonly meanAbsPageDelta: number;
    readonly maxAbsPageDelta: number;
  };
  readonly meanSsim?: number;
  readonly minSsim?: number;
  readonly docs: readonly VisualJsonDoc[];
}

interface A11yJsonMetrics {
  readonly bodyPreservation: number;
  readonly artifactFalsePositiveRate: number;
  readonly readingOrderTau: number;
  readonly headingF1: number;
  readonly listF1: number;
  readonly tableF1: number;
  readonly footnoteF1: number;
  readonly codeF1: number;
  readonly figurePuaClean: boolean;
  readonly compositeScore: number;
}

interface A11yJsonDoc {
  readonly label: string;
  readonly pdfCached: boolean;
  readonly note?: string;
  readonly metrics?: A11yJsonMetrics;
}

interface A11yJsonPayload {
  readonly inferAvailable: boolean;
  readonly docs: readonly A11yJsonDoc[];
}

export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** Canonical lowercase format key for grouping (`oxps` → `xps`). */
export function canonicalParityFormatKey(raw: string): string {
  const lower = String(raw ?? '').trim().toLowerCase();
  if (lower === '') return 'unknown';
  return lower === 'oxps' ? 'xps' : lower;
}

/** Uppercase dashboard label (`XPS`, `KEY`, …) with OpenXPS folded into `XPS`. */
export function displayParityFormat(raw: string): string {
  return canonicalParityFormatKey(raw).toUpperCase();
}

function meanOrNull(values: readonly number[]): number | null {
  return values.length > 0 ? round4(values.reduce((a, b) => a + b, 0) / values.length) : null;
}

function maxOrNull(values: readonly number[]): number | null {
  return values.length > 0 ? round4(Math.max(...values)) : null;
}

/** Parses CLI flags for the status export runner. Deep-page sampling is on by default. */
/** Implementation-status tally for `parity-report.json` `facts.byStatus` (Wave 19B). */
export interface FactsByStatus {
  readonly implemented: number;
  readonly partial: number;
  readonly unimplemented: number;
}

/** One Lean conformance suite in `parity-report.json` `facts.suites` (Wave 19B). */
export interface FactsSuiteStatus {
  readonly name: string;
  readonly passed: number;
  readonly total: number;
}

/** Copies the ledger's status tally into the exported `facts.byStatus` shape. */
export function mapFactsByStatusForStatus(byStatus: FactsByStatus): FactsByStatus {
  return { implemented: byStatus.implemented, partial: byStatus.partial, unimplemented: byStatus.unimplemented };
}

/** Maps a conformance run's suite breakdown to `facts.suites`; `total` counts every vector in the suite, pass or not. */
export function mapFactsSuitesForStatus(
  suites: readonly Pick<SuiteRunResult, 'suite' | 'passed' | 'failed' | 'unimplemented'>[],
): readonly FactsSuiteStatus[] {
  return suites.map((s) => ({ name: s.suite, passed: s.passed, total: s.passed + s.failed + s.unimplemented }));
}

export function parseExportStatusArgv(argv: readonly string[]): { withDeepPages: boolean } {
  let withDeepPages = true;
  for (const arg of argv) {
    if (arg === '--no-deep-pages') withDeepPages = false;
    else if (arg === '--with-deep-pages') withDeepPages = true;
  }
  return { withDeepPages };
}

interface ExternalParityCacheRow {
  readonly format?: string;
  readonly parseOk?: boolean;
  readonly irViolations?: number;
  readonly meanSsim?: number | null;
  readonly pageDelta?: number | null;
  readonly visual?: {
    readonly meanSsim?: number | null;
    readonly pageMatch?: boolean;
  };
}

interface ExternalParityCacheJson {
  readonly generatedAt?: string;
  readonly total?: number;
  readonly parsedOk?: number;
  readonly irClean?: number;
  readonly rows?: readonly ExternalParityCacheRow[];
}

/**
 * Loads cached 100-dissertation external parity telemetry when `parity-summary.json` exists;
 * returns `null` (fail-soft) if the external parity summary has not been generated yet.
 */
export function loadExternalDissertationsFromCache(
  parityPath = EXTERNAL_PARITY_PATH,
  manifestPath = EXTERNAL_MANIFEST_PATH,
): StatusExternalDissertations | null {
  if (!existsSync(parityPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(parityPath, 'utf8')) as ExternalParityCacheJson;
    const rows = Array.isArray(raw.rows) ? raw.rows : [];
    if (rows.length === 0) return null;

    const licenses = new Set<string>();
    if (existsSync(manifestPath)) {
      const m = JSON.parse(readFileSync(manifestPath, 'utf8')) as { readonly entries?: readonly { readonly license?: string }[] };
      for (const entry of m.entries ?? []) {
        if (entry.license) licenses.add(entry.license);
      }
    }

    const order = ['docx', 'odt', 'pages', 'pdf', 'xps', 'pptx', 'odp', 'key'];
    const grouped = new Map<string, ExternalParityCacheRow[]>();
    for (const row of rows) {
      const fmt = canonicalParityFormatKey(String(row.format ?? 'unknown'));
      const list = grouped.get(fmt) ?? [];
      list.push(row);
      grouped.set(fmt, list);
    }

    const allSsims: number[] = [];
    let totalExactPageMatches = 0;
    const byFormat: StatusExternalFormatRow[] = [];
    const keys = [...order.filter((k) => grouped.has(k)), ...[...grouped.keys()].filter((k) => !order.includes(k)).sort()];
    for (const fmt of keys) {
      const list = grouped.get(fmt)!;
      const parseOk = list.filter((r) => r.parseOk === true).length;
      const irClean = list.filter((r) => r.parseOk === true && (r.irViolations ?? 0) === 0).length;
      const ssims = list
        .map((r) => r.meanSsim ?? r.visual?.meanSsim)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const exactPageMatches = list.filter(
        (r) => r.pageDelta === 0 || r.visual?.pageMatch === true,
      ).length;
      totalExactPageMatches += exactPageMatches;
      allSsims.push(...ssims);
      byFormat.push({
        format: fmt.toUpperCase(),
        total: list.length,
        parseOk,
        irClean,
        ssimMeasured: ssims.length,
        exactPageMatches,
        meanSsim: ssims.length > 0 ? round4(ssims.reduce((a, b) => a + b, 0) / ssims.length) : null,
        minSsim: ssims.length > 0 ? round4(Math.min(...ssims)) : null,
      });
    }

    return {
      generatedAt: raw.generatedAt ?? new Date().toISOString(),
      total: raw.total ?? rows.length,
      parsedOk: raw.parsedOk ?? rows.filter((r) => r.parseOk === true).length,
      irClean: raw.irClean ?? rows.filter((r) => r.parseOk === true && (r.irViolations ?? 0) === 0).length,
      ssimMeasured: allSsims.length,
      exactPageMatches: totalExactPageMatches,
      meanSsim: allSsims.length > 0 ? round4(allSsims.reduce((a, b) => a + b, 0) / allSsims.length) : null,
      minSsim: allSsims.length > 0 ? round4(Math.min(...allSsims)) : null,
      licenses: [...licenses].sort(),
      byFormat,
    };
  } catch {
    return null;
  }
}

interface PdfjsBaselineCacheJson {
  readonly meanSsim?: number | null;
  readonly minSsim?: number | null;
  readonly total?: number;
  readonly pageMatches?: number;
  readonly upstreamCommit?: string;
  readonly upstreamLicense?: string;
  readonly byCategory?: readonly StatusPdfjsCategoryRow[];
}

/**
 * Loads cached PDF.js parity telemetry when `pdfjs-baseline.json` exists; otherwise returns null.
 */
export function loadPdfjsParityFromCache(
  repoRoot: string,
  baselinePath = resolve(repoRoot, 'tools/validation/.cache/pdfjs-baseline.json'),
): StatusPdfjsParity | null {
  if (!existsSync(baselinePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(baselinePath, 'utf8')) as PdfjsBaselineCacheJson;
    const byCategory = Array.isArray(raw.byCategory) ? raw.byCategory : [];
    return {
      meanSsim: raw.meanSsim ?? null,
      minSsim: raw.minSsim ?? null,
      total: raw.total ?? 0,
      pageMatches: raw.pageMatches ?? 0,
      upstreamCommit: raw.upstreamCommit ?? 'unknown',
      upstreamLicense: raw.upstreamLicense ?? 'Apache-2.0',
      byCategory: byCategory.map((row) => ({
        category: row.category,
        documents: row.documents,
        pagesCompared: row.pagesCompared,
        meanSsim: row.meanSsim ?? null,
        minSsim: row.minSsim ?? null,
      })),
    };
  } catch (error) {
    console.warn(
      `loadPdfjsParityFromCache: failed to read ${baselinePath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
}

const MAX_TITLE_CHARS = 110;

/** Collapses whitespace and truncates very long thesis titles so table rows stay compact. */
export function cleanDocumentTitle(raw: string, fallback: string): string {
  const title = raw.replace(/\s+/g, ' ').trim();
  if (title.length === 0) return fallback;
  return title.length > MAX_TITLE_CHARS ? `${title.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…` : title;
}

const PDFJS_ACRONYMS: Readonly<Record<string, string>> = {
  cid: 'CID',
  cff: 'CFF',
  jbig2: 'JBIG2',
  jpx: 'JPX',
  smask: 'SMask',
  xref: 'xref',
  mcid: 'MCID',
  url: 'URL',
  acroform: 'AcroForm',
  type3: 'Type 3',
};

/** `pdfjs/ArabicCIDTrueType.pdf` → `Arabic CID TrueType`; `acroform_calculation_order.pdf` → `AcroForm Calculation Order`. */
export function pdfjsFixtureTitle(label: string): string {
  const stem = basename(label).replace(/\.[^.]+$/, '');
  const words = stem
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d{3,})/g, '$1 $2')
    .split(/[\s_-]+/)
    .filter((w) => w.length > 0)
    .map((w) => PDFJS_ACRONYMS[w.toLowerCase()] ?? (/^[a-z]/.test(w) ? w[0]!.toUpperCase() + w.slice(1) : w));
  return words.join(' ').replace('True Type', 'TrueType');
}

function meanOfNumbers(values: readonly number[]): number | null {
  return values.length > 0 ? round4(values.reduce((a, b) => a + b, 0) / values.length) : null;
}

interface ExternalDocRow {
  readonly id?: string;
  readonly title?: string;
  readonly format?: string;
  readonly libreOfficePages?: number | null;
  readonly odvPages?: number | null;
  readonly pageDelta?: number | null;
  readonly meanSsim?: number | null;
  readonly pageSsim?: readonly number[];
}

/**
 * Maps cached external-dissertation parity rows into unified document rows (not openable: the
 * binaries are never committed). Returns `[]` (fail-soft) when the cache is missing or unreadable.
 */
export function loadExternalDocumentRowsFromCache(parityPath = EXTERNAL_PARITY_PATH): readonly StatusDocumentRow[] {
  if (!existsSync(parityPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(parityPath, 'utf8')) as { readonly rows?: readonly ExternalDocRow[] };
    const rows: StatusDocumentRow[] = [];
    const sourceRows = Array.isArray(raw.rows) ? raw.rows : [];
    // `zenodo-14265682-some-long-slug` → `zenodo-14265682` keeps the exported JSON small; fall back
    // to the full id for any row whose `(shortId, format)` would collide.
    const shortKeys = sourceRows.map((row) => {
      const fmt = canonicalParityFormatKey(String(row.format ?? ''));
      const shortId = /^[a-z]+-\d+/i.exec(row.id ?? '')?.[0] ?? row.id ?? '';
      return { shortId, key: `${shortId}.${fmt}` };
    });
    const keyCounts = new Map<string, number>();
    for (const entry of shortKeys) {
      keyCounts.set(entry.key, (keyCounts.get(entry.key) ?? 0) + 1);
    }
    for (const [index, row] of sourceRows.entries()) {
      const format = canonicalParityFormatKey(String(row.format ?? ''));
      if (format === '' || format === 'unknown') continue;
      const entry = shortKeys[index]!;
      const id = ((keyCounts.get(entry.key) ?? 0) === 1 ? entry.shortId : row.id) || `external-${index}`;
      const ssims = (row.pageSsim ?? ([] as readonly number[])).filter((v: number) => Number.isFinite(v)).map(round4);
      const meanSsim =
        typeof row.meanSsim === 'number' && Number.isFinite(row.meanSsim) ? round4(row.meanSsim) : meanOfNumbers(ssims);
      const pageDelta = row.pageDelta ?? 0;
      rows.push({
        file: `${id}.${format}`,
        title: cleanDocumentTitle(row.title ?? '', id),
        format: displayParityFormat(format),
        odvPages: row.odvPages ?? null,
        refPages: row.libreOfficePages ?? null,
        pageDelta,
        pageMatch: pageDelta === 0,
        meanSsim,
        pageSsim: ssims,
        openable: false,
      });
    }
    return rows;
  } catch {
    return [];
  }
}

interface PdfjsDocRow {
  readonly label?: string;
  readonly pageSsim?: readonly number[];
  readonly pageMatch?: boolean;
}

/**
 * Maps cached PDF.js regression fixtures into unified document rows. The baseline does not record
 * page counts, so `odvPages` / `refPages` are `null` and `pageDelta` is 0.
 */
export function loadPdfjsDocumentRowsFromCache(
  baselinePath = PDFJS_BASELINE_PATH,
): readonly StatusDocumentRow[] {
  if (!existsSync(baselinePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(baselinePath, 'utf8')) as { readonly documents?: readonly PdfjsDocRow[] };
    const rows: StatusDocumentRow[] = [];
    for (const doc of Array.isArray(raw.documents) ? raw.documents : []) {
      if (!doc.label) continue;
      const ssims = (doc.pageSsim ?? ([] as readonly number[])).filter((v: number) => Number.isFinite(v)).map(round4);
      rows.push({
        file: doc.label,
        title: pdfjsFixtureTitle(doc.label),
        format: 'PDF',
        odvPages: null,
        refPages: null,
        pageDelta: 0,
        pageMatch: doc.pageMatch === true,
        meanSsim: meanOfNumbers(ssims),
        pageSsim: ssims,
        openable: false,
      });
    }
    return rows;
  } catch {
    return [];
  }
}

/** Attaches first · mid · last samples inline onto the matching (core) document rows. */
export function attachDeepPageSamples(
  documents: readonly StatusDocumentRow[],
  samples: readonly DeepPageSample[] | undefined,
): readonly StatusDocumentRow[] {
  if (samples === undefined || samples.length === 0) return documents;
  const byFile = new Map(samples.map((s) => [s.file, s]));
  return documents.map((d) => {
    const sample = byFile.get(d.file);
    return sample === undefined || !d.openable
      ? d
      : { ...d, deepPageSamples: { sampledPages: sample.sampledPages, pageSsim: sample.pageSsim } };
  });
}

export interface StatusRealPdfA11yCorpus {
  readonly totalPdfs: number;
  readonly parsedOk: number;
  readonly inferredOk: number;
  readonly withTextLayer: number;
  readonly originallyTagged: number;
  readonly originallyUntagged: number;
  readonly puaCleanCount: number;
  readonly meanTextRetention: number | null;
  readonly totals: {
    readonly pages: number;
    readonly headings: number;
    readonly tables: number;
    readonly lists: number;
    readonly footnotes: number;
    readonly codeBlocks: number;
    readonly figures: number;
    readonly formLabels: number;
    readonly multiColumnPages: number;
    readonly artifactsFiltered: number;
  };
}

export interface StatusLineRoleModelPerClass {
  readonly label: string;
  readonly n: number;
  readonly f1Model: number;
  readonly f1Heuristic: number;
  readonly precision: number;
  readonly recall: number;
}

export interface StatusLineRoleModelRelease {
  readonly repository: string;
  readonly modelVersion: string;
  readonly releaseTag: string;
  readonly assetName: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface StatusLineRoleModel {
  /** From `tools/validation/ml/model-release.json` when a model has been published to a GitHub Release. */
  readonly release?: StatusLineRoleModelRelease;
  readonly modelVersion: string;
  readonly trainedAt: string;
  readonly sourceCommit?: string | null;
  readonly metrics: {
    readonly macroF1: { readonly model: number; readonly heuristic: number };
    readonly perClass: readonly StatusLineRoleModelPerClass[];
  };
  readonly levelAgnosticHeadingF1?: {
    readonly model: number | null;
    readonly heuristic: number | null;
  };
  readonly export: { readonly bytes: number; readonly trees: number; readonly iterations: number };
  readonly parity: { readonly passed: boolean; readonly maxAbsDiff: number; readonly rows: number };
  readonly flags: { readonly runtimeActive: boolean; readonly usedFor: readonly string[] };
  readonly history?: readonly {
    readonly modelVersion: string;
    readonly trainedAt: string;
    readonly macroF1Model: number | null;
    readonly macroF1Heuristic: number | null;
    readonly headingF1Model: number | null;
    readonly headingF1Heuristic: number | null;
  }[];
}

/** Reads the Release pointer (fail-soft: null when absent or malformed). */
export function loadModelReleasePointer(path: string = MODEL_RELEASE_POINTER_PATH): StatusLineRoleModelRelease | null {
  if (!existsSync(path)) return null;
  try {
    const p = JSON.parse(readFileSync(path, 'utf8')) as Partial<StatusLineRoleModelRelease>;
    if (
      typeof p.repository !== 'string' ||
      typeof p.modelVersion !== 'string' ||
      typeof p.releaseTag !== 'string' ||
      typeof p.assetName !== 'string' ||
      typeof p.sha256 !== 'string' ||
      typeof p.sizeBytes !== 'number'
    ) {
      return null;
    }
    return {
      repository: p.repository,
      modelVersion: p.modelVersion,
      releaseTag: p.releaseTag,
      assetName: p.assetName,
      sha256: p.sha256,
      sizeBytes: p.sizeBytes,
    };
  } catch {
    return null;
  }
}

/** Loads committed `model-status.json` for the status dashboard (fail-soft). */
export function loadLineRoleModelFromPublic(
  path: string = MODEL_STATUS_PATH,
  releasePath: string = MODEL_RELEASE_POINTER_PATH,
): StatusLineRoleModel | null {
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as StatusLineRoleModel;
    if (typeof raw.modelVersion !== 'string' || typeof raw.trainedAt !== 'string') return null;
    if (!raw.metrics?.macroF1 || !Array.isArray(raw.metrics.perClass)) return null;
    const release = loadModelReleasePointer(releasePath);
    return release === null ? raw : { ...raw, release };
  } catch {
    return null;
  }
}

/** Opt-in sequence (BiGRU + text) model: mirror of `tools/validation/ml/model-release-seq.json` for the /status card. */
export interface StatusLineRoleSeqModel {
  readonly repository: string;
  readonly modelVersion: string;
  readonly releaseTag: string;
  readonly assetName: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly splitVersion: number;
  readonly trainedAt: string;
  readonly d: number;
  readonly layers: number;
  readonly parity: { readonly maxAbsDiff: number; readonly rows: number };
  readonly metrics: {
    readonly testDocs: number;
    readonly macroF1: number;
    readonly headingF1: number;
    readonly h1: number;
    readonly h2: number;
    readonly h3: number;
    readonly baseline: { readonly macroF1: number; readonly headingF1: number };
    readonly caveats: readonly string[];
  };
}

/** Reads the sequence-model Release pointer (fail-soft: null when absent or malformed). */
export function loadSeqModelReleasePointer(path: string = SEQ_RELEASE_POINTER_PATH): StatusLineRoleSeqModel | null {
  if (!existsSync(path)) return null;
  try {
    const p = JSON.parse(readFileSync(path, 'utf8')) as Partial<StatusLineRoleSeqModel>;
    const m = p.metrics;
    if (
      typeof p.repository !== 'string' || typeof p.modelVersion !== 'string' || typeof p.releaseTag !== 'string' ||
      typeof p.assetName !== 'string' || typeof p.sha256 !== 'string' || typeof p.sizeBytes !== 'number' ||
      typeof p.splitVersion !== 'number' || typeof p.trainedAt !== 'string' || typeof p.d !== 'number' ||
      typeof p.layers !== 'number' || m === undefined || typeof m.macroF1 !== 'number' || typeof m.headingF1 !== 'number' ||
      m.baseline === undefined || p.parity === undefined
    ) {
      return null;
    }
    return {
      repository: p.repository, modelVersion: p.modelVersion, releaseTag: p.releaseTag, assetName: p.assetName,
      sha256: p.sha256, sizeBytes: p.sizeBytes, splitVersion: p.splitVersion, trainedAt: p.trainedAt, d: p.d, layers: p.layers,
      parity: { maxAbsDiff: p.parity.maxAbsDiff, rows: p.parity.rows },
      metrics: {
        testDocs: m.testDocs, macroF1: m.macroF1, headingF1: m.headingF1, h1: m.h1, h2: m.h2, h3: m.h3,
        baseline: { macroF1: m.baseline.macroF1, headingF1: m.baseline.headingF1 },
        caveats: Array.isArray(m.caveats) ? m.caveats : [],
      },
    };
  } catch {
    return null;
  }
}

export interface StatusPdfA11yBenchmark {
  readonly methodology: string;
  readonly totalDocs: number;
  readonly measuredDocs: number;
  readonly meanBodyPreservation: number | null;
  readonly maxArtifactFalsePositiveRate: number | null;
  readonly p95ArtifactFalsePositiveRate: number | null;
  readonly meanReadingOrderTau: number | null;
  readonly meanHeadingF1: number | null;
  readonly meanListF1: number | null;
  readonly meanTableF1: number | null;
  readonly meanFootnoteF1: number | null;
  readonly allPuaClean: boolean;
  readonly docs: readonly {
    readonly file: string;
    readonly bodyPreservation: number | null;
    readonly artifactFalsePositiveRate: number | null;
    readonly readingOrderTau: number | null;
    readonly headingF1: number | null;
    readonly listF1: number | null;
    readonly tableF1: number | null;
    readonly footnoteF1: number | null;
    readonly codeF1: number | null;
    readonly figurePuaClean: boolean | null;
    readonly compositeScore: number | null;
    readonly note?: string;
  }[];
}

interface ExternalA11yRoundTripDoc {
  readonly id?: string;
  readonly file?: string;
  readonly bodyPreservation?: number | null;
  readonly artifactFalsePositiveRate?: number | null;
  readonly readingOrderTau?: number | null;
  readonly headingF1?: number | null;
  readonly listF1?: number | null;
  readonly tableF1?: number | null;
  readonly footnoteF1?: number | null;
  readonly codeF1?: number | null;
  readonly figurePuaClean?: boolean | null;
  readonly compositeScore?: number | null;
}

interface ExternalA11ySummaryJson {
  readonly roundTrip?: {
    readonly docs?: readonly ExternalA11yRoundTripDoc[];
    readonly aggregate?: {
      readonly measured?: number;
      readonly meanBodyPreservation?: number | null;
      readonly maxArtifactFpr?: number | null;
      readonly p95ArtifactFpr?: number | null;
      readonly puaCleanCount?: number;
      readonly meanReadingOrderTau?: number | null;
      readonly meanHeadingF1?: number | null;
      readonly meanListF1?: number | null;
      readonly meanTableF1?: number | null;
      readonly meanFootnoteF1?: number | null;
    };
  };
  readonly realPdfCorpus?: {
    readonly totalPdfs?: number;
    readonly parsedOk?: number;
    readonly inferredOk?: number;
    readonly withTextLayer?: number;
    readonly originallyTagged?: number;
    readonly originallyUntagged?: number;
    readonly puaCleanCount?: number;
    readonly meanTextRetention?: number | null;
    readonly totals?: {
      readonly pages?: number;
      readonly headings?: number;
      readonly tables?: number;
      readonly lists?: number;
      readonly footnotes?: number;
      readonly codeBlocks?: number;
      readonly figures?: number;
      readonly formLabels?: number;
      readonly multiColumnPages?: number;
      readonly artifactsFiltered?: number;
    };
  };
}

function round4OrNull(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? round4(v) : null;
}

/**
 * Loads the cached 100+ PDF accessibility evaluation (`a11y-summary.json`) produced by
 * `runExternalPdfA11y.ts`. Returns `null` (fail-soft) when the cache is absent or unreadable.
 */
export function loadExternalA11yFromCache(
  summaryPath = EXTERNAL_A11Y_SUMMARY_PATH,
): {
  readonly pdfA11yBenchmark: StatusPdfA11yBenchmark | null;
  readonly pdfA11yCorpus: StatusRealPdfA11yCorpus | null;
} | null {
  if (!existsSync(summaryPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(summaryPath, 'utf8')) as ExternalA11ySummaryJson;
    const rtDocs = Array.isArray(raw.roundTrip?.docs) ? raw.roundTrip.docs : [];
    const agg = raw.roundTrip?.aggregate;
    const measuredDocs = agg?.measured ?? rtDocs.length;

    const pdfA11yBenchmark: StatusPdfA11yBenchmark | null =
      rtDocs.length === 0
        ? null
        : {
            methodology:
              'DOCX/ODT ground truth → LibreOffice PDF → strip /StructTreeRoot & BDC → @office-document-viewer/pdf-a11y',
            totalDocs: rtDocs.length,
            measuredDocs,
            meanBodyPreservation: round4OrNull(agg?.meanBodyPreservation),
            maxArtifactFalsePositiveRate: round4OrNull(agg?.maxArtifactFpr),
            p95ArtifactFalsePositiveRate: round4OrNull(agg?.p95ArtifactFpr),
            meanReadingOrderTau: round4OrNull(agg?.meanReadingOrderTau),
            meanHeadingF1: round4OrNull(agg?.meanHeadingF1),
            meanListF1: round4OrNull(agg?.meanListF1),
            meanTableF1: round4OrNull(agg?.meanTableF1),
            meanFootnoteF1: round4OrNull(agg?.meanFootnoteF1),
            allPuaClean: measuredDocs > 0 && (agg?.puaCleanCount ?? 0) === measuredDocs,
            docs: rtDocs.map((d, index) => ({
              file: d.file || d.id || `doc-${index}`,
              bodyPreservation: round4OrNull(d.bodyPreservation),
              artifactFalsePositiveRate: round4OrNull(d.artifactFalsePositiveRate),
              readingOrderTau: round4OrNull(d.readingOrderTau),
              headingF1: round4OrNull(d.headingF1),
              listF1: round4OrNull(d.listF1),
              tableF1: round4OrNull(d.tableF1),
              footnoteF1: round4OrNull(d.footnoteF1),
              codeF1: round4OrNull(d.codeF1),
              figurePuaClean: typeof d.figurePuaClean === 'boolean' ? d.figurePuaClean : null,
              compositeScore: round4OrNull(d.compositeScore),
            })),
          };

    const rc = raw.realPdfCorpus;
    const parsedOk = rc?.parsedOk ?? 0;
    const inferredOk = rc?.inferredOk ?? 0;
    const originallyTagged = rc?.originallyTagged ?? 0;
    const rawUntagged = rc?.originallyUntagged ?? 0;
    const originallyUntagged =
      originallyTagged + rawUntagged > parsedOk ? Math.max(0, parsedOk - originallyTagged) : rawUntagged;
    const pdfA11yCorpus: StatusRealPdfA11yCorpus | null =
      rc && typeof rc.totalPdfs === 'number' && rc.totalPdfs > 0
        ? {
            totalPdfs: rc.totalPdfs,
            parsedOk,
            inferredOk,
            withTextLayer: rc.withTextLayer ?? 0,
            originallyTagged,
            originallyUntagged,
            puaCleanCount: Math.min(rc.puaCleanCount ?? 0, inferredOk),
            meanTextRetention: round4OrNull(rc.meanTextRetention),
            totals: {
              pages: rc.totals?.pages ?? 0,
              headings: rc.totals?.headings ?? 0,
              tables: rc.totals?.tables ?? 0,
              lists: rc.totals?.lists ?? 0,
              footnotes: rc.totals?.footnotes ?? 0,
              codeBlocks: rc.totals?.codeBlocks ?? 0,
              figures: rc.totals?.figures ?? 0,
              formLabels: rc.totals?.formLabels ?? 0,
              multiColumnPages: rc.totals?.multiColumnPages ?? 0,
              artifactsFiltered: rc.totals?.artifactsFiltered ?? 0,
            },
          }
        : null;

    if (pdfA11yBenchmark === null && pdfA11yCorpus === null) return null;
    return { pdfA11yBenchmark, pdfA11yCorpus };
  } catch {
    return null;
  }
}

/**
 * Serialises the report with 2-space indentation but ONE line per `documents[]` row (and per
 * `pdfA11yBenchmark.docs[]` row), keeping `parity-report.json` small.
 */
export function serializeStatusReport(report: {
  readonly documents: readonly StatusDocumentRow[];
  readonly pdfA11yBenchmark?: { readonly docs?: readonly unknown[] } | null;
}): string {
  const { documents, pdfA11yBenchmark, ...rest } = report as {
    readonly documents: readonly StatusDocumentRow[];
    readonly pdfA11yBenchmark?: ({ readonly docs?: readonly unknown[] } & Record<string, unknown>) | null;
  } & Record<string, unknown>;
  const docsPlaceholder = '__ODV_DOCUMENTS__';
  const a11yDocsPlaceholder = '__ODV_A11Y_DOCS__';
  const hasA11yDocs = Array.isArray(pdfA11yBenchmark?.docs);
  const compactPayload: Record<string, unknown> = {
    ...rest,
    documents: docsPlaceholder,
    ...(pdfA11yBenchmark !== undefined
      ? {
          pdfA11yBenchmark:
            pdfA11yBenchmark && hasA11yDocs
              ? { ...pdfA11yBenchmark, docs: a11yDocsPlaceholder }
              : pdfA11yBenchmark,
        }
      : {}),
  };
  let text = JSON.stringify(compactPayload, null, 2);
  const docLines = documents.map((d) => `    ${JSON.stringify(d)}`);
  text = text.replace(`"${docsPlaceholder}"`, `[\n${docLines.join(',\n')}\n  ]`);
  if (pdfA11yBenchmark && hasA11yDocs) {
    const a11yLines = (pdfA11yBenchmark.docs ?? []).map((d) => `      ${JSON.stringify(d)}`);
    text = text.replace(`"${a11yDocsPlaceholder}"`, `[\n${a11yLines.join(',\n')}\n    ]`);
  }
  return `${text}\n`;
}

export interface StatusUnifiedSummary {
  readonly total: number;
  readonly measured: number;
  readonly pageMatches: number;
  readonly pageMismatches: number;
  readonly meanAbsPageDelta: number;
  readonly maxAbsPageDelta: number;
  readonly meanSsim: number | null;
  readonly minSsim: number | null;
}

export interface StatusFormatSummary {
  readonly count: number;
  readonly pageMatches: number;
  readonly meanSsim: number;
  readonly minSsim: number;
}

/**
 * Summarises the entire unified `documents[]` array. `meanSsim` is the mean of per-document means,
 * `minSsim` is the single worst page anywhere, and page-delta stats only count rows whose upstream
 * baseline recorded page counts.
 */
export function summarizeUnifiedDocuments(documents: readonly StatusDocumentRow[]): {
  readonly summary: StatusUnifiedSummary;
  readonly byFormat: Readonly<Record<string, StatusFormatSummary>>;
} {
  const measured = documents.filter((d) => d.meanSsim !== null);
  const counted = documents.filter((d) => d.odvPages !== null);
  const absDeltas = counted.map((d) => Math.abs(d.pageDelta));
  const allPageSsims = documents.flatMap((d) => d.pageSsim);
  const summary: StatusUnifiedSummary = {
    total: documents.length,
    measured: measured.length,
    pageMatches: documents.filter((d) => d.pageMatch).length,
    pageMismatches: documents.filter((d) => !d.pageMatch).length,
    meanAbsPageDelta: absDeltas.length > 0 ? round4(absDeltas.reduce((a, b) => a + b, 0) / absDeltas.length) : 0,
    maxAbsPageDelta: absDeltas.length > 0 ? Math.max(...absDeltas) : 0,
    meanSsim: meanOfNumbers(measured.map((d) => d.meanSsim as number)),
    minSsim: allPageSsims.length > 0 ? round4(Math.min(...allPageSsims)) : null,
  };

  const byFormat: Record<string, StatusFormatSummary> = {};
  for (const fmt of ['PDF', 'DOCX', 'ODT', 'PAGES', 'XPS', 'PPTX', 'ODP', 'KEY']) {
    const group = documents.filter((d) => displayParityFormat(d.format) === fmt);
    if (group.length === 0) continue;
    const groupSsims = group.flatMap((d) => d.pageSsim);
    byFormat[fmt] = {
      count: group.length,
      pageMatches: group.filter((d) => d.pageMatch).length,
      meanSsim: meanOfNumbers(group.filter((d) => d.meanSsim !== null).map((d) => d.meanSsim as number)) ?? 0,
      minSsim: groupSsims.length > 0 ? round4(Math.min(...groupSsims)) : 0,
    };
  }
  return { summary, byFormat };
}

/** Maps WASM island size checks into status-dashboard telemetry rows. */
export function mapWasmIslandsForStatus(repoRoot: string): readonly StatusWasmIsland[] {
  const report = checkAllWasmSizeBudgets(repoRoot);
  return report.islands.map((island) => {
    const budget = WASM_ISLAND_BUDGETS.find((item) => item.id === island.id);
    return {
      id: island.id,
      rawBytes: island.rawBytes,
      gzipBytes: island.gzipBytes,
      brotliBytes: island.brotliBytes,
      rawBudgetBytes: budget?.rawBudgetBytes ?? 0,
      brotliBudgetBytes: budget?.brotliBudgetBytes ?? 0,
      ok: island.ok,
      skipped: island.skipped,
    };
  });
}

/**
 * Builds deep-page SSIM rows from a visual diff JSON payload (first · mid · last sampling).
 */
export function buildDeepPageSamplesFromVisual(
  visual: VisualJsonPayload,
  flagshipFiles: readonly string[] = DEEP_PAGE_FLAGSHIP_FILES,
  minPages = 10,
): readonly DeepPageSample[] {
  const flagship = new Set(flagshipFiles);
  const samples: DeepPageSample[] = [];
  for (const d of visual.docs) {
    const file = basename(d.label);
    if (!flagship.has(file)) continue;
    if (d.odvPages < minPages) continue;
    const ssims = (d.pageSsim ?? []).filter((v) => Number.isFinite(v)).map(round4);
    if (ssims.length === 0) continue;
    const indices = selectSamplePageIndices(d.odvPages, 'first,mid,last');
    const meanSsim = round4(ssims.reduce((a, b) => a + b, 0) / ssims.length);
    samples.push({
      file,
      format: extname(file).slice(1).toUpperCase(),
      totalPages: d.odvPages,
      sampledPages: indices.map((i) => i + 1),
      pageSsim: ssims,
      meanSsim,
    });
  }
  return samples;
}

/**
 * Runs the PDF accessibility round-trip bench and returns its parsed `ODV_A11Y_JSON=` payload.
 * The bench exits 1 when any document is unmeasured (e.g. engine or soffice missing), but it still
 * prints the JSON line, so the non-zero exit is tolerated and the stdout on the error is read.
 */
function runPdfA11yBench(): A11yJsonPayload | null {
  let stdout: string;
  try {
    stdout = execFileSync('bun', [resolve(ROOT, 'tools/validation/src/a11y/runPdfA11yBench.ts')], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    stdout = (error as { stdout?: string }).stdout ?? '';
  }
  const jsonLine = stdout.split('\n').find((line) => line.startsWith('ODV_A11Y_JSON='));
  if (jsonLine === undefined) {
    console.warn('runPdfA11yBench.ts did not emit ODV_A11Y_JSON=; pdfA11yBenchmark will be omitted');
    return null;
  }
  return JSON.parse(jsonLine.slice('ODV_A11Y_JSON='.length)) as A11yJsonPayload;
}

function runVisualDiffCli(extraArgs: readonly string[]): VisualJsonPayload {
  const rawOut = execFileSync(
    'bun',
    [resolve(ROOT, 'tools/validation/src/visual/runVisualDiff.ts'), ...extraArgs],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  const jsonLine = rawOut.split('\n').find((line) => line.startsWith('ODV_VISUAL_JSON='));
  if (jsonLine === undefined) {
    throw new Error('runVisualDiff.ts did not emit ODV_VISUAL_JSON=');
  }
  return JSON.parse(jsonLine.slice('ODV_VISUAL_JSON='.length)) as VisualJsonPayload;
}

function collectDeepPageSamples(withDeepPages: boolean): readonly DeepPageSample[] | undefined {
  if (!withDeepPages) return undefined;
  try {
    const filesArg = DEEP_PAGE_FLAGSHIP_FILES.map((f) => resolve(TEST_DOCS, f)).join(',');
    const visual = runVisualDiffCli([
      '--dpi',
      '110',
      '--max-pages',
      '999',
      '--sample-pages',
      'first,mid,last',
      '--files',
      filesArg,
    ]);
    const samples = buildDeepPageSamplesFromVisual(visual);
    return samples.length > 0 ? samples : undefined;
  } catch (error) {
    console.warn(
      `deep-page visual sampling failed (continuing without deepPageSamples): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return undefined;
  }
}

function buildReportFromVisual(visual: VisualJsonPayload, withDeepPages: boolean) {
  const metaByFile = new Map(CORPUS.map((c) => [c.file, c]));
  const coreDocuments: readonly StatusDocumentRow[] = visual.docs.map((d) => {
    const file = basename(d.label);
    const ssims = (d.pageSsim ?? []).filter((v) => Number.isFinite(v)).map(round4);
    return {
      file,
      title: metaByFile.get(file)?.title ?? file,
      format: displayParityFormat(extname(file).slice(1)),
      odvPages: d.odvPages,
      refPages: d.loPages,
      pageDelta: d.pageDelta,
      pageMatch: d.pageMatch,
      meanSsim: meanOfNumbers(ssims),
      pageSsim: ssims,
      openable: true,
    };
  });
  const deepPageSamples = collectDeepPageSamples(withDeepPages);
  const documents = [
    ...attachDeepPageSamples(coreDocuments, deepPageSamples),
    ...loadExternalDocumentRowsFromCache(EXTERNAL_PARITY_PATH),
    ...loadPdfjsDocumentRowsFromCache(PDFJS_BASELINE_PATH),
  ];
  const { summary, byFormat } = summarizeUnifiedDocuments(documents);

  const upstream = JSON.parse(readFileSync(UPSTREAM_PATH, 'utf8')) as {
    readonly commit?: string;
  };
  const conf = runFactsConformance();
  const ledger = verifyFactsLedger();

  const cachedA11y = loadExternalA11yFromCache(EXTERNAL_A11Y_SUMMARY_PATH);
  let pdfA11yBenchmark: StatusPdfA11yBenchmark | null = cachedA11y?.pdfA11yBenchmark ?? null;
  const pdfA11yCorpus: StatusRealPdfA11yCorpus | null = cachedA11y?.pdfA11yCorpus ?? null;

  if (pdfA11yBenchmark === null) {
    const a11yPayload = runPdfA11yBench();
    const a11yDocs = a11yPayload?.docs ?? [];
    const measuredA11y = a11yDocs.filter(
      (d): d is A11yJsonDoc & { readonly metrics: A11yJsonMetrics } => d.metrics !== undefined,
    );
    const fprs = measuredA11y.map((d) => d.metrics.artifactFalsePositiveRate).sort((a, b) => a - b);
    const p95Fpr =
      fprs.length > 0 ? round4(fprs[Math.min(fprs.length - 1, Math.floor(0.95 * (fprs.length - 1)))]!) : null;
    pdfA11yBenchmark =
      a11yPayload === null
        ? null
        : {
            methodology:
              'DOCX/ODT ground truth → LibreOffice PDF → strip /StructTreeRoot & BDC → @office-document-viewer/pdf-a11y',
            totalDocs: a11yDocs.length,
            measuredDocs: measuredA11y.length,
            meanBodyPreservation: meanOrNull(measuredA11y.map((d) => d.metrics.bodyPreservation)),
            maxArtifactFalsePositiveRate: maxOrNull(measuredA11y.map((d) => d.metrics.artifactFalsePositiveRate)),
            p95ArtifactFalsePositiveRate: p95Fpr,
            meanReadingOrderTau: meanOrNull(measuredA11y.map((d) => d.metrics.readingOrderTau)),
            meanHeadingF1: meanOrNull(measuredA11y.map((d) => d.metrics.headingF1)),
            meanListF1: meanOrNull(measuredA11y.map((d) => d.metrics.listF1)),
            meanTableF1: meanOrNull(measuredA11y.map((d) => d.metrics.tableF1)),
            meanFootnoteF1: meanOrNull(measuredA11y.map((d) => d.metrics.footnoteF1)),
            allPuaClean: measuredA11y.length > 0 && measuredA11y.every((d) => d.metrics.figurePuaClean),
            docs: a11yDocs.map((d) => {
              const m = d.metrics;
              return {
                file: d.label,
                bodyPreservation: m ? round4(m.bodyPreservation) : null,
                artifactFalsePositiveRate: m ? round4(m.artifactFalsePositiveRate) : null,
                readingOrderTau: m ? round4(m.readingOrderTau) : null,
                headingF1: m ? round4(m.headingF1) : null,
                listF1: m ? round4(m.listF1) : null,
                tableF1: m ? round4(m.tableF1) : null,
                footnoteF1: m ? round4(m.footnoteF1) : null,
                codeF1: m ? round4(m.codeF1) : null,
                figurePuaClean: m ? m.figurePuaClean : null,
                compositeScore: m ? round4(m.compositeScore) : null,
                ...(d.note !== undefined ? { note: d.note } : {}),
              };
            }),
          };
  }

  const wasmIslands = mapWasmIslandsForStatus(ROOT);
  const lineRoleModel = loadLineRoleModelFromPublic();
  const lineRoleSeqModel = loadSeqModelReleasePointer();

  const report = {
    generatedAt: new Date().toISOString(),
    dpi: 110,
    maxPagesMeasuredPerDoc: 2,
    referenceTools: {
      soffice: visual.tools.soffice ?? 'LibreOffice',
      pdftoppm: visual.tools.pdftoppm === true,
    },
    summary,
    facts: {
      upstreamCommit: upstream.commit ?? 'unknown',
      suitesTotal: conf.suites.length,
      vectorsPassed: conf.passed,
      vectorsTotal: conf.totalCases,
      factSetsTotal: ledger.totalFactSets,
      factsMapped: ledger.mappedFacts,
      factsTotal: ledger.totalFacts,
      unmappedFacts: ledger.unmappedFactIds.length,
      byStatus: mapFactsByStatusForStatus(ledger.byStatus),
      suites: mapFactsSuitesForStatus(conf.suites),
    },
    byFormat,
    documents,
    pdfA11yBenchmark,
    ...(pdfA11yCorpus !== null ? { pdfA11yCorpus } : {}),
    ...(lineRoleModel !== null ? { lineRoleModel } : {}),
    ...(lineRoleSeqModel !== null ? { lineRoleSeqModel } : {}),
    wasmIslands,
  };

  return report;
}

function isMain(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return (
      resolve(dirname(fileURLToPath(import.meta.url)), 'exportStatusReport.ts') === resolve(script) ||
      script.endsWith('exportStatusReport.ts')
    );
  } catch {
    return script.endsWith('exportStatusReport.ts');
  }
}

if (isMain()) {
  const { withDeepPages } = parseExportStatusArgv(process.argv.slice(2));
  const filesArg = CORPUS.map((c) => resolve(TEST_DOCS, c.file)).join(',');
  const visual = runVisualDiffCli(['--dpi', '110', '--max-pages', '2', '--files', filesArg]);
  const report = buildReportFromVisual(visual, withDeepPages);

  writeFileSync(OUT_PATH, serializeStatusReport(report), 'utf8');
  console.log(
    `Wrote ${OUT_PATH}: ${report.documents.length} docs, meanSsim=${report.summary.meanSsim}, pageMatches=${report.summary.pageMatches}/${report.summary.total}, vectors=${report.facts.vectorsPassed}/${report.facts.vectorsTotal}, facts=${report.facts.factsMapped}/${report.facts.factsTotal}`,
  );
  if (report.pdfA11yBenchmark !== null) {
    console.log(
      `  PDF A11y round-trip: measured=${report.pdfA11yBenchmark.measuredDocs}/${report.pdfA11yBenchmark.totalDocs} meanR_body=${report.pdfA11yBenchmark.meanBodyPreservation} maxFPR_art=${report.pdfA11yBenchmark.maxArtifactFalsePositiveRate} allPuaClean=${report.pdfA11yBenchmark.allPuaClean}`,
    );
  }
  if (report.wasmIslands.length > 0) {
    const okCount = report.wasmIslands.filter((i) => i.ok && !i.skipped).length;
    console.log(`  WASM islands: ${okCount}/${report.wasmIslands.length} within budget`);
  }
  const deepCount = report.documents.filter((d) => d.deepPageSamples !== undefined).length;
  if (deepCount > 0) console.log(`  Deep-page samples inlined on ${deepCount} flagship documents`);
  for (const [fmt, stats] of Object.entries(report.byFormat)) {
    console.log(
      `  ${fmt.padEnd(5)} count=${stats.count} matches=${stats.pageMatches}/${stats.count} meanSsim=${stats.meanSsim} minSsim=${stats.minSsim}`,
    );
  }
}