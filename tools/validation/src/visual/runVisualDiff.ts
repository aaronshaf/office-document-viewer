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
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  computeDocumentIntegrity,
  parseDocumentAsync,
  type FlowDocumentIR,
  type PdfDocumentIR,
  type PresentationIR,
} from '@office-document-viewer/core';
import { getBaseStylesheet, renderDocumentToHtml } from '@office-document-viewer/renderer';

// Paginator is imported from source, matching runBench.ts and the spec-compliance runner.
import {
  createHeuristicMeasureAdapter,
  paginateDocument,
  type PaginatedDocumentIR,
} from '../../../../packages/paginator/dist/index.js';

import {
  computePageSsimScores,
  decodePngToRgba,
  encodeRgbaToPng,
  renderDiffHeatmapPng,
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

/** Curated flagship cross-format visual parity set (DOCX, ODT, PDF, PPTX, ODP). */
export const VISUAL_DOCUMENTS = [
  'academic/ucl-thesis-template.docx',
  'academic/ieee-transactions-two-column.docx',
  'academic/ieee-two-column-paper.docx',
  'academic/oxpt-hebrew-01.docx',
  'academic/utokyo-master-thesis-ja.docx',
  'academic/plos-one-template.docx',
  'academic/officer-complex-table.docx',
  'academic/pandoc-table-header-rowspan.docx',
  'academic/hart-natural-law-thesis.odt',
  'academic/libreoffice-thesis.odt',
  'academic/pandoc-footnote.odt',
  'academic/rfc9457-problem-details.pdf',
  'sample-deck.pptx',
  'academic/lo-slides-table-fill.odp',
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
  /** Base64 PNG of reference (LibreOffice or Poppler) first page. Kept out of the JSON line; embedded only in the report. */
  readonly previewPngBase64?: string;
  /** Base64 PNG of ODV's rendered first page. Kept out of the JSON line; embedded only in the report. */
  readonly odvPreviewPngBase64?: string;
  /** Base64 PNG diff heatmap between reference and ODV first pages. Kept out of the JSON line. */
  readonly diffPreviewPngBase64?: string;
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
  /** Raster DPI for reference PDF and ODV print PNG comparison (default 96). */
  readonly ssimDpi?: number;
  /** Cap the number of pages rasterized for SSIM per document (default 5). */
  readonly maxPages?: number;
  /**
   * Sample specific pages for SSIM (`first,mid,last` and/or 1-based page numbers).
   * When set, rasterizes only these indices instead of `1..maxPages`.
   */
  readonly samplePages?: string;
  /** Inject local `@fontsource` metric-twin `@font-face` rules into headless Chromium capture. */
  readonly withMetricFonts?: boolean;
  /** Optional explicit list of corpus-relative labels or absolute paths to compare. */
  readonly files?: readonly string[];
  /** Predefined corpus suite (`pdfjs` → committed Mozilla PDF.js parity fixtures). */
  readonly suite?: 'pdfjs';
}

/** Default DPI for print/PDF visual SSIM (matches oracle page PNGs). */
export const VISUAL_SSIM_DPI = 96;
/** Default max pages rasterized per document for SSIM comparison. */
export const VISUAL_SSIM_MAX_PAGES = 5;

/** Corpus-relative labels for every committed PDF under `corpus/pdfjs/`. */
export function pdfjsSuiteLabels(): string[] {
  const dir = join(corpusDir, 'pdfjs');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.pdf'))
    .sort()
    .map((name) => `pdfjs/${name}`);
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested without LibreOffice)
// ---------------------------------------------------------------------------

/** Reads `Pages:` from `pdfinfo` output. Returns `null` when the line is missing or malformed. */
/**
 * Resolves 0-based sorted unique page indices in `[0, totalPages - 1]`.
 * Supports `first`, `mid`, `last`, and explicit 1-based page numbers (clamped, deduped).
 */
export function selectSamplePageIndices(totalPages: number, spec: string): number[] {
  if (!Number.isInteger(totalPages) || totalPages < 1) {
    throw new Error(`totalPages must be a positive integer, got ${totalPages}`);
  }
  const maxIndex = totalPages - 1;
  const tokens = spec
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  const indices = new Set<number>();
  for (const token of tokens) {
    if (token === 'first') {
      indices.add(0);
    } else if (token === 'mid') {
      indices.add(Math.floor(maxIndex / 2));
    } else if (token === 'last') {
      indices.add(maxIndex);
    } else {
      const pageNum = Number(token);
      if (!Number.isInteger(pageNum) || pageNum < 1) {
        throw new Error(`Invalid sample page token "${token}" in spec "${spec}"`);
      }
      if (pageNum <= totalPages) {
        indices.add(pageNum - 1);
      }
    }
  }
  return [...indices].sort((a, b) => a - b);
}

/** Chooses raster indices: explicit `pageIndices` win, else `0..min(total, maxPages)-1`. */
export function resolveRasterPageIndices(
  totalPages: number,
  maxPages?: number,
  pageIndices?: readonly number[],
): number[] {
  if (pageIndices !== undefined && pageIndices.length > 0) {
    return pageIndices.filter((i) => i >= 0 && i < totalPages);
  }
  const limit = maxPages !== undefined ? Math.min(totalPages, maxPages) : totalPages;
  return Array.from({ length: limit }, (_, i) => i);
}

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
    .map((r) => {
      const meanSsim =
        r.pageSsim !== undefined && r.pageSsim.length > 0
          ? (r.pageSsim.reduce((a, b) => a + b, 0) / r.pageSsim.length).toFixed(4)
          : 'n/a';
      return `<tr>
        <td><code>${escapeHtml(r.label)}</code></td>
        <td class="num">${r.odvPages}</td>
        <td class="num">${r.odvContentPages}</td>
        <td class="num">${r.loPages === null ? 'n/a' : r.loPages}</td>
        <td class="num">${r.contentPageDelta === null ? 'n/a' : r.contentPageDelta}</td>
        <td>${badge(r)}</td>
        <td class="num">${meanSsim}</td>
        <td class="num">${r.structure.words}</td>
        <td class="num">${r.structure.headings}</td>
        <td class="num">${r.structure.tables}</td>
        <td class="num">${r.structure.figures}</td>
        <td class="num">${r.structure.equations}</td>
      </tr>`;
    })
    .join('\n');

  const sections = rows
    .map((r) => {
      const refPreview =
        r.previewPngBase64 !== undefined ?
          `<figure><img alt="Reference page 1 of ${escapeHtml(r.label)}" src="data:image/png;base64,${r.previewPngBase64}"/><figcaption>Reference page 1</figcaption></figure>`
        : '<p class="muted">No reference preview.</p>';
      const odvPreview =
        r.odvPreviewPngBase64 !== undefined ?
          `<figure><img alt="ODV page 1 of ${escapeHtml(r.label)}" src="data:image/png;base64,${r.odvPreviewPngBase64}"/><figcaption>ODV page 1</figcaption></figure>`
        : '';
      const diffPreview =
        r.diffPreviewPngBase64 !== undefined ?
          `<figure><img alt="Diff heatmap page 1 of ${escapeHtml(r.label)}" src="data:image/png;base64,${r.diffPreviewPngBase64}"/><figcaption>Pixel diff heatmap</figcaption></figure>`
        : '';
      const ssimLine =
        r.pageSsim !== undefined && r.pageSsim.length > 0
          ? ` · SSIM <strong>${r.pageSsim.map((s) => s.toFixed(4)).join(', ')}</strong>`
          : '';
      const note = r.note !== undefined ? `<p class="note">${escapeHtml(r.note)}</p>` : '';
      return `<section>
        <h2><code>${escapeHtml(r.label)}</code></h2>
        <p>ODV <strong>${r.odvPages}</strong> page(s) (<strong>${r.odvContentPages}</strong> content) · Reference <strong>${r.loPages === null ? 'n/a' : r.loPages}</strong> · content |Δ| <strong>${r.contentPageDelta === null ? 'n/a' : r.contentPageDelta}</strong> · ${badge(r)}${ssimLine}</p>
        ${note}
        <div class="compare-grid">${refPreview}${odvPreview}${diffPreview}</div>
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
  .compare-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;align-items:start}
  img{max-width:100%;height:auto;border:1px solid var(--line);background:#fff}
  figure{margin:8px 0}
</style></head><body>
<h1>ODV vs Reference visual &amp; page-count parity</h1>
<p class="muted">${toolLine}</p>
<p>${summary.measured} of ${summary.total} measured · ${summary.pageMatches} page-count matches · ${summary.pageMismatches} mismatches · mean |Δ| ${summary.meanAbsPageDelta ?? 'n/a'} · max |Δ| ${summary.maxAbsPageDelta ?? 'n/a'}</p>
<table>
  <thead><tr><th>Document</th><th class="num">ODV pages</th><th class="num">ODV content pages</th><th class="num">Ref pages</th><th class="num">Content |Δ|</th><th>Match</th><th class="num">Mean SSIM</th><th class="num">Words</th><th class="num">Headings</th><th class="num">Tables</th><th class="num">Figures</th><th class="num">Equations</th></tr></thead>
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

function resolveUvExecutable(): string | null {
  if (commandAvailable('uv', ['--version'])) return 'uv';
  const local = join(homedir(), '.local', 'bin', 'uv');
  if (existsSync(local) && commandAvailable(local, ['--version'])) return local;
  return null;
}

/** Converts XPS / OpenXPS bytes to a cached reference PDF via pymupdf (`uv run`). */
function convertXpsToPdf(bytes: Uint8Array, ext: string): PdfOutcome | { readonly error: string } {
  const uv = resolveUvExecutable();
  if (uv === null) {
    return { error: 'XPS reference renderer (pymupdf via uv) not available' };
  }

  const key = createHash('sha256').update(bytes).update('\npymupdf-xps\n').digest('hex').slice(0, 32);
  const pdfPath = join(visualCacheDir, `${key}.pdf`);
  if (existsSync(pdfPath)) return { pdfPath, cached: true };

  mkdirSync(visualCacheDir, { recursive: true });
  const work = join(visualCacheDir, `xps-work-${key}`);
  mkdirSync(work, { recursive: true });
  const inputExt = ext === '.oxps' || ext === '.xps' ? ext : '.xps';
  const input = join(work, `${key}${inputExt}`);
  const produced = join(work, `${key}.pdf`);
  try {
    writeFileSync(input, bytes);
    execFileSync(
      uv,
      [
        'run',
        '--with',
        'pymupdf',
        'python',
        '-c',
        'import sys, pymupdf; doc = pymupdf.open(sys.argv[1]); open(sys.argv[2], "wb").write(doc.convert_to_pdf())',
        input,
        produced,
      ],
      { stdio: 'pipe', timeout: 120000 },
    );
    if (!existsSync(produced)) throw new Error('pymupdf did not produce a PDF');
    copyFileSync(produced, pdfPath);
    return { pdfPath, cached: false };
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return { error: `XPS to PDF conversion failed: ${reason}` };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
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

/**
 * Integer pixel extent `pdftoppm -r <dpi>` produces for a page dimension in points.
 * Poppler rounds up, so 142.743pt at 110 DPI is 219px (not 218px).
 */
export function pdftoppmPixelSize(pt: number, dpi: number): number {
  // The epsilon absorbs binary floating-point noise (e.g. 561.6 * 110 / 72 is 858.000…01).
  return Math.max(1, Math.ceil(((pt * dpi) / 72) - 1e-9));
}

/**
 * Crops a PNG to its top-left `width` x `height` pixels without resampling. Returns `undefined` when the
 * image is smaller than the target, so a capture can never be silently stretched to fit.
 */
export function cropPngToPixelSize(bytes: Uint8Array, width: number, height: number): Uint8Array | undefined {
  const img = decodePngToRgba(bytes);
  if (img.width < width || img.height < height) return undefined;
  if (img.width === width && img.height === height) return bytes;
  const rowBytes = width * 4;
  const data = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const srcStart = y * img.width * 4;
    data.set(img.data.subarray(srcStart, srcStart + rowBytes), y * rowBytes);
  }
  return encodeRgbaToPng({ width, height, data });
}

/** Parses `--ssim-floor <0..1>`, `--dpi <N>`, `--max-pages <N>`, and `--files <a,b>` from CLI args. */
export function parseVisualParityArgv(argv: readonly string[]): VisualParityOptions {
  const options: {
    ssimFloor?: number;
    ssimDpi?: number;
    maxPages?: number;
    samplePages?: string;
    withMetricFonts?: boolean;
    files?: readonly string[];
    suite?: 'pdfjs';
  } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--suite') {
      const raw = argv[i + 1];
      if (raw !== 'pdfjs') {
        throw new Error('--suite must be "pdfjs"');
      }
      options.suite = 'pdfjs';
      i += 1;
    } else if (arg === '--ssim-floor') {
      const raw = argv[i + 1];
      if (raw === undefined) throw new Error('--ssim-floor requires a numeric argument in [0, 1]');
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 1) {
        throw new Error(`--ssim-floor must be a number in [0, 1], got ${raw}`);
      }
      options.ssimFloor = n;
      i += 1;
    } else if (arg === '--dpi') {
      const raw = argv[i + 1];
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 24 || n > 300) {
        throw new Error(`--dpi must be a number in [24, 300], got ${raw}`);
      }
      options.ssimDpi = Math.round(n);
      i += 1;
    } else if (arg === '--max-pages') {
      const raw = argv[i + 1];
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`--max-pages must be a positive integer, got ${raw}`);
      }
      options.maxPages = n;
      i += 1;
    } else if (arg === '--sample-pages') {
      const raw = argv[i + 1];
      if (raw === undefined || raw.trim() === '') {
        throw new Error('--sample-pages requires a comma-separated page spec (e.g. first,mid,last or 1,5,15)');
      }
      options.samplePages = raw.trim();
      i += 1;
    } else if (arg === '--with-metric-fonts') {
      options.withMetricFonts = true;
    } else if (arg === '--no-metric-fonts') {
      options.withMetricFonts = false;
    } else if (arg === '--files') {
      const raw = argv[i + 1];
      if (raw === undefined || raw.trim() === '') {
        throw new Error('--files requires a comma-separated list of corpus labels or file paths');
      }
      options.files = raw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      i += 1;
    }
  }
  return options;
}

const METRIC_FONT_PACKAGES: readonly {
  readonly pkg: string;
  readonly cssFiles: readonly string[];
}[] = [
  { pkg: 'carlito', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
  { pkg: 'caladea', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
  { pkg: 'tinos', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
  { pkg: 'arimo', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
  { pkg: 'cousine', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
  { pkg: 'gelasio', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
  { pkg: 'inter', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
  { pkg: 'eb-garamond', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
  { pkg: 'stix-two-text', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
  { pkg: 'stix-two-math', cssFiles: ['400.css'] },
  { pkg: 'crimson-pro', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
  { pkg: 'inconsolata', cssFiles: ['400.css', '700.css'] },
  { pkg: 'fira-sans', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
  { pkg: 'libre-baskerville', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
  { pkg: 'open-sans', cssFiles: ['400.css', '400-italic.css', '700.css', '700-italic.css'] },
];

function viewerFontsourceRoot(): string {
  return join(packageRoot, '../../apps/viewer/node_modules/@fontsource');
}

/**
 * Builds `file://` `@font-face` rules (with full `unicode-range` subsets) for installed
 * viewer `@fontsource` metric twins (fail-soft per file).
 */
export function buildMetricFontFaceCss(root: string = viewerFontsourceRoot()): string {
  const rules: string[] = [];
  for (const { pkg, cssFiles } of METRIC_FONT_PACKAGES) {
    const pkgDir = join(root, pkg);
    for (const cssFile of cssFiles) {
      const cssPath = join(pkgDir, cssFile);
      if (!existsSync(cssPath)) continue;
      const css = readFileSync(cssPath, 'utf8');
      const rewritten = css.replace(/url\(\.\/(files\/[^)'"]+)\)/g, (_m, rel: string) => {
        const abs = join(pkgDir, rel);
        return existsSync(abs) ? `url('${pathToFileURL(abs).href}')` : `url(./${rel})`;
      });
      rules.push(rewritten);
    }
  }
  return rules.join('\n');
}

function findHeadlessChromium(): string | null {
  const envBin = process.env['PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'];
  if (envBin && existsSync(envBin)) return envBin;
  for (const bin of ['chromium', 'chromium-browser']) {
    if (commandAvailable(bin, ['--version'])) return bin;
  }
  const pwCache = join(homedir(), '.cache', 'ms-playwright');
  if (existsSync(pwCache)) {
    const dirs = readdirSync(pwCache)
      .filter((d) => d.startsWith('chromium-'))
      .sort()
      .reverse();
    for (const dir of dirs) {
      for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const candidate = join(pwCache, dir, rel);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

/** Reference PDF pages as PNG bytes via `pdftoppm`; `undefined` when conversion fails. */
export function libreOfficePdfPagePngs(
  pdfPath: string,
  dpi: number = VISUAL_SSIM_DPI,
  maxPages?: number,
  pageIndices?: readonly number[],
): Uint8Array[] | undefined {
  const pageCountOut = execFileSync('pdfinfo', [pdfPath], { encoding: 'utf8' });
  const totalPages = parsePdfPageCount(pageCountOut) ?? 0;
  const indices = resolveRasterPageIndices(totalPages > 0 ? totalPages : maxPages ?? 1, maxPages, pageIndices);
  if (indices.length === 0) return [];

  const work = mkdtempSync(join(tmpdir(), 'odv-lo-png-'));
  const pngs: Uint8Array[] = [];
  try {
    for (const pageIndex of indices) {
      const page1 = pageIndex + 1;
      const prefix = join(work, `ref-p${page1}`);
      execFileSync(
        'pdftoppm',
        [
          '-png',
          '-cropbox',
          '-r',
          String(dpi),
          '-f',
          String(page1),
          '-l',
          String(page1),
          '-singlefile',
          pdfPath,
          prefix,
        ],
        { stdio: 'pipe', timeout: 120000 },
      );
      const pngPath = `${prefix}.png`;
      if (!existsSync(pngPath)) return undefined;
      pngs.push(new Uint8Array(readFileSync(pngPath)));
    }
    return pngs;
  } catch {
    return undefined;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function buildInlineAssetUrls(assets: Readonly<Record<string, { readonly mimeType: string; readonly bytes: Uint8Array }>>): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const [id, asset] of Object.entries(assets)) {
    const b64 = Buffer.from(asset.bytes).toString('base64');
    map.set(id, `data:${asset.mimeType};base64,${b64}`);
  }
  return map;
}

function wrapPaginatedPrintHtml(doc: FlowDocumentIR, paginated: PaginatedDocumentIR, metricFontCss = ''): string {
  const assetUrls = buildInlineAssetUrls(doc.assets);
  const { html } = renderDocumentToHtml(doc, { mode: 'paginated', paginated, theme: 'light', assetUrls });
  const css = getBaseStylesheet('light');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><style>
${metricFontCss}
${css}
html,body{margin:0;padding:0;background:#fff;overflow:hidden;}
.odv-root,.odv-mode-paginated,.odv-mode-page-sheet{margin:0 !important;padding:0 !important;gap:0 !important;background:#fff !important;align-items:flex-start !important;}
.odv-page{margin:0 !important;box-shadow:none !important;border:0 !important;}
</style></head><body><div class="odv-root" data-format="${doc.format}">${html}</div></body></html>`;
}

function wrapPdfSinglePageHtml(doc: PdfDocumentIR, pageIndex: number, metricFontCss = ''): string {
  const single: PdfDocumentIR = { ...doc, pages: [doc.pages[pageIndex]!] };
  const assetUrls = buildInlineAssetUrls(doc.assets);
  const { html } = renderDocumentToHtml(single, { mode: 'page-sheet', theme: 'light', assetUrls });
  const css = getBaseStylesheet('light');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><style>
${metricFontCss}
${css}
html,body{margin:0;padding:0;background:#fff;overflow:hidden;}
.odv-root,.odv-mode-paginated,.odv-mode-page-sheet{margin:0 !important;padding:0 !important;gap:0 !important;background:#fff !important;align-items:flex-start !important;}
.odv-pdf-page{margin:0 !important;box-shadow:none !important;border:0 !important;}
</style></head><body><div class="odv-root" data-format="pdf">${html}</div><script>
(function(){
  function fit(embeddedReady){
    var spans = document.querySelectorAll('.odv-pdf-span[data-pdf-target-w]');
    for (var i = 0; i < spans.length; i++) {
      var el = spans[i];
      if (el.hasAttribute('data-pdf-rot')) continue;
      var isEmbedded = el.getAttribute('data-pdf-embedded') === '1' ||
        (el.style.fontFamily && (el.style.fontFamily.indexOf('odv-pdf-emb-') !== -1 || el.style.fontFamily.indexOf('odv-pdf-sym-') !== -1));
      if (isEmbedded && !embeddedReady) continue;
      var staticSx = el.getAttribute('data-pdf-sx');
      el.style.transform = '';
      var targetPt = parseFloat(el.getAttribute('data-pdf-target-w') || '');
      if (!(targetPt > 0)) {
        if (staticSx) el.style.transform = 'scaleX(' + staticSx + ')';
        continue;
      }
      var targetPx = targetPt * (96 / 72);
      var fsPt = parseFloat(el.getAttribute('data-pdf-fs') || '');
      var padPx = fsPt > 0 ? fsPt * (96 / 72) * 0.08 : 0;
      var rawW = el.getBoundingClientRect().width;
      var measured = rawW > padPx + 0.5 ? rawW - padPx : rawW;
      if (!(measured > 0)) {
        if (staticSx) el.style.transform = 'scaleX(' + staticSx + ')';
        continue;
      }
      var sx = targetPx / measured;
      if (sx < 0.99 || sx > 1.01) {
        el.style.transform = 'scaleX(' + Math.max(0.5, Math.min(2.0, sx)).toFixed(4) + ')';
      } else if (staticSx && Math.abs(parseFloat(staticSx) - 1) > 0.005) {
        el.style.transform = 'scaleX(' + staticSx + ')';
      }
    }
  }
  fit(false);
  if (document.fonts && document.fonts.ready) {
    var loaders = [];
    document.fonts.forEach(function(f){ try { loaders.push(f.load()); } catch(_e){} });
    Promise.all(loaders).catch(function(){}).then(function(){
      return document.fonts.ready;
    }).then(function(){ fit(true); });
  } else {
    fit(true);
  }
})();
</script></body></html>`;
}

function wrapSlideSingleHtml(doc: PresentationIR, slideIndex: number, metricFontCss = ''): string {
  const single: PresentationIR = { ...doc, slides: [doc.slides[slideIndex]!] };
  const assetUrls = buildInlineAssetUrls(doc.assets);
  const { html } = renderDocumentToHtml(single, { theme: 'light', assetUrls });
  const css = getBaseStylesheet('light');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"/><style>
${metricFontCss}
${css}
html,body{margin:0;padding:0;background:#fff;overflow:hidden;}
.odv-root,.odv-deck,.odv-slide-stage,.odv-slide-frame{margin:0 !important;padding:0 !important;gap:0 !important;background:#fff !important;width:100% !important;max-width:none !important;}
.odv-slide{margin:0 !important;box-shadow:none !important;border:0 !important;border-radius:0 !important;width:100% !important;height:100% !important;}
.odv-slide-number,.odv-slide-speaker-notes,.odv-slide-comments{display:none !important;}
</style></head><body><div class="odv-root" data-format="${doc.format}">${html}</div></body></html>`;
}

function captureHtmlPages(
  items: readonly { readonly html: string; readonly widthPt: number; readonly heightPt: number }[],
  dpi: number,
): Uint8Array[] | undefined {
  const chromium = findHeadlessChromium();
  if (chromium === null) return undefined;

  const work = mkdtempSync(join(tmpdir(), 'odv-page-png-'));
  const pngs: Uint8Array[] = [];
  try {
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      const htmlPath = join(work, `page-${i + 1}.html`);
      const pngPath = join(work, `page-${i + 1}.png`);
      writeFileSync(htmlPath, item.html);
      // Chromium rasterizes at `dpi / 96` device pixels per CSS px. The window is the smallest integer CSS size
      // covering the page at `dpi`; the screenshot is then cropped to the exact pdftoppm pixel size so that
      // neither rounding step stretches the page (the old 96-DPI window gave 218px where pdftoppm gives 219px).
      const scale = dpi / 96;
      const targetW = pdftoppmPixelSize(item.widthPt, dpi);
      const targetH = pdftoppmPixelSize(item.heightPt, dpi);
      const w = Math.ceil((targetW * 96) / dpi);
      const h = Math.ceil((targetH * 96) / dpi);
      const result = spawnSync(
        chromium,
        [
          '--headless=new',
          '--no-sandbox',
          '--disable-gpu',
          '--hide-scrollbars',
          `--force-device-scale-factor=${scale}`,
          '--run-all-compositor-stages-before-draw',
          ...(item.html.includes('@font-face') ? ['--virtual-time-budget=1200'] : []),
          `--window-size=${w},${h}`,
          `--screenshot=${pngPath}`,
          `file://${htmlPath}`,
        ],
        { stdio: 'pipe', timeout: 60000 },
      );
      if (result.status !== 0 || !existsSync(pngPath)) return undefined;
      const cropped = cropPngToPixelSize(new Uint8Array(readFileSync(pngPath)), targetW, targetH);
      if (cropped === undefined) return undefined;
      pngs.push(cropped);
    }
    return pngs;
  } catch {
    return undefined;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/**
 * Rasterizes ODV paginated pages to PNG bytes using headless Chromium when available.
 * Returns `undefined` when no suitable browser binary is installed or capture fails.
 */
export function captureOdvPaginatedPagePngs(
  doc: FlowDocumentIR,
  paginated: PaginatedDocumentIR,
  dpi: number = VISUAL_SSIM_DPI,
  maxPages?: number,
  pageIndices?: readonly number[],
  metricFontCss = '',
): Uint8Array[] | undefined {
  const indices = resolveRasterPageIndices(paginated.pages.length, maxPages, pageIndices);
  const items = indices.map((pageIndex) => {
    const page = paginated.pages[pageIndex]!;
    return {
      html: wrapPaginatedPrintHtml(doc, { source: paginated.source, pages: [page] }, metricFontCss),
      widthPt: page.pageSetup.widthPt,
      heightPt: page.pageSetup.heightPt,
    };
  });
  return captureHtmlPages(items, dpi);
}

/** Rasterizes ODV PDF pages to PNG bytes using headless Chromium when available. */
export function captureOdvPdfPagePngs(
  doc: PdfDocumentIR,
  dpi: number = VISUAL_SSIM_DPI,
  maxPages?: number,
  pageIndices?: readonly number[],
  metricFontCss = '',
): Uint8Array[] | undefined {
  const indices = resolveRasterPageIndices(doc.pages.length, maxPages, pageIndices);
  const items = indices.map((index) => {
    const page = doc.pages[index]!;
    return {
      html: wrapPdfSinglePageHtml(doc, index, metricFontCss),
      widthPt: page.widthPt,
      heightPt: page.heightPt,
    };
  });
  return captureHtmlPages(items, dpi);
}

/** Rasterizes ODV presentation slides (PPTX / ODP) to PNG bytes using headless Chromium when available. */
export function captureOdvSlidePngs(
  doc: PresentationIR,
  dpi: number = VISUAL_SSIM_DPI,
  maxPages?: number,
  pageIndices?: readonly number[],
  metricFontCss = '',
): Uint8Array[] | undefined {
  const indices = resolveRasterPageIndices(doc.slides.length, maxPages, pageIndices);
  const items = indices.map((index) => ({
    html: wrapSlideSingleHtml(doc, index, metricFontCss),
    widthPt: doc.slideWidthPt,
    heightPt: doc.slideHeightPt,
  }));
  return captureHtmlPages(items, dpi);
}

export function comparePagePngSets(loPngs: readonly Uint8Array[], odvPngs: readonly Uint8Array[]): readonly number[] {
  return computePageSsimScores(loPngs, odvPngs);
}

/** First-page PNG at low resolution; returns base64 or `undefined` when pdftoppm is unavailable or fails. */
function firstPagePreview(pdfPath: string): string | undefined {
  mkdirSync(visualCacheDir, { recursive: true });
  const key = createHash('sha256').update(pdfPath).digest('hex').slice(0, 24);
  const prefix = join(visualCacheDir, `${key}-p1`);
  try {
    execFileSync('pdftoppm', ['-png', '-cropbox', '-r', '40', '-f', '1', '-l', '1', '-singlefile', pdfPath, prefix], {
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

export interface VisualMeasureOptions {
  readonly maxPages: number;
  readonly samplePages?: string;
  readonly withMetricFonts?: boolean;
}

/** Measures one document (DOCX, ODT, PDF, PPTX, or ODP). Never throws for a missing tool. */
async function measureDocument(
  label: string,
  tools: VisualTools,
  ssimDpi: number,
  measure: VisualMeasureOptions,
): Promise<VisualRow> {
  const { maxPages, samplePages: samplePagesSpec } = measure;
  const metricFontCss = measure.withMetricFonts === true ? buildMetricFontFaceCss() : '';
  const filePath = isAbsolute(label) ? label : join(corpusDir, label);
  const bytes = readFileSync(filePath);
  const ext = label.slice(label.lastIndexOf('.')).toLowerCase();
  const doc = await parseDocumentAsync(bytes);

  let paginated: PaginatedDocumentIR | undefined;
  let odvPages: number;
  let odvContentPages: number;
  if (doc.kind === 'flow') {
    paginated = paginateDocument(doc, createHeuristicMeasureAdapter());
    odvPages = paginated.pages.length;
    odvContentPages = paginated.pages.filter((page) => page.blocks.length > 0).length;
  } else if (doc.kind === 'pdf') {
    odvPages = Math.max(1, doc.pages.length);
    odvContentPages = doc.pages.length;
  } else {
    odvPages = Math.max(1, doc.slides.length);
    odvContentPages = doc.slides.length;
  }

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

  if (!tools.pdfinfo) return withoutLo('pdfinfo not installed (needed to read the reference PDF page count)');

  let pdf: PdfOutcome;
  if (doc.kind === 'pdf' && doc.format === 'oxps') {
    const outcome = convertXpsToPdf(bytes, ext);
    if ('error' in outcome) return withoutLo(outcome.error);
    pdf = outcome;
  } else if (doc.kind === 'pdf') {
    pdf = { pdfPath: filePath, cached: true };
  } else {
    if (tools.soffice === null) return withoutLo('soffice not installed');
    try {
      pdf = convertToPdf(bytes, ext, tools.soffice);
    } catch (error) {
      const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
      return withoutLo(`LibreOffice conversion failed: ${reason}`);
    }
  }

  const loPages = pdfPageCount(pdf.pdfPath);
  if (loPages === null) return withoutLo('pdfinfo reported no Pages line');

  const preview = tools.pdftoppm ? firstPagePreview(pdf.pdfPath) : undefined;
  const pageDelta = odvPages - loPages;
  const contentPageDelta = Math.abs(odvContentPages - loPages);
  const notes: string[] = [];
  if (!tools.pdftoppm) notes.push('pdftoppm not installed: no page preview');
  if (doc.kind === 'pdf' && doc.format === 'oxps' && pdf.cached) notes.push('XPS reference PDF from cache');
  else if (doc.kind !== 'pdf' && pdf.cached) notes.push('LibreOffice PDF from cache');

  const rasterTotal =
    doc.kind === 'flow' && paginated !== undefined
      ? Math.min(loPages, paginated.pages.length)
      : doc.kind === 'pdf'
        ? Math.min(loPages, doc.pages.length)
        : doc.kind === 'presentation'
          ? Math.min(loPages, doc.slides.length)
          : loPages;
  const pageIndices =
    samplePagesSpec !== undefined ? selectSamplePageIndices(rasterTotal, samplePagesSpec) : undefined;

  let pageSsim: readonly number[] | undefined;
  let odvPreviewPngBase64: string | undefined;
  let diffPreviewPngBase64: string | undefined;
  if (tools.pdftoppm) {
    const refPngs = libreOfficePdfPagePngs(pdf.pdfPath, ssimDpi, maxPages, pageIndices);
    const odvPngs =
      refPngs !== undefined
        ? doc.kind === 'flow' && paginated !== undefined
          ? captureOdvPaginatedPagePngs(doc, paginated, ssimDpi, maxPages, pageIndices, metricFontCss)
          : doc.kind === 'pdf'
            ? captureOdvPdfPagePngs(doc, ssimDpi, maxPages, pageIndices, metricFontCss)
            : doc.kind === 'presentation'
              ? captureOdvSlidePngs(doc, ssimDpi, maxPages, pageIndices, metricFontCss)
              : undefined
        : undefined;
    if (refPngs !== undefined && odvPngs !== undefined && refPngs.length > 0 && odvPngs.length > 0) {
      pageSsim = comparePagePngSets(refPngs, odvPngs);
      odvPreviewPngBase64 = Buffer.from(odvPngs[0]!).toString('base64');
      try {
        const diffPng = renderDiffHeatmapPng(decodePngToRgba(refPngs[0]!), decodePngToRgba(odvPngs[0]!));
        diffPreviewPngBase64 = Buffer.from(diffPng).toString('base64');
      } catch {
        // Ignore heatmap encoding error; SSIM scores are already computed.
      }
    } else if (refPngs === undefined) {
      notes.push('Reference page PNGs unavailable for SSIM');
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
    ...(odvPreviewPngBase64 !== undefined ? { odvPreviewPngBase64 } : {}),
    ...(diffPreviewPngBase64 !== undefined ? { diffPreviewPngBase64 } : {}),
    ...(pageSsim !== undefined ? { pageSsim } : {}),
    ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
  };
}

function aggregateRunSsim(rows: readonly VisualRow[]): { meanSsim?: number; minSsim?: number } {
  const allPages = rows.flatMap((r) => (r.pageSsim !== undefined ? [...r.pageSsim] : []));
  const summary = summarizePageSsim(allPages);
  return summary === undefined ? {} : summary;
}

/** Default metric-font injection: opt-in until a run proves mean SSIM gain without flagship regressions. */
export const VISUAL_DEFAULT_WITH_METRIC_FONTS = false;

export async function runVisualParity(
  labels: readonly string[] = VISUAL_DOCUMENTS,
  options: VisualParityOptions = {},
): Promise<VisualDiffResult> {
  const tools = probeTools();
  const ssimDpi = options.ssimDpi ?? VISUAL_SSIM_DPI;
  const maxPages = options.maxPages ?? VISUAL_SSIM_MAX_PAGES;
  const withMetricFonts = options.withMetricFonts ?? VISUAL_DEFAULT_WITH_METRIC_FONTS;
  const measure: VisualMeasureOptions = {
    maxPages,
    ...(options.samplePages !== undefined ? { samplePages: options.samplePages } : {}),
    withMetricFonts,
  };
  const targets = options.files ?? labels;
  const rows: VisualRow[] = [];
  for (const label of targets) {
    rows.push(await measureDocument(label, tools, ssimDpi, measure));
  }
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
    docs: result.rows.map(
      ({ previewPngBase64: _ref, odvPreviewPngBase64: _odv, diffPreviewPngBase64: _diff, ...row }) => row,
    ),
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

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const options = parseVisualParityArgv(argv);
  const defaultLabels = options.suite === 'pdfjs' ? pdfjsSuiteLabels() : [...VISUAL_DOCUMENTS];
  const result = await runVisualParity(defaultLabels, options);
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
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
