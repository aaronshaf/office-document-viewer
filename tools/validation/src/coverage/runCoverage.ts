#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  collectIRViolations,
  computeDocumentIntegrity,
  parseDocument,
  validateDocumentIR,
  type Diagnostic,
  type DocumentIntegrityReport,
} from '@office-document-viewer/core';

import { collectCorpusFiles } from '../corpus/collectCorpusFiles.js';
import { buildSyntheticMatrix } from '../synthetic/docxBuilder.js';
import { buildTortureSuite } from '../synthetic/tortureSuite.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '../..');
const corpusDir = join(packageRoot, 'corpus');
const baselinePath = join(packageRoot, 'coverage/baseline.json');

/** Label prefix of the real-world academic documents (see `corpus/academic/SOURCES.md`). */
export const ACADEMIC_LABEL_PREFIX = 'corpus/academic/';

export function isAcademicLabel(label: string): boolean {
  return label.startsWith(ACADEMIC_LABEL_PREFIX);
}

export interface LabeledIntegrity {
  readonly label: string;
  readonly integrity: DocumentIntegrityReport;
}

/**
 * Hard integrity gate. Returns one message per violation (empty when the gate passes):
 * - any document (corpus, academic, or synthetic) graded `degraded`;
 * - any `corpus/academic/` document not graded `verified` (zero tolerance for warnings).
 */
export function integrityGateFailures(reports: readonly LabeledIntegrity[]): string[] {
  const failures: string[] = [];
  for (const { label, integrity } of reports) {
    if (integrity.grade === 'degraded') {
      failures.push(`${label}: integrity grade is degraded (errors ${integrity.errorCount}, IR violations ${integrity.irViolationCount})`);
    } else if (isAcademicLabel(label) && integrity.grade !== 'verified') {
      failures.push(`${label}: academic document must be verified but is ${integrity.grade} (warnings ${integrity.warningCount})`);
    }
  }
  return failures;
}

/** Fixed-width table of every `corpus/academic/` document: grade, structure and warning counts. */
export function academicIntegrityTable(reports: readonly LabeledIntegrity[]): string {
  const header = ['document', 'grade', 'words', 'headings', 'tables', 'figures', 'equations', 'notes', 'comments', 'warnings'];
  const body = reports
    .filter((r) => isAcademicLabel(r.label))
    .map(({ label, integrity: i }) => {
      const c = i.counts;
      return [
        label.slice(ACADEMIC_LABEL_PREFIX.length),
        i.grade,
        String(i.wordCount),
        String(c.headings),
        String(c.tables),
        String(c.figures),
        String(c.equations),
        String(c.footnotes + c.endnotes),
        String(c.comments),
        String(i.warningCount),
      ];
    });
  const widths = header.map((h, col) => Math.max(h.length, ...body.map((row) => (row[col] ?? '').length)));
  const fmt = (cells: readonly string[]): string =>
    cells.map((cell, col) => (col === 0 ? cell.padEnd(widths[col] ?? 0) : cell.padStart(widths[col] ?? 0))).join('  ');
  return [fmt(header), ...body.map(fmt)].join('\n');
}

interface DiagnosticKey {
  readonly severity: string;
  readonly code: string;
  readonly part: string;
  readonly qname: string;
}

interface BaselineFile {
  readonly totalWarningCount: number;
  /** Ratchet: the suite must never shrink below this many parsed documents. */
  readonly minDocuments?: number;
  readonly generatedAt?: string;
  readonly topWarnings?: readonly DiagnosticKey[];
}

interface DocResult {
  readonly label: string;
  readonly source: 'corpus' | 'synthetic';
  readonly crashed: boolean;
  readonly crashMessage?: string;
  readonly violationCount: number;
  readonly warningCount: number;
  readonly diagnostics: readonly Diagnostic[];
  /** Absent only when the parser crashed. */
  readonly integrity?: DocumentIntegrityReport;
}

function groupDiagnostics(diagnostics: readonly Diagnostic[]): Map<string, { key: DiagnosticKey; count: number }> {
  const map = new Map<string, { key: DiagnosticKey; count: number }>();
  for (const d of diagnostics) {
    if (d.severity !== 'warning' && d.severity !== 'error') continue;
    const key: DiagnosticKey = {
      severity: d.severity,
      code: d.code,
      part: d.part,
      qname: d.qname ?? '',
    };
    const id = JSON.stringify(key);
    const existing = map.get(id);
    if (existing) {
      existing.count += d.count;
    } else {
      map.set(id, { key, count: d.count });
    }
  }
  return map;
}

function loadBaseline(): BaselineFile {
  try {
    return JSON.parse(readFileSync(baselinePath, 'utf8')) as BaselineFile;
  } catch {
    return { totalWarningCount: 0 };
  }
}

function parseOne(label: string, bytes: Uint8Array, source: 'corpus' | 'synthetic'): DocResult {
  try {
    const doc = parseDocument(bytes);
    const violations = collectIRViolations(doc);
    try {
      validateDocumentIR(doc);
    } catch {
      /* strict errors already counted in violations */
    }
    const warningCount = doc.diagnostics
      .filter((d) => d.severity === 'warning')
      .reduce((sum, d) => sum + d.count, 0);
    return {
      label,
      source,
      crashed: false,
      violationCount: violations.length,
      warningCount,
      diagnostics: doc.diagnostics,
      integrity: computeDocumentIntegrity(doc),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      label,
      source,
      crashed: true,
      crashMessage: message,
      violationCount: 0,
      warningCount: 0,
      diagnostics: [],
    };
  }
}

