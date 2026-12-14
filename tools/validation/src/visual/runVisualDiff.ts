#!/usr/bin/env node
/**
 * LibreOffice vs ODV visual and page-count parity harness.
 *
 * For a curated set of flagship academic documents it compares the page count ODV's paginator
 * produces against the page count LibreOffice produces when it exports the same file to PDF, and
 * records structural counts alongside. When `soffice` is missing the harness still runs and reports
 * `loPages: null` with a note; it never throws for an absent tool.
 *
 * Outputs: `tools/validation/.cache/visual-report.html` (self-contained) and an
 * `ODV_VISUAL_JSON={...}` stdout line.
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { computeDocumentIntegrity, parseDocument, type FlowDocumentIR } from '@office-document-viewer/core';
import { getBaseStylesheet, renderDocumentToHtml } from '@office-document-viewer/renderer';

// Paginator is imported from source, matching runBench.ts and the spec-compliance runner.
import {
  createHeuristicMeasureAdapter,
  paginateDocument,
  type PaginatedDocumentIR,
} from '../../../../packages/paginator/dist/index.js';

import {
  computePageSsimScores,
  summarizePageSsim,
  type SsimResult,
} from './ssim.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '../..');
const corpusDir = join(packageRoot, 'corpus');
const cacheDir = join(packageRoot, '.cache');
const visualCacheDir = join(cacheDir, 'visual');
const reportPath = join(cacheDir, 'visual-report.html');
/** Persistent LibreOffice profile: the first start is slow, later conversions reuse it. */
const loProfileDir = join(visualCacheDir, 'lo-profile');

/** Curated flagship academic set. Labels are corpus-relative, as collectCorpusFiles prints them. */
export const VISUAL_DOCUMENTS = [
  'academic/ucl-thesis-template.docx',
  'academic/ieee-transactions-two-column.docx',
  'academic/ieee-two-column-paper.docx',
  'academic/oxpt-hebrew-01.docx',
  'academic/utokyo-master-thesis-ja.docx',
  'academic/plos-one-template.docx',
  'academic/officer-complex-table.docx',
  'academic/pandoc-table-header-rowspan.docx',
] as const;

export interface VisualStructure {
  readonly headings: number;
  readonly tables: number;
  readonly figures: number;
  readonly equations: number;
  readonly words: number;
}

export interface VisualRow {
  readonly label: string;
  readonly odvPages: number;
  /** Pages carrying content (`page.blocks.length > 0`), excluding automatic recto `oddPage` blank verso pages. */
  readonly odvContentPages: number;
  /** `null` when LibreOffice could not produce a page count for this document. */
  readonly loPages: number | null;
  /** `odvPages - loPages`; `null` when there is no LibreOffice count. */
  readonly pageDelta: number | null;
  /** `Math.abs(odvContentPages - loPages)`; `null` when there is no LibreOffice count. */
  readonly contentPageDelta: number | null;
  /** `null` when there is no LibreOffice count. */
  readonly pageMatch: boolean | null;
  readonly structure: VisualStructure;
  /** Why a LibreOffice count is missing, or any other caveat. Absent when the row is clean. */
  readonly note?: string;
  /** Whether a LibreOffice first-page PNG preview was produced (embedded in the HTML report). */
  readonly hasPreview: boolean;
  /** Base64 PNG of LibreOffice's first page. Kept out of the JSON line; embedded only in the report. */
  readonly previewPngBase64?: string;
  /** Per-page SSIM vs ODV print PNGs when both raster sets were produced. */
  readonly pageSsim?: readonly number[];
}

/** Aggregate visual parity output (page counts + optional SSIM telemetry). */
export type VisualDiffResult = VisualRunResult;

export interface VisualTools {
  readonly soffice: string | null;
  readonly pdfinfo: boolean;
  readonly pdftoppm: boolean;
}

