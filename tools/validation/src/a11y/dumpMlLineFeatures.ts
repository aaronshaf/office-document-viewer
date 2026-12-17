#!/usr/bin/env bun
/**
 * Emit JSONL line-role training rows for the closed-loop PDF a11y corpus.
 */
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseDocument, type PdfDocumentIR } from '@office-document-viewer/core';
import type { PdfA11yDocument } from '../../../../packages/pdf-a11y/src/types.js';

import { lineBBox } from '../../../../packages/pdf-a11y/src/layout.js';
import {
  buildTextKeyPageCounts,
  computeLineFeatures,
  staticLineFeatureNames,
} from '../../../../packages/pdf-a11y/src/model/lineFeatures.js';
import { LINE_ROLE_LABELS, type LineRoleLabel } from '../../../../packages/pdf-a11y/src/model/lineRoleLabels.js';
import { analyzeDocumentLineRoles } from '../../../../packages/pdf-a11y/src/model/lineRoleInference.js';

import { extractGroundTruth, type A11yGroundTruth } from './extractGroundTruth.js';
import { headingF1 } from './metrics.js';
import { DocLineLabeler, compactText, type LineMatchReason } from './matchLineGroundTruth.js';
import {
  a11yGroundTruthFromExternalJson,
  createExternalLineLabeler,
  loadExternalGtJson,
} from './externalGtCorpus.js';
import { convertOdvPdfToA11yInput, PDF_A11Y_DOCUMENTS, resolveSourcePath, type PdfA11yInferFn } from './runPdfA11yBench.js';
import { stripPdfAccessibilityTags } from './stripPdfTags.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '../..');
export const DEFAULT_ML_FEATURES_PATH = join(packageRoot, '.cache/ml/line-features.jsonl');

export type MlSplit = 'train' | 'val' | 'test';

export interface MlLineRow {
  readonly doc: string;
  readonly split: MlSplit;
  readonly page: number;
  readonly line: number;
  readonly text: string;
  readonly label: LineRoleLabel;
  readonly heuristic: LineRoleLabel;
  /** 1 when a ground-truth block (or artifact rule) was associated with this line; 0 → `label` is the `other` fallback. */
  readonly matched: 0 | 1;
  readonly features: Record<string, number | null>;
}

let corpusDocIdsForSplit: readonly string[] | undefined;

/** Register document ids so splits honor 70/15/15 with non-empty val/test when n ≥ 3. */
export function setDocSplitCorpus(docIds: readonly string[]): void {
  const unique = [...new Set(docIds)];
  unique.sort((a, b) => {
    const ha = createHash('sha256').update(a).digest('hex');
    const hb = createHash('sha256').update(b).digest('hex');
    return ha.localeCompare(hb) || a.localeCompare(b);
  });
  corpusDocIdsForSplit = unique;
}

/** Deterministic 70 / 15 / 15 per document id (hash-ordered corpus when registered). */
export function docSplit(docId: string): MlSplit {
  const corpus = corpusDocIdsForSplit;
  if (corpus !== undefined && corpus.length > 0) {
    const idx = corpus.indexOf(docId);
    if (idx >= 0) {
      const n = corpus.length;
      const trainEnd = Math.max(1, Math.floor(n * 0.7));
      const valEnd = Math.max(trainEnd + 1, Math.floor(n * 0.85));
      if (n < 3) return idx === 0 ? 'train' : idx === 1 ? 'val' : 'test';
      if (idx < trainEnd) return 'train';
      if (idx < valEnd) return 'val';
      return 'test';
    }
  }
  const slot = createHash('sha256').update(docId).digest()[0]! % 20;
  if (slot < 14) return 'train';
  if (slot < 17) return 'val';
  return 'test';
}


/** A source document to dump: id is the training-set document id. */
export interface DumpCandidate {
  readonly id: string;
  readonly file: string;
  readonly sourcePath: string;
  /** When set, `sourcePath` is already a PDF and GT is loaded from this JSON (synthetic / arXiv). */
  readonly gtPath?: string;
}

