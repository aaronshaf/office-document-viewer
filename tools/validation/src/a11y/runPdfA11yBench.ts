#!/usr/bin/env node
/**
 * Closed-loop PDF accessibility round-trip benchmark.
 *
 * DOCX/ODT ground truth → LibreOffice PDF → strip `/StructTreeRoot` & BDC →
 * infer (`@office-document-viewer/pdf-a11y`) → F1 / Kendall-τ / GriTS scores.
 *
 * Emits a human table plus an `ODV_A11Y_JSON={...}` line, matching `runVisualDiff.ts`.
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseDocument, type PdfDocumentIR, type PdfOutlineItem } from '@office-document-viewer/core';

import type {
  PdfA11yDocument,
  PdfA11yDocumentInput,
  PdfA11yFieldType,
  PdfA11yImageInput,
  PdfA11yOutlineEntry,
  PdfA11yPageInput,
  PdfA11ySpanInput,
  PdfA11yWidgetInput,
} from '../../../../packages/pdf-a11y/src/types.js';
import { svgPathToPrimitives } from '../../../../packages/pdf-a11y/src/adapters/svgPaths.js';

import { dumpMlLineFeatures, DEFAULT_ML_FEATURES_PATH } from './dumpMlLineFeatures.js';
import { extractGroundTruth, isMonoFontFamily, type A11yGroundTruth } from './extractGroundTruth.js';
import { evaluateA11y, type A11yMetrics } from './metrics.js';
import { stripPdfAccessibilityTags } from './stripPdfTags.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '../..');
const repoRoot = join(packageRoot, '../..');
const testDocsDir = join(repoRoot, 'apps/viewer/public/test-documents');
const cacheDir = join(packageRoot, '.cache');
const visualCacheDir = join(cacheDir, 'visual');
const a11yCacheDir = join(cacheDir, 'a11y');
const loProfileDir = join(visualCacheDir, 'lo-profile');

export const PDF_A11Y_DOCUMENTS = [
  'ieee-transactions-two-column.docx',
  'ieee-two-column-paper.docx',
  'bme-engineering-thesis.docx',
  'hart-natural-law-thesis.docx',
  'hart-natural-law-thesis.odt',
  'libreoffice-thesis.odt',
  'ucl-thesis-template.docx',
  'oxpt-complicated-layout.docx',
  'torture-complex.docx',
  'ntu-dissertation-bilingual.docx',
  'utokyo-master-thesis-ja.docx',
  'oxpt-rtl-table.docx',
] as const;

export type PdfA11yInferFn = (input: PdfA11yDocumentInput) => PdfA11yDocument;

export interface PdfA11yBenchRow {
  readonly label: string;
  readonly metrics: A11yMetrics | null;
  readonly pdfCached: boolean;
  readonly note?: string;
}

export interface PdfA11yBenchResult {
  readonly rows: readonly PdfA11yBenchRow[];
  readonly inferAvailable: boolean;
}

export interface PdfA11yBenchOptions {
  readonly inferFn?: PdfA11yInferFn;
  readonly files?: readonly string[];
}

function mapFieldType(
  ft: PdfDocumentIR['pages'][number]['annotations'][number]['fieldType'],
): PdfA11yFieldType {
  return ft ?? 'text';
}

/** Maps an ODV `PdfDocumentIR` into the engine-agnostic pdf-a11y input contract. */
export function convertOdvPdfToA11yInput(pdfDoc: PdfDocumentIR): PdfA11yDocumentInput {
  const pages: PdfA11yPageInput[] = pdfDoc.pages.map((page) => {
    const spans: PdfA11ySpanInput[] = page.textSpans.map((span, i) => ({
      id: `${page.pageNumber}:${i}`,
      text: span.text,
      xPt: span.xPt,
      yPt: span.yPt,
      ...(span.widthPt !== undefined ? { widthPt: span.widthPt } : {}),
      fontSizePt: span.fontSizePt,
      ...(span.fontFamily !== undefined ? { fontFamily: span.fontFamily } : {}),
      ...(isMonoFontFamily(span.fontFamily) ? { isMono: true } : {}),
      ...(span.bold === true ? { bold: true } : {}),
      ...(span.italic === true ? { italic: true } : {}),
      ...(span.color !== undefined ? { color: span.color } : {}),
      ...(span.rotationDeg !== undefined ? { rotationDeg: span.rotationDeg } : {}),
      ...(span.opacity !== undefined ? { opacity: span.opacity } : {}),
    }));

    const images: PdfA11yImageInput[] = page.images.map((img, i) => ({
      id: img.assetId !== '' ? img.assetId : `img:${page.pageNumber}:${i}`,
      bbox: {
        x0: img.xPt,
        y0: img.yPt,
        x1: img.xPt + img.widthPt,
        y1: img.yPt + img.heightPt,
      },
      ...(img.alt !== undefined ? { alt: img.alt } : {}),
    }));

    const graphics = page.paths.flatMap((p) => {
      const filled = p.fill !== undefined && p.fill !== 'none';
      const shaded = filled && p.fill !== '#ffffff' && p.fill !== '#fff';
      return svgPathToPrimitives(p.d, {
        filled,
        ...(p.strokeWidthPt !== undefined ? { strokeWidthPt: p.strokeWidthPt } : {}),
        ...(shaded ? { shaded: true } : {}),
      });
    });

    const widgets: PdfA11yWidgetInput[] = [];
    const links: NonNullable<PdfA11yPageInput['links']>[number][] = [];
    page.annotations.forEach((ann, i) => {
      if (ann.kind === 'widget') {
        const fieldType = mapFieldType(ann.fieldType);
        const tuLabel = ann.tuLabel ?? ann.contents;
        widgets.push({
          id: ann.fieldName ?? `widget:${page.pageNumber}:${i}`,
          rect: { x0: ann.rect.x0, y0: ann.rect.y0, x1: ann.rect.x1, y1: ann.rect.y1 },
          fieldType,
          ...(ann.fieldName !== undefined ? { fieldName: ann.fieldName } : {}),
          ...(tuLabel !== undefined ? { tuLabel } : {}),
          ...(ann.contents !== undefined ? { contents: ann.contents } : {}),
          ...(ann.fieldValue !== undefined ? { value: ann.fieldValue } : {}),
          ...(ann.options !== undefined ? { options: ann.options } : {}),
          ...(ann.readOnly === true ? { readOnly: true } : {}),
        });
      } else if (ann.kind === 'link') {
        links.push({
          rect: { x0: ann.rect.x0, y0: ann.rect.y0, x1: ann.rect.x1, y1: ann.rect.y1 },
          ...(ann.href !== undefined ? { href: ann.href } : {}),
          ...(ann.targetPage !== undefined ? { targetPage: ann.targetPage } : {}),
          ...(ann.contents !== undefined ? { alt: ann.contents } : {}),
        });
      }
    });

    return {
      pageNumber: page.pageNumber,
      ...(page.label !== undefined ? { pageLabel: page.label } : {}),
      widthPt: page.widthPt,
      heightPt: page.heightPt,
      spans,
      ...(graphics.length > 0 ? { graphics } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(widgets.length > 0 ? { widgets } : {}),
      ...(links !== undefined && links.length > 0 ? { links } : {}),
    };
  });

  const outline = flattenPdfOutline(pdfDoc.outlines);
  return {
    ...(pdfDoc.metadata.title !== undefined ? { title: pdfDoc.metadata.title } : {}),
    ...(pdfDoc.metadata.language !== undefined ? { lang: pdfDoc.metadata.language } : {}),
    ...(pdfDoc.tagged === true ? { tagged: true } : {}),
    pages,
    ...(outline.length > 0 ? { outline } : {}),
  };
}

/** Flattens the `/Outlines` bookmark tree into document-order entries with 1-based depth. */
export function flattenPdfOutline(
  items: readonly PdfOutlineItem[] | undefined,
  level = 1,
): PdfA11yOutlineEntry[] {
  const out: PdfA11yOutlineEntry[] = [];
  for (const item of items ?? []) {
    const title = item.title.replace(/\s+/g, ' ').trim();
    if (title !== '') {
      out.push({ title, level, ...(item.targetPage !== undefined ? { pageNumber: item.targetPage } : {}) });
    }
    out.push(...flattenPdfOutline(item.children, level + 1));
  }
  return out;
}

function sofficeVersion(): string | null {
  const result = spawnSync('soffice', ['--version'], { encoding: 'utf8', timeout: 60000 });
  if (result.error !== undefined || result.status !== 0) return null;
  return (result.stdout ?? '').trim().replace(/\s+/g, ' ') || 'soffice-unknown';
}

function convertToPdf(bytes: Uint8Array, ext: string, version: string): { readonly pdfPath: string; readonly cached: boolean } {
  const key = createHash('sha256').update(bytes).update('\n').update(version).digest('hex').slice(0, 32);
  const visualPdf = join(visualCacheDir, `${key}.pdf`);
  if (existsSync(visualPdf)) return { pdfPath: visualPdf, cached: true };

  const a11yPdf = join(a11yCacheDir, `${key}.pdf`);
  if (existsSync(a11yPdf)) return { pdfPath: a11yPdf, cached: true };

  mkdirSync(a11yCacheDir, { recursive: true });
  mkdirSync(loProfileDir, { recursive: true });
  const work = join(a11yCacheDir, `work-${key}`);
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
    copyFileSync(produced, a11yPdf);
    return { pdfPath: a11yPdf, cached: false };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Benchmarks load TypeScript source so scores never read stale gitignored `packages/pdf-a11y/dist`. */
export function pdfA11ySourceEntryUrl(): string {
  return pathToFileURL(join(repoRoot, 'packages/pdf-a11y/src/index.ts')).href;
}

export async function loadInferFn(): Promise<PdfA11yInferFn> {
  try {
    const mod = (await import(pdfA11ySourceEntryUrl())) as {
      inferPdfAccessibility?: PdfA11yInferFn;
      loadGbdtModel?: (json: unknown) => unknown;
      assertUsableLineRoleModel?: (model: unknown) => unknown;
      applyLineRoleModel?: (input: unknown, result: PdfA11yDocument, usable: unknown, options?: unknown) => { document: PdfA11yDocument };
      applySequenceLineRoleModel?: (input: unknown, result: PdfA11yDocument, usable: unknown, options?: unknown) => { document: PdfA11yDocument };
      assertUsableSeqModel?: (model: unknown, budgetMs?: number) => unknown;
      loadSeqModel?: (manifest: unknown, weights: Uint8Array) => unknown;
      parseSeqContainer?: (bytes: Uint8Array) => { manifest: unknown; weights: Uint8Array };
    };
    if (typeof mod.inferPdfAccessibility !== 'function') {
      throw new Error('inferPdfAccessibility is not exported');
    }
    const infer = mod.inferPdfAccessibility;
    // ODV_LINE_ROLE_MODEL=<odv-gbdt-v1.json>: score the viewer's hybrid (heuristic + model) structure instead.
    // ODV_SEQ_MODEL=<line-role-seq-*.bin>: score the opt-in sequence (BiGRU + text) model; ODV_PROMOTE=off|guarded|all.
    const seqPath = process.env['ODV_SEQ_MODEL'];
    if (seqPath !== undefined && seqPath !== '') {
      const { manifest, weights } = mod.parseSeqContainer!(new Uint8Array(readFileSync(seqPath)));
      const usable = mod.assertUsableSeqModel!(mod.loadSeqModel!(manifest, weights), 600_000);
      return (input: PdfA11yDocumentInput) => mod.applySequenceLineRoleModel!(input, infer(input), usable, { promote: process.env['ODV_PROMOTE'] ?? 'off' }).document;
    }
    const modelPath = process.env['ODV_LINE_ROLE_MODEL'];
    if (modelPath !== undefined && modelPath !== '') {
      const usable = mod.assertUsableLineRoleModel!(mod.loadGbdtModel!(JSON.parse(readFileSync(modelPath, 'utf8'))));
      return (input: PdfA11yDocumentInput) => mod.applyLineRoleModel!(input, infer(input), usable, { promote: process.env['ODV_PROMOTE'] ?? 'guarded' }).document;
    }
    return infer;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Phase 2 pdf-a11y engine is not wired yet (packages/pdf-a11y/src/index.ts missing or unbuilt): ${reason}`,
    );
  }
}

export function resolveSourcePath(label: string): string {
  if (isAbsolute(label)) return label;
  const direct = join(testDocsDir, label);
  if (existsSync(direct)) return direct;
  const academic = join(packageRoot, 'corpus/academic', label);
  if (existsSync(academic)) return academic;
  return direct;
}

function emptySummary(): PdfA11yDocument['summary'] {
  return {
    source: 'inferred',
    multiColumnPages: 0,
    artifactsFiltered: 0,
    headingsInferred: 0,
    listsInferred: 0,
    tablesInferred: 0,
    codeBlocksInferred: 0,
    footnotesInferred: 0,
    formLabelsInferred: 0,
    figuresInferred: 0,
  };
}

function measureDocument(label: string, inferFn: PdfA11yInferFn | undefined, soffice: string | null): PdfA11yBenchRow {
  const filePath = resolveSourcePath(label);
  if (!existsSync(filePath)) {
    return { label, metrics: null, pdfCached: false, note: `source file not found: ${filePath}` };
  }
  const bytes = new Uint8Array(readFileSync(filePath));
  const ir = parseDocument(bytes);
  if (ir.kind !== 'flow') {
    return { label, metrics: null, pdfCached: false, note: `expected flow document, got ${ir.kind}` };
  }
  const gt: A11yGroundTruth = extractGroundTruth(ir);

  if (inferFn === undefined) {
    return {
      label,
      metrics: null,
      pdfCached: false,
      note: 'Phase 2 pdf-a11y engine is not wired yet (packages/pdf-a11y/src/index.ts missing)',
    };
  }

  const ext = label.slice(label.lastIndexOf('.')).toLowerCase();
  if (soffice === null) {
    return { label, metrics: null, pdfCached: false, note: 'soffice not installed' };
  }

  let pdfPath: string;
  let cached: boolean;
  try {
    const pdf = convertToPdf(bytes, ext, soffice);
    pdfPath = pdf.pdfPath;
    cached = pdf.cached;
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : String(error);
    return { label, metrics: null, pdfCached: false, note: `LibreOffice conversion failed: ${reason}` };
  }

  const pdfIr = parseDocument(new Uint8Array(readFileSync(pdfPath)));
  if (pdfIr.kind !== 'pdf') {
    return { label, metrics: null, pdfCached: cached, note: `LibreOffice output was not a PDF IR (${pdfIr.kind})` };
  }

  const stripped = stripPdfAccessibilityTags(convertOdvPdfToA11yInput(pdfIr));
  const predicted = inferFn(stripped) ?? { pages: [], summary: emptySummary() };
  const metrics = evaluateA11y(gt, predicted);
  return {
    label,
    metrics,
    pdfCached: cached,
    ...(cached ? { note: 'LibreOffice PDF from cache' } : {}),
  };
}

export async function runPdfA11yBench(options: PdfA11yBenchOptions = {}): Promise<PdfA11yBenchResult> {
  let inferFn = options.inferFn;
  let inferAvailable = inferFn !== undefined;
  if (inferFn === undefined) {
    try {
      inferFn = await loadInferFn();
      inferAvailable = true;
    } catch {
      inferFn = undefined;
      inferAvailable = false;
    }
  }
  const soffice = sofficeVersion();
  const labels = options.files ?? PDF_A11Y_DOCUMENTS;
  const rows = labels.map((label) => measureDocument(label, inferFn, soffice));
  return { rows, inferAvailable };
}

function fmt(n: number | null | undefined, digits = 3): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a';
  return n.toFixed(digits);
}

export function formatA11yTable(result: PdfA11yBenchResult): string {
  const lines = [
    '| Document | R_body | FPR_art | RO_τ | H-F1 | List-F1 | Table-F1 | FN-F1 | Code-F1 | PUA | Composite |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const row of result.rows) {
    const m = row.metrics;
    if (m === null) {
      lines.push(`| ${row.label} | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a |`);
      continue;
    }
    lines.push(
      `| ${row.label} | ${fmt(m.bodyPreservation)} | ${fmt(m.artifactFalsePositiveRate)} | ${fmt(m.readingOrderTau)} | ` +
        `${fmt(m.headingF1)} | ${fmt(m.listF1)} | ${fmt(m.tableF1)} | ${fmt(m.footnoteF1)} | ${fmt(m.codeF1)} | ` +
        `${m.figurePuaClean ? 'clean' : 'PUA'} | ${fmt(m.compositeScore)} |`,
    );
  }
  return lines.join('\n');
}

function jsonPayload(result: PdfA11yBenchResult): unknown {
  return {
    inferAvailable: result.inferAvailable,
    docs: result.rows.map((row) => ({
      label: row.label,
      pdfCached: row.pdfCached,
      ...(row.note !== undefined ? { note: row.note } : {}),
      ...(row.metrics !== undefined && row.metrics !== null ? { metrics: row.metrics } : {}),
    })),
  };
}

async function runFeatureDump(outPath: string, argv: readonly string[]): Promise<number> {
  const setArg = argv.find((a) => a.startsWith('--set='))?.slice('--set='.length) ?? 'roundtrip';
  if (setArg !== 'roundtrip' && setArg !== 'core' && setArg !== 'external' && setArg !== 'synth') {
    console.error(`--set must be roundtrip|core|external|synth (got ${setArg})`);
    return 1;
  }
  const maxDocsArg = argv.find((a) => a.startsWith('--max-docs='))?.slice('--max-docs='.length);
  const maxDocs = maxDocsArg !== undefined ? Number.parseInt(maxDocsArg, 10) : Number.POSITIVE_INFINITY;
  const inferFn = await loadInferFn();

  if (setArg === 'external' || setArg === 'synth') {
    const dirEq = argv.find((a) => a.startsWith('--gt-dir='))?.slice('--gt-dir='.length);
    const dirFlag = argv.indexOf('--gt-dir');
    const gtDir = dirEq ?? (dirFlag >= 0 ? argv[dirFlag + 1] : undefined);
    if (gtDir === undefined || gtDir === '') {
      console.error('--set=external requires --gt-dir=<dir with pdf/ and gt/>');
      return 1;
    }
    const { collectExternalGtCandidates } = await import('./externalGtCorpus.js');
    const candidates = collectExternalGtCandidates(gtDir).slice(0, maxDocs);
    if (candidates.length === 0) {
      console.error(`no {pdf, gt} pairs in ${gtDir}`);
      return 1;
    }
    const result = await dumpMlLineFeatures(
      (_bytes, _ext) => {
        throw new Error('external/synth dump does not convert office sources');
      },
      { outPath, inferFn, candidates },
    );
    console.log(`Wrote ${result.rows} rows from ${result.docs.length} docs to ${result.jsonlPath}`);
    console.log(`Schema: ${result.schemaPath}`);
    console.log(`Report: ${result.reportPath}`);
    const totalLines = result.docs.reduce((s, d) => s + d.lines, 0);
    const totalUnmatched = result.docs.reduce((s, d) => s + d.unmatched, 0);
    console.log(
      `Unmatched lines: ${totalUnmatched}/${totalLines} (${((100 * totalUnmatched) / Math.max(1, totalLines)).toFixed(2)}%)`,
    );
    console.log(`Label counts: ${JSON.stringify(result.labelCounts)}`);
    for (const err of result.errors) console.error(err);
    return result.rows === 0 ? 1 : 0;
  }

  const soffice = sofficeVersion();
  if (soffice === null) {
    console.error('soffice not installed; cannot convert round-trip sources');
    return 1;
  }

  // Lazy import: runExternalPdfA11y imports this module.
  const ext = await import('./runExternalPdfA11y.js');
  const candidates =
    setArg === 'core'
      ? undefined
      : ext.collectRoundTripCandidates().map((c) => ({ id: c.id, file: c.file, sourcePath: c.sourcePath }));
  const result = await dumpMlLineFeatures((bytes, e) => convertToPdf(bytes, e, soffice).pdfPath, {
    outPath,
    inferFn,
    skipPdf: (pdfPath, pdfIr) => ext.shouldSkipHugePdf(pdfPath, pdfIr),
    ...(candidates !== undefined ? { candidates: candidates.slice(0, maxDocs) } : {}),
  });
  console.log(`Wrote ${result.rows} rows from ${result.docs.length} docs to ${result.jsonlPath}`);
  console.log(`Schema: ${result.schemaPath}`);
  console.log(`Report: ${result.reportPath}`);
  const totalLines = result.docs.reduce((s, d) => s + d.lines, 0);
  const totalUnmatched = result.docs.reduce((s, d) => s + d.unmatched, 0);
  console.log(`Unmatched lines: ${totalUnmatched}/${totalLines} (${((100 * totalUnmatched) / Math.max(1, totalLines)).toFixed(2)}%)`);
  const mean = (xs: number[]): number => (xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length);
  const inf = result.docs.map((d) => d.headingF1Infer).filter((v): v is number => v !== null);
  const heu = result.docs.map((d) => d.headingF1Heuristic).filter((v): v is number => v !== null);
  console.log(`Mean heading F1 (benchmark scorer, ${inf.length} docs with GT headings): infer=${mean(inf).toFixed(3)} heuristic-column=${mean(heu).toFixed(3)}`);
  const rl = result.docs.reduce((a, d) => a + d.realHeadingLines, 0);
  const ra = result.docs.reduce((a, d) => a + d.realHeadingLinesAgree, 0);
  console.log(`Heuristic column vs real heading blocks: ${ra}/${rl} heading-block lines carry the same hN`);
  console.log(`Label counts: ${JSON.stringify(result.labelCounts)}`);
  // Skipped-as-huge docs are expected (same filter as the benchmark); real failures are not.
  // Individual soffice failures on uncached sources are skips (the benchmark counts them as skippedNoCache);
  // only fail when a meaningful share of candidates broke or nothing was written.
  const hard = result.errors.filter((e) => !e.includes('skipped (huge pdf)'));
  for (const err of result.errors) console.error(err);
  const total = result.docs.length + result.errors.length;
  return result.rows === 0 || hard.length > Math.max(3, 0.05 * total) ? 1 : 0;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const hasDumpFlag = argv.some((a) => a === '--dump-features' || a.startsWith('--dump-features='));
  if (hasDumpFlag) {
    const eq = argv.find((a) => a.startsWith('--dump-features='));
    const path =
      eq !== undefined
        ? eq.slice('--dump-features='.length)
        : argv.includes('--dump-features')
          ? DEFAULT_ML_FEATURES_PATH
          : DEFAULT_ML_FEATURES_PATH;
    return runFeatureDump(path.length > 0 ? path : DEFAULT_ML_FEATURES_PATH, argv);
  }

  let inferFn: PdfA11yInferFn | undefined;
  try {
    inferFn = await loadInferFn();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(reason);
    const result = await runPdfA11yBench({});
    console.log(formatA11yTable(result));
    console.log(`ODV_A11Y_JSON=${JSON.stringify(jsonPayload(result))}`);
    return 1;
  }
  const result = await runPdfA11yBench({ inferFn });
  console.log(formatA11yTable(result));
  console.log(`ODV_A11Y_JSON=${JSON.stringify(jsonPayload(result))}`);
  return result.rows.some((r) => r.metrics === null) ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('runPdfA11yBench.ts')) {
  void main().then((code) => process.exit(code));
}
