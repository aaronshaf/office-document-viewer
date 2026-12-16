#!/usr/bin/env node
/**
 * PDF.js corpus visual parity runner (Poppler pdftoppm reference vs ODV PDF renderer).
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseVisualParityArgv,
  pdfjsSuiteLabels,
  runVisualParity,
  type VisualParityOptions,
  type VisualRow,
  type VisualRunResult,
} from './runVisualDiff.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '../..');
const pdfjsCorpusDir = join(packageRoot, 'corpus', 'pdfjs');
const baselinePath = join(packageRoot, '.cache', 'pdfjs-baseline.json');

export const PDFJS_UPSTREAM_COMMIT = '79cabe3657648676ceaeb76d3677fd1abff73e77';
export const PDFJS_UPSTREAM_REPO = 'https://github.com/mozilla/pdf.js';
export const PDFJS_UPSTREAM_LICENSE = 'Apache-2.0';

export type PdfjsParityCategory =
  | 'Shadings'
  | 'Patterns'
  | 'SMask/Blend'
  | 'Codecs/Masks'
  | 'Fonts/CJK'
  | 'Forms/Annotations'
  | 'Geometry';

export interface PdfjsFixtureMeta {
  readonly upstreamPath: string;
  readonly category: PdfjsParityCategory;
  readonly features: string;
}

/** Curated metadata keyed by corpus filename (basename only). */
export const PDFJS_FIXTURE_META: Readonly<Record<string, PdfjsFixtureMeta>> = {
  'axial_shading_pattern_matrix.pdf': {
    upstreamPath: 'test/pdfs/axial_shading_pattern_matrix.pdf',
    category: 'Shadings',
    features: 'Type 2 axial shading pattern matrix',
  },
  'function_based_shading.pdf': {
    upstreamPath: 'test/pdfs/function_based_shading.pdf',
    category: 'Shadings',
    features: 'Function-based (Type 4) shading',
  },
  'gradientfill.pdf': {
    upstreamPath: 'test/pdfs/gradientfill.pdf',
    category: 'Shadings',
    features: 'Axial gradient fill',
  },
  'issue7847_radial.pdf': {
    upstreamPath: 'test/pdfs/issue7847_radial.pdf',
    category: 'Shadings',
    features: 'Type 3 radial shading',
  },
  'radial_gradients.pdf': {
    upstreamPath: 'test/pdfs/radial_gradients.pdf',
    category: 'Shadings',
    features: 'Multiple radial gradient stops',
  },
  'tiling-pattern-tiny-steps.pdf': {
    upstreamPath: 'test/pdfs/tiling-pattern-tiny-steps.pdf',
    category: 'Patterns',
    features: 'Colored tiling pattern, small step size',
  },
  'tiling-pattern-fold-order.pdf': {
    upstreamPath: 'test/pdfs/tiling-pattern-fold-order.pdf',
    category: 'Patterns',
    features: 'Tiling pattern paint order',
  },
  'tiling_patterns_variations.pdf': {
    upstreamPath: 'test/pdfs/tiling_patterns_variations.pdf',
    category: 'Patterns',
    features: 'Uncolored and colored tiling pattern variants',
  },
  'smask_alpha_bc.pdf': {
    upstreamPath: 'test/pdfs/smask_alpha_bc.pdf',
    category: 'SMask/Blend',
    features: '/SMask alpha soft mask',
  },
  'knockout_smask.pdf': {
    upstreamPath: 'test/pdfs/knockout_smask.pdf',
    category: 'SMask/Blend',
    features: 'Knockout group with soft mask',
  },
  'blendmode.pdf': {
    upstreamPath: 'test/pdfs/blendmode.pdf',
    category: 'SMask/Blend',
    features: 'ExtGState blend modes over images',
  },
  'jbig2_symbol_offset.pdf': {
    upstreamPath: 'test/pdfs/jbig2_symbol_offset.pdf',
    category: 'Codecs/Masks',
    features: 'JBIG2Decode image',
  },
  'jpx_smaskindata.pdf': {
    upstreamPath: 'test/pdfs/jpx_smaskindata.pdf',
    category: 'Codecs/Masks',
    features: 'JPXDecode with embedded SMask',
  },
  'jpx_subsampling.pdf': {
    upstreamPath: 'test/pdfs/jpx_subsampling.pdf',
    category: 'Codecs/Masks',
    features: 'JPXDecode chroma subsampling',
  },
  'colorkeymask.pdf': {
    upstreamPath: 'test/pdfs/colorkeymask.pdf',
    category: 'Codecs/Masks',
    features: 'Colour-key /Mask image mask',
  },
  'simpletype3font.pdf': {
    upstreamPath: 'test/pdfs/simpletype3font.pdf',
    category: 'Fonts/CJK',
    features: 'Type 3 font /CharProcs',
  },
  'issue18768_type3.pdf': {
    upstreamPath: 'test/pdfs/issue18768_type3.pdf',
    category: 'Fonts/CJK',
    features: 'Type 3 glyph metrics',
  },
  'text_clip_cff_cid.pdf': {
    upstreamPath: 'test/pdfs/text_clip_cff_cid.pdf',
    category: 'Fonts/CJK',
    features: 'CFF CIDFont with text clip',
  },
  'cid_cff.pdf': {
    upstreamPath: 'test/pdfs/cid_cff.pdf',
    category: 'Fonts/CJK',
    features: 'Embedded CFF CID font',
  },
  'vertical.pdf': {
    upstreamPath: 'test/pdfs/vertical.pdf',
    category: 'Fonts/CJK',
    features: 'Vertical writing mode CJK',
  },
  'ArabicCIDTrueType.pdf': {
    upstreamPath: 'test/pdfs/ArabicCIDTrueType.pdf',
    category: 'Fonts/CJK',
    features: 'CID TrueType Arabic RTL',
  },
  'copy_paste_ligatures.pdf': {
    upstreamPath: 'test/pdfs/copy_paste_ligatures.pdf',
    category: 'Fonts/CJK',
    features: 'Ligature glyph sequences',
  },
  'checkbox_no_appearance.pdf': {
    upstreamPath: 'test/pdfs/checkbox_no_appearance.pdf',
    category: 'Forms/Annotations',
    features: 'Checkbox widget without appearance stream',
  },
  'acroform_calculation_order.pdf': {
    upstreamPath: 'test/pdfs/acroform_calculation_order.pdf',
    category: 'Forms/Annotations',
    features: 'AcroForm field calculation order',
  },
  'annotation-ink-without-appearance.pdf': {
    upstreamPath: 'test/pdfs/annotation-ink-without-appearance.pdf',
    category: 'Forms/Annotations',
    features: 'Ink annotation without appearance',
  },
  'highlight.pdf': {
    upstreamPath: 'test/pdfs/highlight.pdf',
    category: 'Forms/Annotations',
    features: 'Highlight annotation',
  },
  'file_url_link.pdf': {
    upstreamPath: 'test/pdfs/file_url_link.pdf',
    category: 'Forms/Annotations',
    features: 'Link annotation URI',
  },
  'red_stamp.pdf': {
    upstreamPath: 'test/pdfs/red_stamp.pdf',
    category: 'Forms/Annotations',
    features: 'Stamp annotation',
  },
  'clippath.pdf': {
    upstreamPath: 'test/pdfs/clippath.pdf',
    category: 'Geometry',
    features: 'Vector path clipping',
  },
  'rotated.pdf': {
    upstreamPath: 'test/pdfs/rotated.pdf',
    category: 'Geometry',
    features: 'Page /Rotate and CropBox',
  },
  'structure_form_xobject_mcid.pdf': {
    upstreamPath: 'test/pdfs/structure_form_xobject_mcid.pdf',
    category: 'Geometry',
    features: 'Tagged PDF structure / MCID in form XObject',
  },
  'xref_command_missing.pdf': {
    upstreamPath: 'test/pdfs/xref_command_missing.pdf',
    category: 'Geometry',
    features: 'Cross-reference table edge case',
  },
};

