import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  buildDeepPageSamplesFromVisual,
  loadPdfjsParityFromCache,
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
});