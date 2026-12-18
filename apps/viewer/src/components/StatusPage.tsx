import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { StatusSortCol, StatusSortDir, StatusTab } from '../router';
import styles from './StatusPage.module.css';
import { LanguageSelector } from './LanguageSelector';
import { GlossaryTerm } from './StatusTooltip';
import { A11yDistributionChart } from './status/A11yDistributionChart';
import { ParityDistributionChart } from './status/ParityDistributionChart';
import { LineRoleModelCard } from './status/LineRoleModelCard';
import { RealPdfA11yCard } from './status/RealPdfA11yCard';
import { SpecFactsSection } from './status/SpecFactsSection';
import {
  OFFICE_FORMAT_FACTS_REPO_URL,
  TERM_KEYS,
  a11yDefaults,
  buildStatusSearch,
  visualDefaults,
  type FormatKey,
  type ParityReport,
  type TermKey,
} from './status/statusHelpers';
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
        ...visualDefaults(),
      });
    },
    [go],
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

  const visualCount = docs.length;
  const a11yBench = report?.pdfA11yBenchmark;
  const a11yCount =
    (a11yBench?.measuredDocs ?? a11yBench?.docs?.length ?? 0) +
    (report?.pdfA11yCorpus?.inferredOk ?? 0);

  const factsSha = report?.facts?.upstreamCommit;
  const factsAtLabel = factsSha ? t('status.factsAt', { sha: factsSha.slice(0, 7) }) : null;
  const factsCommitUrl =
    factsSha && /^[0-9a-f]{7,40}$/i.test(factsSha)
      ? `${OFFICE_FORMAT_FACTS_REPO_URL}/commit/${factsSha}`
      : OFFICE_FORMAT_FACTS_REPO_URL;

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
    if (factsAtLabel) parts.push(factsAtLabel);
    if (report.referenceTools?.soffice) parts.push(report.referenceTools.soffice);
    if (report.referenceTools?.pdftoppm) parts.push('Poppler');
    return parts;
  }, [report, t, i18n.language, factsAtLabel]);

  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <div className={styles.topbar}>
          <Link className={styles.brand} to="/">
            <span className={styles.brandMark} aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 32 32" fill="none">
                <path
                  d="M5 5.5A3.5 3.5 0 0 1 8.5 2H17v8.5A4.5 4.5 0 0 0 21.5 15H27v11.5a3.5 3.5 0 0 1-3.5 3.5h-15A3.5 3.5 0 0 1 5 26.5v-21Z"
                  fill="#2563eb"
                />
                <path
                  d="M20.25 2.75a.75.75 0 0 1 1.28-.53l5.75 5.75a.75.75 0 0 1-.53 1.28H22a1.75 1.75 0 0 1-1.75-1.75V2.75Z"
                  fill="#60a5fa"
                />
              </svg>
            </span>
            <span className={styles.brandName}>Office Document Viewer</span>
          </Link>
          <div className={styles.headerActions}>
            <LanguageSelector />
            <Link className={styles.backLink} to="/">
              {t('status.backToViewer')}
            </Link>
          </div>
        </div>
      </header>

      <div className={styles.content}>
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
          {loadError !== null && (
            <p role="alert" className={styles.empty}>
              {t('status.loadError', { error: loadError })}
            </p>
          )}
          <ParityDistributionChart
            docs={docs}
            corpusMean={report?.summary.meanSsim ?? null}
            activeFormat={format}
            onFormatClick={onFormatClick}
            ssimTooltip={term('ssim')}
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
          {loadError !== null && (
            <p role="alert" className={styles.empty}>
              {t('status.loadError', { error: loadError })}
            </p>
          )}
          <A11yDistributionChart docs={a11yBench?.docs ?? []} />
          {report !== null && !a11yBench && (
            <p className={styles.empty}>{t('status.a11yUnavailable')}</p>
          )}
          <RealPdfA11yCard corpus={report?.pdfA11yCorpus} />
          <LineRoleModelCard model={report?.lineRoleModel} {...(report?.lineRoleSeqModel !== undefined ? { seq: report.lineRoleSeqModel } : {})} />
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
            ) : factsAtLabel !== null && part === factsAtLabel ? (
              <a
                className={styles.footerLink}
                href={factsCommitUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                {part}
              </a>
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
    </div>
  );
}