export const PDFJS_PARITY_CATEGORIES: readonly PdfjsParityCategory[] = [
  'Shadings',
  'Patterns',
  'SMask/Blend',
  'Codecs/Masks',
  'Fonts/CJK',
  'Forms/Annotations',
  'Geometry',
];

const DEFAULT_PDFJS_DPI = 110;
const DEFAULT_PDFJS_MAX_PAGES = 2;

export interface PdfjsCategorySsimRow {
  readonly category: PdfjsParityCategory;
  readonly documents: number;
  readonly pagesCompared: number;
  readonly meanSsim: number | null;
  readonly minSsim: number | null;
}

export interface PdfjsBaselineJson {
  readonly suite: 'pdfjs';
  readonly upstreamRepo: string;
  readonly upstreamCommit: string;
  readonly upstreamLicense: string;
  readonly dpi: number;
  readonly maxPages: number;
  readonly generatedAt: string;
  readonly meanSsim: number | null;
  readonly minSsim: number | null;
  readonly pageMatches: number;
  readonly measured: number;
  readonly total: number;
  readonly byCategory: readonly PdfjsCategorySsimRow[];
  readonly documents: readonly {
    readonly label: string;
    readonly category: PdfjsParityCategory;
    readonly pageSsim?: readonly number[];
    readonly pageMatch: boolean | null;
  }[];
}

function basenameFromLabel(label: string): string {
  const slash = label.lastIndexOf('/');
  return slash >= 0 ? label.slice(slash + 1) : label;
}

