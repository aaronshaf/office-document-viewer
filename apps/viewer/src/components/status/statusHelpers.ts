import type {
  StatusFormatFilter,
  StatusSearch,
  StatusSortCol,
  StatusSortDir,
  StatusTab,
} from '../../router';
import styles from '../StatusPage.module.css';

export const OFFICE_FORMAT_FACTS_REPO_URL = 'https://github.com/aaronshaf/office-format-facts';

export const FORMATS = ['all', 'docx', 'odt', 'pages', 'pdf', 'xps', 'pptx', 'odp', 'key'] as const;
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

/** First · mid · last SSIM samples attached inline to a long flagship document. */
export interface DeepPageInline {
  readonly sampledPages: readonly number[];
  readonly pageSsim: readonly number[];
}

/**
 * One row of the unified Document Parity listing. Core demo documents, external open-access
 * dissertations and PDF.js fixtures share this shape; the dashboard never groups by corpus source.
 * `odvPages` / `refPages` are `null` when the upstream baseline recorded no page counts.
 * `openable === false` rows are measured but not shipped as demo files (rendered as plain text).
 */
export interface ParityDocument {
  readonly file: string;
  readonly title: string;
  readonly format: string;
  readonly odvPages: number | null;
  readonly refPages: number | null;
  readonly pageDelta: number;
  readonly pageMatch: boolean;
  readonly meanSsim: number | null;
  readonly openable?: boolean;
  readonly deepPageSamples?: DeepPageInline;
}

export interface A11yDoc {
  readonly file: string;
  readonly bodyPreservation: number | null;
  readonly readingOrderTau: number | null;
  readonly headingF1: number | null;
  readonly listF1?: number | null;
  readonly tableF1: number | null;
  readonly footnoteF1: number | null;
  readonly figurePuaClean?: boolean;
  readonly artifactFalsePositiveRate?: number;
}

/** Aggregate of the real-world (author-produced) PDF accessibility corpus, reconstructed from scratch. */
export interface RealPdfA11yCorpusSummary {
  readonly totalPdfs: number;
  readonly parsedOk: number;
  readonly inferredOk: number;
  readonly withTextLayer: number;
  readonly originallyTagged: number;
  readonly originallyUntagged: number;
  readonly puaCleanCount: number;
  readonly meanTextRetention: number | null;
  readonly totals: {
    readonly pages: number;
    readonly headings: number;
    readonly tables: number;
    readonly lists: number;
    readonly footnotes: number;
    readonly codeBlocks: number;
    readonly figures: number;
    readonly formLabels: number;
    readonly multiColumnPages: number;
    readonly artifactsFiltered: number;
  };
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

export interface ParityReport {
  readonly generatedAt?: string;
  readonly dpi?: number;
  readonly referenceTools?: { readonly soffice?: string; readonly pdftoppm?: boolean };
  readonly summary: {
    readonly total: number;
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
    readonly p95ArtifactFalsePositiveRate?: number | null;
    readonly allPuaClean?: boolean;
    readonly docs: readonly A11yDoc[];
  };
  readonly pdfA11yCorpus?: RealPdfA11yCorpusSummary;
  readonly lineRoleModel?: import('./lineRoleModelHelpers').LineRoleModelStatus;
  readonly lineRoleSeqModel?: import('./lineRoleModelHelpers').LineRoleSeqModelStatus;
  readonly wasmIslands?: readonly WasmIslandRow[];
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
  structureF1: 'status.term.structureF1',
  headings: 'status.term.headings',
  tables: 'status.term.tables',
  footnotes: 'status.term.footnotes',
} as const;

export type TermKey = keyof typeof TERM_KEYS;
export type TermResolver = (name: TermKey) => string;
