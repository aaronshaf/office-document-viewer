import type {
  StatusFormatFilter,
  StatusSearch,
  StatusSortCol,
  StatusSortDir,
  StatusTab,
} from '../../router';
import styles from '../StatusPage.module.css';

export const FORMATS = ['all', 'docx', 'odt', 'pptx', 'odp', 'pdf'] as const;
export type FormatKey = (typeof FORMATS)[number];

export const VISUAL_SORT_COLS = new Set<StatusSortCol>(['title', 'pages', 'ssim']);
export const A11Y_SORT_COLS = new Set<StatusSortCol>([
  'file',
  'bodyPreservation',
  'readingOrderTau',
  'headingF1',
  'tableF1',
  'footnoteF1',
]);

export interface ParityDocument {
  readonly file: string;
  readonly title: string;
  readonly format: string;
  readonly viewerPath?: string;
  readonly odvPages: number;
  readonly refPages: number;
  readonly pageDelta: number;
  readonly pageMatch: boolean;
  readonly meanSsim: number | null;
}

export interface A11yDoc {
  readonly file: string;
  readonly bodyPreservation: number | null;
  readonly readingOrderTau: number | null;
  readonly headingF1: number | null;
  readonly tableF1: number | null;
  readonly footnoteF1: number | null;
  readonly figurePuaClean?: boolean;
  readonly artifactFalsePositiveRate?: number;
}

export interface PdfjsCategoryRow {
  readonly category: string;
  readonly documents: number;
  readonly pagesCompared: number;
  readonly meanSsim: number | null;
  readonly minSsim: number | null;
}

export interface WasmIslandRow {
  readonly id: string;
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly brotliBytes: number;
  readonly rawBudgetBytes: number;
  readonly brotliBudgetBytes: number;
  readonly ok: boolean;
  readonly skipped: boolean;
}

export interface DeepPageRow {
  readonly file: string;
  readonly format: string;
  readonly totalPages: number;
  readonly sampledPages: readonly number[];
  readonly pageSsim: readonly number[];
  readonly meanSsim: number;
}

export interface ExternalDissertationFormatRow {
  readonly format: string;
  readonly total: number;
  readonly parseOk: number;
  readonly irClean: number;
  readonly ssimMeasured: number;
  readonly exactPageMatches: number;
  readonly meanSsim: number | null;
  readonly minSsim: number | null;
}

export interface ExternalDissertationsSummary {
  readonly generatedAt: string;
  readonly total: number;
  readonly parsedOk: number;
  readonly irClean: number;
  readonly ssimMeasured: number;
  readonly exactPageMatches: number;
  readonly meanSsim: number | null;
  readonly minSsim: number | null;
  readonly licenses: readonly string[];
  readonly byFormat: readonly ExternalDissertationFormatRow[];
}

export interface ParityReport {
  readonly generatedAt?: string;
  readonly dpi?: number;
  readonly referenceTools?: { readonly soffice?: string; readonly pdftoppm?: boolean };
  readonly summary: {
    readonly measured: number;
    readonly pageMatches: number;
    readonly meanSsim: number | null;
  };
  readonly facts: {
    readonly upstreamCommit?: string;
    readonly vectorsPassed: number;
    readonly vectorsTotal: number;
    readonly factsMapped: number;
    readonly factsTotal: number;
    /** Optional per-status fact counts (office-format-facts implementation status). */
    readonly byStatus?: {
      readonly implemented: number;
      readonly partial: number;
      readonly unimplemented: number;
    };
    /** Optional per-suite conformance-vector results. */
    readonly suites?: readonly { readonly name: string; readonly passed: number; readonly total: number }[];
  };
  readonly documents?: readonly ParityDocument[];
  readonly pdfA11yBenchmark?: {
    readonly measuredDocs: number;
    readonly meanBodyPreservation: number | null;
    readonly maxArtifactFalsePositiveRate: number | null;
    readonly allPuaClean?: boolean;
    readonly docs: readonly A11yDoc[];
  };
  readonly externalDissertations?: ExternalDissertationsSummary;
  readonly pdfjsParity?: {
    readonly meanSsim: number | null;
    readonly minSsim: number | null;
    readonly total: number;
    readonly pageMatches: number;
    readonly upstreamCommit: string;
    readonly upstreamLicense: string;
    readonly byCategory: readonly PdfjsCategoryRow[];
  };
  readonly wasmIslands?: readonly WasmIslandRow[];
  readonly deepPageSamples?: readonly DeepPageRow[];
}

export type ScoreTone = 'good' | 'warn' | 'bad' | 'muted';

export function scoreTone(v: number | null | undefined): ScoreTone {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'muted';
  if (v >= 0.85) return 'good';
  if (v >= 0.65) return 'warn';
  return 'bad';
}

export function fmtScore(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return Number(v).toFixed(3);
}

