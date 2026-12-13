#!/usr/bin/env node
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  collectIRViolations,
  parseDocument,
  validateDocumentIR,
  type Diagnostic,
} from '@office-document-viewer/core';

import { buildSyntheticMatrix } from '../synthetic/docxBuilder.js';
import { buildTortureSuite } from '../synthetic/tortureSuite.js';

const CORPUS_EXTENSIONS = ['.docx', '.odt', '.pptx'] as const;

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '../..');
const corpusDir = join(packageRoot, 'corpus');
const baselinePath = join(packageRoot, 'coverage/baseline.json');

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

  for (const name of readdirSync(corpusDir).filter((f) => CORPUS_EXTENSIONS.some((ext) => f.endsWith(ext))).sort()) {
    inputs.push({
      label: `corpus/${name}`,
      bytes: readFileSync(join(corpusDir, name)),
      source: 'corpus',
    });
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

  const scorecard = {
    totalDocuments: results.length,
    corpusDocuments: results.filter((r) => r.source === 'corpus').length,
    syntheticDocuments: results.filter((r) => r.source === 'synthetic').length,
    crashes: crashCount,
    irViolationCount: violationTotal,
    warningCount: warningTotal,
    topWarnings: ranked.slice(0, 15).map((r) => ({ ...r.key, count: r.count })),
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

  if (crashCount > 0) {
    console.error('\nFAILED: parser crashes detected:');
    for (const r of results.filter((x) => x.crashed)) {
      console.error(`  ${r.label}: ${r.crashMessage}`);
    }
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
    return crashCount > 0 ? 1 : 0;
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

  return crashCount > 0 || violationTotal > 0 ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('runCoverage.ts')) {
  process.exit(runCoverage());
}