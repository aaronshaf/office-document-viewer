import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  StatusFormatFilter,
  StatusSearch,
  StatusSortCol,
  StatusSortDir,
  StatusTab,
} from '../router';
import styles from './StatusPage.module.css';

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
  };
  readonly documents?: readonly ParityDocument[];
  readonly pdfA11yBenchmark?: {
    readonly measuredDocs: number;
    readonly meanBodyPreservation: number | null;
    readonly maxArtifactFalsePositiveRate: number | null;
    readonly allPuaClean?: boolean;
    readonly docs: readonly A11yDoc[];
  };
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

export function StatusPage() {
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
          `Updated ${new Date(report.generatedAt).toLocaleDateString(undefined, {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
          })}`,
        );
      } catch {
        /* ignore */
      }
    }
    if (report.facts?.upstreamCommit) {
      parts.push(`facts @ ${report.facts.upstreamCommit.slice(0, 7)}`);
    }
    if (report.referenceTools?.soffice) parts.push(report.referenceTools.soffice);
    if (report.referenceTools?.pdftoppm) parts.push('Poppler');
    return parts;
  }, [report]);

  const emptyMsg =
    loadError !== null
      ? `Could not load status report (${loadError}).`
      : report === null
        ? 'Loading report…'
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
          <div className={styles.statLabel}>Mean Visual SSIM</div>
          <div className={`${styles.statValue} ${toneClass(scoreTone(meanSsim))}`}>
            {fmtScore(meanSsim)}
          </div>
          <div className={styles.statSub}>
            {s.measured} documents · {report.dpi} DPI
          </div>
        </div>
        <div className={styles.stat}>
          <div className={styles.statLabel}>Exact Page Matches</div>
          <div className={`${styles.statValue}${allMatched ? ` ${styles.toneGood}` : ''}`}>
            {s.pageMatches} / {s.measured}
          </div>
          <div className={styles.statSub}>vs. LibreOffice &amp; Poppler</div>
        </div>
        <div className={styles.stat}>
          <div className={styles.statLabel}>Spec Conformance</div>
          <div className={`${styles.statValue} ${styles.toneGood}`}>
            {facts.vectorsPassed} / {facts.vectorsTotal}
          </div>
          <div className={styles.statSub}>
            {facts.factsMapped.toLocaleString()} / {facts.factsTotal.toLocaleString()} facts verified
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
          <div className={styles.statLabel}>Mean Body Recall</div>
          <div className={`${styles.statValue} ${toneClass(scoreTone(bench.meanBodyPreservation))}`}>
            {fmtPct(bench.meanBodyPreservation)}
          </div>
          <div className={styles.statSub}>{bench.measuredDocs} untagged PDFs · 4-gram recall</div>
        </div>
        <div className={styles.stat}>
          <div className={styles.statLabel}>Artifact False Positives</div>
          <div className={`${styles.statValue} ${fprOk ? styles.toneGood : styles.toneBad}`}>
            {fmtPct(bench.maxArtifactFalsePositiveRate)}
          </div>
          <div className={styles.statSub}>max across corpus (0 body text dropped)</div>
        </div>
        <div className={styles.stat}>
          <div className={styles.statLabel}>PUA Clean</div>
          <div
            className={`${styles.statValue} ${bench.allPuaClean ? styles.toneGood : styles.toneBad}`}
          >
            {puaCleanCount} / {bench.measuredDocs}
          </div>
          <div className={styles.statSub}>zero private-use glyph leaks</div>
        </div>
      </>
    );
  }

  function sortIndicator(active: StatusSortCol, col: StatusSortCol, dir: StatusSortDir) {
    if (active !== col) return null;
    return dir === 'asc' ? '↑' : '↓';
  }

  return (
    <main className={styles.page}>
      <header className={styles.topbar}>
        <Link className={styles.brand} to="/">
          <img src={favicon} alt="" width={20} height={20} />
          <span>Office Document Viewer</span>
        </Link>
        <Link className={styles.backLink} to="/">
          &larr; Open Viewer
        </Link>
      </header>

      <h1 className={styles.title}>Status</h1>

      <div
        className={styles.tabs}
        role="tablist"
        aria-label="Status views"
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
          Visual Parity{' '}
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
          PDF Accessibility{' '}
          <span className={styles.tabCount}>{a11yCount > 0 ? a11yCount : ''}</span>
        </button>
      </div>

      <section
        id="panel-visual"
        role="tabpanel"
        aria-labelledby="tab-visual"
        className={tab !== 'visual' ? styles.panelHidden : undefined}
      >
        <div className={styles.summaryBar} aria-label="Visual parity summary">
          {renderVisualSummary()}
        </div>
        <div className={styles.toolbar}>
          <div className={styles.filters} role="group" aria-label="Filter by format">
            {FORMATS.filter((f) => f === 'all' || (formatCounts[f] ?? 0) > 0).map((f) => {
              const label = f === 'all' ? 'All' : f.toUpperCase();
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
            <thead>
              <tr>
                <th scope="col" aria-sort={ariaSortFor(visualSort.col, 'title', visualSort.dir)}>
                  <button type="button" className={styles.sortBtn} onClick={() => onSortClick('visual', 'title')}>
                    Document{' '}
                    <span aria-hidden="true">{sortIndicator(visualSort.col, 'title', visualSort.dir)}</span>
                  </button>
                </th>
                <th scope="col">Format</th>
                <th
                  scope="col"
                  className={styles.num}
                  aria-sort={ariaSortFor(visualSort.col, 'pages', visualSort.dir)}
                >
                  <button type="button" className={styles.sortBtn} onClick={() => onSortClick('visual', 'pages')}>
                    Pages{' '}
                    <span aria-hidden="true">{sortIndicator(visualSort.col, 'pages', visualSort.dir)}</span>
                  </button>
                </th>
                <th
                  scope="col"
                  className={styles.num}
                  aria-sort={ariaSortFor(visualSort.col, 'ssim', visualSort.dir)}
                >
                  <button type="button" className={styles.sortBtn} onClick={() => onSortClick('visual', 'ssim')}>
                    SSIM{' '}
                    <span aria-hidden="true">{sortIndicator(visualSort.col, 'ssim', visualSort.dir)}</span>
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {emptyMsg !== null ? (
                <tr>
                  <td colSpan={4} className={styles.emptyState}>
                    {emptyMsg}
                  </td>
                </tr>
              ) : visualRows.length === 0 ? (
                <tr>
                  <td colSpan={4} className={styles.emptyState}>
                    No documents match.
                  </td>
                </tr>
              ) : (
                visualRows.map((d) => {
                  const file = d.viewerPath || `/test-documents/${d.file}`;
                  const pagesText = `${d.odvPages} / ${d.refPages}`;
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
                      <td className={`${styles.num} ${pagesClass}`}>{pagesText}</td>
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
      </section>

      <section
        id="panel-a11y"
        role="tabpanel"
        aria-labelledby="tab-a11y"
        className={tab !== 'a11y' ? styles.panelHidden : undefined}
      >
        <div className={styles.summaryBar} aria-label="Accessibility summary">
          {renderA11ySummary()}
        </div>
        <p className={styles.lede}>
          Closed-loop round-trip test: DOCX/ODT documents converted to PDF via LibreOffice, stripped
          of all PDF structure tags, and reconstructed by{' '}
          <code>@office-document-viewer/pdf-a11y</code>.
        </p>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col" aria-sort={ariaSortFor(a11ySort.col, 'file', a11ySort.dir)}>
                  <button type="button" className={styles.sortBtn} onClick={() => onSortClick('a11y', 'file')}>
                    Document{' '}
                    <span aria-hidden="true">{sortIndicator(a11ySort.col, 'file', a11ySort.dir)}</span>
                  </button>
                </th>
                <th
                  scope="col"
                  className={styles.num}
                  aria-sort={ariaSortFor(a11ySort.col, 'bodyPreservation', a11ySort.dir)}
                >
                  <button
                    type="button"
                    className={styles.sortBtn}
                    onClick={() => onSortClick('a11y', 'bodyPreservation')}
                  >
                    Body Recall{' '}
                    <span aria-hidden="true">
                      {sortIndicator(a11ySort.col, 'bodyPreservation', a11ySort.dir)}
                    </span>
                  </button>
                </th>
                <th
                  scope="col"
                  className={styles.num}
                  aria-sort={ariaSortFor(a11ySort.col, 'readingOrderTau', a11ySort.dir)}
                >
                  <button
                    type="button"
                    className={styles.sortBtn}
                    onClick={() => onSortClick('a11y', 'readingOrderTau')}
                  >
                    Reading Order{' '}
                    <span aria-hidden="true">
                      {sortIndicator(a11ySort.col, 'readingOrderTau', a11ySort.dir)}
                    </span>
                  </button>
                </th>
                <th
                  scope="col"
                  className={styles.num}
                  aria-sort={ariaSortFor(a11ySort.col, 'headingF1', a11ySort.dir)}
                >
                  <button type="button" className={styles.sortBtn} onClick={() => onSortClick('a11y', 'headingF1')}>
                    Headings{' '}
                    <span aria-hidden="true">{sortIndicator(a11ySort.col, 'headingF1', a11ySort.dir)}</span>
                  </button>
                </th>
                <th
                  scope="col"
                  className={styles.num}
                  aria-sort={ariaSortFor(a11ySort.col, 'tableF1', a11ySort.dir)}
                >
                  <button type="button" className={styles.sortBtn} onClick={() => onSortClick('a11y', 'tableF1')}>
                    Tables{' '}
                    <span aria-hidden="true">{sortIndicator(a11ySort.col, 'tableF1', a11ySort.dir)}</span>
                  </button>
                </th>
                <th
                  scope="col"
                  className={styles.num}
                  aria-sort={ariaSortFor(a11ySort.col, 'footnoteF1', a11ySort.dir)}
                >
                  <button
                    type="button"
                    className={styles.sortBtn}
                    onClick={() => onSortClick('a11y', 'footnoteF1')}
                  >
                    Footnotes{' '}
                    <span aria-hidden="true">{sortIndicator(a11ySort.col, 'footnoteF1', a11ySort.dir)}</span>
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              {emptyMsg !== null ? (
                <tr>
                  <td colSpan={6} className={styles.emptyState}>
                    {emptyMsg}
                  </td>
                </tr>
              ) : !report?.pdfA11yBenchmark?.docs ? (
                <tr>
                  <td colSpan={6} className={styles.emptyState}>
                    Accessibility benchmark data unavailable.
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
                  if (d.figurePuaClean === false) warn.push('PUA');
                  if ((d.artifactFalsePositiveRate ?? 0) > 0.002) {
                    warn.push(`FP ${fmtPct(d.artifactFalsePositiveRate)}`);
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

      <footer className={styles.footer}>{footerParts.join(' · ')}</footer>
    </main>
  );
}