export interface VisualSummary {
  readonly total: number;
  readonly measured: number;
  readonly pageMatches: number;
  readonly pageMismatches: number;
  readonly meanAbsPageDelta: number | null;
  readonly maxAbsPageDelta: number | null;
}

export interface VisualRunResult {
  readonly tools: VisualTools;
  readonly rows: readonly VisualRow[];
  readonly summary: VisualSummary;
  readonly reportPath: string;
  /** Mean SSIM across all compared pages in the run; present only when SSIM was computed. */
  readonly meanSsim?: number;
  /** Lowest page SSIM in the run; present only when SSIM was computed. */
  readonly minSsim?: number;
}

export interface VisualParityOptions {
  /** When set, exit non-zero if any compared page SSIM falls below this value. */
  readonly ssimFloor?: number;
  /** Raster DPI for LibreOffice PDF and ODV print PNG comparison (default 96). */
  readonly ssimDpi?: number;
}

/** Default DPI for print/PDF visual SSIM (matches oracle page PNGs). */
export const VISUAL_SSIM_DPI = 96;

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested without LibreOffice)
// ---------------------------------------------------------------------------

/** Reads `Pages:` from `pdfinfo` output. Returns `null` when the line is missing or malformed. */
export function parsePdfPageCount(pdfinfoOutput: string): number | null {
  const match = /^Pages:\s+(\d+)\s*$/m.exec(pdfinfoOutput);
  if (match === null) return null;
  const n = Number(match[1]);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

export function summarizeVisual(rows: readonly VisualRow[]): VisualSummary {
  const measured = rows.filter((r): r is VisualRow & { pageDelta: number } => r.pageDelta !== null);
  const pageMatches = measured.filter((r) => r.pageDelta === 0).length;
  const absDeltas = measured.map((r) => Math.abs(r.pageDelta));
  return {
    total: rows.length,
    measured: measured.length,
    pageMatches,
    pageMismatches: measured.length - pageMatches,
    meanAbsPageDelta:
      absDeltas.length === 0 ? null : Math.round((absDeltas.reduce((a, b) => a + b, 0) / absDeltas.length) * 100) / 100,
    maxAbsPageDelta: absDeltas.length === 0 ? null : Math.max(...absDeltas),
  };
}

/**
 * Data invariants every row must satisfy. An empty result means the data is internally consistent;
 * it says nothing about whether ODV's layout matches LibreOffice's.
 */
export function visualInvariantFailures(rows: readonly VisualRow[]): string[] {
  const failures: string[] = [];
  for (const r of rows) {
    if (!Number.isInteger(r.odvPages) || r.odvPages < 1) {
      failures.push(`${r.label}: ODV page count ${r.odvPages} must be an integer >= 1`);
    }
    if (!Number.isInteger(r.odvContentPages) || r.odvContentPages < 0 || r.odvContentPages > r.odvPages) {
      failures.push(`${r.label}: odvContentPages ${r.odvContentPages} must be an integer in [0, ${r.odvPages}]`);
    }
    if (r.loPages === null) {
      if (r.pageDelta !== null || r.contentPageDelta !== null || r.pageMatch !== null) {
        failures.push(`${r.label}: delta/match must be null when LibreOffice has no page count`);
      }
      if (r.note === undefined) {
        failures.push(`${r.label}: a missing LibreOffice count must carry a note explaining why`);
      }
    } else {
      if (r.pageDelta !== r.odvPages - r.loPages) {
        failures.push(`${r.label}: pageDelta ${r.pageDelta} != odvPages - loPages`);
      }
      if (r.contentPageDelta !== Math.abs(r.odvContentPages - r.loPages)) {
        failures.push(`${r.label}: contentPageDelta ${r.contentPageDelta} != |odvContentPages - loPages|`);
      }
      if (r.pageMatch !== (r.pageDelta === 0)) {
        failures.push(`${r.label}: pageMatch disagrees with pageDelta`);
      }
    }
    for (const [key, value] of Object.entries(r.structure)) {
      if (!Number.isInteger(value) || value < 0) failures.push(`${r.label}: structure.${key} must be a non-negative integer`);
    }
  }
  return failures;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function badge(row: VisualRow): string {
  if (row.pageMatch === null) return '<span class="badge na">no LO count</span>';
  return row.pageMatch ?
      '<span class="badge ok">match</span>'
    : `<span class="badge bad">Δ ${row.pageDelta! > 0 ? '+' : ''}${row.pageDelta}</span>`;
}

/** Self-contained HTML comparison report. No external scripts or stylesheets. */
export function renderVisualReportHtml(rows: readonly VisualRow[], tools: VisualTools, summary: VisualSummary): string {
  const tableRows = rows
    .map(
      (r) => `<tr>
        <td><code>${escapeHtml(r.label)}</code></td>
        <td class="num">${r.odvPages}</td>
        <td class="num">${r.odvContentPages}</td>
        <td class="num">${r.loPages === null ? 'n/a' : r.loPages}</td>
        <td class="num">${r.contentPageDelta === null ? 'n/a' : r.contentPageDelta}</td>
        <td>${badge(r)}</td>
        <td class="num">${r.structure.words}</td>
        <td class="num">${r.structure.headings}</td>
        <td class="num">${r.structure.tables}</td>
        <td class="num">${r.structure.figures}</td>
        <td class="num">${r.structure.equations}</td>
      </tr>`,
    )
    .join('\n');

  const sections = rows
    .map((r) => {
      const preview =
        r.previewPngBase64 !== undefined ?
          `<img alt="LibreOffice page 1 of ${escapeHtml(r.label)}" src="data:image/png;base64,${r.previewPngBase64}"/>`
        : '<p class="muted">No LibreOffice preview.</p>';
      const note = r.note !== undefined ? `<p class="note">${escapeHtml(r.note)}</p>` : '';
      return `<section>
        <h2><code>${escapeHtml(r.label)}</code></h2>
        <p>ODV <strong>${r.odvPages}</strong> page(s) (<strong>${r.odvContentPages}</strong> content) · LibreOffice <strong>${r.loPages === null ? 'n/a' : r.loPages}</strong> · content |Δ| <strong>${r.contentPageDelta === null ? 'n/a' : r.contentPageDelta}</strong> · ${badge(r)}</p>
        ${note}
        <figure>${preview}<figcaption>LibreOffice page 1</figcaption></figure>
      </section>`;
    })
    .join('\n');

  const toolLine = [
    `soffice: ${tools.soffice !== null ? escapeHtml(tools.soffice) : 'not installed'}`,
    `pdfinfo: ${tools.pdfinfo ? 'yes' : 'no'}`,
    `pdftoppm: ${tools.pdftoppm ? 'yes' : 'no'}`,
  ].join(' · ');

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>ODV vs LibreOffice page-count parity</title>
<style>
  :root{--bg:#fff;--fg:#1d1d1f;--muted:#6e6e73;--line:#d2d2d7;--ok:#1e7b34;--bad:#b3261e;--na:#6e6e73;--note:#8a5a00}
  @media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--bg:#111;--fg:#eee;--muted:#9a9aa0;--line:#333;--ok:#6fcf8a;--bad:#ff8a80;--na:#9a9aa0;--note:#fc6}}
  :root[data-theme="dark"]{--bg:#111;--fg:#eee;--muted:#9a9aa0;--line:#333;--ok:#6fcf8a;--bad:#ff8a80;--na:#9a9aa0;--note:#fc6}
  body{font-family:system-ui,sans-serif;margin:0;padding:16px;background:var(--bg);color:var(--fg);line-height:1.4}
  h1{font-size:1.4rem} h2{font-size:1.05rem;word-break:break-all}
  table{border-collapse:collapse;width:100%;max-width:100%;display:block;overflow-x:auto}
  th,td{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
  th{font-weight:600} .num{text-align:right;font-variant-numeric:tabular-nums}
  .badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:.85rem;border:1px solid currentColor}
  .ok{color:var(--ok)} .bad{color:var(--bad)} .na{color:var(--na)}
  .note{color:var(--note)} .muted{color:var(--muted)}
  section{border-top:1px solid var(--line);margin-top:16px;padding-top:8px}
  img{max-width:100%;height:auto;border:1px solid var(--line);background:#fff}
  figure{margin:8px 0}
</style></head><body>
<h1>ODV vs LibreOffice page-count parity</h1>
<p class="muted">${toolLine}</p>
<p>${summary.measured} of ${summary.total} measured · ${summary.pageMatches} page-count matches · ${summary.pageMismatches} mismatches · mean |Δ| ${summary.meanAbsPageDelta ?? 'n/a'} · max |Δ| ${summary.maxAbsPageDelta ?? 'n/a'}</p>
<table>
  <thead><tr><th>Document</th><th class="num">ODV pages</th><th class="num">ODV content pages</th><th class="num">LO pages</th><th class="num">Content |Δ|</th><th>Match</th><th class="num">Words</th><th class="num">Headings</th><th class="num">Tables</th><th class="num">Figures</th><th class="num">Equations</th></tr></thead>
  <tbody>
${tableRows}
  </tbody>
</table>
${sections}
</body></html>`;
}

// ---------------------------------------------------------------------------
// Tool probing and LibreOffice conversion (optional; degrades when absent)
// ---------------------------------------------------------------------------

function commandAvailable(bin: string, args: readonly string[]): boolean {
  const result = spawnSync(bin, args, { stdio: 'ignore', timeout: 30000 });
  return result.error === undefined;
}

function sofficeVersion(): string | null {
  const result = spawnSync('soffice', ['--version'], { encoding: 'utf8', timeout: 60000 });
  if (result.error !== undefined || result.status !== 0) return null;
  return (result.stdout ?? '').trim().replace(/\s+/g, ' ') || 'soffice-unknown';
}

export function probeTools(): VisualTools {
  const soffice = sofficeVersion();
  return {
    soffice,
    pdfinfo: commandAvailable('pdfinfo', ['-v']),
    pdftoppm: commandAvailable('pdftoppm', ['-v']),
  };
}

interface PdfOutcome {
  readonly pdfPath: string;
  readonly cached: boolean;
}

/** Converts one document to PDF with LibreOffice, reusing `visualCacheDir` when the bytes and soffice build match. */
function convertToPdf(bytes: Uint8Array, ext: string, version: string): PdfOutcome {
  const key = createHash('sha256').update(bytes).update('\n').update(version).digest('hex').slice(0, 32);
  const pdfPath = join(visualCacheDir, `${key}.pdf`);
  if (existsSync(pdfPath)) return { pdfPath, cached: true };

  mkdirSync(visualCacheDir, { recursive: true });
  mkdirSync(loProfileDir, { recursive: true });
  const work = join(visualCacheDir, `work-${key}`);
  mkdirSync(work, { recursive: true });
  try {
    const input = join(work, `${key}${ext}`);
    writeFileSync(input, bytes);
    execFileSync(
      'soffice',
      [`-env:UserInstallation=file://${loProfileDir}`, '--headless', '--convert-to', 'pdf', '--outdir', work, input],
      { stdio: 'pipe', timeout: 180000 },
    );
    const produced = join(work, `${key}.pdf`);
    if (!existsSync(produced)) throw new Error('LibreOffice did not produce a PDF');
    copyFileSync(produced, pdfPath);
    return { pdfPath, cached: false };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function pdfPageCount(pdfPath: string): number | null {
  const out = execFileSync('pdfinfo', [pdfPath], { encoding: 'utf8' });
  return parsePdfPageCount(out);
}

function ptToPx(pt: number, dpi: number): number {
  return Math.max(1, Math.round((pt * dpi) / 72));
}

/** Parses `--ssim-floor <0..1>` from CLI args; leaves other args untouched for future flags. */
export function parseVisualParityArgv(argv: readonly string[]): VisualParityOptions {
  const options: { ssimFloor?: number; ssimDpi?: number } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--ssim-floor') {
      const raw = argv[i + 1];
      if (raw === undefined) throw new Error('--ssim-floor requires a numeric argument in [0, 1]');
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        throw new Error(`--ssim-floor must be a number in [0, 1], got ${raw}`);
      }
      options.ssimFloor = n;
      i += 1;
    }
  }
  return options;
}

function findHeadlessChromium(): string | null {
  for (const bin of ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']) {
    if (commandAvailable(bin, ['--version'])) return bin;
  }
  return null;
}

/** All PDF pages as PNG bytes via `pdftoppm`; `undefined` when conversion fails. */
export function libreOfficePdfPagePngs(pdfPath: string, dpi: number = VISUAL_SSIM_DPI): Uint8Array[] | undefined {
  const work = mkdtempSync(join(tmpdir(), 'odv-lo-png-'));
  const prefix = join(work, 'page');
  try {
    execFileSync('pdftoppm', ['-png', '-r', String(dpi), pdfPath, prefix], {
      stdio: 'pipe',
      timeout: 120000,
    });
    const names = readdirSync(work)
      .filter((f) => f.startsWith('page-') && f.endsWith('.png'))
      .sort();
    return names.map((name) => new Uint8Array(readFileSync(join(work, name))));
  } catch {
    return undefined;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function wrapPaginatedPrintHtml(doc: FlowDocumentIR, paginated: PaginatedDocumentIR): string {
  const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated, theme: 'light' });
  const css = getBaseStylesheet('light');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><style>
${css}
html,body{margin:0;padding:0;background:#6e6e73;}
.odv-root{margin:0;}
</style></head><body class="odv-root odv-mode-paginated">${html}</body></html>`;
}

/**
 * Rasterizes ODV paginated pages to PNG bytes using headless Chromium when available.
 * Returns `undefined` when no suitable browser binary is installed or capture fails.
 */
export function captureOdvPaginatedPagePngs(
  doc: FlowDocumentIR,
  paginated: PaginatedDocumentIR,
  dpi: number = VISUAL_SSIM_DPI,
): Uint8Array[] | undefined {
  const chromium = findHeadlessChromium();
  if (chromium === null) return undefined;

  const work = mkdtempSync(join(tmpdir(), 'odv-page-png-'));
  const pngs: Uint8Array[] = [];
  try {
    for (let i = 0; i < paginated.pages.length; i++) {
      const page = paginated.pages[i]!;
      const single: PaginatedDocumentIR = { source: paginated.source, pages: [page] };
      const htmlPath = join(work, `page-${i + 1}.html`);
      const pngPath = join(work, `page-${i + 1}.png`);
      writeFileSync(htmlPath, wrapPaginatedPrintHtml(doc, single));
      const w = ptToPx(page.pageSetup.widthPt, dpi);
      const h = ptToPx(page.pageSetup.heightPt, dpi);
      const result = spawnSync(
        chromium,
        [
          '--headless=new',
          '--disable-gpu',
          '--hide-scrollbars',
          '--run-all-compositor-stages-before-draw',
          `--window-size=${w},${h}`,
          `--screenshot=${pngPath}`,
          `file://${htmlPath}`,
        ],
        { stdio: 'pipe', timeout: 60000 },
      );
      if (result.status !== 0 || !existsSync(pngPath)) return undefined;
      pngs.push(new Uint8Array(readFileSync(pngPath)));
    }
    return pngs;
  } catch {
    return undefined;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export function comparePagePngSets(loPngs: readonly Uint8Array[], odvPngs: readonly Uint8Array[]): readonly number[] {
  return computePageSsimScores(loPngs, odvPngs);
}

/** First-page PNG at low resolution; returns base64 or `undefined` when pdftoppm is unavailable or fails. */
function firstPagePreview(pdfPath: string): string | undefined {
  const prefix = `${pdfPath.replace(/\.pdf$/, '')}-p1`;
  try {
    execFileSync('pdftoppm', ['-png', '-r', '40', '-f', '1', '-l', '1', '-singlefile', pdfPath, prefix], {
      stdio: 'pipe',
      timeout: 60000,
    });
    return readFileSync(`${prefix}.png`).toString('base64');
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/** Measures one document. Never throws for a missing tool; conversion failures become a note. */
function measureDocument(label: string, tools: VisualTools, ssimDpi: number): VisualRow {
  const bytes = readFileSync(join(corpusDir, label));
  const ext = label.slice(label.lastIndexOf('.'));
  const doc = parseDocument(bytes);
  if (doc.kind !== 'flow') throw new Error(`${label}: visual parity expects a flow document, got ${doc.kind}`);

  const paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
  const odvPages = paginated.pages.length;
  const odvContentPages = paginated.pages.filter((page) => page.blocks.length > 0).length;
  const integrity = computeDocumentIntegrity(doc);
  const structure: VisualStructure = {
    headings: integrity.counts.headings,
    tables: integrity.counts.tables,
    figures: integrity.counts.figures,
    equations: integrity.counts.equations,
    words: integrity.wordCount,
  };

  const base = { label, odvPages, odvContentPages, structure };
  const withoutLo = (note: string): VisualRow => ({
    ...base,
    loPages: null,
    pageDelta: null,
    contentPageDelta: null,
    pageMatch: null,
    note,
    hasPreview: false,
  });

  if (tools.soffice === null) return withoutLo('soffice not installed');
  if (!tools.pdfinfo) return withoutLo('pdfinfo not installed (needed to read the LibreOffice PDF page count)');

  let pdf: PdfOutcome;
  try {
    pdf = convertToPdf(bytes, ext, tools.soffice);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return withoutLo(`LibreOffice conversion failed: ${reason}`);
  }

  const loPages = pdfPageCount(pdf.pdfPath);
  if (loPages === null) return withoutLo('pdfinfo reported no Pages line');

  const preview = tools.pdftoppm ? firstPagePreview(pdf.pdfPath) : undefined;
  const pageDelta = odvPages - loPages;
  const contentPageDelta = Math.abs(odvContentPages - loPages);
  const notes: string[] = [];
  if (!tools.pdftoppm) notes.push('pdftoppm not installed: no page preview');
  if (pdf.cached) notes.push('LibreOffice PDF from cache');

  let pageSsim: readonly number[] | undefined;
  if (tools.pdftoppm) {
    const loPngs = libreOfficePdfPagePngs(pdf.pdfPath, ssimDpi);
    const odvPngs = loPngs !== undefined ? captureOdvPaginatedPagePngs(doc, paginated, ssimDpi) : undefined;
    if (loPngs !== undefined && odvPngs !== undefined && loPngs.length > 0 && odvPngs.length > 0) {
      pageSsim = comparePagePngSets(loPngs, odvPngs);
    } else if (loPngs === undefined) {
      notes.push('LibreOffice page PNGs unavailable for SSIM');
    } else if (odvPngs === undefined) {
      notes.push('ODV print PNG capture unavailable (headless Chromium not installed or capture failed)');
    }
  }

  return {
    ...base,
    loPages,
    pageDelta,
    contentPageDelta,
    pageMatch: pageDelta === 0,
    hasPreview: preview !== undefined,
    ...(preview !== undefined ? { previewPngBase64: preview } : {}),
    ...(pageSsim !== undefined ? { pageSsim } : {}),
    ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
  };
}

function aggregateRunSsim(rows: readonly VisualRow[]): { meanSsim?: number; minSsim?: number } {
  const allPages = rows.flatMap((r) => (r.pageSsim !== undefined ? [...r.pageSsim] : []));
  const summary = summarizePageSsim(allPages);
  return summary === undefined ? {} : summary;
}

export function runVisualParity(
  labels: readonly string[] = VISUAL_DOCUMENTS,
  options: VisualParityOptions = {},
): VisualDiffResult {
  const tools = probeTools();
  const ssimDpi = options.ssimDpi ?? VISUAL_SSIM_DPI;
  const rows = labels.map((label) => measureDocument(label, tools, ssimDpi));
  const summary = summarizeVisual(rows);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(reportPath, renderVisualReportHtml(rows, tools, summary));
  const ssimAgg = aggregateRunSsim(rows);
  return { tools, rows, summary, reportPath, ...ssimAgg };
}

/** The JSON line omits preview bytes; the HTML report carries them. */
function jsonPayload(result: VisualDiffResult): unknown {
  return {
    tools: result.tools,
    summary: result.summary,
    reportPath: result.reportPath,
    ...(result.meanSsim !== undefined ? { meanSsim: result.meanSsim } : {}),
    ...(result.minSsim !== undefined ? { minSsim: result.minSsim } : {}),
    docs: result.rows.map(({ previewPngBase64: _preview, ...row }) => row),
  };
}

export function ssimFloorFailures(result: VisualDiffResult, floor: number): string[] {
  const failures: string[] = [];
  for (const row of result.rows) {
    if (row.pageSsim === undefined) continue;
    for (let i = 0; i < row.pageSsim.length; i++) {
      const score = row.pageSsim[i]!;
      if (score < floor) failures.push(`${row.label} page ${i + 1}: SSIM ${score} < floor ${floor}`);
    }
  }
  return failures;
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const options = parseVisualParityArgv(argv);
  const result = runVisualParity(VISUAL_DOCUMENTS, options);
  for (const r of result.rows) {
    console.log(
      `VISUAL\t${r.label}\todvPages=${r.odvPages}\todvContentPages=${r.odvContentPages}\tloPages=${r.loPages ?? 'null'}\t` +
        `delta=${r.pageDelta ?? 'null'}\tcontentDelta=${r.contentPageDelta ?? 'null'}\twords=${r.structure.words}\theadings=${r.structure.headings}\t` +
        `tables=${r.structure.tables}\tfigures=${r.structure.figures}\tequations=${r.structure.equations}` +
        (r.pageSsim !== undefined ? `\tpageSsim=${r.pageSsim.join(',')}` : '') +
        (r.note !== undefined ? `\tNOTE=${r.note}` : ''),
    );
  }
  if (result.meanSsim !== undefined && result.minSsim !== undefined) {
    console.log(`VISUAL_SSIM mean=${result.meanSsim} min=${result.minSsim}`);
  }
  console.log(`Report: ${result.reportPath}`);
  console.log(
    `VISUAL_SUMMARY measured=${result.summary.measured}/${result.summary.total} matches=${result.summary.pageMatches} ` +
      `mismatches=${result.summary.pageMismatches} meanAbsDelta=${result.summary.meanAbsPageDelta ?? 'n/a'} ` +
      `maxAbsDelta=${result.summary.maxAbsPageDelta ?? 'n/a'}`,
  );
  console.log(`ODV_VISUAL_JSON=${JSON.stringify(jsonPayload(result))}`);
  const invariants = visualInvariantFailures(result.rows);
  if (invariants.length > 0) {
    console.error('FAILED: visual report invariants violated:');
    for (const f of invariants) console.error(`  ${f}`);
    return 1;
  }
  if (options.ssimFloor !== undefined) {
    const ssimFails = ssimFloorFailures(result, options.ssimFloor);
    if (ssimFails.length > 0) {
      console.error(`FAILED: SSIM below floor ${options.ssimFloor}:`);
      for (const f of ssimFails) console.error(`  ${f}`);
      return 1;
    }
  }
  return 0;
}

export type { SsimResult };

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('runVisualDiff.ts')) {
  process.exit(main());
}