export interface DumpOptions {
  /** Explicit candidates (round-trip corpus). Defaults to the core fixture list. */
  readonly candidates?: readonly DumpCandidate[];
  /** Legacy: core labels resolved via {@link resolveSourcePath}. */
  readonly labels?: readonly string[];
  readonly outPath?: string;
  /** Real inference function; enables heuristic-vs-pipeline verification. */
  readonly inferFn?: PdfA11yInferFn;
  /** Return true to skip a (cached) PDF, e.g. the benchmark's huge-PDF filter. */
  readonly skipPdf?: (pdfPath: string, pdfIr?: PdfDocumentIR) => boolean;
  readonly log?: (msg: string) => void;
}

export interface DocDumpStats {
  readonly doc: string;
  readonly file: string;
  readonly split: MlSplit;
  readonly pages: number;
  readonly lines: number;
  readonly unmatched: number;
  readonly unmatchedRate: number;
  readonly reasons: Partial<Record<LineMatchReason, number>>;
  readonly gtHeadings: number;
  /** Benchmark `headingF1` of the real `inferPdfAccessibility` output (null when GT has no headings). */
  readonly headingF1Infer: number | null;
  /** Benchmark `headingF1` of heading blocks rebuilt from the dumped `heuristic` column. */
  readonly headingF1Heuristic: number | null;
  /** Lines the real pipeline put in a heading block, and how many of those carry the same `hN` in the heuristic column. */
  readonly realHeadingLines: number;
  readonly realHeadingLinesAgree: number;
}

export interface DumpResult {
  readonly jsonlPath: string;
  readonly schemaPath: string;
  readonly reportPath: string;
  readonly rows: number;
  readonly docs: readonly DocDumpStats[];
  readonly labelCounts: Record<MlSplit, Record<LineRoleLabel, number>>;
  readonly errors: readonly string[];
}

interface HeadingGroupLine {
  readonly text: string;
  readonly role: LineRoleLabel;
  /** Real pipeline heading block this line belongs to (by span overlap), if any. */
  readonly blockKey: string | undefined;
}

/**
 * Rebuilds heading blocks from the dumped `heuristic` column. Which lines are headings and at what level comes
 * only from the column; the real pipeline output is used solely to decide which consecutive heading lines are
 * ONE block (a multi-line heading), so the result is scored by the benchmark's own `headingF1`.
 */
function headingBlocksFromHeuristic(pages: readonly (readonly HeadingGroupLine[])[]): PdfA11yDocument {
  const outPages = pages.map((lines, p) => {
    const blocks: { kind: 'heading'; text: string; level: number }[] = [];
    let cur: { kind: 'heading'; text: string; level: number } | undefined;
    let curKey: string | undefined;
    lines.forEach((l, i) => {
      const m = /^h([1-6])$/.exec(l.role);
      if (m === null) {
        cur = undefined;
        curKey = undefined;
        return;
      }
      const key = l.blockKey ?? `solo:${p}:${i}`;
      if (cur !== undefined && curKey === key) cur.text = `${cur.text} ${l.text}`;
      else {
        cur = { kind: 'heading', text: l.text, level: Number(m[1]) };
        curKey = key;
        blocks.push(cur);
      }
    });
    return { blocks, artifacts: [], footnotes: [], figures: [], widgets: [] };
  });
  return { pages: outPages } as unknown as PdfA11yDocument;
}

/** Map each visual line to the real pipeline heading block (span overlap) and level, if any. */
function realHeadingByLine(
  predicted: PdfA11yDocument,
  pageLines: readonly (readonly { readonly spans: readonly { readonly id: string }[] }[])[],
): { key: string; level: number }[][] {
  const spanToBlock = new Map<string, { key: string; level: number }>();
  predicted.pages.forEach((pg, pi) => {
    pg.blocks.forEach((b, bi) => {
      if (b.kind !== 'heading') return;
      for (const sid of b.provenance.spanIds) spanToBlock.set(sid, { key: `${pi}:${bi}`, level: b.level });
    });
  });
  return pageLines.map((lines) =>
    lines.map((l) => {
      const votes = new Map<string, { key: string; level: number; n: number }>();
      for (const sp of l.spans) {
        const hit = spanToBlock.get(sp.id);
        if (hit === undefined) continue;
        const v = votes.get(hit.key) ?? { ...hit, n: 0 };
        v.n += 1;
        votes.set(hit.key, v);
      }
      let best: { key: string; level: number; n: number } | undefined;
      for (const v of votes.values()) if (best === undefined || v.n > best.n) best = v;
      return best === undefined ? { key: '', level: 0 } : { key: best.key, level: best.level };
    }),
  );
}

