/**
 * Runs the visual parity benchmark across both the core 15-doc academic/office corpus and the
 * 16-doc gnarly stress suite, merges Lean conformance & fact-ledger telemetry, and exports
 * `apps/viewer/public/status/parity-report.json` for the `/status/` dashboard.
 *
 * Usage: bun tools/validation/src/visual/exportStatusReport.ts
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFactsConformance } from '../facts/viewerOracle.js';
import { verifyFactsLedger } from '../facts/factsLedger.js';

const ROOT = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));
const TEST_DOCS = resolve(ROOT, 'apps/viewer/public/test-documents');
const UPSTREAM_PATH = resolve(ROOT, 'tools/validation/vendor/office-format-facts/UPSTREAM.json');
const OUT_PATH = resolve(ROOT, 'apps/viewer/public/status/parity-report.json');

interface SuiteEntry {
  readonly file: string;
  readonly title: string;
  readonly suite: 'benchmark' | 'stress';
}

const CORPUS: readonly SuiteEntry[] = [
  // Core 15-doc parity benchmark
  { file: 'ieee-transactions-two-column.docx', title: 'IEEE Transactions Two-Column', suite: 'benchmark' },
  { file: 'hart-natural-law-thesis.docx', title: 'Jurisprudence Thesis (77 Footnotes)', suite: 'benchmark' },
  { file: 'hart-natural-law-thesis.odt', title: 'Jurisprudence Thesis (ODT)', suite: 'benchmark' },
  { file: 'bme-engineering-thesis.docx', title: 'BME Engineering Thesis', suite: 'benchmark' },
  { file: 'ucl-thesis-template.docx', title: 'UCL PhD Thesis', suite: 'benchmark' },
  { file: 'libreoffice-thesis.odt', title: 'LibreOffice Thesis (ODT)', suite: 'benchmark' },
  { file: 'lo-docx-chart.docx', title: 'Embedded Word Chart', suite: 'benchmark' },
  { file: 'lo-equation-captions.docx', title: 'STEM Equations & Captions', suite: 'benchmark' },
  { file: 'sample-deck.pptx', title: 'Sample Presentation Deck', suite: 'benchmark' },
  { file: 'poi-themes.pptx', title: 'Multi-Theme Master Deck (10 Slides)', suite: 'benchmark' },
  { file: 'poi-chart-picture-bg.pptx', title: 'Embedded Chart Slide (Picture Bg)', suite: 'benchmark' },
  { file: 'lo-shapes-test.odp', title: 'Impress Vector Shapes & Tables (8 Slides)', suite: 'benchmark' },
  { file: 'lo-slides-cellspan.odp', title: 'OpenDocument Table Cell-Span Slide', suite: 'benchmark' },
  { file: 'rfc9457-problem-details.pdf', title: 'IETF RFC 9457 — Problem Details', suite: 'benchmark' },
  { file: 'arxiv-2411-12035-dns-parsing.pdf', title: 'arXiv CS Paper — DNS Parsing', suite: 'benchmark' },
  { file: 'irs-form-w9.pdf', title: 'IRS Form W-9 — Tax Form & AcroForm', suite: 'benchmark' },
  // 16 gnarly stress & edge-case documents
  { file: 'irs-form-1040.pdf', title: 'IRS Form 1040 (207 Fillable Fields)', suite: 'stress' },
  { file: 'pdfjs-tracemonkey.pdf', title: 'TraceMonkey PLDI Paper (14pp, Charts)', suite: 'stress' },
  { file: 'pdfjs-blendmode.pdf', title: 'PDF Transparency & Blend Modes (32 Imgs)', suite: 'stress' },
  { file: 'pdfjs-colorkeymask.pdf', title: 'Color-Key Image Masking & Tiling Pattern', suite: 'stress' },
  { file: 'pdfjs-canvas-vectors.pdf', title: 'Vector Canvas Curves, Paths & Clipping', suite: 'stress' },
  { file: 'pdfjs-rotation-mixed.pdf', title: 'Mixed Page Rotations (0°/90°/180°/270°)', suite: 'stress' },
  { file: 'pdfjs-cmyk-jpeg.pdf', title: 'DeviceCMYK JPEG Color Space Conversion', suite: 'stress' },
  { file: 'poi-keyframes-shapes.pptx', title: '28-Slide Vector & Shape Deck (1,149 Els)', suite: 'stress' },
  { file: 'poi-placeholder-colors.pptx', title: 'Master & Layout Placeholder Colors', suite: 'stress' },
  { file: 'lo-odp-tile-background.odp', title: 'ODP Tiled Bitmap Background & Shapes', suite: 'stress' },
  { file: 'lo-slides-table-fill.odp', title: 'ODP Slide Table Cell Fills & Borders', suite: 'stress' },
  { file: 'lo-odt-floating-wrap.odt', title: 'ODT Floating Header Wrap', suite: 'stress' },
  { file: 'lo-odt-contextual-sections.odt', title: 'ODT Contextual Spacing & Sections', suite: 'stress' },
  { file: 'oxpt-complicated-layout.docx', title: 'Complex Multi-Section Layout (TOC/Tables)', suite: 'stress' },
  { file: 'lo-exotic-rotated-textframe.docx', title: 'Rotated Text Frame & Floating Anchor', suite: 'stress' },
  { file: 'poi-chartex-modern.docx', title: 'Modern Extended ChartEx Document', suite: 'stress' },
];

interface VisualJsonDoc {
  readonly label: string;
  readonly odvPages: number;
  readonly odvContentPages?: number;
  readonly loPages: number;
  readonly pageDelta: number;
  readonly pageMatch: boolean;
  readonly pageSsim?: readonly number[];
  readonly structure?: { readonly words?: number };
}

interface VisualJsonPayload {
  readonly tools: { readonly soffice?: string; readonly pdftoppm?: boolean };
  readonly summary: {
    readonly total: number;
    readonly measured: number;
    readonly pageMatches: number;
    readonly pageMismatches: number;
    readonly meanAbsPageDelta: number;
    readonly maxAbsPageDelta: number;
  };
  readonly meanSsim?: number;
  readonly minSsim?: number;
  readonly docs: readonly VisualJsonDoc[];
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

const filesArg = CORPUS.map((c) => resolve(TEST_DOCS, c.file)).join(',');
const rawOut = execFileSync(
  'bun',
  [
    resolve(ROOT, 'tools/validation/src/visual/runVisualDiff.ts'),
    '--dpi',
    '110',
    '--max-pages',
    '2',
    '--files',
    filesArg,
  ],
  { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
);

const jsonLine = rawOut
  .split('\n')
  .find((line) => line.startsWith('ODV_VISUAL_JSON='));
if (jsonLine === undefined) {
  throw new Error('runVisualDiff.ts did not emit ODV_VISUAL_JSON=');
}
const visual = JSON.parse(jsonLine.slice('ODV_VISUAL_JSON='.length)) as VisualJsonPayload;

const metaByFile = new Map(CORPUS.map((c) => [c.file, c]));
const documents = visual.docs.map((d) => {
  const file = basename(d.label);
  const meta = metaByFile.get(file);
  const format = extname(file).slice(1).toUpperCase();
  const ssims = (d.pageSsim ?? []).filter((v) => Number.isFinite(v));
  const meanSsim = ssims.length > 0 ? round4(ssims.reduce((a, b) => a + b, 0) / ssims.length) : null;
  return {
    file,
    title: meta?.title ?? file,
    format,
    suite: meta?.suite ?? 'benchmark',
    viewerPath: `/test-documents/${file}`,
    odvPages: d.odvPages,
    refPages: d.loPages,
    pageDelta: d.pageDelta,
    pageMatch: d.pageMatch,
    meanSsim,
    pageSsim: ssims.map(round4),
    words: d.structure?.words ?? 0,
  };
});

const byFormat: Record<
  string,
  { count: number; pageMatches: number; meanSsim: number; minSsim: number }
> = {};
for (const fmt of ['PDF', 'DOCX', 'ODT', 'PPTX', 'ODP']) {
  const group = documents.filter((d) => d.format === fmt);
  if (group.length === 0) continue;
  const allSsims = group.flatMap((d) => d.pageSsim);
  byFormat[fmt] = {
    count: group.length,
    pageMatches: group.filter((d) => d.pageMatch).length,
    meanSsim:
      allSsims.length > 0 ? round4(allSsims.reduce((a, b) => a + b, 0) / allSsims.length) : 0,
    minSsim: allSsims.length > 0 ? round4(Math.min(...allSsims)) : 0,
  };
}

const upstream = JSON.parse(readFileSync(UPSTREAM_PATH, 'utf8')) as {
  readonly commit?: string;
};
const conf = runFactsConformance();
const ledger = verifyFactsLedger();

const report = {
  generatedAt: new Date().toISOString(),
  dpi: 110,
  maxPagesMeasuredPerDoc: 2,
  referenceTools: {
    soffice: visual.tools.soffice ?? 'LibreOffice',
    pdftoppm: visual.tools.pdftoppm === true,
  },
  summary: {
    total: visual.summary.total,
    measured: visual.summary.measured,
    pageMatches: visual.summary.pageMatches,
    pageMismatches: visual.summary.pageMismatches,
    meanAbsPageDelta: round4(visual.summary.meanAbsPageDelta),
    maxAbsPageDelta: visual.summary.maxAbsPageDelta,
    meanSsim: visual.meanSsim !== undefined ? round4(visual.meanSsim) : null,
    minSsim: visual.minSsim !== undefined ? round4(visual.minSsim) : null,
  },
  facts: {
    upstreamCommit: upstream.commit ?? 'unknown',
    suitesTotal: conf.suites.length,
    vectorsPassed: conf.passed,
    vectorsTotal: conf.totalCases,
    factSetsTotal: ledger.totalFactSets,
    factsMapped: ledger.mappedFacts,
    factsTotal: ledger.totalFacts,
    unmappedFacts: ledger.unmappedFactIds.length,
  },
  byFormat,
  documents,
};

writeFileSync(OUT_PATH, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(
  `Wrote ${OUT_PATH}: ${documents.length} docs, meanSsim=${report.summary.meanSsim}, pageMatches=${report.summary.pageMatches}/${report.summary.measured}, vectors=${report.facts.vectorsPassed}/${report.facts.vectorsTotal}, facts=${report.facts.factsMapped}/${report.facts.factsTotal}`,
);
for (const [fmt, stats] of Object.entries(byFormat)) {
  console.log(
    `  ${fmt.padEnd(5)} count=${stats.count} matches=${stats.pageMatches}/${stats.count} meanSsim=${stats.meanSsim} minSsim=${stats.minSsim}`,
  );
}