export function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${(Number(v) * 100).toFixed(1)}%`;
}

export function fmtKiB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  return `${(bytes / 1024).toFixed(1)}`;
}

export const PDFJS_CATEGORY_TOOLTIPS: Record<string, string> = {
  Shadings: 'Axial, radial, and function-based gradient and shading patterns.',
  Patterns: 'Colored and uncolored tiling patterns and paint order.',
  'SMask/Blend': 'Soft masks, knockout groups, and PDF blend modes.',
  'Codecs/Masks': 'JBIG2, JPX, and image mask / color-key fixtures.',
  'Fonts/CJK': 'Embedded fonts, CJK glyph coverage, and Type 3 outlines.',
  'Forms/Annotations': 'AcroForm fields, widgets, and annotation appearances.',
  Geometry: 'Paths, clipping, transforms, and xref edge cases.',
};

export function toneClass(tone: ScoreTone): string {
  switch (tone) {
    case 'good':
      return styles.toneGood ?? '';
    case 'warn':
      return styles.toneWarn ?? '';
    case 'bad':
      return styles.toneBad ?? '';
    default:
      return styles.toneMuted ?? '';
  }
}

export function fillClass(tone: ScoreTone): string {
  switch (tone) {
    case 'good':
      return styles.fillGood ?? '';
    case 'warn':
      return styles.fillWarn ?? '';
    case 'bad':
      return styles.fillBad ?? '';
    default:
      return '';
  }
}

export function defaultDirForCol(col: StatusSortCol): StatusSortDir {
  if (col === 'title' || col === 'file' || col === 'ssim') return 'asc';
  return 'desc';
}

export function visualDefaults(): { sort: StatusSortCol; dir: StatusSortDir } {
  return { sort: 'ssim', dir: 'asc' };
}

export function a11yDefaults(): { sort: StatusSortCol; dir: StatusSortDir } {
  return { sort: 'bodyPreservation', dir: 'desc' };
}

export function effectiveVisualSort(search: StatusSearch): { col: StatusSortCol; dir: StatusSortDir } {
  const defaults = visualDefaults();
  const col =
    search.sort !== undefined && VISUAL_SORT_COLS.has(search.sort) ? search.sort : defaults.sort;
  const dir =
    search.dir !== undefined && (search.dir === 'asc' || search.dir === 'desc')
      ? search.dir
      : col === defaults.sort
        ? defaults.dir
        : defaultDirForCol(col);
  return { col, dir };
}

export function effectiveA11ySort(search: StatusSearch): { col: StatusSortCol; dir: StatusSortDir } {
  const defaults = a11yDefaults();
  const col =
    search.sort !== undefined && A11Y_SORT_COLS.has(search.sort) ? search.sort : defaults.sort;
  const dir =
    search.dir !== undefined && (search.dir === 'asc' || search.dir === 'desc')
      ? search.dir
      : col === defaults.sort
        ? defaults.dir
        : defaultDirForCol(col);
  return { col, dir };
}

/** Builds canonical URL search params, omitting tab/format/sort defaults. */
export function buildStatusSearch(next: {
  tab: StatusTab;
  format: FormatKey;
  sort: StatusSortCol;
  dir: StatusSortDir;
}): StatusSearch {
  const visualDef = visualDefaults();
  const a11yDef = a11yDefaults();

  if (next.tab === 'a11y') {
    const sortPart =
      next.sort !== a11yDef.sort || next.dir !== a11yDef.dir
        ? { sort: next.sort, dir: next.dir }
        : {};
    return { tab: 'a11y', ...sortPart };
  }

  return {
    ...(next.format !== 'all' ? { format: next.format as StatusFormatFilter } : {}),
    ...(next.sort !== visualDef.sort || next.dir !== visualDef.dir
      ? { sort: next.sort, dir: next.dir }
      : {}),
  };
}

export function sortNullsLast<T>(
  rows: T[],
  dir: StatusSortDir,
  valueOf: (row: T) => number | null | undefined,
): T[] {
  const factor = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const va = valueOf(a);
    const vb = valueOf(b);
    const hasA = va !== null && va !== undefined && Number.isFinite(va);
    const hasB = vb !== null && vb !== undefined && Number.isFinite(vb);
    if (!hasA && !hasB) return 0;
    if (!hasA) return 1;
    if (!hasB) return -1;
    return (va - vb) * factor;
  });
}

export function ariaSortFor(
  activeCol: StatusSortCol,
  col: StatusSortCol,
  dir: StatusSortDir,
): 'ascending' | 'descending' | 'none' {
  if (activeCol !== col) return 'none';
  return dir === 'asc' ? 'ascending' : 'descending';
}

export function sortIndicator(active: StatusSortCol, col: StatusSortCol, dir: StatusSortDir): string | null {
  if (active !== col) return null;
  return dir === 'asc' ? '↑' : '↓';
}

/** Translation keys for the glossary tooltips; resolved with `term()` inside the page. */
export const TERM_KEYS = {
  ssim: 'status.term.ssim',
  pages: 'status.term.pages',
  libreoffice: 'status.term.libreoffice',
  poppler: 'status.term.poppler',
  specFacts: 'status.term.specFacts',
  factsImplemented: 'status.term.factsImplemented',
  factsPartial: 'status.term.factsPartial',
  factsUnimplemented: 'status.term.factsUnimplemented',
  factsSuites: 'status.term.factsSuites',
  bodyRecall: 'status.term.bodyRecall',
  artifactFpr: 'status.term.artifactFpr',
  pua: 'status.term.pua',
  readingOrder: 'status.term.readingOrder',
  headings: 'status.term.headings',
  tables: 'status.term.tables',
  footnotes: 'status.term.footnotes',
} as const;

export type TermKey = keyof typeof TERM_KEYS;
export type TermResolver = (name: TermKey) => string;