function coreCandidates(labels: readonly string[]): DumpCandidate[] {
  return labels.map((l) => ({ id: l.replace(/\.(docx|odt)$/i, ''), file: l, sourcePath: resolveSourcePath(l) }));
}

export async function dumpMlLineFeatures(
  convertToPdf: (bytes: Uint8Array, ext: string) => string,
  options: DumpOptions = {},
): Promise<DumpResult> {
  const outPath = options.outPath ?? DEFAULT_ML_FEATURES_PATH;
  const log = options.log ?? ((m: string) => console.error(m));
  const candidates = options.candidates ?? coreCandidates(options.labels ?? PDF_A11Y_DOCUMENTS);
  mkdirSync(dirname(outPath), { recursive: true });

  // Unique, stable doc ids (the core list holds both hart-natural-law-thesis.docx and .odt).
  const seen = new Map<string, number>();
  const idOf = (c: DumpCandidate): string => {
    const n = (seen.get(c.id) ?? 0) + 1;
    seen.set(c.id, n);
    if (n === 1) return c.id;
    const ext = /\.(docx|odt)$/i.exec(c.file)?.[1]?.toLowerCase();
    return `${c.id}-${ext ?? n}`;
  };
  const docIds = candidates.map(idOf);
  setDocSplitCorpus(docIds);

  const errors: string[] = [];
  const emptyCounts = (): Record<LineRoleLabel, number> =>
    Object.fromEntries(LINE_ROLE_LABELS.map((l) => [l, 0])) as Record<LineRoleLabel, number>;
  const labelCounts: Record<MlSplit, Record<LineRoleLabel, number>> = {
    train: emptyCounts(),
    val: emptyCounts(),
    test: emptyCounts(),
  };
  const docStats: DocDumpStats[] = [];
  const out = createWriteStream(outPath, { encoding: 'utf8' });
  let rowCount = 0;
  const write = (row: MlLineRow): void => {
    out.write(`${JSON.stringify(row)}\n`);
    rowCount += 1;
  };

  for (let ci = 0; ci < candidates.length; ci++) {
    const cand = candidates[ci]!;
    const docId = docIds[ci]!;
    const label = cand.file;
    if (!existsSync(cand.sourcePath)) {
      errors.push(`missing ${label}`);
      continue;
    }
    try {
      const bytes = new Uint8Array(readFileSync(cand.sourcePath));
      let gt: A11yGroundTruth;
      let pdfPath: string;
      let pdfIr: PdfDocumentIR;
      const gtPath = cand.gtPath;
      const externalRaw = gtPath !== undefined ? loadExternalGtJson(gtPath) : undefined;
      if (externalRaw !== undefined) {
        gt = a11yGroundTruthFromExternalJson(externalRaw);
        pdfPath = cand.sourcePath;
        const parsed = parseDocument(bytes);
        if (parsed.kind !== 'pdf') {
          errors.push(`${label}: not pdf`);
          continue;
        }
        pdfIr = parsed;
      } else {
        const flow = parseDocument(bytes);
        if (flow.kind !== 'flow') {
          errors.push(`${label}: expected flow`);
          continue;
        }
        gt = extractGroundTruth(flow);
        const ext = label.slice(label.lastIndexOf('.')).toLowerCase();
        pdfPath = convertToPdf(bytes, ext);
        if (options.skipPdf?.(pdfPath) === true) {
          errors.push(`${label}: skipped (huge pdf)`);
          continue;
        }
        const parsedPdf = parseDocument(new Uint8Array(readFileSync(pdfPath)));
        if (parsedPdf.kind !== 'pdf') {
          errors.push(`${label}: not pdf`);
          continue;
        }
        pdfIr = parsedPdf;
      }
      if (options.skipPdf?.(pdfPath, pdfIr) === true) {
        errors.push(`${label}: skipped (huge pdf)`);
        continue;
      }
      const input = stripPdfAccessibilityTags(convertOdvPdfToA11yInput(pdfIr));
      const analysis = analyzeDocumentLineRoles(input);
      const textKeyCounts = buildTextKeyPageCounts(analysis);
      const split = docSplit(docId);
      const labeler =
        externalRaw !== undefined ? createExternalLineLabeler(externalRaw, gt) : new DocLineLabeler(gt);

      // Digit-stripped text → pages it occurs on (running headers/footers repeat with a changing page number).
      const repeatKey = (t: string): string => compactText(t).replace(/\d+/g, '');
      const pagesByKey = new Map<string, Set<number>>();
      analysis.pageLines.forEach((lines, p) => {
        for (const l of lines) {
          const k = repeatKey(l.text);
          if (k === '') continue;
          const set = pagesByKey.get(k) ?? new Set<number>();
          set.add(p);
          pagesByKey.set(k, set);
        }
      });

      let lineCount = 0;
      let unmatched = 0;
      const reasons: Partial<Record<LineMatchReason, number>> = {};
      
      for (let p = 0; p < analysis.pageLines.length; p++) {
        const lines = analysis.pageLines[p] ?? [];
        const page = input.pages[p];
        const pageNumber = page?.pageNumber ?? p + 1;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          const role = analysis.rolesByPage[p]?.[i] ?? { label: 'body' as const, confidence: 0.5 };
          const bb = lineBBox(line);
          const res = labeler.label(line.text, {
            pageIndex: p,
            y0: bb.y0,
            y1: bb.y1,
            ...(page !== undefined ? { pageHeightPt: page.heightPt } : {}),
            repeatedOnPages: pagesByKey.get(repeatKey(line.text))?.size ?? 0,
          });
          const features = computeLineFeatures({ analysis, pageIndex: p, lineIndex: i, role, textKeyCounts });
          write({
            doc: docId,
            split,
            page: pageNumber,
            line: i,
            text: line.text.length > 80 ? line.text.slice(0, 80) : line.text,
            label: res.label,
            heuristic: role.label,
            matched: res.matched ? 1 : 0,
            features,
          });
          labelCounts[split][res.label] += 1;
          lineCount += 1;
          if (!res.matched) unmatched += 1;
          reasons[res.reason] = (reasons[res.reason] ?? 0) + 1;
        }
      }

      const predicted = options.inferFn?.(input);
      const real = predicted !== undefined ? realHeadingByLine(predicted, analysis.pageLines) : undefined;
      let realHeadingLines = 0;
      let realHeadingLinesAgree = 0;
      const groupPages: HeadingGroupLine[][] = analysis.pageLines.map((lines, p) =>
        lines.map((l, i) => {
          const role = analysis.rolesByPage[p]?.[i]?.label ?? 'body';
          const r = real?.[p]?.[i];
          if (r !== undefined && r.key !== '') {
            realHeadingLines += 1;
            if (role === `h${r.level}`) realHeadingLinesAgree += 1;
          }
          return { text: l.text, role, blockKey: r !== undefined && r.key !== '' ? r.key : undefined };
        }),
      );
      const headingF1Infer =
        predicted !== undefined && gt.headings.length > 0 ? headingF1(gt, predicted) : null;
      const headingF1Heuristic =
        predicted !== undefined && gt.headings.length > 0 ? headingF1(gt, headingBlocksFromHeuristic(groupPages)) : null;
      docStats.push({
        doc: docId,
        file: label,
        split,
        pages: analysis.pageLines.length,
        lines: lineCount,
        unmatched,
        unmatchedRate: lineCount === 0 ? 0 : unmatched / lineCount,
        reasons,
        gtHeadings: gt.headings.length,
        headingF1Infer,
        headingF1Heuristic,
        realHeadingLines,
        realHeadingLinesAgree,
      });
      if ((ci + 1) % 20 === 0) log(`[ml-dump] ${ci + 1}/${candidates.length} ${docId} (${rowCount} rows)`);
    } catch (e) {
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  await new Promise<void>((res, rej) => {
    out.end(() => res());
    out.on('error', rej);
  });
  const schemaPath = `${outPath}.schema.json`;
  const reportPath = `${outPath}.report.json`;
  writeFileSync(
    schemaPath,
    `${JSON.stringify(
      { featureNames: staticLineFeatureNames(), labels: LINE_ROLE_LABELS, labelCounts, rows: rowCount, docs: docStats.length },
      null,
      2,
    )}\n`,
    'utf8',
  );
  writeFileSync(reportPath, `${JSON.stringify({ docs: docStats, errors }, null, 2)}\n`, 'utf8');
  return {
    jsonlPath: resolve(outPath),
    schemaPath: resolve(schemaPath),
    reportPath: resolve(reportPath),
    rows: rowCount,
    docs: docStats,
    labelCounts,
    errors,
  };
}
