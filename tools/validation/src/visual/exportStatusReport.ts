/**
 * Runs the visual parity benchmark across both the core 15-doc academic/office corpus and the
 * 16-doc gnarly stress suite, runs the closed-loop PDF accessibility round-trip benchmark
 * (`runPdfA11yBench.ts`), merges Lean conformance & fact-ledger telemetry, and exports
 * `apps/viewer/public/status/parity-report.json` for the `/status/` dashboard.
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
const PDFJS_BASELINE_PATH = resolve(ROOT, 'tools/validation/.cache/pdfjs-baseline.json');
const EXTERNAL_PARITY_PATH = resolve(ROOT, 'tools/validation/.cache/external-corpus/parity-summary.json');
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

    const order = ['docx', 'odt', 'pdf', 'pptx', 'odp'];
    const grouped = new Map<string, ExternalParityCacheRow[]>();
    for (const row of rows) {
      const fmt = String(row.format ?? 'unknown').toLowerCase();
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
        format: fmt,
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
  const documents = visual.docs.map((d) => {
    const file = basename(d.label);
    const meta = metaByFile.get(file);
    const format = extname(file).slice(1).toUpperCase();
    const ssims = (d.pageSsim ?? []).filter((v) => Number.isFinite(v));
    const meanSsim = ssims.length > 0 ? round4(ssims.reduce((a, b) => a + b, 0) / ssims.length) : null;
    return {
      file,
      title: meta?.title ?? file,
      format,
      suite: meta?.suite ?? 'benchmark',
      viewerPath: `/test-documents/${file}`,
      odvPages: d.odvPages,
      refPages: d.loPages,
      pageDelta: d.pageDelta,
      pageMatch: d.pageMatch,
      meanSsim,
      pageSsim: ssims.map(round4),
      words: d.structure?.words ?? 0,
    };
  });

  const byFormat: Record<
    string,
    { count: number; pageMatches: number; meanSsim: number; minSsim: number }
  > = {};
  for (const fmt of ['PDF', 'DOCX', 'ODT', 'PPTX', 'ODP']) {
    const group = documents.filter((d) => d.format === fmt);
    if (group.length === 0) continue;
    const allSsims = group.flatMap((d) => d.pageSsim);
    byFormat[fmt] = {
      count: group.length,
      pageMatches: group.filter((d) => d.pageMatch).length,
      meanSsim:
        allSsims.length > 0 ? round4(allSsims.reduce((a, b) => a + b, 0) / allSsims.length) : 0,
      minSsim: allSsims.length > 0 ? round4(Math.min(...allSsims)) : 0,
    };
  }

  const upstream = JSON.parse(readFileSync(UPSTREAM_PATH, 'utf8')) as {
    readonly commit?: string;
  };
  const conf = runFactsConformance();
  const ledger = verifyFactsLedger();

  const a11yPayload = runPdfA11yBench();
  const a11yDocs = a11yPayload?.docs ?? [];
  const measuredA11y = a11yDocs.filter(
    (d): d is A11yJsonDoc & { readonly metrics: A11yJsonMetrics } => d.metrics !== undefined,
  );
  const pdfA11yBenchmark =
    a11yPayload === null
      ? null
      : {
          methodology:
            'DOCX/ODT ground truth → LibreOffice PDF → strip /StructTreeRoot & BDC → @office-document-viewer/pdf-a11y',
          totalDocs: a11yDocs.length,
          measuredDocs: measuredA11y.length,
          meanBodyPreservation: meanOrNull(measuredA11y.map((d) => d.metrics.bodyPreservation)),
          maxArtifactFalsePositiveRate: maxOrNull(measuredA11y.map((d) => d.metrics.artifactFalsePositiveRate)),
          meanReadingOrderTau: meanOrNull(measuredA11y.map((d) => d.metrics.readingOrderTau)),
          meanHeadingF1: meanOrNull(measuredA11y.map((d) => d.metrics.headingF1)),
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

  const pdfjsParity = loadPdfjsParityFromCache(ROOT, PDFJS_BASELINE_PATH);
  const externalDissertations = loadExternalDissertationsFromCache(EXTERNAL_PARITY_PATH, EXTERNAL_MANIFEST_PATH);
  const wasmIslands = mapWasmIslandsForStatus(ROOT);
  const deepPageSamples = collectDeepPageSamples(withDeepPages);

  const report = {
    generatedAt: new Date().toISOString(),
    dpi: 110,
    maxPagesMeasuredPerDoc: 2,
    referenceTools: {
      soffice: visual.tools.soffice ?? 'LibreOffice',
      pdftoppm: visual.tools.pdftoppm === true,
    },
    summary: {
      total: visual.summary.total,
      measured: visual.summary.measured,
      pageMatches: visual.summary.pageMatches,
      pageMismatches: visual.summary.pageMismatches,
      meanAbsPageDelta: round4(visual.summary.meanAbsPageDelta),
      maxAbsPageDelta: visual.summary.maxAbsPageDelta,
      meanSsim: visual.meanSsim !== undefined ? round4(visual.meanSsim) : null,
      minSsim: visual.minSsim !== undefined ? round4(visual.minSsim) : null,
    },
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
    ...(externalDissertations !== null ? { externalDissertations } : {}),
    ...(pdfjsParity !== null ? { pdfjsParity } : {}),
    wasmIslands,
    ...(deepPageSamples !== undefined ? { deepPageSamples } : {}),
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

  writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(
    `Wrote ${OUT_PATH}: ${report.documents.length} docs, meanSsim=${report.summary.meanSsim}, pageMatches=${report.summary.pageMatches}/${report.summary.measured}, vectors=${report.facts.vectorsPassed}/${report.facts.vectorsTotal}, facts=${report.facts.factsMapped}/${report.facts.factsTotal}`,
  );
  if (report.pdfA11yBenchmark !== null) {
    console.log(
      `  PDF A11y round-trip: measured=${report.pdfA11yBenchmark.measuredDocs}/${report.pdfA11yBenchmark.totalDocs} meanR_body=${report.pdfA11yBenchmark.meanBodyPreservation} maxFPR_art=${report.pdfA11yBenchmark.maxArtifactFalsePositiveRate} allPuaClean=${report.pdfA11yBenchmark.allPuaClean}`,
    );
  }
  if ('pdfjsParity' in report && report.pdfjsParity) {
    console.log(
      `  PDF.js parity cache: total=${report.pdfjsParity.total} meanSsim=${report.pdfjsParity.meanSsim} categories=${report.pdfjsParity.byCategory.length}`,
    );
  }
  if (report.wasmIslands.length > 0) {
    const okCount = report.wasmIslands.filter((i) => i.ok && !i.skipped).length;
    console.log(`  WASM islands: ${okCount}/${report.wasmIslands.length} within budget`);
  }
  if ('deepPageSamples' in report && report.deepPageSamples) {
    console.log(`  Deep-page samples: ${report.deepPageSamples.length} flagship documents`);
  }
  for (const [fmt, stats] of Object.entries(report.byFormat)) {
    console.log(
      `  ${fmt.padEnd(5)} count=${stats.count} matches=${stats.pageMatches}/${stats.count} meanSsim=${stats.meanSsim} minSsim=${stats.minSsim}`,
    );
  }
}