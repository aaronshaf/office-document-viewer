#!/usr/bin/env bun
/**
 * External + core PDF accessibility evaluation harness (Wave 32A).
 *
 * Part 1: closed-loop DOCX/ODT → cached LibreOffice PDF → strip tags → infer → metrics.
 * Part 2: direct real-world PDF corpus (external Zenodo PDFs + viewer test PDFs).
 *
 * Usage:
 *   bun tools/validation/src/a11y/runExternalPdfA11y.ts [--max-roundtrip N] [--convert] [--out path]
 */
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { parseDocument, type PdfDocumentIR } from '@office-document-viewer/core';
import type { PdfA11yDocument, PdfA11yDocumentInput, PdfA11ySpanInput } from '../../../../packages/pdf-a11y/src/types.js';

import { extractGroundTruth, normalizeA11yText, type A11yGroundTruth } from './extractGroundTruth.js';
import { evaluateA11y, type A11yMetrics } from './metrics.js';
import {
  convertOdvPdfToA11yInput,
  loadInferFn,
  PDF_A11Y_DOCUMENTS,
  type PdfA11yInferFn,
} from './runPdfA11yBench.js';
import {
  groundTruthFromPdfA11yDocument,
  taggedGroundTruthIsUsable,
} from './groundTruthFromPdfA11y.js';
import { stripPdfAccessibilityTags } from './stripPdfTags.js';
import { EXTERNAL_CACHE_DIR, listCachedExternalEntries } from '../corpus/fetchExternalCorpus.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '../..');
const repoRoot = join(packageRoot, '../..');
const testDocsDir = join(repoRoot, 'apps/viewer/public/test-documents');
const academicDir = join(packageRoot, 'corpus/academic');
const cacheDir = join(packageRoot, '.cache');
const visualCacheDir = join(cacheDir, 'visual');
const a11yCacheDir = join(cacheDir, 'a11y');
const loProfileDir = join(visualCacheDir, 'lo-profile');
const defaultOut = join(EXTERNAL_CACHE_DIR, 'a11y-summary.json');

const MAX_PDF_BYTES = 16 * 1024 * 1024;
const MAX_PDF_PAGES = 100;
const PUA_AND_REPLACEMENT_RE = /[\uE000-\uF8FF\uFFFD]/u;

export interface ExternalA11yRoundTripDoc {
  readonly id: string;
  readonly file: string;
  readonly title: string;
  readonly format: 'docx' | 'odt';
  readonly pages: number;
  readonly bodyPreservation: number;
  readonly artifactFalsePositiveRate: number;
  readonly readingOrderTau: number;
  readonly headingF1: number | null;
  readonly listF1: number | null;
  readonly tableF1: number | null;
  readonly footnoteF1: number | null;
  readonly codeF1: number | null;
  readonly figurePuaClean: boolean;
  readonly compositeScore: number;
}

export interface RealPdfA11yDoc {
  readonly id: string;
  readonly file: string;
  readonly parsedOk: boolean;
  readonly inferredOk: boolean;
  readonly pages: number;
  readonly originallyTagged: boolean;
  readonly totalInputSpans: number;
  readonly hasTextLayer: boolean;
  readonly nonArtifactRetention: number;
  readonly puaClean: boolean;
  readonly headingsInferred: number;
  readonly tablesInferred: number;
  readonly listsInferred: number;
  readonly footnotesInferred: number;
  readonly codeBlocksInferred: number;
  readonly figuresInferred: number;
  readonly formLabelsInferred: number;
  readonly multiColumnPages: number;
  readonly artifactsFiltered: number;
  readonly parseError?: string;
  readonly inferError?: string;
}

export interface RealPdfA11ySummary {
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
  readonly docs: readonly RealPdfA11yDoc[];
}

export interface RoundTripA11yAggregate {
  readonly measured: number;
  readonly skippedHuge: number;
  readonly skippedNoCache: number;
  readonly skippedOther: number;
  readonly meanBodyPreservation: number | null;
  readonly medianBodyPreservation: number | null;
  readonly maxArtifactFpr: number | null;
  readonly p95ArtifactFpr: number | null;
  readonly puaCleanCount: number;
  readonly meanReadingOrderTau: number | null;
  readonly medianReadingOrderTau: number | null;
  readonly meanHeadingF1: number | null;
  readonly meanListF1: number | null;
  readonly meanTableF1: number | null;
  readonly meanFootnoteF1: number | null;
  readonly weakest: readonly { readonly id: string; readonly file: string; readonly compositeScore: number; readonly bodyPreservation: number }[];
}

