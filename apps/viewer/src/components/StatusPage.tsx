import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { StatusSortCol, StatusSortDir, StatusTab } from '../router';
import styles from './StatusPage.module.css';
import { LanguageSelector } from './LanguageSelector';
import { GlossaryTerm } from './StatusTooltip';
import { A11yBenchmarkTable } from './status/A11yBenchmarkTable';
import { DeepPageSection } from './status/DeepPageSection';
import { ExternalDissertationsSection } from './status/ExternalDissertationsSection';
import { PdfjsParitySection } from './status/PdfjsParitySection';
import { SpecFactsSection } from './status/SpecFactsSection';
import { A11ySummaryBar, VisualSummaryBar } from './status/StatusSummaryBar';
import {
  TERM_KEYS,
  a11yDefaults,
  buildStatusSearch,
  defaultDirForCol,
  effectiveA11ySort,
  effectiveVisualSort,
  sortNullsLast,
  visualDefaults,
  type A11yDoc,
  type FormatKey,
  type ParityReport,
  type TermKey,
} from './status/statusHelpers';
import { VisualParityTable } from './status/VisualParityTable';
import { WasmIslandsSection } from './status/WasmIslandsSection';

export { buildStatusSearch };

export function StatusPage() {
  const { t, i18n } = useTranslation();
  const term = useCallback((name: TermKey): string => t(TERM_KEYS[name]), [t]);
  const search = useSearch({ from: '/status' });
  const navigate = useNavigate({ from: '/status' });
  const [report, setReport] = useState<ParityReport | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const legacyHashHandled = useRef(false);

  const tab: StatusTab = search.tab === 'a11y' ? 'a11y' : 'visual';
  const format: FormatKey = search.format !== undefined ? search.format : 'all';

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
    (e: KeyboardEvent) => {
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
          <VisualSummaryBar report={report} term={term} />
          <VisualParityTable
            format={format}
            formatCounts={formatCounts}
            visualSort={visualSort}
            emptyMsg={emptyMsg}
            visualRows={visualRows}
            term={term}
            onFormatClick={onFormatClick}
            onSortClick={(col) => onSortClick('visual', col)}
          />
          <ExternalDissertationsSection external={report?.externalDissertations} term={term} />
          <PdfjsParitySection pdfjs={report?.pdfjsParity} term={term} />
          <DeepPageSection
            rows={report?.deepPageSamples}
            titleByFile={titleByFile}
            ssimDef={term('ssim')}
          />
          <WasmIslandsSection islands={report?.wasmIslands} />
          <SpecFactsSection facts={report?.facts} term={term} />
        </section>

        <section
          id="panel-a11y"
          role="tabpanel"
          aria-labelledby="tab-a11y"
          hidden={tab !== 'a11y'}
        >
          <A11ySummaryBar report={report} term={term} />
          <A11yBenchmarkTable
            report={report}
            a11ySort={a11ySort}
            emptyMsg={emptyMsg}
            a11yRows={a11yRows}
            titleByFile={titleByFile}
            term={term}
            onSortClick={(col) => onSortClick('a11y', col)}
          />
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
