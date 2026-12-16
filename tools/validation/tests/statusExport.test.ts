import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { runFactsConformance } from '../src/facts/viewerOracle.js';
import { verifyFactsLedger } from '../src/facts/factsLedger.js';
import {
  buildDeepPageSamplesFromVisual,
  loadExternalDissertationsFromCache,
  loadPdfjsParityFromCache,
  mapFactsByStatusForStatus,
  mapFactsSuitesForStatus,
  mapWasmIslandsForStatus,
  parseExportStatusArgv,
} from '../src/visual/exportStatusReport.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('exportStatusReport enrichment helpers', () => {
  it('parseExportStatusArgv keeps deep-page sampling on by default', () => {
    expect(parseExportStatusArgv([]).withDeepPages).toBe(true);
    expect(parseExportStatusArgv(['--with-deep-pages']).withDeepPages).toBe(true);
    expect(parseExportStatusArgv(['--no-deep-pages']).withDeepPages).toBe(false);
  });

  it('loadPdfjsParityFromCache returns null when baseline file is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-pdfjs-'));
    try {
      expect(loadPdfjsParityFromCache(repoRoot, join(dir, 'missing.json'))).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loadPdfjsParityFromCache maps pdfjs-baseline.json into status telemetry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-pdfjs-'));
    const baseline = join(dir, 'pdfjs-baseline.json');
    try {
      writeFileSync(
        baseline,
        JSON.stringify({
          meanSsim: 0.9876,
          minSsim: 0.91,
          total: 32,
          pageMatches: 30,
          upstreamCommit: 'a'.repeat(40),
          upstreamLicense: 'Apache-2.0',
          byCategory: [
            {
              category: 'Geometry',
              documents: 5,
              pagesCompared: 10,
              meanSsim: 0.99,
              minSsim: 0.95,
            },
          ],
        }),
        'utf8',
      );
      const parity = loadPdfjsParityFromCache(repoRoot, baseline);
      expect(parity).not.toBeNull();
      expect(parity!.total).toBe(32);
      expect(parity!.pageMatches).toBe(30);
      expect(parity!.upstreamLicense).toBe('Apache-2.0');
      expect(parity!.byCategory[0]!.category).toBe('Geometry');
      expect(parity!.byCategory[0]!.meanSsim).toBe(0.99);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('mapWasmIslandsForStatus returns budget rows for every configured island id', () => {
    const islands = mapWasmIslandsForStatus(repoRoot);
    expect(islands.length).toBeGreaterThanOrEqual(4);
    const ids = islands.map((i) => i.id).sort();
    expect(ids).toEqual(['crypto', 'jpx', 'media', 'shaper']);
    for (const island of islands) {
      expect(island.rawBudgetBytes).toBeGreaterThan(0);
      expect(island.brotliBudgetBytes).toBeGreaterThan(0);
      expect(typeof island.ok).toBe('boolean');
      expect(typeof island.skipped).toBe('boolean');
    }
  });

  it('buildDeepPageSamplesFromVisual keeps flagship docs with >=10 pages and first,mid,last pages', () => {
    const visual = {
      tools: {},
      summary: { total: 1, measured: 1, pageMatches: 1, pageMismatches: 0, meanAbsPageDelta: 0, maxAbsPageDelta: 0 },
      docs: [
        {
          label: '/tmp/hart-natural-law-thesis.docx',
          odvPages: 40,
          loPages: 40,
          pageDelta: 0,
          pageMatch: true,
          pageSsim: [0.99, 0.98, 0.97],
        },
        {
          label: '/tmp/short.docx',
          odvPages: 3,
          loPages: 3,
          pageDelta: 0,
          pageMatch: true,
          pageSsim: [0.99],
        },
      ],
    };
    const samples = buildDeepPageSamplesFromVisual(visual as never, ['hart-natural-law-thesis.docx'], 10);
    expect(samples).toHaveLength(1);
    expect(samples[0]!.file).toBe('hart-natural-law-thesis.docx');
    expect(samples[0]!.sampledPages).toEqual([1, 20, 40]);
    expect(samples[0]!.pageSsim).toEqual([0.99, 0.98, 0.97]);
    expect(samples[0]!.meanSsim).toBeCloseTo(0.98, 4);
  });

  it('mapFactsByStatusForStatus exports implemented / partial / unimplemented counts that sum to the ledger total', () => {
    const ledger = verifyFactsLedger();
    const byStatus = mapFactsByStatusForStatus(ledger.byStatus);
    expect(Object.keys(byStatus).sort()).toEqual(['implemented', 'partial', 'unimplemented']);
    expect(byStatus.implemented + byStatus.partial + byStatus.unimplemented).toBe(ledger.totalFacts);
    expect(byStatus).toEqual(ledger.byStatus);
  });

  it('mapFactsSuitesForStatus lists every Lean suite with passed and total vector counts', () => {
    const run = runFactsConformance();
    const suites = mapFactsSuitesForStatus(run.suites);
    expect(suites).toHaveLength(50);
    expect(suites.every((s) => typeof s.name === 'string' && s.name.length > 0)).toBe(true);
    expect(suites.reduce((n, s) => n + s.total, 0)).toBe(run.totalCases);
    expect(suites.reduce((n, s) => n + s.passed, 0)).toBe(run.passed);
    expect(suites.every((s) => s.passed <= s.total)).toBe(true);
  });

  it('mapFactsSuitesForStatus counts failed and unimplemented vectors inside total but not passed', () => {
    const mapped = mapFactsSuitesForStatus([
      { suite: 'units', passed: 3, failed: 1, unimplemented: 2 },
    ]);
    expect(mapped).toEqual([{ name: 'units', passed: 3, total: 6 }]);
  });

  it('loadExternalDissertationsFromCache returns null when cache file is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-ext-'));
    try {
      expect(loadExternalDissertationsFromCache(join(dir, 'missing.json'), join(dir, 'manifest.json'))).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loadExternalDissertationsFromCache aggregates per-format IR and SSIM telemetry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-ext-'));
    const parityPath = join(dir, 'parity-summary.json');
    const manifestPath = join(dir, 'manifest.json');
    try {
      writeFileSync(
        manifestPath,
        JSON.stringify({
          entries: [{ license: 'CC-BY-4.0' }, { license: 'CC0-1.0' }, { license: 'CC-BY-4.0' }],
        }),
        'utf8',
      );
      writeFileSync(
        parityPath,
        JSON.stringify({
          generatedAt: '2026-12-16T17:30:00Z',
          total: 3,
          parsedOk: 3,
          irClean: 3,
          rows: [
            { format: 'pdf', parseOk: true, irViolations: 0, meanSsim: 0.92, pageDelta: 0 },
            { format: 'docx', parseOk: true, irViolations: 0, meanSsim: 0.84, pageDelta: -1 },
            { format: 'docx', parseOk: true, irViolations: 0, meanSsim: 0.88, pageDelta: 0 },
          ],
        }),
        'utf8',
      );
      const ext = loadExternalDissertationsFromCache(parityPath, manifestPath);
      expect(ext).not.toBeNull();
      expect(ext!.total).toBe(3);
      expect(ext!.parsedOk).toBe(3);
      expect(ext!.irClean).toBe(3);
      expect(ext!.ssimMeasured).toBe(3);
      expect(ext!.exactPageMatches).toBe(2);
      expect(ext!.licenses).toEqual(['CC-BY-4.0', 'CC0-1.0']);
      expect(ext!.byFormat.map((r) => r.format)).toEqual(['docx', 'pdf']);
      expect(ext!.byFormat[0]!.total).toBe(2);
      expect(ext!.byFormat[0]!.meanSsim).toBeCloseTo(0.86, 4);
      expect(ext!.byFormat[0]!.minSsim).toBeCloseTo(0.84, 4);
      expect(ext!.byFormat[1]!.exactPageMatches).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