export function aggregatePdfjsCategorySsim(rows: readonly VisualRow[]): readonly PdfjsCategorySsimRow[] {
  const byCat = new Map<PdfjsParityCategory, number[]>();
  for (const cat of PDFJS_PARITY_CATEGORIES) byCat.set(cat, []);

  for (const row of rows) {
    const base = basenameFromLabel(row.label);
    const meta = PDFJS_FIXTURE_META[base];
    const category = meta?.category ?? 'Geometry';
    if (row.pageSsim !== undefined) {
      const bucket = byCat.get(category)!;
      bucket.push(...row.pageSsim);
    }
  }

  return PDFJS_PARITY_CATEGORIES.map((category) => {
    const scores = byCat.get(category) ?? [];
    if (scores.length === 0) {
      return { category, documents: 0, pagesCompared: 0, meanSsim: null, minSsim: null };
    }
    const meanSsim = scores.reduce((a, b) => a + b, 0) / scores.length;
    return {
      category,
      documents: rows.filter((r) => PDFJS_FIXTURE_META[basenameFromLabel(r.label)]?.category === category).length,
      pagesCompared: scores.length,
      meanSsim: Math.round(meanSsim * 1e6) / 1e6,
      minSsim: Math.min(...scores),
    };
  });
}

export function buildPdfjsBaseline(result: VisualRunResult, dpi: number, maxPages: number): PdfjsBaselineJson {
  const byCategory = aggregatePdfjsCategorySsim(result.rows);
  const allScores = result.rows.flatMap((r) => (r.pageSsim !== undefined ? [...r.pageSsim] : []));
  const meanSsim =
    allScores.length === 0
      ? null
      : Math.round((allScores.reduce((a, b) => a + b, 0) / allScores.length) * 1e6) / 1e6;
  const minSsim = allScores.length === 0 ? null : Math.min(...allScores);

  return {
    suite: 'pdfjs',
    upstreamRepo: PDFJS_UPSTREAM_REPO,
    upstreamCommit: PDFJS_UPSTREAM_COMMIT,
    upstreamLicense: PDFJS_UPSTREAM_LICENSE,
    dpi,
    maxPages,
    generatedAt: new Date().toISOString(),
    meanSsim,
    minSsim,
    pageMatches: result.summary.pageMatches,
    measured: result.summary.measured,
    total: result.summary.total,
    byCategory,
    documents: result.rows.map((row) => {
      const base = basenameFromLabel(row.label);
      const meta = PDFJS_FIXTURE_META[base];
      return {
        label: row.label,
        category: meta?.category ?? 'Geometry',
        ...(row.pageSsim !== undefined ? { pageSsim: row.pageSsim } : {}),
        pageMatch: row.pageMatch,
      };
    }),
  };
}

export function printPdfjsSsimTable(baseline: PdfjsBaselineJson): void {
  console.log('\nPDF.js visual parity SSIM by category');
  console.log('Category'.padEnd(22) + 'Docs'.padStart(6) + 'Pages'.padStart(8) + 'meanSSIM'.padStart(12) + 'minSSIM'.padStart(12));
  for (const row of baseline.byCategory) {
    console.log(
      row.category.padEnd(22) +
        String(row.documents).padStart(6) +
        String(row.pagesCompared).padStart(8) +
        (row.meanSsim === null ? 'n/a' : row.meanSsim.toFixed(6)).padStart(12) +
        (row.minSsim === null ? 'n/a' : row.minSsim.toFixed(6)).padStart(12),
    );
  }
  console.log(
    `\nOverall: meanSsim=${baseline.meanSsim ?? 'n/a'} minSsim=${baseline.minSsim ?? 'n/a'} ` +
      `pageMatches=${baseline.pageMatches}/${baseline.measured} measured documents`,
  );
}

export async function runPdfjsParity(cliOptions: VisualParityOptions = {}): Promise<PdfjsBaselineJson> {
  const labels = pdfjsSuiteLabels();
  const dpi = cliOptions.ssimDpi ?? DEFAULT_PDFJS_DPI;
  const maxPages = cliOptions.maxPages ?? DEFAULT_PDFJS_MAX_PAGES;
  const result = await runVisualParity(labels, { ...cliOptions, ssimDpi: dpi, maxPages, files: labels });
  const baseline = buildPdfjsBaseline(result, dpi, maxPages);
  mkdirSync(join(packageRoot, '.cache'), { recursive: true });
  writeFileSync(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  return baseline;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const options = parseVisualParityArgv(argv);
  if (!existsSync(pdfjsCorpusDir)) {
    console.error(`PDF.js corpus missing: ${pdfjsCorpusDir}`);
    return 1;
  }
  const pdfs = readdirSync(pdfjsCorpusDir).filter((f) => f.endsWith('.pdf'));
  console.log(`PDFJS_PARITY corpus=${pdfs.length} commit=${PDFJS_UPSTREAM_COMMIT} dpi=${options.ssimDpi ?? DEFAULT_PDFJS_DPI} maxPages=${options.maxPages ?? DEFAULT_PDFJS_MAX_PAGES}`);

  const baseline = await runPdfjsParity(options);
  printPdfjsSsimTable(baseline);
  console.log(`Baseline written: ${baselinePath}`);
  console.log(`ODV_PDFJS_BASELINE_JSON=${JSON.stringify(baseline)}`);

  if (options.ssimFloor !== undefined && baseline.minSsim !== null && baseline.minSsim < options.ssimFloor) {
    console.error(`FAILED: min SSIM ${baseline.minSsim} < floor ${options.ssimFloor}`);
    return 1;
  }
  return 0;
}

export { pdfjsCorpusDir };

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('runPdfjsParity.ts')) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}