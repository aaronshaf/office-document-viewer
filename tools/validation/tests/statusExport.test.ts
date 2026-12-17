import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { runFactsConformance } from '../src/facts/viewerOracle.js';
import { verifyFactsLedger } from '../src/facts/factsLedger.js';
import {
  attachDeepPageSamples,
  buildDeepPageSamplesFromVisual,
  cleanDocumentTitle,
  loadExternalA11yFromCache,
  loadExternalDissertationsFromCache,
  loadExternalDocumentRowsFromCache,
  loadPdfjsDocumentRowsFromCache,
  loadPdfjsParityFromCache,
  pdfjsFixtureTitle,
  serializeStatusReport,
  summarizeUnifiedDocuments,
  canonicalParityFormatKey,
  displayParityFormat,
  type StatusDocumentRow,
  mapFactsByStatusForStatus,
  mapFactsSuitesForStatus,
  mapWasmIslandsForStatus,
  loadLineRoleModelFromPublic,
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
    expect(suites).toHaveLength(51);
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
      expect(ext!.byFormat.map((r) => r.format)).toEqual(['DOCX', 'PDF']);
      expect(ext!.byFormat[0]!.total).toBe(2);
      expect(ext!.byFormat[0]!.meanSsim).toBeCloseTo(0.86, 4);
      expect(ext!.byFormat[0]!.minSsim).toBeCloseTo(0.84, 4);
      expect(ext!.byFormat[1]!.exactPageMatches).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pdfjsFixtureTitle derives clean human titles from fixture filenames', () => {
    expect(pdfjsFixtureTitle('pdfjs/ArabicCIDTrueType.pdf')).toBe('Arabic CID TrueType');
    expect(pdfjsFixtureTitle('pdfjs/acroform_calculation_order.pdf')).toBe('AcroForm Calculation Order');
    expect(pdfjsFixtureTitle('pdfjs/issue18768_type3.pdf')).toBe('Issue 18768 Type 3');
    expect(pdfjsFixtureTitle('pdfjs/tiling-pattern-tiny-steps.pdf')).toBe('Tiling Pattern Tiny Steps');
  });

  it('cleanDocumentTitle collapses whitespace, truncates long titles and falls back when empty', () => {
    expect(cleanDocumentTitle('  A   spaced \n title ', 'x')).toBe('A spaced title');
    expect(cleanDocumentTitle('   ', 'fallback-id')).toBe('fallback-id');
    const long = cleanDocumentTitle('word '.repeat(60), 'x');
    expect(long.length).toBeLessThanOrEqual(110);
    expect(long.endsWith('…')).toBe(true);
  });

  it('loaders return [] when caches are missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-unified-'));
    try {
      expect(loadExternalDocumentRowsFromCache(join(dir, 'missing.json'))).toEqual([]);
      expect(loadPdfjsDocumentRowsFromCache(join(dir, 'missing.json'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loadExternalDocumentRowsFromCache maps theses into non-openable rows with clean titles and unique keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-unified-'));
    const parityPath = join(dir, 'parity-summary.json');
    try {
      writeFileSync(
        parityPath,
        JSON.stringify({
          rows: [
            {
              id: 'zenodo-111-first-thesis',
              title: ' First   Thesis ',
              format: 'docx',
              libreOfficePages: 9,
              odvPages: 8,
              pageDelta: -1,
              meanSsim: 0.7167,
              pageSsim: [0.716689],
              usedFonts: ['Calibri'],
            },
            { id: 'zenodo-222-second-thesis', title: 'Second', format: 'pdf', libreOfficePages: 4, odvPages: 4, pageDelta: 0, pageSsim: [0.9, 0.8] },
          ],
        }),
        'utf8',
      );
      const rows = loadExternalDocumentRowsFromCache(parityPath);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual({
        file: 'zenodo-111.docx',
        title: 'First Thesis',
        format: 'DOCX',
        odvPages: 8,
        refPages: 9,
        pageDelta: -1,
        pageMatch: false,
        meanSsim: 0.7167,
        pageSsim: [0.7167],
        openable: false,
      });
      expect(rows[1]!.pageMatch).toBe(true);
      expect(rows[1]!.meanSsim).toBeCloseTo(0.85, 4);
      expect(JSON.stringify(rows)).not.toMatch(/usedFonts|Zenodo/);
      expect(new Set(rows.map((r) => r.file)).size).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loadPdfjsDocumentRowsFromCache maps fixtures into PDF rows without page counts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-unified-'));
    const baseline = join(dir, 'pdfjs-baseline.json');
    try {
      writeFileSync(
        baseline,
        JSON.stringify({
          documents: [
            { label: 'pdfjs/ArabicCIDTrueType.pdf', category: 'Fonts/CJK', pageSsim: [0.951818], pageMatch: true },
            { label: 'pdfjs/function_based_shading.pdf', category: 'Shadings', pageSsim: [], pageMatch: true },
          ],
        }),
        'utf8',
      );
      const rows = loadPdfjsDocumentRowsFromCache(baseline);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual({
        file: 'pdfjs/ArabicCIDTrueType.pdf',
        title: 'Arabic CID TrueType',
        format: 'PDF',
        odvPages: null,
        refPages: null,
        pageDelta: 0,
        pageMatch: true,
        meanSsim: 0.9518,
        pageSsim: [0.9518],
        openable: false,
      });
      expect(rows[1]!.meanSsim).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const core: StatusDocumentRow = {
    file: 'hart-natural-law-thesis.docx',
    title: 'Jurisprudence Thesis',
    format: 'DOCX',
    odvPages: 30,
    refPages: 30,
    pageDelta: 0,
    pageMatch: true,
    meanSsim: 0.6,
    pageSsim: [0.7, 0.5],
    openable: true,
  };

  it('attachDeepPageSamples inlines samples onto the matching openable row only', () => {
    const external: StatusDocumentRow = { ...core, file: 'hart-natural-law-thesis.docx.ext', openable: false };
    const merged = attachDeepPageSamples(
      [core, external],
      [{ file: 'hart-natural-law-thesis.docx', format: 'DOCX', totalPages: 30, sampledPages: [1, 15, 30], pageSsim: [0.7, 0.5, 0.99], meanSsim: 0.73 }],
    );
    expect(merged[0]!.deepPageSamples).toEqual({ sampledPages: [1, 15, 30], pageSsim: [0.7, 0.5, 0.99] });
    expect(merged[1]!.deepPageSamples).toBeUndefined();
    expect(attachDeepPageSamples([core], undefined)).toEqual([core]);
  });

  it('summarizeUnifiedDocuments covers every merged row (core + external + PDF.js) without grouping by source', () => {
    const pdfjs: StatusDocumentRow = {
      ...core,
      file: 'pdfjs/a.pdf',
      format: 'PDF',
      odvPages: null,
      refPages: null,
      pageSsim: [0.9],
      meanSsim: 0.9,
      openable: false,
    };
    const unmeasured: StatusDocumentRow = { ...pdfjs, file: 'pdfjs/b.pdf', pageSsim: [], meanSsim: null };
    const mismatch: StatusDocumentRow = { ...core, file: 'zenodo-1.docx', odvPages: 8, refPages: 10, pageDelta: -2, pageMatch: false, meanSsim: 0.2, pageSsim: [0.2], openable: false };
    const { summary, byFormat } = summarizeUnifiedDocuments([core, pdfjs, unmeasured, mismatch]);
    expect(summary.total).toBe(4);
    expect(summary.measured).toBe(3);
    expect(summary.pageMatches).toBe(3);
    expect(summary.pageMismatches).toBe(1);
    expect(summary.meanSsim).toBeCloseTo((0.6 + 0.9 + 0.2) / 3, 4);
    expect(summary.minSsim).toBe(0.2);
    expect(summary.meanAbsPageDelta).toBe(1);
    expect(summary.maxAbsPageDelta).toBe(2);
    expect(byFormat.DOCX!.count).toBe(2);
    expect(byFormat.PDF!.count).toBe(2);
    expect(byFormat.PDF!.meanSsim).toBe(0.9);
    expect(Object.keys(byFormat).sort()).toEqual(['DOCX', 'PDF']);
  });

  it('serializeStatusReport writes one compact line per document row and round-trips as JSON', () => {
    const text = serializeStatusReport({ generatedAt: 'x', documents: [core, { ...core, file: 'b.docx' }] } as never);
    expect(text.endsWith('\n')).toBe(true);
    expect(text.split('\n').filter((l) => l.startsWith('    {"file"'))).toHaveLength(2);
    const parsed = JSON.parse(text) as { generatedAt: string; documents: StatusDocumentRow[] };
    expect(parsed.documents).toEqual([core, { ...core, file: 'b.docx' }]);
  });

  it('loadExternalA11yFromCache returns null when missing and maps 100+ round-trip & real PDF corpus when present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-a11y-'));
    const summaryPath = join(dir, 'a11y-summary.json');
    try {
      expect(loadExternalA11yFromCache(join(dir, 'missing.json'))).toBeNull();
      writeFileSync(
        summaryPath,
        JSON.stringify({
          roundTrip: {
            docs: [
              {
                id: 'doc-1',
                file: 'doc-1.docx',
                bodyPreservation: 0.96123,
                artifactFalsePositiveRate: 0,
                readingOrderTau: 0.81234,
                headingF1: 0.75,
                listF1: null,
                tableF1: 1,
                footnoteF1: 0.5,
                codeF1: null,
                figurePuaClean: true,
                compositeScore: 0.8,
              },
            ],
            aggregate: {
              measured: 1,
              meanBodyPreservation: 0.96123,
              maxArtifactFpr: 0,
              p95ArtifactFpr: 0,
              puaCleanCount: 1,
              meanReadingOrderTau: 0.81234,
              meanHeadingF1: 0.75,
              meanTableF1: 1,
              meanFootnoteF1: 0.5,
            },
          },
          realPdfCorpus: {
            totalPdfs: 113,
            parsedOk: 112,
            inferredOk: 112,
            withTextLayer: 109,
            originallyTagged: 77,
            originallyUntagged: 36,
            puaCleanCount: 113,
            meanTextRetention: 0.97472,
            totals: {
              pages: 3720,
              headings: 3693,
              tables: 1216,
              lists: 1767,
              footnotes: 594,
              codeBlocks: 558,
              figures: 561,
              formLabels: 323,
              multiColumnPages: 188,
              artifactsFiltered: 5459,
            },
          },
        }),
        'utf8',
      );
      const loaded = loadExternalA11yFromCache(summaryPath);
      expect(loaded).not.toBeNull();
      expect(loaded!.pdfA11yBenchmark!.measuredDocs).toBe(1);
      expect(loaded!.pdfA11yBenchmark!.meanBodyPreservation).toBe(0.9612);
      expect(loaded!.pdfA11yBenchmark!.p95ArtifactFalsePositiveRate).toBe(0);
      expect(loaded!.pdfA11yBenchmark!.allPuaClean).toBe(true);
      expect(loaded!.pdfA11yBenchmark!.docs[0]!.file).toBe('doc-1.docx');
      expect(loaded!.pdfA11yCorpus!.totalPdfs).toBe(113);
      expect(loaded!.pdfA11yCorpus!.meanTextRetention).toBe(0.9747);
      expect(loaded!.pdfA11yCorpus!.totals.headings).toBe(3693);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('summarizeUnifiedDocuments includes PAGES, XPS, and KEY formats when present', () => {
    const pagesRow: StatusDocumentRow = { ...core, file: 'zenodo-1.pages', format: 'PAGES', meanSsim: 0.72, pageSsim: [0.72], openable: false };
    const xpsRow: StatusDocumentRow = { ...core, file: 'showcase.xps', format: 'XPS', meanSsim: 0.81, pageSsim: [0.81], openable: true };
    const oxpsRow: StatusDocumentRow = { ...core, file: 'zenodo-1.oxps', format: 'OXPS', meanSsim: 0.79, pageSsim: [0.79], openable: false };
    const keyRow: StatusDocumentRow = { ...core, file: 'zenodo-1.key', format: 'KEY', meanSsim: 0.68, pageSsim: [0.68], openable: false };
    const { byFormat } = summarizeUnifiedDocuments([core, pagesRow, xpsRow, oxpsRow, keyRow]);
    expect(byFormat.PAGES!.count).toBe(1);
    expect(byFormat.PAGES!.meanSsim).toBe(0.72);
    expect(byFormat.XPS!.count).toBe(2);
    expect(byFormat.XPS!.meanSsim).toBeCloseTo(0.8, 4);
    expect(byFormat.KEY!.count).toBe(1);
    expect(byFormat.KEY!.meanSsim).toBe(0.68);
  });

  it('displayParityFormat normalizes oxps to XPS', () => {
    expect(canonicalParityFormatKey('OXPS')).toBe('xps');
    expect(displayParityFormat('oxps')).toBe('XPS');
    expect(displayParityFormat('xps')).toBe('XPS');
  });

  it('loadLineRoleModelFromPublic returns null for missing or invalid files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-line-role-'));
    try {
      expect(loadLineRoleModelFromPublic(join(dir, 'missing.json'))).toBeNull();
      const bad = join(dir, 'bad.json');
      writeFileSync(bad, '{"foo":1}', 'utf8');
      expect(loadLineRoleModelFromPublic(bad)).toBeNull();
      const good = join(dir, 'good.json');
      writeFileSync(
        good,
        JSON.stringify({
          modelVersion: '2026-01-01-abc',
          trainedAt: '2026-01-01T00:00:00Z',
          metrics: { macroF1: { model: 0.5, heuristic: 0.4 }, perClass: [] },
        }),
        'utf8',
      );
      expect(loadLineRoleModelFromPublic(good)?.metrics.macroF1.model).toBe(0.5);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('cached external + PDF.js rows (when present) merge with unique file keys and the expected format split', () => {
    const external = loadExternalDocumentRowsFromCache();
    const pdfjs = loadPdfjsDocumentRowsFromCache();
    if (external.length === 0 && pdfjs.length === 0) return; // caches are optional on CI
    const all = [...external, ...pdfjs];
    expect(new Set(all.map((r) => r.file)).size).toBe(all.length);
    expect(all.every((r) => r.openable === false)).toBe(true);
    expect(all.some((r) => /^\s*zenodo\s*$/i.test(r.title))).toBe(false);
  });
});