export interface TaggedPdfA11yEvalDoc {
  readonly id: string;
  readonly file: string;
  readonly pages: number;
  readonly headingF1: number | null;
  readonly listF1: number | null;
  readonly tableF1: number | null;
  readonly footnoteF1: number | null;
  readonly bodyPreservation: number;
  readonly readingOrderTau: number;
  readonly artifactFalsePositiveRate: number;
}

export interface TaggedPdfA11yEvalSummary {
  readonly structTreePresent: number;
  readonly evaluated: number;
  readonly skippedUnusableTags: number;
  readonly meanHeadingF1: number | null;
  readonly meanListF1: number | null;
  readonly meanTableF1: number | null;
  readonly meanFootnoteF1: number | null;
  readonly meanBodyPreservation: number | null;
  readonly docs: readonly TaggedPdfA11yEvalDoc[];
}

export interface ExternalA11ySummaryReport {
  readonly generatedAt: string;
  readonly timingMs: { readonly roundTrip: number; readonly realPdf: number; readonly total: number };
  readonly roundTrip: {
    readonly docs: readonly ExternalA11yRoundTripDoc[];
    readonly aggregate: RoundTripA11yAggregate;
  };
  readonly realPdfCorpus: RealPdfA11ySummary;
  readonly taggedPdfEval?: TaggedPdfA11yEvalSummary;
}

export interface RoundTripCandidate {
  readonly id: string;
  readonly file: string;
  readonly title: string;
  readonly format: 'docx' | 'odt';
  readonly sourcePath: string;
}

/** LibreOffice visual-cache key (matches `runPdfA11yBench` / `runVisualDiff`). */
export function visualPdfCacheKey(bytes: Uint8Array, sofficeVersion: string): string {
  return createHash('sha256').update(bytes).update('\n').update(sofficeVersion).digest('hex').slice(0, 32);
}

export function resolveCachedVisualPdfPath(bytes: Uint8Array, sofficeVersion: string): string | null {
  const key = visualPdfCacheKey(bytes, sofficeVersion);
  const visual = join(visualCacheDir, `${key}.pdf`);
  if (existsSync(visual)) return visual;
  const a11y = join(a11yCacheDir, `${key}.pdf`);
  if (existsSync(a11y)) return a11y;
  return null;
}

/** When ground truth has zero items in a category, surface `null` instead of vacuous F1=1. */
export function nullableCategoryF1(gtCount: number, f1: number): number | null {
  return gtCount === 0 ? null : f1;
}

export function metricsToRoundTripDoc(
  candidate: RoundTripCandidate,
  pages: number,
  gt: A11yGroundTruth,
  metrics: A11yMetrics,
): ExternalA11yRoundTripDoc {
  return {
    id: candidate.id,
    file: candidate.file,
    title: candidate.title,
    format: candidate.format,
    pages,
    bodyPreservation: metrics.bodyPreservation,
    artifactFalsePositiveRate: metrics.artifactFalsePositiveRate,
    readingOrderTau: metrics.readingOrderTau,
    headingF1: nullableCategoryF1(gt.headings.length, metrics.headingF1),
    listF1: nullableCategoryF1(gt.listItems.length, metrics.listF1),
    tableF1: nullableCategoryF1(gt.tables.length, metrics.tableF1),
    footnoteF1: nullableCategoryF1(gt.footnotes.length, metrics.footnoteF1),
    codeF1: nullableCategoryF1(gt.codeBlocks.length, metrics.codeF1),
    figurePuaClean: metrics.figurePuaClean,
    compositeScore: metrics.compositeScore,
  };
}

export function meanOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

export function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

