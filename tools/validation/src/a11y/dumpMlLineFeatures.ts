#!/usr/bin/env bun
/**
 * Emit JSONL line-role training rows for the closed-loop PDF a11y corpus.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseDocument } from '@office-document-viewer/core';

import {
  buildTextKeyPageCounts,
  computeLineFeatures,
  staticLineFeatureNames,
} from '../../../../packages/pdf-a11y/src/model/lineFeatures.js';
import { LINE_ROLE_LABELS, type LineRoleLabel } from '../../../../packages/pdf-a11y/src/model/lineRoleLabels.js';
import { analyzeDocumentLineRoles } from '../../../../packages/pdf-a11y/src/model/lineRoleInference.js';

import { extractGroundTruth } from './extractGroundTruth.js';
import { labelLineFromGroundTruth } from './matchLineGroundTruth.js';
import { convertOdvPdfToA11yInput, PDF_A11Y_DOCUMENTS, resolveSourcePath } from './runPdfA11yBench.js';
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

export interface DumpOptions {
  readonly labels?: readonly string[];
  readonly outPath?: string;
}

export interface DumpResult {
  readonly jsonlPath: string;
  readonly schemaPath: string;
  readonly rows: number;
  readonly labelCounts: Record<MlSplit, Record<LineRoleLabel, number>>;
  readonly errors: readonly string[];
}

export async function dumpMlLineFeatures(
  convertToPdf: (bytes: Uint8Array, ext: string) => string,
  options: DumpOptions = {},
): Promise<DumpResult> {
  const labels = options.labels ?? PDF_A11Y_DOCUMENTS;
  const outPath = options.outPath ?? DEFAULT_ML_FEATURES_PATH;
  mkdirSync(dirname(outPath), { recursive: true });
  setDocSplitCorpus(labels.map((l) => l.replace(/\.(docx|odt)$/i, '')));

  const rows: MlLineRow[] = [];
  const errors: string[] = [];
  const emptyCounts = (): Record<LineRoleLabel, number> =>
    Object.fromEntries(LINE_ROLE_LABELS.map((l) => [l, 0])) as Record<LineRoleLabel, number>;
  const labelCounts: Record<MlSplit, Record<LineRoleLabel, number>> = {
    train: emptyCounts(),
    val: emptyCounts(),
    test: emptyCounts(),
  };

  for (const label of labels) {
    const filePath = resolveSourcePath(label);
    if (!existsSync(filePath)) {
      errors.push(`missing ${label}`);
      continue;
    }
    const bytes = new Uint8Array(readFileSync(filePath));
    const flow = parseDocument(bytes);
    if (flow.kind !== 'flow') {
      errors.push(`${label}: expected flow`);
      continue;
    }
    const gt = extractGroundTruth(flow);
    const ext = label.slice(label.lastIndexOf('.')).toLowerCase();
    let pdfPath: string;
    try {
      pdfPath = convertToPdf(bytes, ext);
    } catch (e) {
      errors.push(`${label}: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    const pdfIr = parseDocument(new Uint8Array(readFileSync(pdfPath)));
    if (pdfIr.kind !== 'pdf') {
      errors.push(`${label}: not pdf`);
      continue;
    }
    const input = stripPdfAccessibilityTags(convertOdvPdfToA11yInput(pdfIr));
    const analysis = analyzeDocumentLineRoles(input);
    const textKeyCounts = buildTextKeyPageCounts(analysis);
    const docId = label.replace(/\.(docx|odt)$/i, '');
    const split = docSplit(docId);

    for (let p = 0; p < analysis.pageLines.length; p++) {
      const lines = analysis.pageLines[p] ?? [];
      const pageNumber = input.pages[p]?.pageNumber ?? p + 1;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        const role = analysis.rolesByPage[p]?.[i] ?? { label: 'body' as const, confidence: 0.5 };
        const labelGt = labelLineFromGroundTruth(line.text, gt);
        const features = computeLineFeatures({
          analysis,
          pageIndex: p,
          lineIndex: i,
          role,
          textKeyCounts,
        });
        const text = line.text.length > 80 ? line.text.slice(0, 80) : line.text;
        rows.push({
          doc: docId,
          split,
          page: pageNumber,
          line: i,
          text,
          label: labelGt,
          heuristic: role.label,
          features,
        });
        labelCounts[split][labelGt] += 1;
      }
    }
  }

  const jsonl = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '');
  writeFileSync(outPath, jsonl, 'utf8');
  const schemaPath = `${outPath}.schema.json`;
  writeFileSync(
    schemaPath,
    `${JSON.stringify(
      {
        featureNames: staticLineFeatureNames(),
        labels: LINE_ROLE_LABELS,
        labelCounts,
        rows: rows.length,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  return { jsonlPath: resolve(outPath), schemaPath: resolve(schemaPath), rows: rows.length, labelCounts, errors };
}