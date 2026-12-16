import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import type {
  StatusFormatFilter,
  StatusSearch,
  StatusSortCol,
  StatusSortDir,
  StatusTab,
} from '../router';
import styles from './StatusPage.module.css';
import { LanguageSelector } from './LanguageSelector';
import { GlossaryTerm, TooltipButton } from './StatusTooltip';

const FORMATS = ['all', 'docx', 'odt', 'pptx', 'odp', 'pdf'] as const;
type FormatKey = (typeof FORMATS)[number];

const VISUAL_SORT_COLS = new Set<StatusSortCol>(['title', 'pages', 'ssim']);
const A11Y_SORT_COLS = new Set<StatusSortCol>([
  'file',
  'bodyPreservation',
  'readingOrderTau',
  'headingF1',
  'tableF1',
  'footnoteF1',
]);

interface ParityDocument {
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

interface A11yDoc {
  readonly file: string;
  readonly bodyPreservation: number | null;
  readonly readingOrderTau: number | null;
  readonly headingF1: number | null;
  readonly tableF1: number | null;
  readonly footnoteF1: number | null;
  readonly figurePuaClean?: boolean;
  readonly artifactFalsePositiveRate?: number;
}

interface PdfjsCategoryRow {
  readonly category: string;
  readonly documents: number;
  readonly pagesCompared: number;
  readonly meanSsim: number | null;
  readonly minSsim: number | null;
}

interface WasmIslandRow {
  readonly id: string;
  readonly rawBytes: number;
  readonly gzipBytes: number;
  readonly brotliBytes: number;
  readonly rawBudgetBytes: number;
  readonly brotliBudgetBytes: number;
  readonly ok: boolean;
  readonly skipped: boolean;
}

interface DeepPageRow {
  readonly file: string;
  readonly format: string;
  readonly totalPages: number;
  readonly sampledPages: readonly number[];
  readonly pageSsim: readonly number[];
  readonly meanSsim: number;
}

interface ParityReport {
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

function scoreTone(v: number | null | undefined): 'good' | 'warn' | 'bad' | 'muted' {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'muted';
  if (v >= 0.85) return 'good';
  if (v >= 0.65) return 'warn';
  return 'bad';
}

function fmtScore(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return Number(v).toFixed(3);
}

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${(Number(v) * 100).toFixed(1)}%`;
}

function fmtKiB(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  return `${(bytes / 1024).toFixed(1)}`;
}

const PDFJS_CATEGORY_TOOLTIPS: Record<string, string> = {
  Shadings: 'Axial, radial, and function-based gradient and shading patterns.',
  Patterns: 'Colored and uncolored tiling patterns and paint order.',
  'SMask/Blend': 'Soft masks, knockout groups, and PDF blend modes.',
  'Codecs/Masks': 'JBIG2, JPX, and image mask / color-key fixtures.',
  'Fonts/CJK': 'Embedded fonts, CJK glyph coverage, and Type 3 outlines.',
  'Forms/Annotations': 'AcroForm fields, widgets, and annotation appearances.',
  Geometry: 'Paths, clipping, transforms, and xref edge cases.',
};

function toneClass(tone: ReturnType<typeof scoreTone>): string {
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

function fillClass(tone: ReturnType<typeof scoreTone>): string {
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

function defaultDirForCol(col: StatusSortCol): StatusSortDir {
  if (col === 'title' || col === 'file' || col === 'ssim') return 'asc';
  return 'desc';
}

function visualDefaults(): { sort: StatusSortCol; dir: StatusSortDir } {
  return { sort: 'ssim', dir: 'asc' };
}

function a11yDefaults(): { sort: StatusSortCol; dir: StatusSortDir } {
  return { sort: 'bodyPreservation', dir: 'desc' };
}

function effectiveVisualSort(search: StatusSearch): { col: StatusSortCol; dir: StatusSortDir } {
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

function effectiveA11ySort(search: StatusSearch): { col: StatusSortCol; dir: StatusSortDir } {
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

function sortNullsLast<T>(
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

function ariaSortFor(
  activeCol: StatusSortCol,
  col: StatusSortCol,
  dir: StatusSortDir,
): 'ascending' | 'descending' | 'none' {
  if (activeCol !== col) return 'none';
  return dir === 'asc' ? 'ascending' : 'descending';
}

/** Translation keys for the glossary tooltips; resolved with `term()` inside the component. */
const TERM_KEYS = {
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

export function StatusPage() {
  const { t, i18n } = useTranslation();
  const term = (name: keyof typeof TERM_KEYS): string => t(TERM_KEYS[name]);
  const search = useSearch({ from: '/status' });
  const navigate = useNavigate({ from: '/status' });
  const [report, setReport] = useState<ParityReport | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const legacyHashHandled = useRef(false);

  const tab: StatusTab = search.tab === 'a11y' ? 'a11y' : 'visual';
  const format: FormatKey =
    search.format !== undefined ? search.format : 'all';

  const visualSort = effectiveVisualSort(search);
  const a11ySort = effectiveA11ySort(search);

  useEffect(() => {
    if (legacyHashHandled.current || search.tab !== undefined) return;
    try {
      const h = (window.location.hash || '').replace(/^#/, '').toLowerCase();
      if (h === 'a11y' || h === 'accessibility') {
        legacyHashHandled.current = true;
        const next = buildStatusSearch({
          tab: 'a11y',
          format: 'all',
          ...a11yDefaults(),
        });
        void navigate({
          to: '/status',
          search: () => next,
          replace: true,
        });
        const path = window.location.pathname;
        const qs = window.location.search;
        window.history.replaceState(null, '', `${path}${qs}`);
      }
    } catch {
      /* ignore */
    }
  }, [navigate, search.tab]);

  useEffect(() => {
    let cancelled = false;
    const url = `${import.meta.env.BASE_URL}status/parity-report.json`;
    fetch(url, { cache: 'no-store' })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<ParityReport>;
      })
      .then((data) => {
        if (!cancelled) {
          setReport(data);
          setLoadError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const go = useCallback(
    (state: { tab: StatusTab; format: FormatKey; sort: StatusSortCol; dir: StatusSortDir }) => {
      void navigate({
        to: '/status',
        search: () => buildStatusSearch(state),
      });
    },
    [navigate],
  );

  const setTab = useCallback(
    (next: StatusTab) => {
      if (next === tab) return;
      if (next === 'a11y') {
        go({ tab: 'a11y', format: 'all', ...a11yDefaults() });
      } else {
        go({ tab: 'visual', format, ...visualDefaults() });
      }
    },
    [format, go, tab],
  );

  const onFormatClick = useCallback(
    (f: FormatKey) => {
      go({
        tab: 'visual',
        format: f,
        sort: visualSort.col,
        dir: visualSort.dir,
      });
    },
    [go, visualSort],
  );

  const onSortClick = useCallback(
    (table: 'visual' | 'a11y', col: StatusSortCol) => {
      const active = table === 'visual' ? visualSort : a11ySort;
      const dir: StatusSortDir =
        active.col === col ? (active.dir === 'asc' ? 'desc' : 'asc') : defaultDirForCol(col);
      if (table === 'visual') {
        go({ tab: 'visual', format, sort: col, dir });
      } else {
        go({ tab: 'a11y', format: 'all', sort: col, dir });
      }
    },
    [a11ySort, format, go, visualSort],
  );

  const onTabsKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') {
        return;
      }
      e.preventDefault();
      const next: StatusTab =
        e.key === 'Home' ? 'visual' : e.key === 'End' ? 'a11y' : tab === 'visual' ? 'a11y' : 'visual';
      setTab(next);
      const el = tabsRef.current?.querySelector<HTMLElement>(`#tab-${next}`);
      el?.focus();
    },
    [setTab, tab],
  );

  const docs = useMemo(
    () => (Array.isArray(report?.documents) ? report.documents : []),
    [report],
  );

  const visualRows = useMemo(() => {
    let rows = docs.filter(
      (d) => format === 'all' || String(d.format || '').toLowerCase() === format,
    );
    const { col, dir } = visualSort;
    if (col === 'title') {
      rows = [...rows].sort((a, b) => a.title.localeCompare(b.title) * (dir === 'asc' ? 1 : -1));
    } else if (col === 'pages') {
      rows = [...rows].sort(
        (a, b) => (Math.abs(a.pageDelta) - Math.abs(b.pageDelta)) * (dir === 'asc' ? 1 : -1),
      );
    } else {
      rows = sortNullsLast(rows, dir, (d) => d.meanSsim);
    }
    return rows;
  }, [docs, format, visualSort]);

  const formatCounts = useMemo(() => {
    const counts: Record<string, number> = { all: docs.length };
    for (const d of docs) {
      const fmt = String(d.format || '').toLowerCase();
      counts[fmt] = (counts[fmt] || 0) + 1;
    }
    return counts;
  }, [docs]);

  const titleByFile = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of docs) map.set(d.file, d.title);
    return map;
  }, [docs]);

  const a11yRows = useMemo(() => {
    const bench = report?.pdfA11yBenchmark;
    if (!bench || !Array.isArray(bench.docs)) return [];
    const { col, dir } = a11ySort;
    let rows = [...bench.docs];
    if (col === 'file') {
      rows.sort((a, b) => a.file.localeCompare(b.file) * (dir === 'asc' ? 1 : -1));
    } else {
      rows = sortNullsLast(rows, dir, (d) => d[col as keyof A11yDoc] as number | null);
    }
    return rows;
  }, [a11ySort, report]);

  const favicon = `${import.meta.env.BASE_URL}favicon.svg`;
  const visualCount = docs.length;
  const a11yCount = report?.pdfA11yBenchmark?.docs?.length ?? 0;

  const footerParts = useMemo(() => {
    if (!report) return [];
    const parts: string[] = [];
    if (report.generatedAt) {
      try {
        parts.push(
          t('status.updated', {
            date: new Date(report.generatedAt).toLocaleDateString(i18n.language, {
              year: 'numeric',
              month: 'short',
              day: 'numeric',
            }),
          }),
        );
      } catch {
        /* ignore */
      }
    }
    if (report.facts?.upstreamCommit) {
      parts.push(t('status.factsAt', { sha: report.facts.upstreamCommit.slice(0, 7) }));
    }
    if (report.referenceTools?.soffice) parts.push(report.referenceTools.soffice);
    if (report.referenceTools?.pdftoppm) parts.push('Poppler');
    return parts;
  }, [report, t, i18n.language]);

  const emptyMsg =
    loadError !== null
      ? t('status.loadError', { error: loadError })
      : report === null
        ? t('status.loading')
        : null;

  function renderVisualSummary() {
    if (!report) return null;
    const s = report.summary;
    const facts = report.facts;
    const meanSsim = s.meanSsim ?? null;
    const allMatched = s.pageMatches === s.measured;
    return (
      <>
        <div className={styles.stat}>
          <div className={styles.statLabel}>
            {t('status.meanVisual')}{' '}
            <GlossaryTerm label="SSIM" definition={term('ssim')} />
          </div>
          <div className={`${styles.statValue} ${toneClass(scoreTone(meanSsim))}`}>
            {fmtScore(meanSsim)}
          </div>
          <div className={styles.statSub}>
            {t('status.documentsDpi', { n: s.measured, dpi: report.dpi })}
          </div>
        </div>
        <div className={styles.stat}>
          <div className={styles.statLabel}>
            <GlossaryTerm label={t('status.exactPageMatches')} definition={term('pages')} />
          </div>
          <div className={`${styles.statValue}${allMatched ? ` ${styles.toneGood}` : ''}`}>
            {s.pageMatches} / {s.measured}
          </div>
          <div className={styles.statSub}>
            {t('status.vsReferences')}{' '}
            <GlossaryTerm label="LibreOffice" definition={term('libreoffice')} />{' '}
            &amp;{' '}
            <GlossaryTerm label="Poppler" definition={term('poppler')} />
          </div>
        </div>
        <div className={styles.stat}>
          <div className={styles.statLabel}>
            <GlossaryTerm label={t('status.specConformance')} definition={term('specFacts')} />
          </div>
          <div className={`${styles.statValue} ${styles.toneGood}`}>
            {facts.vectorsPassed} / {facts.vectorsTotal}
          </div>
          <div className={styles.statSub}>
            {t('status.factsVerified', {
              mapped: facts.factsMapped.toLocaleString(i18n.language),
              total: facts.factsTotal.toLocaleString(i18n.language),
            })}
          </div>
        </div>
      </>
    );
  }

  function renderA11ySummary() {
    const bench = report?.pdfA11yBenchmark;
    if (!bench) return null;
    const puaCleanCount = bench.docs.filter((d) => d.figurePuaClean === true).length;
    const fprOk =
      bench.maxArtifactFalsePositiveRate !== null &&
      bench.maxArtifactFalsePositiveRate <= 0.002;
    return (
      <>
        <div className={styles.stat}>
          <div className={styles.statLabel}>
            <GlossaryTerm label={t('status.meanBodyRecall')} definition={term('bodyRecall')} />
          </div>
          <div className={`${styles.statValue} ${toneClass(scoreTone(bench.meanBodyPreservation))}`}>
            {fmtPct(bench.meanBodyPreservation)}
          </div>
          <div className={styles.statSub}>{t('status.untaggedRecall', { n: bench.measuredDocs })}</div>
        </div>
        <div className={styles.stat}>
          <div className={styles.statLabel}>
            <GlossaryTerm label={t('status.artifactFalsePositives')} definition={term('artifactFpr')} />
          </div>
          <div className={`${styles.statValue} ${fprOk ? styles.toneGood : styles.toneBad}`}>
            {fmtPct(bench.maxArtifactFalsePositiveRate)}
          </div>
          <div className={styles.statSub}>{t('status.maxAcrossCorpus')}</div>
        </div>
        <div className={styles.stat}>
          <div className={styles.statLabel}>
            <GlossaryTerm label={t('status.puaClean')} definition={term('pua')} />
          </div>
          <div
            className={`${styles.statValue} ${bench.allPuaClean ? styles.toneGood : styles.toneBad}`}
          >
            {puaCleanCount} / {bench.measuredDocs}
          </div>
          <div className={styles.statSub}>{t('status.zeroPuaLeaks')}</div>
        </div>
      </>
    );
  }

  function sortIndicator(active: StatusSortCol, col: StatusSortCol, dir: StatusSortDir) {
    if (active !== col) return null;
    return dir === 'asc' ? '↑' : '↓';
  }

  function renderPdfjsParitySection() {
    const pdfjs = report?.pdfjsParity;
    if (!pdfjs || !Array.isArray(pdfjs.byCategory) || pdfjs.byCategory.length === 0) return null;
    const caption = t(
      'status.pdfjsParity.caption',
      'PDF.js visual parity by upstream fixture category (Apache-2.0 corpus)',
    );
    return (
      <section className={styles.telemetrySection} aria-labelledby="pdfjs-parity-heading">
        <h2 className={styles.sectionHeading} id="pdfjs-parity-heading">
          {t('status.pdfjsParity.title', 'PDF.js Visual Parity (32 Apache-2.0 Fixtures)')}
        </h2>
        <p className={styles.sectionSub}>
          {t('status.pdfjsParity.lede', {
            defaultValue: 'Mean SSIM vs Poppler reference · {{license}} · commit {{sha}}',
            license: pdfjs.upstreamLicense,
            sha: pdfjs.upstreamCommit.slice(0, 7),
          })}
        </p>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="visually-hidden">{caption}</caption>
            <thead>
              <tr>
                <th scope="col">{t('status.pdfjsParity.colCategory', 'Category')}</th>
                <th scope="col" className={styles.num}>
                  {t('status.pdfjsParity.colDocs', 'Docs')}
                </th>
                <th scope="col" className={styles.num}>
                  <GlossaryTerm label="SSIM" definition={term('ssim')} />
                </th>
                <th scope="col" className={styles.num}>
                  {t('status.pdfjsParity.colMin', 'Min SSIM')}
                </th>
              </tr>
            </thead>
            <tbody>
              {pdfjs.byCategory.map((row) => {
                const tip = PDFJS_CATEGORY_TOOLTIPS[row.category] ?? row.category;
                const tone = scoreTone(row.meanSsim);
                return (
                  <tr key={row.category}>
                    <td>
                      <GlossaryTerm label={row.category} definition={tip} />
                    </td>
                    <td className={`${styles.num} ${styles.toneMuted}`}>{row.documents}</td>
                    <td className={`${styles.num} ${toneClass(tone)}`}>{fmtScore(row.meanSsim)}</td>
                    <td className={`${styles.num} ${toneClass(scoreTone(row.minSsim))}`}>
                      {fmtScore(row.minSsim)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    );
  }

  function renderSpecFactsSection() {
    const facts = report?.facts;
    const by = facts?.byStatus;
    const suites = Array.isArray(facts?.suites) ? facts.suites : [];
    const validBy =
      by !== undefined &&
      [by.implemented, by.partial, by.unimplemented].every((n) => Number.isFinite(n) && n >= 0);
    if (!facts || (!validBy && suites.length === 0)) return null;
    const total = validBy ? by.implemented + by.partial + by.unimplemented : 0;
    const fmt = (n: number) => n.toLocaleString(i18n.language);
    const pct = (n: number) => (total > 0 ? (n / total) * 100 : 0);
    const segments = validBy
      ? ([
          { key: 'implemented', n: by.implemented, fill: styles.fillGood, tone: styles.toneGood, label: t('status.specFacts.implemented'), tip: term('factsImplemented') },
          { key: 'partial', n: by.partial, fill: styles.fillWarn, tone: styles.toneWarn, label: t('status.specFacts.partial'), tip: term('factsPartial') },
          { key: 'unimplemented', n: by.unimplemented, fill: styles.fillBad, tone: styles.toneBad, label: t('status.specFacts.unimplemented'), tip: term('factsUnimplemented') },
        ] as const)
      : [];
    return (
      <section
        className={styles.telemetrySection}
        aria-labelledby="spec-facts-heading"
        data-testid="spec-facts-conformance"
      >
        <h2 className={styles.sectionHeading} id="spec-facts-heading">
          <GlossaryTerm label={t('status.specFacts.title')} definition={term('specFacts')} />
        </h2>
        <p className={styles.sectionSub}>
          {t('status.specFacts.lede', {
            passed: facts.vectorsPassed,
            total: facts.vectorsTotal,
          })}
        </p>
        {validBy && (
          <div className={styles.factsBlock}>
            <div
              className={styles.factsBar}
              role="img"
              aria-label={t('status.specFacts.barLabel', {
                implemented: fmt(by.implemented),
                partial: fmt(by.partial),
                unimplemented: fmt(by.unimplemented),
              })}
            >
              {segments.map((seg) =>
                seg.n > 0 ? (
                  <span
                    key={seg.key}
                    className={`${styles.factsBarSegment} ${seg.fill}`}
                    style={{ width: `${pct(seg.n)}%` }}
                  />
                ) : null,
              )}
            </div>
            <ul className={styles.factsLegend}>
              {segments.map((seg) => (
                <li key={seg.key} className={styles.factsLegendItem}>
                  <span className={`${styles.factsSwatch} ${seg.fill}`} aria-hidden="true" />
                  <GlossaryTerm label={seg.label} definition={seg.tip} />
                  <span className={`${styles.factsCount} ${seg.tone}`}>{fmt(seg.n)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        {suites.length > 0 && (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <caption className="visually-hidden">{t('status.specFacts.caption')}</caption>
              <thead>
                <tr>
                  <th scope="col">
                    <GlossaryTerm label={t('status.specFacts.colSuite')} definition={term('factsSuites')} />
                  </th>
                  <th scope="col" className={styles.num}>
                    {t('status.specFacts.colPassed')}
                  </th>
                  <th scope="col" className={styles.num}>
                    {t('status.specFacts.colTotal')}
                  </th>
                </tr>
              </thead>
              <tbody>
                {suites.map((suite) => (
                  <tr key={suite.name}>
                    <th scope="row" className={styles.suiteName}>
                      {suite.name}
                    </th>
                    <td
                      className={`${styles.num} ${suite.passed === suite.total ? styles.toneGood : styles.toneWarn}`}
                    >
                      {fmt(suite.passed)}
                    </td>
                    <td className={`${styles.num} ${styles.toneMuted}`}>{fmt(suite.total)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    );
  }

  function renderDeepPageSection() {
    const rows = report?.deepPageSamples;
    if (!rows || rows.length === 0) return null;
    const ssimDef = term('ssim');
    return (
      <section className={styles.telemetrySection} aria-labelledby="deep-page-heading">
        <h2 className={styles.sectionHeading} id="deep-page-heading">
          {t('status.deepPages.title', 'Deep-Page Book Parity (first · mid · last)')}
        </h2>
        <p className={styles.sectionSub}>
          {t(
            'status.deepPages.lede',
            'SSIM on page 1, the middle spread, and the final page of long thesis and paper fixtures.',
          )}
        </p>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="visually-hidden">
              {t('status.deepPages.caption', 'Deep-page SSIM samples for multi-page documents')}
            </caption>
            <thead>
              <tr>
                <th scope="col">{t('status.colDocument')}</th>
                <th scope="col" className={styles.num}>
                  {t('status.colPages')}
                </th>
                <th scope="col" className={styles.num}>
                  {t('status.deepPages.colFirst', 'First')}
                </th>
                <th scope="col" className={styles.num}>
                  {t('status.deepPages.colMid', 'Mid')}
                </th>
                <th scope="col" className={styles.num}>
                  {t('status.deepPages.colLast', 'Last')}
                </th>
                <th scope="col" className={styles.num}>
                  <GlossaryTerm label={t('status.colSsim')} definition={ssimDef} />
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const label = titleByFile.get(row.file) || row.file.replace(/\.[^.]+$/, '').replace(/-/g, ' ');
                const scores = row.pageSsim;
                const filePath = `/test-documents/${row.file}`;
                return (
                  <tr key={row.file}>
                    <td>
                      <Link className={styles.docLink} to="/" search={{ file: filePath }}>
                        {label}
                      </Link>{' '}
                      <span className={styles.fmtTag}>{row.format}</span>
                    </td>
                    <td className={`${styles.num} ${styles.toneMuted}`}>{row.totalPages}</td>
                    <td className={`${styles.num} ${toneClass(scoreTone(scores[0]))}`}>{fmtScore(scores[0])}</td>
                    <td className={`${styles.num} ${toneClass(scoreTone(scores[1]))}`}>{fmtScore(scores[1])}</td>
                    <td className={`${styles.num} ${toneClass(scoreTone(scores[2]))}`}>{fmtScore(scores[2])}</td>
                    <td className={`${styles.num} ${toneClass(scoreTone(row.meanSsim))}`}>
                      {fmtScore(row.meanSsim)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    );
  }

  function renderWasmIslandsSection() {
    const islands = report?.wasmIslands;
    if (!islands || islands.length === 0) return null;
    const brotliTip = t(
      'status.wasm.brotliTip',
      'Brotli-compressed transfer size (quality 11) compared to the CI brotli budget.',
    );
    const rawTip = t(
      'status.wasm.rawTip',
      'Uncompressed WebAssembly binary size compared to the CI raw budget.',
    );
    return (
      <section className={styles.telemetrySection} aria-labelledby="wasm-islands-heading">
        <h2 className={styles.sectionHeading} id="wasm-islands-heading">
          {t('status.wasm.title', 'Zero-Server WASM Island Budgets')}
        </h2>
        <p className={styles.sectionSub}>
          {t(
            'status.wasm.lede',
            'Client-side Rust WASM modules loaded on demand; bars show Brotli size vs CI ceiling.',
          )}
        </p>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="visually-hidden">
              {t('status.wasm.caption', 'WASM island binary sizes versus CI budgets')}
            </caption>
            <thead>
              <tr>
                <th scope="col">{t('status.wasm.colIsland', 'Island')}</th>
                <th scope="col" className={styles.num}>
                  <GlossaryTerm label={t('status.wasm.colRaw', 'Raw KiB')} definition={rawTip} />
                </th>
                <th scope="col" className={styles.num}>
                  <GlossaryTerm label={t('status.wasm.colBrotli', 'Brotli KiB')} definition={brotliTip} />
                </th>
                <th scope="col">{t('status.wasm.colBudget', 'Brotli budget')}</th>
              </tr>
            </thead>
            <tbody>
              {islands.map((island) => {
                if (island.skipped) {
                  return (
                    <tr key={island.id}>
                      <td>
                        <code className={styles.islandId}>{island.id}</code>
                      </td>
                      <td colSpan={3} className={styles.emptyState}>
                        {t('status.wasm.skipped', 'Not built (optional island)')}
                      </td>
                    </tr>
                  );
                }
                const brotliPct = Math.min(
                  100,
                  Math.round((island.brotliBytes / Math.max(1, island.brotliBudgetBytes)) * 100),
                );
                const brotliTone: ReturnType<typeof scoreTone> =
                  island.brotliBytes > island.brotliBudgetBytes
                    ? 'bad'
                    : brotliPct >= 85
                      ? 'warn'
                      : 'good';
                const rawTone: ReturnType<typeof scoreTone> =
                  island.rawBytes > island.rawBudgetBytes ? 'bad' : island.ok ? 'good' : 'warn';
                return (
                  <tr key={island.id}>
                    <td>
                      <code className={styles.islandId}>{island.id}</code>
                    </td>
                    <td className={`${styles.num} ${toneClass(rawTone)}`}>
                      {fmtKiB(island.rawBytes)} / {fmtKiB(island.rawBudgetBytes)}
                    </td>
                    <td className={`${styles.num} ${toneClass(brotliTone)}`}>
                      {fmtKiB(island.brotliBytes)} / {fmtKiB(island.brotliBudgetBytes)}
                    </td>
                    <td>
                      <span className={styles.budgetCell}>
                        <span className={styles.bar} aria-hidden="true">
                          <span
                            className={`${styles.barFill} ${fillClass(brotliTone)}`}
                            style={{ width: `${brotliPct}%` }}
                          />
                        </span>
                        <span className={styles.budgetPct}>{brotliPct}%</span>
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    );
  }

  return (
    <div className={styles.page}>
      <header className={styles.topbar}>
        <Link className={styles.brand} to="/">
          <img src={favicon} alt="" width={20} height={20} />
          <span>Office Document Viewer</span>
        </Link>
        <div className={styles.headerActions}>
          <LanguageSelector />
          <Link className={styles.backLink} to="/">
            {t('status.backToViewer')}
          </Link>
        </div>
      </header>

      <main>
        <h1 className={styles.title}>{t('status.title')}</h1>

        <div
          className={styles.tabs}
          role="tablist"
          aria-label={t('status.viewsLabel')}
          ref={tabsRef}
          onKeyDown={onTabsKeyDown}
        >
          <button
            type="button"
            className={styles.tab}
            role="tab"
            id="tab-visual"
            aria-controls="panel-visual"
            aria-selected={tab === 'visual'}
            tabIndex={tab === 'visual' ? 0 : -1}
            onClick={() => setTab('visual')}
          >
            {t('status.tabVisual')}{' '}
            <span className={styles.tabCount}>{visualCount > 0 ? visualCount : ''}</span>
          </button>
          <button
            type="button"
            className={styles.tab}
            role="tab"
            id="tab-a11y"
            aria-controls="panel-a11y"
            aria-selected={tab === 'a11y'}
            tabIndex={tab === 'a11y' ? 0 : -1}
            onClick={() => setTab('a11y')}
          >
            {t('status.tabA11y')}{' '}
            <span className={styles.tabCount}>{a11yCount > 0 ? a11yCount : ''}</span>
          </button>
        </div>

        <section
          id="panel-visual"
          role="tabpanel"
          aria-labelledby="tab-visual"
          hidden={tab !== 'visual'}
        >
          <div className={styles.summaryBar} role="group" aria-label={t('status.visualSummaryLabel')}>
            {renderVisualSummary()}
          </div>
          <div className={styles.toolbar}>
            <div className={styles.filters} role="group" aria-label={t('status.filterFormat')}>
              {FORMATS.filter((f) => f === 'all' || (formatCounts[f] ?? 0) > 0).map((f) => {
                const label = f === 'all' ? t('status.all') : f.toUpperCase();
                const pressed = format === f;
                return (
                  <button
                    key={f}
                    type="button"
                    className={styles.filterBtn}
                    aria-pressed={pressed}
                    onClick={() => onFormatClick(f)}
                  >
                    {label} <span className={styles.tabCount}>{formatCounts[f] ?? 0}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <caption className="visually-hidden">{t('status.captionVisual')}</caption>
              <thead>
                <tr>
                  <th scope="col" aria-sort={ariaSortFor(visualSort.col, 'title', visualSort.dir)}>
                    <button type="button" className={styles.sortBtn} onClick={() => onSortClick('visual', 'title')}>
                      {t('status.colDocument')}{' '}
                      <span aria-hidden="true">{sortIndicator(visualSort.col, 'title', visualSort.dir)}</span>
                    </button>
                  </th>
                  <th scope="col">{t('status.colFormat')}</th>
                  <th
                    scope="col"
                    className={styles.num}
                    aria-sort={ariaSortFor(visualSort.col, 'pages', visualSort.dir)}
                  >
                    <TooltipButton
                      type="button"
                      className={styles.sortBtn}
                      tooltip={term('pages')}
                      onClick={() => onSortClick('visual', 'pages')}
                    >
                      {t('status.colPages')}{' '}
                      <span aria-hidden="true">{sortIndicator(visualSort.col, 'pages', visualSort.dir)}</span>
                    </TooltipButton>
                  </th>
                  <th
                    scope="col"
                    className={styles.num}
                    aria-sort={ariaSortFor(visualSort.col, 'ssim', visualSort.dir)}
                  >
                    <TooltipButton
                      type="button"
                      className={styles.sortBtn}
                      tooltip={term('ssim')}
                      onClick={() => onSortClick('visual', 'ssim')}
                    >
                      {t('status.colSsim')}{' '}
                      <span aria-hidden="true">{sortIndicator(visualSort.col, 'ssim', visualSort.dir)}</span>
                    </TooltipButton>
                  </th>
                </tr>
              </thead>
              <tbody>
                {emptyMsg !== null ? (
                  <tr>
                    <td colSpan={4} className={styles.emptyState}>
                      <span role="status">{emptyMsg}</span>
                    </td>
                  </tr>
                ) : visualRows.length === 0 ? (
                  <tr>
                    <td colSpan={4} className={styles.emptyState}>
                      {t('status.noMatch')}
                    </td>
                  </tr>
                ) : (
                  visualRows.map((d) => {
                    const file = d.viewerPath || `/test-documents/${d.file}`;
                    const refTool = d.format.toUpperCase() === 'PDF' ? 'Poppler' : 'LibreOffice';
                    const isSlide = d.format.toUpperCase() === 'PPTX' || d.format.toUpperCase() === 'ODP';
                    const unit = t(isSlide ? 'status.unitSlide' : 'status.unitPage', { count: d.odvPages });
                    const pagesText = d.pageMatch
                      ? `${d.odvPages}`
                      : t('status.versus', { n: d.odvPages, m: d.refPages });
                    const deltaSign = d.pageDelta > 0 ? `+${d.pageDelta}` : `${d.pageDelta}`;
                    const pagesTitle = d.pageMatch
                      ? t('status.pagesMatch', { n: d.odvPages, unit, tool: refTool })
                      : t('status.pagesMismatch', {
                          n: d.odvPages,
                          unit,
                          ref: d.refPages,
                          tool: refTool,
                          delta: deltaSign,
                        });
                    const pagesClass = d.pageMatch ? styles.toneMuted : styles.toneWarn;
                    const tone = scoreTone(d.meanSsim);
                    const pct =
                      d.meanSsim !== null && d.meanSsim !== undefined
                        ? Math.max(0, Math.min(100, Math.round(d.meanSsim * 100)))
                        : 0;
                    return (
                      <tr key={d.file}>
                        <td>
                          <Link className={styles.docLink} to="/" search={{ file }}>
                            {d.title}
                          </Link>
                        </td>
                        <td>
                          <span className={styles.fmtTag}>{d.format.toUpperCase()}</span>
                        </td>
                        <td className={`${styles.num} ${pagesClass}`}>
                          <GlossaryTerm label={pagesText} definition={pagesTitle} subtle />
                        </td>
                        <td className={styles.num}>
                          <span className={styles.ssimCell}>
                            <span className={toneClass(tone)}>{fmtScore(d.meanSsim)}</span>
                            <span className={styles.bar} aria-hidden="true">
                              <span
                                className={`${styles.barFill} ${fillClass(tone)}`}
                                style={{ width: `${pct}%` }}
                              />
                            </span>
                          </span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          {renderPdfjsParitySection()}
          {renderDeepPageSection()}
          {renderWasmIslandsSection()}
          {renderSpecFactsSection()}
        </section>

        <section
          id="panel-a11y"
          role="tabpanel"
          aria-labelledby="tab-a11y"
          hidden={tab !== 'a11y'}
        >
          <div className={styles.summaryBar} role="group" aria-label={t('status.a11ySummaryLabel')}>
            {renderA11ySummary()}
          </div>
          <p className={styles.lede}>
            <Trans
              i18nKey="status.a11yLede"
              components={{
                lo: <GlossaryTerm definition={term('libreoffice')} />,
                code: <code />,
              }}
            />
          </p>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <caption className="visually-hidden">{t('status.captionA11y')}</caption>
              <thead>
                <tr>
                  <th scope="col" aria-sort={ariaSortFor(a11ySort.col, 'file', a11ySort.dir)}>
                    <button type="button" className={styles.sortBtn} onClick={() => onSortClick('a11y', 'file')}>
                      {t('status.colDocument')}{' '}
                      <span aria-hidden="true">{sortIndicator(a11ySort.col, 'file', a11ySort.dir)}</span>
                    </button>
                  </th>
                  <th
                    scope="col"
                    className={styles.num}
                    aria-sort={ariaSortFor(a11ySort.col, 'bodyPreservation', a11ySort.dir)}
                  >
                    <TooltipButton
                      type="button"
                      className={styles.sortBtn}
                      tooltip={term('bodyRecall')}
                      onClick={() => onSortClick('a11y', 'bodyPreservation')}
                    >
                      {t('status.colBodyRecall')}{' '}
                      <span aria-hidden="true">
                        {sortIndicator(a11ySort.col, 'bodyPreservation', a11ySort.dir)}
                      </span>
                    </TooltipButton>
                  </th>
                  <th
                    scope="col"
                    className={styles.num}
                    aria-sort={ariaSortFor(a11ySort.col, 'readingOrderTau', a11ySort.dir)}
                  >
                    <TooltipButton
                      type="button"
                      className={styles.sortBtn}
                      tooltip={term('readingOrder')}
                      onClick={() => onSortClick('a11y', 'readingOrderTau')}
                    >
                      {t('status.colReadingOrder')}{' '}
                      <span aria-hidden="true">
                        {sortIndicator(a11ySort.col, 'readingOrderTau', a11ySort.dir)}
                      </span>
                    </TooltipButton>
                  </th>
                  <th
                    scope="col"
                    className={styles.num}
                    aria-sort={ariaSortFor(a11ySort.col, 'headingF1', a11ySort.dir)}
                  >
                    <TooltipButton
                      type="button"
                      className={styles.sortBtn}
                      tooltip={term('headings')}
                      onClick={() => onSortClick('a11y', 'headingF1')}
                    >
                      {t('status.colHeadings')}{' '}
                      <span aria-hidden="true">{sortIndicator(a11ySort.col, 'headingF1', a11ySort.dir)}</span>
                    </TooltipButton>
                  </th>
                  <th
                    scope="col"
                    className={styles.num}
                    aria-sort={ariaSortFor(a11ySort.col, 'tableF1', a11ySort.dir)}
                  >
                    <TooltipButton
                      type="button"
                      className={styles.sortBtn}
                      tooltip={term('tables')}
                      onClick={() => onSortClick('a11y', 'tableF1')}
                    >
                      {t('status.colTables')}{' '}
                      <span aria-hidden="true">{sortIndicator(a11ySort.col, 'tableF1', a11ySort.dir)}</span>
                    </TooltipButton>
                  </th>
                  <th
                    scope="col"
                    className={styles.num}
                    aria-sort={ariaSortFor(a11ySort.col, 'footnoteF1', a11ySort.dir)}
                  >
                    <TooltipButton
                      type="button"
                      className={styles.sortBtn}
                      tooltip={term('footnotes')}
                      onClick={() => onSortClick('a11y', 'footnoteF1')}
                    >
                      {t('status.colFootnotes')}{' '}
                      <span aria-hidden="true">{sortIndicator(a11ySort.col, 'footnoteF1', a11ySort.dir)}</span>
                    </TooltipButton>
                  </th>
                </tr>
              </thead>
              <tbody>
                {emptyMsg !== null ? (
                  <tr>
                    <td colSpan={6} className={styles.emptyState}>
                      <span role="status">{emptyMsg}</span>
                    </td>
                  </tr>
                ) : !report?.pdfA11yBenchmark?.docs ? (
                  <tr>
                    <td colSpan={6} className={styles.emptyState}>
                      {t('status.a11yUnavailable')}
                    </td>
                  </tr>
                ) : (
                  a11yRows.map((d) => {
                    const file = `/test-documents/${d.file}`;
                    const extMatch = d.file.match(/\.([^.]+)$/);
                    const fmt = extMatch ? extMatch[1].toUpperCase() : '';
                    const label =
                      titleByFile.get(d.file) ||
                      d.file.replace(/\.(docx|odt)$/i, '').replace(/-/g, ' ');
                    const warn: string[] = [];
                    if (d.figurePuaClean === false) warn.push(t('status.flagPua'));
                    if ((d.artifactFalsePositiveRate ?? 0) > 0.002) {
                      warn.push(t('status.flagFalsePositive', { value: fmtPct(d.artifactFalsePositiveRate) }));
                    }
                    return (
                      <tr key={d.file}>
                        <td>
                          <Link className={styles.docLink} to="/" search={{ file }}>
                            {label}
                          </Link>{' '}
                          <span className={styles.fmtTag}>{fmt}</span>
                          {warn.map((w) => (
                            <span key={w} className={styles.flagWarn}>
                              {w}
                            </span>
                          ))}
                        </td>
                        <td className={`${styles.num} ${toneClass(scoreTone(d.bodyPreservation))}`}>
                          {fmtPct(d.bodyPreservation)}
                        </td>
                        <td className={`${styles.num} ${toneClass(scoreTone(d.readingOrderTau))}`}>
                          {fmtScore(d.readingOrderTau)}
                        </td>
                        <td className={`${styles.num} ${toneClass(scoreTone(d.headingF1))}`}>
                          {fmtScore(d.headingF1)}
                        </td>
                        <td className={`${styles.num} ${toneClass(scoreTone(d.tableF1))}`}>
                          {fmtScore(d.tableF1)}
                        </td>
                        <td className={`${styles.num} ${toneClass(scoreTone(d.footnoteF1))}`}>
                          {fmtScore(d.footnoteF1)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </section>

      </main>

      <footer className={styles.footer}>
        {footerParts.map((part, idx) => (
          <span key={part}>
            {idx > 0 && ' · '}
            {part === 'Poppler' ? (
              <GlossaryTerm label={part} definition={term('poppler')} />
            ) : part.startsWith('LibreOffice') ? (
              <GlossaryTerm label={part} definition={term('libreoffice')} />
            ) : (
              part
            )}
          </span>
        ))}
        <span>
          {footerParts.length > 0 && ' · '}
          <a
            className={styles.footerLink}
            href="https://github.com/aaronshaf/office-document-viewer"
            target="_blank"
            rel="noopener noreferrer"
          >
            GitHub
          </a>
        </span>
      </footer>
    </div>
  );
}