export function percentileOf(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function aggregateRoundTripDocs(
  docs: readonly ExternalA11yRoundTripDoc[],
  skips: { huge: number; noCache: number; other: number },
): RoundTripA11yAggregate {
  const body = docs.map((d) => d.bodyPreservation);
  const fpr = docs.map((d) => d.artifactFalsePositiveRate);
  const tau = docs.map((d) => d.readingOrderTau);
  const heading = docs.map((d) => d.headingF1).filter((v): v is number => v !== null);
  const list = docs.map((d) => d.listF1).filter((v): v is number => v !== null);
  const table = docs.map((d) => d.tableF1).filter((v): v is number => v !== null);
  const footnote = docs.map((d) => d.footnoteF1).filter((v): v is number => v !== null);
  const weakest = [...docs]
    .sort((a, b) => a.compositeScore - b.compositeScore || a.bodyPreservation - b.bodyPreservation)
    .slice(0, 5)
    .map((d) => ({
      id: d.id,
      file: d.file,
      compositeScore: d.compositeScore,
      bodyPreservation: d.bodyPreservation,
    }));
  return {
    measured: docs.length,
    skippedHuge: skips.huge,
    skippedNoCache: skips.noCache,
    skippedOther: skips.other,
    meanBodyPreservation: meanOf(body),
    medianBodyPreservation: medianOf(body),
    maxArtifactFpr: fpr.length > 0 ? Math.max(...fpr) : null,
    p95ArtifactFpr: percentileOf(fpr, 95),
    puaCleanCount: docs.filter((d) => d.figurePuaClean).length,
    meanReadingOrderTau: meanOf(tau),
    medianReadingOrderTau: medianOf(tau),
    meanHeadingF1: meanOf(heading),
    meanListF1: meanOf(list),
    meanTableF1: meanOf(table),
    meanFootnoteF1: meanOf(footnote),
    weakest,
  };
}

export function evaluateTaggedRealPdf(
  id: string,
  file: string,
  pdfBytes: Uint8Array,
  inferFn: PdfA11yInferFn,
): TaggedPdfA11yEvalDoc | null {
  if (!bytesContainStructTreeRoot(pdfBytes)) return null;
  const pdfIr = parseDocument(pdfBytes);
  if (pdfIr.kind !== 'pdf') return null;
  const rawInput = convertOdvPdfToA11yInput(pdfIr);
  const taggedGtDoc = inferFn({ ...rawInput, tagged: true });
  const gtTagged = groundTruthFromPdfA11yDocument(taggedGtDoc, { authorOnly: true });
  if (!taggedGroundTruthIsUsable(gtTagged)) return null;
  const stripped = stripPdfAccessibilityTags(rawInput, { keepOutline: true });
  const predicted = inferFn(stripped);
  const metrics = evaluateA11y(gtTagged, predicted);
  return {
    id,
    file,
    pages: pdfPageCountFromIr(pdfIr),
    headingF1: nullableCategoryF1(gtTagged.headings.length, metrics.headingF1),
    listF1: nullableCategoryF1(gtTagged.listItems.length, metrics.listF1),
    tableF1: nullableCategoryF1(gtTagged.tables.length, metrics.tableF1),
    footnoteF1: nullableCategoryF1(gtTagged.footnotes.length, metrics.footnoteF1),
    bodyPreservation: metrics.bodyPreservation,
    readingOrderTau: metrics.readingOrderTau,
    artifactFalsePositiveRate: metrics.artifactFalsePositiveRate,
  };
}

export function aggregateTaggedPdfEval(
  docs: readonly TaggedPdfA11yEvalDoc[],
  structTreePresent: number,
  skippedUnusableTags: number,
): TaggedPdfA11yEvalSummary {
  const heading = docs.map((d) => d.headingF1).filter((v): v is number => v !== null);
  const list = docs.map((d) => d.listF1).filter((v): v is number => v !== null);
  const table = docs.map((d) => d.tableF1).filter((v): v is number => v !== null);
  const footnote = docs.map((d) => d.footnoteF1).filter((v): v is number => v !== null);
  return {
    structTreePresent,
    evaluated: docs.length,
    skippedUnusableTags,
    meanHeadingF1: meanOf(heading),
    meanListF1: meanOf(list),
    meanTableF1: meanOf(table),
    meanFootnoteF1: meanOf(footnote),
    meanBodyPreservation: meanOf(docs.map((d) => d.bodyPreservation)),
    docs,
  };
}

export function isSpanArtifact(
  span: PdfA11ySpanInput,
  structRoles: ReadonlyMap<number, string> | undefined,
): boolean {
  if (span.isArtifact === true) return true;
  if (span.markedTag === 'Artifact') return true;
  if (span.mcid !== undefined && structRoles?.get(span.mcid) === 'Artifact') return true;
  return false;
}

export function nonArtifactInputText(input: PdfA11yDocumentInput): { readonly text: string; readonly spanCount: number; readonly hasTextLayer: boolean } {
  let text = '';
  let spanCount = 0;
  for (const page of input.pages) {
    for (const span of page.spans) {
      spanCount += 1;
      if (isSpanArtifact(span, page.structRoles)) continue;
      const piece = normalizeA11yText(span.text);
      if (piece !== '') text += piece;
    }
  }
  return { text, spanCount, hasTextLayer: spanCount > 0 && text.length > 0 };
}

export function collectPredictedAccessibleText(pred: PdfA11yDocument): string {
  let out = '';
  for (const page of pred.pages) {
    for (const block of page.blocks) {
      if (block.kind === 'figure') {
        if (block.caption !== undefined) out += normalizeA11yText(block.caption);
        out += normalizeA11yText(block.alt);
        continue;
      }
      if (block.kind === 'list') {
        for (const item of block.items) out += normalizeA11yText(item.text);
        continue;
      }
      if (block.kind === 'table') {
        for (const row of block.rows) for (const cell of row.cells) out += normalizeA11yText(cell.text);
        continue;
      }
      if (block.kind === 'formula') {
        out += normalizeA11yText(block.ariaLabel);
        continue;
      }
      if (block.kind === 'code-block' || block.kind === 'footnote' || block.kind === 'paragraph' || block.kind === 'heading') {
        out += normalizeA11yText(block.text);
      }
    }
    for (const note of page.footnotes) out += normalizeA11yText(note.text);
    for (const fig of page.figures) {
      out += normalizeA11yText(fig.alt);
      if (fig.caption !== undefined) out += normalizeA11yText(fig.caption);
    }
    for (const w of page.widgets) {
      out += normalizeA11yText(w.label);
      if (w.groupLabel !== undefined) out += normalizeA11yText(w.groupLabel);
    }
  }
  return out;
}

/** Multiset character recall of input non-artifact text against inferred accessible text. */
export function nonArtifactRetentionRatio(inputText: string, predictedText: string): number {
  if (inputText.length === 0) return 1;
  const counts = new Map<string, number>();
  for (const ch of predictedText) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let matched = 0;
  for (const ch of inputText) {
    const left = counts.get(ch) ?? 0;
    if (left > 0) {
      matched += 1;
      counts.set(ch, left - 1);
    }
  }
  return matched / inputText.length;
}

export function puaCleanInText(text: string): boolean {
  return !PUA_AND_REPLACEMENT_RE.test(text);
}

export function bytesContainStructTreeRoot(bytes: Uint8Array): boolean {
  const hay = new TextDecoder('latin1').decode(bytes);
  return hay.includes('/StructTreeRoot');
}

export function aggregateRealPdfDocs(docs: readonly RealPdfA11yDoc[]): RealPdfA11ySummary {
  const parsedOk = docs.filter((d) => d.parsedOk).length;
  const inferredOk = docs.filter((d) => d.inferredOk).length;
  const withTextLayer = docs.filter((d) => d.hasTextLayer).length;
  const originallyTagged = docs.filter((d) => d.originallyTagged).length;
  const retentions = docs.filter((d) => d.hasTextLayer).map((d) => d.nonArtifactRetention);
  const totals = {
    pages: docs.reduce((s, d) => s + d.pages, 0),
    headings: docs.reduce((s, d) => s + d.headingsInferred, 0),
    tables: docs.reduce((s, d) => s + d.tablesInferred, 0),
    lists: docs.reduce((s, d) => s + d.listsInferred, 0),
    footnotes: docs.reduce((s, d) => s + d.footnotesInferred, 0),
    codeBlocks: docs.reduce((s, d) => s + d.codeBlocksInferred, 0),
    figures: docs.reduce((s, d) => s + d.figuresInferred, 0),
    formLabels: docs.reduce((s, d) => s + d.formLabelsInferred, 0),
    multiColumnPages: docs.reduce((s, d) => s + d.multiColumnPages, 0),
    artifactsFiltered: docs.reduce((s, d) => s + d.artifactsFiltered, 0),
  };
  return {
    totalPdfs: docs.length,
    parsedOk,
    inferredOk,
    withTextLayer,
    originallyTagged,
    originallyUntagged: Math.max(0, parsedOk - originallyTagged),
    puaCleanCount: docs.filter((d) => d.inferredOk && d.puaClean).length,
    meanTextRetention: meanOf(retentions),
    totals,
    docs,
  };
}

function sofficeVersionString(): string | null {
  const result = spawnSync('soffice', ['--version'], { encoding: 'utf8', timeout: 60000 });
  if (result.error !== undefined || result.status !== 0) return null;
  return (result.stdout ?? '').trim().replace(/\s+/g, ' ') || 'soffice-unknown';
}

function convertToPdf(bytes: Uint8Array, ext: string, version: string): string {
  const key = visualPdfCacheKey(bytes, version);
  const visualPdf = join(visualCacheDir, `${key}.pdf`);
  if (existsSync(visualPdf)) return visualPdf;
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
    copyFileSync(produced, visualPdf);
    return visualPdf;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function pdfPageCountFromIr(pdfIr: PdfDocumentIR): number {
  return pdfIr.pages.length;
}

function pdfPageCountFromFile(pdfPath: string): number | null {
  try {
    const out = execFileSync('pdfinfo', [pdfPath], { encoding: 'utf8', timeout: 30000 });
    const m = out.match(/^Pages:\s+(\d+)/m);
    return m ? Number.parseInt(m[1]!, 10) : null;
  } catch {
    return null;
  }
}

export function shouldSkipHugePdf(pdfPath: string, pdfIr?: PdfDocumentIR): boolean {
  try {
    const size = statSync(pdfPath).size;
    if (size > MAX_PDF_BYTES) return true;
  } catch {
    return true;
  }
  const pages = pdfIr !== undefined ? pdfPageCountFromIr(pdfIr) : pdfPageCountFromFile(pdfPath);
  return pages !== null && pages > MAX_PDF_PAGES;
}

function resolveCoreSourcePath(label: string): string {
  const direct = join(testDocsDir, label);
  if (existsSync(direct)) return direct;
  const academic = join(academicDir, label);
  if (existsSync(academic)) return academic;
  return direct;
}

export function collectRoundTripCandidates(): RoundTripCandidate[] {
  const out: RoundTripCandidate[] = [];
  for (const label of PDF_A11Y_DOCUMENTS) {
    const format = label.endsWith('.odt') ? 'odt' : 'docx';
    const sourcePath = resolveCoreSourcePath(label);
    out.push({
      id: label.replace(/\.(docx|odt)$/i, ''),
      file: label,
      title: label,
      format,
      sourcePath,
    });
  }
  for (const { entry, localPath } of listCachedExternalEntries()) {
    if (entry.format !== 'docx' && entry.format !== 'odt') continue;
    out.push({
      id: entry.id,
      file: entry.fileName,
      title: entry.title,
      format: entry.format,
      sourcePath: localPath,
    });
  }
  return out;
}

function emptyInferSummary(): PdfA11yDocument['summary'] {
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

export function measureRealPdf(
  id: string,
  file: string,
  pdfBytes: Uint8Array,
  inferFn: PdfA11yInferFn,
): RealPdfA11yDoc {
  const originallyTaggedRaw = bytesContainStructTreeRoot(pdfBytes);
  try {
    const pdfIr = parseDocument(pdfBytes);
    if (pdfIr.kind !== 'pdf') {
      return {
        id,
        file,
        parsedOk: false,
        inferredOk: false,
        pages: 0,
        originallyTagged: originallyTaggedRaw,
        totalInputSpans: 0,
        hasTextLayer: false,
        nonArtifactRetention: 1,
        puaClean: true,
        ...summaryCounts(emptyInferSummary()),
        parseError: `expected pdf IR, got ${pdfIr.kind}`,
      };
    }
    const originallyTagged = originallyTaggedRaw || pdfIr.tagged === true;
    const rawInput = convertOdvPdfToA11yInput(pdfIr);
    const { text: inputText, spanCount, hasTextLayer } = nonArtifactInputText(rawInput);
    const pages = pdfPageCountFromIr(pdfIr);
    try {
      const stripped = stripPdfAccessibilityTags(rawInput, { keepOutline: true });
      const predicted = inferFn(stripped) ?? { pages: [], summary: emptyInferSummary() };
      const predictedText = collectPredictedAccessibleText(predicted);
      const retention = nonArtifactRetentionRatio(inputText, predictedText);
      return {
        id,
        file,
        parsedOk: true,
        inferredOk: true,
        pages,
        originallyTagged,
        totalInputSpans: spanCount,
        hasTextLayer,
        nonArtifactRetention: retention,
        puaClean: puaCleanInText(predictedText),
        ...summaryCounts(predicted.summary),
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        id,
        file,
        parsedOk: true,
        inferredOk: false,
        pages,
        originallyTagged,
        totalInputSpans: spanCount,
        hasTextLayer,
        nonArtifactRetention: hasTextLayer ? 0 : 1,
        puaClean: true,
        ...summaryCounts(emptyInferSummary()),
        inferError: reason,
      };
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      id,
      file,
      parsedOk: false,
      inferredOk: false,
      pages: 0,
      originallyTagged: originallyTaggedRaw,
      totalInputSpans: 0,
      hasTextLayer: false,
      nonArtifactRetention: 1,
      puaClean: true,
      ...summaryCounts(emptyInferSummary()),
      parseError: reason,
    };
  }
}

function summaryCounts(summary: PdfA11yDocument['summary']): Pick<
  RealPdfA11yDoc,
  | 'headingsInferred'
  | 'tablesInferred'
  | 'listsInferred'
  | 'footnotesInferred'
  | 'codeBlocksInferred'
  | 'figuresInferred'
  | 'formLabelsInferred'
  | 'multiColumnPages'
  | 'artifactsFiltered'
> {
  return {
    headingsInferred: summary.headingsInferred,
    tablesInferred: summary.tablesInferred,
    listsInferred: summary.listsInferred,
    footnotesInferred: summary.footnotesInferred,
    codeBlocksInferred: summary.codeBlocksInferred,
    figuresInferred: summary.figuresInferred,
    formLabelsInferred: summary.formLabelsInferred,
    multiColumnPages: summary.multiColumnPages,
    artifactsFiltered: summary.artifactsFiltered,
  };
}

export function collectRealPdfPaths(): Array<{ readonly id: string; readonly file: string; readonly path: string }> {
  const byName = new Map<string, { id: string; file: string; path: string }>();
  const add = (id: string, file: string, path: string): void => {
    const key = basename(file).toLowerCase();
    if (!byName.has(key)) byName.set(key, { id, file: basename(file), path });
  };
  const externalPdfDir = join(EXTERNAL_CACHE_DIR, 'pdf');
  if (existsSync(externalPdfDir)) {
    for (const name of readdirSync(externalPdfDir).filter((n) => n.endsWith('.pdf'))) {
      const path = join(externalPdfDir, name);
      const id = name.replace(/\.pdf$/i, '');
      add(id, name, path);
    }
  }
  if (existsSync(testDocsDir)) {
    for (const name of readdirSync(testDocsDir).filter((n) => n.endsWith('.pdf'))) {
      add(`test-${name.replace(/\.pdf$/i, '')}`, name, join(testDocsDir, name));
    }
  }
  return [...byName.values()].sort((a, b) => a.file.localeCompare(b.file));
}

export interface RunExternalPdfA11yOptions {
  readonly inferFn: PdfA11yInferFn;
  readonly maxRoundTrip?: number;
  readonly allowConvert?: boolean;
  readonly soffice?: string | null;
  /** When true, score tagged real-world PDFs using author `/StructTreeRoot` tags as ground truth. */
  readonly taggedEval?: boolean;
}

export async function runExternalPdfA11y(
  options: RunExternalPdfA11yOptions,
): Promise<ExternalA11ySummaryReport> {
  const t0 = performance.now();
  const soffice = options.soffice ?? sofficeVersionString();
  const maxRoundTrip = options.maxRoundTrip ?? 120;
  const allowConvert = options.allowConvert === true;
  const inferFn = options.inferFn;

  const roundTripDocs: ExternalA11yRoundTripDoc[] = [];
  let skippedHuge = 0;
  let skippedNoCache = 0;
  let skippedOther = 0;

  const roundT0 = performance.now();
  for (const candidate of collectRoundTripCandidates()) {
    if (roundTripDocs.length >= maxRoundTrip) break;
    if (!existsSync(candidate.sourcePath)) {
      skippedOther += 1;
      continue;
    }
    const sourceBytes = new Uint8Array(readFileSync(candidate.sourcePath));
    const flowIr = parseDocument(sourceBytes);
    if (flowIr.kind !== 'flow') {
      skippedOther += 1;
      continue;
    }
    const gt = extractGroundTruth(flowIr);
    if (soffice === null && !allowConvert) {
      skippedNoCache += 1;
      continue;
    }
    let pdfPath = soffice !== null ? resolveCachedVisualPdfPath(sourceBytes, soffice) : null;
    if (pdfPath === null) {
      if (!allowConvert || soffice === null) {
        skippedNoCache += 1;
        continue;
      }
      try {
        const ext = candidate.format === 'odt' ? '.odt' : '.docx';
        pdfPath = convertToPdf(sourceBytes, ext, soffice);
      } catch {
        skippedOther += 1;
        continue;
      }
    }
    if (shouldSkipHugePdf(pdfPath)) {
      skippedHuge += 1;
      continue;
    }
    const pdfBytes = new Uint8Array(readFileSync(pdfPath));
    const pdfIr = parseDocument(pdfBytes);
    if (pdfIr.kind !== 'pdf') {
      skippedOther += 1;
      continue;
    }
    if (shouldSkipHugePdf(pdfPath, pdfIr)) {
      skippedHuge += 1;
      continue;
    }
    try {
      const stripped = stripPdfAccessibilityTags(convertOdvPdfToA11yInput(pdfIr));
      const tDoc = performance.now();
      const predicted = inferFn(stripped) ?? { pages: [], summary: emptyInferSummary() };
      const metrics = evaluateA11y(gt, predicted);
      roundTripDocs.push(
        metricsToRoundTripDoc(candidate, pdfPageCountFromIr(pdfIr), gt, metrics),
      );
      const dt = Math.round(performance.now() - tDoc);
      if (dt > 1500 || roundTripDocs.length % 15 === 0) {
        console.error(`[a11y] rt ${roundTripDocs.length}/${maxRoundTrip} ${candidate.file} (${pdfPageCountFromIr(pdfIr)}p, ${dt}ms)`);
      }
    } catch {
      skippedOther += 1;
    }
  }
  const roundTripMs = Math.round(performance.now() - roundT0);

  const realT0 = performance.now();
  const realPaths = collectRealPdfPaths();
  const realDocs: RealPdfA11yDoc[] = [];
  for (let i = 0; i < realPaths.length; i += 1) {
    const { id, file, path } = realPaths[i]!;
    const tDoc = performance.now();
    const bytes = new Uint8Array(readFileSync(path));
    if (bytes.byteLength > MAX_PDF_BYTES) {
      realDocs.push({
        id,
        file,
        parsedOk: false,
        inferredOk: false,
        pages: 0,
        originallyTagged: bytesContainStructTreeRoot(bytes),
        totalInputSpans: 0,
        hasTextLayer: false,
        nonArtifactRetention: 1,
        puaClean: true,
        ...summaryCounts(emptyInferSummary()),
        parseError: `skipped oversized PDF (${(bytes.byteLength / 1048576).toFixed(1)} MiB)`,
      });
      continue;
    }
    const row = measureRealPdf(id, file, bytes, inferFn);
    realDocs.push(row);
    const dt = Math.round(performance.now() - tDoc);
    if (dt > 1500 || (i + 1) % 20 === 0) {
      console.error(`[a11y] real ${i + 1}/${realPaths.length} ${file} (${row.pages}p, ${dt}ms)`);
    }
  }
  const realPdfMs = Math.round(performance.now() - realT0);

  let taggedPdfEval: TaggedPdfA11yEvalSummary | undefined;
  if (options.taggedEval === true) {
    const taggedT0 = performance.now();
    const taggedDocs: TaggedPdfA11yEvalDoc[] = [];
    let structTreePresent = 0;
    let skippedUnusableTags = 0;
    for (const { id, file, path } of collectRealPdfPaths()) {
      const bytes = new Uint8Array(readFileSync(path));
      if (bytes.byteLength > MAX_PDF_BYTES) continue;
      if (!bytesContainStructTreeRoot(bytes)) continue;
      structTreePresent += 1;
      const row = evaluateTaggedRealPdf(id, file, bytes, inferFn);
      if (row === null) {
        skippedUnusableTags += 1;
        continue;
      }
      taggedDocs.push(row);
    }
    taggedPdfEval = aggregateTaggedPdfEval(taggedDocs, structTreePresent, skippedUnusableTags);
    console.error(
      `[a11y] tagged eval: ${taggedDocs.length}/${structTreePresent} usable (${Math.round(performance.now() - taggedT0)} ms)`,
    );
  }

  const totalMs = Math.round(performance.now() - t0);

  return {
    generatedAt: new Date().toISOString(),
    timingMs: { roundTrip: roundTripMs, realPdf: realPdfMs, total: totalMs },
    roundTrip: {
      docs: roundTripDocs,
      aggregate: aggregateRoundTripDocs(roundTripDocs, {
        huge: skippedHuge,
        noCache: skippedNoCache,
        other: skippedOther,
      }),
    },
    realPdfCorpus: aggregateRealPdfDocs(realDocs),
    ...(taggedPdfEval !== undefined ? { taggedPdfEval } : {}),
  };
}

export function formatExternalA11yReport(report: ExternalA11ySummaryReport): string {
  const rt = report.roundTrip.aggregate;
  const real = report.realPdfCorpus;
  const lines: string[] = [];
  lines.push('=== External PDF accessibility harness (Wave 32A) ===');
  lines.push(
    `Round-trip untagged PDFs: ${rt.measured} measured (${report.timingMs.roundTrip} ms); skipped huge=${rt.skippedHuge}, no cache=${rt.skippedNoCache}, other=${rt.skippedOther}`,
  );
  lines.push(
    `  Body preservation mean/median: ${fmt(rt.meanBodyPreservation)} / ${fmt(rt.medianBodyPreservation)}`,
  );
  lines.push(`  Artifact FPR max/p95: ${fmt(rt.maxArtifactFpr)} / ${fmt(rt.p95ArtifactFpr)}`);
  lines.push(`  PUA-clean figures: ${rt.puaCleanCount}/${rt.measured}`);
  lines.push(`  Reading order τ mean/median: ${fmt(rt.meanReadingOrderTau)} / ${fmt(rt.medianReadingOrderTau)}`);
  lines.push(
    `  Heading/List/Table/Footnote F1 means: ${fmt(rt.meanHeadingF1)} / ${fmt(rt.meanListF1)} / ${fmt(rt.meanTableF1)} / ${fmt(rt.meanFootnoteF1)}`,
  );
  if (report.taggedPdfEval !== undefined) {
    const te = report.taggedPdfEval;
    lines.push('');
    lines.push(
      `Tagged-PDF eval (author tags as GT, strip → infer): ${te.evaluated}/${te.structTreePresent} usable; skipped weak tags=${te.skippedUnusableTags}`,
    );
    lines.push(
      `  Means: R_body=${fmt(te.meanBodyPreservation)} Headings=${fmt(te.meanHeadingF1)} Lists=${fmt(te.meanListF1)} Tables=${fmt(te.meanTableF1)} Footnotes=${fmt(te.meanFootnoteF1)}`,
    );
  }
  if (rt.weakest.length > 0) {
    lines.push('  Weakest round-trip docs:');
    for (const w of rt.weakest) {
      lines.push(`    - ${w.file} (composite=${fmt(w.compositeScore)}, R_body=${fmt(w.bodyPreservation)})`);
    }
  }
  lines.push('');
  lines.push(
    `Real-world PDFs: ${real.totalPdfs} total (${report.timingMs.realPdf} ms); parse ok=${real.parsedOk}, infer ok=${real.inferredOk} (zero-crash infer rate ${fmt(real.inferredOk / Math.max(1, real.parsedOk))})`,
  );
  lines.push(`  Tagged vs untagged: ${real.originallyTagged} / ${real.originallyUntagged}`);
  lines.push(`  With text layer: ${real.withTextLayer}; mean text retention: ${fmt(real.meanTextRetention)}`);
  lines.push(`  PUA-clean: ${real.puaCleanCount}/${real.totalPdfs}`);
  const dirty = real.docs.filter((d) => !d.puaClean);
  if (dirty.length > 0) {
    lines.push(`  PUA-dirty PDFs: ${dirty.map((d) => d.file).join(', ')}`);
  }
  lines.push(
    `  Recovered structure totals: headings=${real.totals.headings}, tables=${real.totals.tables}, lists=${real.totals.lists}, footnotes=${real.totals.footnotes}, code=${real.totals.codeBlocks}, figures=${real.totals.figures}, form labels=${real.totals.formLabels}, multi-column pages=${real.totals.multiColumnPages}, artifacts filtered=${real.totals.artifactsFiltered}`,
  );
  lines.push(`Total wall time: ${report.timingMs.total} ms`);
  return lines.join('\n');
}

function fmt(n: number | null | undefined, digits = 3): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a';
  return n.toFixed(digits);
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      'max-roundtrip': { type: 'string' },
      convert: { type: 'boolean', default: false },
      'tagged-eval': { type: 'boolean', default: false },
      out: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const outPath = values.out ?? defaultOut;
  const maxRoundTrip = values['max-roundtrip'] !== undefined ? Number.parseInt(values['max-roundtrip'], 10) : 250;
  let inferFn: PdfA11yInferFn;
  try {
    inferFn = await loadInferFn();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(reason);
    return 1;
  }
  const report = await runExternalPdfA11y({
    inferFn,
    maxRoundTrip: Number.isFinite(maxRoundTrip) ? maxRoundTrip : 250,
    allowConvert: values.convert === true,
    taggedEval: values['tagged-eval'] === true,
  });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  console.log(formatExternalA11yReport(report));
  console.log(`Wrote ${outPath}`);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('runExternalPdfA11y.ts')) {
  void main().then((code) => process.exit(code));
}