export function runCoverage(argv: readonly string[] = process.argv.slice(2)): number {
  const updateBaseline = argv.includes('--update-baseline');

  const inputs: Array<{ label: string; bytes: Uint8Array; source: 'corpus' | 'synthetic' }> = [];

  // Recursive: includes corpus/academic/** so real-world academic documents are parsed too.
  for (const file of collectCorpusFiles(corpusDir, 'corpus')) {
    inputs.push({ label: file.label, bytes: file.bytes, source: 'corpus' });
  }
  for (const fx of buildSyntheticMatrix()) {
    inputs.push({ label: `synthetic/${fx.name}`, bytes: fx.bytes, source: 'synthetic' });
  }
  for (const fx of buildTortureSuite()) {
    inputs.push({ label: `torture/${fx.name}`, bytes: fx.bytes, source: 'synthetic' });
  }

  const results = inputs.map((i) => parseOne(i.label, i.bytes, i.source));

  const crashCount = results.filter((r) => r.crashed).length;
  const violationTotal = results.reduce((s, r) => s + r.violationCount, 0);
  const warningTotal = results.reduce((s, r) => s + r.warningCount, 0);

  const merged = new Map<string, { key: DiagnosticKey; count: number }>();
  for (const r of results) {
    for (const [id, entry] of groupDiagnostics(r.diagnostics)) {
      const prev = merged.get(id);
      if (prev) prev.count += entry.count;
      else merged.set(id, { ...entry });
    }
  }
  const ranked = [...merged.values()].sort((a, b) => b.count - a.count);

  const reports: LabeledIntegrity[] = results.flatMap((r) =>
    r.integrity === undefined ? [] : [{ label: r.label, integrity: r.integrity }],
  );
  const sumOf = (pick: (i: DocumentIntegrityReport) => number): number =>
    reports.reduce((s, r) => s + pick(r.integrity), 0);
  const gradeCount = (grade: DocumentIntegrityReport['grade']): number =>
    reports.filter((r) => r.integrity.grade === grade).length;
  const integrityFailures = integrityGateFailures(reports);

  const scorecard = {
    totalDocuments: results.length,
    corpusDocuments: results.filter((r) => r.source === 'corpus').length,
    syntheticDocuments: results.filter((r) => r.source === 'synthetic').length,
    crashes: crashCount,
    irViolationCount: violationTotal,
    warningCount: warningTotal,
    topWarnings: ranked.slice(0, 15).map((r) => ({ ...r.key, count: r.count })),
    verifiedCount: gradeCount('verified'),
    advisoryCount: gradeCount('advisory'),
    degradedCount: gradeCount('degraded'),
    academicDocuments: reports.filter((r) => isAcademicLabel(r.label)).length,
    integrityFailures: integrityFailures.length,
    totalWords: sumOf((i) => i.wordCount),
    totalHeadings: sumOf((i) => i.counts.headings),
    totalTables: sumOf((i) => i.counts.tables),
    totalFigures: sumOf((i) => i.counts.figures),
    totalEquations: sumOf((i) => i.counts.equations),
    totalFootnotes: sumOf((i) => i.counts.footnotes),
    totalEndnotes: sumOf((i) => i.counts.endnotes),
    totalComments: sumOf((i) => i.counts.comments),
  };

  console.log('ODV_COVERAGE_JSON=' + JSON.stringify(scorecard));
  console.log('');
  console.log('=== ODV Coverage Scorecard ===');
  console.log(`Documents parsed: ${scorecard.totalDocuments} (${scorecard.corpusDocuments} corpus + ${scorecard.syntheticDocuments} synthetic)`);
  console.log(`Crashes: ${scorecard.crashes}`);
  console.log(`IR invariant violations: ${scorecard.irViolationCount}`);
  console.log(`Warning diagnostics (total count): ${scorecard.warningCount}`);
  console.log('');
  console.log('Top warnings:');
  if (ranked.length === 0) {
    console.log('  (none)');
  } else {
    for (const row of ranked.slice(0, 10)) {
      const q = row.key.qname ? ` ${row.key.qname}` : '';
      console.log(`  ${row.count}\t${row.key.code}\t${row.key.part}${q}`);
    }
  }

  console.log('');
  console.log(
    `Integrity grades: ${scorecard.verifiedCount} verified, ${scorecard.advisoryCount} advisory, ${scorecard.degradedCount} degraded`,
  );
  console.log('');
  console.log('=== Academic Corpus Integrity Table ===');
  console.log(academicIntegrityTable(reports));

  if (crashCount > 0) {
    console.error('\nFAILED: parser crashes detected:');
    for (const r of results.filter((x) => x.crashed)) {
      console.error(`  ${r.label}: ${r.crashMessage}`);
    }
  }

  if (integrityFailures.length > 0) {
    console.error('\nFAILED: document integrity gate (degraded documents, or non-verified academic documents):');
    for (const failure of integrityFailures) console.error(`  ${failure}`);
  }

  const baseline = loadBaseline();
  if (updateBaseline) {
    const next: BaselineFile = {
      totalWarningCount: warningTotal,
      minDocuments: results.length,
      generatedAt: new Date().toISOString(),
      topWarnings: ranked.slice(0, 20).map((r) => r.key),
    };
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`\nBaseline updated at ${baselinePath}`);
    return crashCount > 0 || integrityFailures.length > 0 ? 1 : 0;
  }

  if (baseline.minDocuments !== undefined && results.length < baseline.minDocuments) {
    console.error(`\nFAILED: only ${results.length} documents parsed; baseline requires at least ${baseline.minDocuments}`);
    return 1;
  }

  if (warningTotal > baseline.totalWarningCount) {
    console.error(
      `\nFAILED: warning count ${warningTotal} exceeds baseline ${baseline.totalWarningCount}`,
    );
    return 1;
  }

  return crashCount > 0 || violationTotal > 0 || integrityFailures.length > 0 ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('runCoverage.ts')) {
  process.exit(runCoverage());
}