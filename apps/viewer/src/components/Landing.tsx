import { Link } from '@tanstack/react-router';
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import styles from '../App.module.css';
import type { UseDisplayPreferences } from '../lib/theme';
import { registerLandingWebMcpTools } from '../lib/webMcp';
import { FormatIcon } from './FormatIcon';
import { LanguageSelector } from './LanguageSelector';
import { ThemeSegmented } from './ThemeSegmented';

export const ACADEMIC_SAMPLE_DOCUMENTS = [
  {
    name: 'Jurisprudence Thesis — 77 Footnotes (.docx)',
    path: '/test-documents/hart-natural-law-thesis.docx',
  },
  {
    name: 'Jurisprudence Thesis — 77 Footnotes (.odt)',
    path: '/test-documents/hart-natural-law-thesis.odt',
  },
  { name: 'UCL PhD Thesis (.docx)', path: '/test-documents/ucl-thesis-template.docx' },
  { name: 'BME Engineering Thesis (.docx)', path: '/test-documents/bme-engineering-thesis.docx' },
  { name: 'LibreOffice Thesis (.odt)', path: '/test-documents/libreoffice-thesis.odt' },
  {
    name: 'Academic Lecture Slides (.pptx)',
    path: '/test-documents/pandoc-lecture-speaker-notes.pptx',
  },
  {
    name: 'STEM Equations & Captions (.docx)',
    path: '/test-documents/lo-equation-captions.docx',
  },
  {
    name: 'Embedded Word Chart (.docx)',
    path: '/test-documents/lo-docx-chart.docx',
  },
  {
    name: 'IEEE Two-Column Paper (.docx)',
    path: '/test-documents/ieee-two-column-paper.docx',
  },
  {
    name: 'IEEE Transactions Two-Column (.docx)',
    path: '/test-documents/ieee-transactions-two-column.docx',
  },
  {
    name: 'PLOS ONE Manuscript (.docx)',
    path: '/test-documents/plos-one-template.docx',
  },
  {
    name: 'Hebrew RTL Document (.docx)',
    path: '/test-documents/oxpt-hebrew-01.docx',
  },
  {
    name: "Univ. of Tokyo Master's Thesis (JA) (.docx)",
    path: '/test-documents/utokyo-master-thesis-ja.docx',
  },
  {
    name: 'OpenDocument Slides (.odp)',
    path: '/test-documents/lo-slides-cellspan.odp',
  },
  {
    name: 'PowerPoint Multi-Theme Master Deck — 10 Slides (.pptx)',
    path: '/test-documents/poi-themes.pptx',
  },
  {
    name: 'PowerPoint Embedded Chart Slide (.pptx)',
    path: '/test-documents/poi-chart-picture-bg.pptx',
  },
  {
    name: 'LibreOffice Impress Vector Shapes & Tables — 8 Slides (.odp)',
    path: '/test-documents/lo-shapes-test.odp',
  },
  {
    name: 'IETF RFC 9457 — Problem Details for HTTP APIs (.pdf)',
    path: '/test-documents/rfc9457-problem-details.pdf',
  },
  {
    name: 'arXiv CS Paper — Parsing Millions of DNS Records (.pdf)',
    path: '/test-documents/arxiv-2411-12035-dns-parsing.pdf',
  },
  {
    name: 'IRS Form W-9 — Tax Form & AcroForm (.pdf)',
    path: '/test-documents/irs-form-w9.pdf',
  },
  {
    name: 'PDF 2.0 UTF-8, Embedded Image & Tagged Sample (.pdf)',
    path: '/test-documents/pdf20-utf8-test.pdf',
  },
  {
    name: 'HamSCI MSQP Scoring Methodology (.pages)',
    path: '/test-documents/pages-hamsci-methodology.pages',
  },
  {
    name: 'ELIXIR RDM Tools Reference (.pages)',
    path: '/test-documents/pages-rdm-elixir-tools.pages',
  },
  {
    name: 'Research Data Journey Worksheet (.pages)',
    path: '/test-documents/pages-rdm-data-journey.pages',
  },
  {
    name: 'Python Packaging Lecture (.key)',
    path: '/test-documents/key-python-packaging.key',
  },
  {
    name: 'pybind11 C++/Python Bindings (.key)',
    path: '/test-documents/key-pybind11-basics.key',
  },
  {
    name: 'Docker Compose Software Engineering Lecture (.key)',
    path: '/test-documents/key-docker-compose-lecture.key',
  },
  {
    name: 'Global Urban Noise Pollution Governance (.odt)',
    path: '/test-documents/urban-noise-governance.odt',
  },
  {
    name: 'Sorbonne Université Doctoral Theses Workflow (.pptx)',
    path: '/test-documents/sorbonne-theses-workflow.pptx',
  },
  {
    name: 'Computational Literature Review Evaluation (.pptx)',
    path: '/test-documents/computational-literature-review.pptx',
  },
  {
    name: 'Making Research Software FAIR with CodeMeta (.odp)',
    path: '/test-documents/fair-research-software-codemeta.odp',
  },
  {
    name: 'Financial Health of Research Nonprofits (.odp)',
    path: '/test-documents/research-nonprofits-health.odp',
  },
  {
    name: 'Translate Science — EMT Network Meeting (.odp)',
    path: '/test-documents/translate-science-emt.odp',
  },
] as const;

/** Larger multi-feature documents. Not listed on the Landing page (which shows only the curated
 *  representative samples) but still resolvable by file name through `?file=` / `resolveSamplePath`
 *  and used by `/status/`. */
export const STRESS_SAMPLE_DOCUMENTS = [
  {
    name: 'TraceMonkey PLDI Paper — 14 Pages, 90 Figures (.pdf)',
    path: '/test-documents/pdfjs-tracemonkey.pdf',
  },
  {
    name: 'IRS Form 1040 — 207 Fillable Fields & Vector Rules (.pdf)',
    path: '/test-documents/irs-form-1040.pdf',
  },
  {
    name: 'NTU Bilingual Dissertation (ZH/EN) — 25 Pages (.docx)',
    path: '/test-documents/ntu-dissertation-bilingual.docx',
  },
  {
    name: 'Complex Multi-Section Layout — TOC, Lists & Tables (.docx)',
    path: '/test-documents/oxpt-complicated-layout.docx',
  },
  {
    name: '28-Slide Vector & Shape Deck — 1,149 Elements (.pptx)',
    path: '/test-documents/poi-keyframes-shapes.pptx',
  },
  {
    name: '11-Slide Annotated Presentation with Comments (.pptx)',
    path: '/test-documents/poi-comments-deck.pptx',
  },
] as const;

/** The curated real representative documents listed on the Landing page: three per format. */
const LANDING_FAMILIES = ['microsoft', 'apple', 'opendocument', 'fixed'] as const;
type LandingFamily = (typeof LANDING_FAMILIES)[number];

const LANDING_FORMATS = ['docx', 'odt', 'pages', 'pdf', 'xps', 'pptx', 'odp', 'key'] as const;
type LandingFormat = (typeof LANDING_FORMATS)[number];

const FORMAT_TO_FAMILY: Readonly<Record<LandingFormat, LandingFamily>> = {
  docx: 'microsoft',
  pptx: 'microsoft',
  pages: 'apple',
  key: 'apple',
  odt: 'opendocument',
  odp: 'opendocument',
  pdf: 'fixed',
  xps: 'fixed',
};

interface LandingEntry {
  readonly id: string;
  readonly family: LandingFamily;
  readonly format: LandingFormat;
  /** Upper-case format identifier for FormatIcon, e.g. `DOCX`. */
  readonly ext: string;
  readonly file: string;
  readonly path: string;
}

const LANDING_SOURCES: readonly (readonly [LandingFormat, string, string])[] = [
  ['docx', 'ucl', 'ucl-thesis-template.docx'],
  ['docx', 'bme', 'bme-engineering-thesis.docx'],
  ['docx', 'utokyo', 'utokyo-master-thesis-ja.docx'],
  ['odt', 'lothesis', 'libreoffice-thesis.odt'],
  ['odt', 'hart', 'hart-natural-law-thesis.odt'],
  ['odt', 'urbannoise', 'urban-noise-governance.odt'],
  ['pages', 'pageshamsci', 'pages-hamsci-methodology.pages'],
  ['pages', 'pageselixir', 'pages-rdm-elixir-tools.pages'],
  ['pages', 'pagesdatajourney', 'pages-rdm-data-journey.pages'],
  ['pdf', 'rfc9457', 'rfc9457-problem-details.pdf'],
  ['pdf', 'tracemonkey', 'pdfjs-tracemonkey.pdf'],
  ['pdf', 'arxivdns', 'arxiv-2411-12035-dns-parsing.pdf'],
  ['xps', 'xpspreprints', 'preprints-phase1-report.xps'],
  ['xps', 'xpsbanking', 'ai-ml-banking-review.xps'],
  ['xps', 'xpspolygons', 'convex-polygons-theorem.xps'],
  ['pptx', 'sorbonne', 'sorbonne-theses-workflow.pptx'],
  ['pptx', 'pandoc', 'pandoc-lecture-speaker-notes.pptx'],
  ['pptx', 'litreview', 'computational-literature-review.pptx'],
  ['odp', 'codemeta', 'fair-research-software-codemeta.odp'],
  ['odp', 'nonprofits', 'research-nonprofits-health.odp'],
  ['odp', 'translatescience', 'translate-science-emt.odp'],
  ['key', 'keypackaging', 'key-python-packaging.key'],
  ['key', 'keypybind11', 'key-pybind11-basics.key'],
  ['key', 'keydocker', 'key-docker-compose-lecture.key'],
];

const LANDING_DOCUMENTS: readonly LandingEntry[] = LANDING_SOURCES.map(([format, id, file]) => ({
  id,
  family: FORMAT_TO_FAMILY[format],
  format,
  ext: format.toUpperCase(),
  file,
  path: `/test-documents/${file}`,
}));

export const SAMPLE_DOCUMENTS = [
  { name: 'test1.docx', path: '/test-documents/test1.docx' },
  { name: 'english-en.docx', path: '/test-documents/english-en.docx' },
  { name: 'test1.odt', path: '/test-documents/test1.odt' },
  { name: 'torture-complex.docx', path: '/test-documents/torture-complex.docx' },
  { name: 'sample-deck.pptx', path: '/test-documents/sample-deck.pptx' },
  { name: 'iso-32000-pdf-showcase.pdf', path: '/samples/iso-32000-pdf-showcase.pdf' },
] as const;

export interface LandingProps {
  readonly error: string | null;
  readonly loadingLabel: string | null;
  readonly loadingProgress: number | null;
  readonly loadingProgressDetail: string | null;
  readonly onOpenFile: (file: File) => void;
  readonly onOpenRemote: (raw: string) => void;
  readonly display: UseDisplayPreferences;
}

function hasFiles(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

interface LandingRowProps {
  readonly entry: LandingEntry;
  readonly busy: boolean;
  readonly onOpen: (path: string) => void;
}

/** One sample row: icon, filename, and a hover arrow. */
function LandingRow({ entry, busy, onOpen }: LandingRowProps) {
  return (
    <button
      type="button"
      className={styles.lpRow}
      disabled={busy}
      title={entry.path}
      data-testid={`sample-${entry.id}`}
      onClick={() => onOpen(entry.path)}
    >
      <FormatIcon format={entry.ext} size={20} className={styles.formatIcon} />
      <span className={styles.lpRowTitle}>
        {entry.file}
      </span>
      <svg
        className={styles.lpRowArrow}
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        focusable="false"
      >
        <path d="M6 3.5 10.5 8 6 12.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

export function Landing({
  error,
  loadingLabel,
  loadingProgress,
  loadingProgressDetail,
  onOpenFile,
  onOpenRemote,
  display,
}: LandingProps) {
  const { t } = useTranslation();
  const [dragging, setDragging] = useState(false);
  const [address, setAddress] = useState('');
  const [linkFormOpen, setLinkFormOpen] = useState(false);
  const [mobileDisplayOpen, setMobileDisplayOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const linkToggleRef = useRef<HTMLButtonElement>(null);
  const mobileDisplayRef = useRef<HTMLDivElement>(null);
  const mobileDisplayToggleRef = useRef<HTMLButtonElement>(null);
  const busy = loadingLabel !== null;

  useEffect(() => {
    if (!mobileDisplayOpen) {
      return undefined;
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target !== null && !mobileDisplayRef.current?.contains(target)) {
        setMobileDisplayOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMobileDisplayOpen(false);
        requestAnimationFrame(() => mobileDisplayToggleRef.current?.focus());
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [mobileDisplayOpen]);

  useEffect(() => {
    return registerLandingWebMcpTools({
      items: LANDING_DOCUMENTS.map((entry) => ({
        name: `${entry.ext} sample: ${entry.path.split('/').pop() ?? entry.path}`,
        path: entry.path,
        format: entry.ext,
      })),
      onOpenSample: onOpenRemote,
    });
  }, [onOpenRemote]);

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(event)) {
      return;
    }
    event.preventDefault();
    if (!busy) {
      setDragging(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragging(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(event)) {
      return;
    }
    event.preventDefault();
    setDragging(false);
    if (busy) {
      return;
    }
    const file = event.dataTransfer.files.item(0);
    if (file) {
      onOpenFile(file);
    }
  };

  const handleFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.item(0);
    if (file) {
      onOpenFile(file);
    }
    // Reset so choosing the same file again still fires a change event.
    input.value = '';
  };

  const handleAddressSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = address.trim();
    if (trimmed !== '' && !busy) {
      onOpenRemote(trimmed);
    }
  };

  return (
    <div
      className={`${styles.landing} ${dragging ? styles.landingDragging : ''}`}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <a href="#odv-landing-browser" className="skip-link">
        {t('landing.skipToDocuments')}
      </a>
      <header className={styles.lpHeader}>
        <div className={styles.lpHeaderInner} ref={mobileDisplayRef}>
          <span className={styles.brand}>
            <span className={styles.brandMark} aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 32 32" fill="none">
                <path d="M5 5.5A3.5 3.5 0 0 1 8.5 2H17v8.5A4.5 4.5 0 0 0 21.5 15H27v11.5a3.5 3.5 0 0 1-3.5 3.5h-15A3.5 3.5 0 0 1 5 26.5v-21Z" fill="#2563eb" />
                <path d="M20.25 2.75a.75.75 0 0 1 1.28-.53l5.75 5.75a.75.75 0 0 1-.53 1.28H22a1.75 1.75 0 0 1-1.75-1.75V2.75Z" fill="#60a5fa" />
              </svg>
            </span>
            <span className={styles.brandName}>Office Document Viewer</span>
          </span>

          <button
            ref={mobileDisplayToggleRef}
            type="button"
            className={`${styles.button} ${styles.lpMobileDisplayToggle}`}
            data-testid="landing-display-toggle"
            aria-label={t('landing.displayGroup')}
            title={t('landing.displayGroup')}
            aria-expanded={mobileDisplayOpen}
            aria-controls="landing-display-controls"
            onClick={() => setMobileDisplayOpen((open) => !open)}
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <path
                d="M4 6h12M4 10h12M4 14h12"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
              <circle cx="7.5" cy="6" r="1.6" fill="var(--color-bg)" stroke="currentColor" strokeWidth="1.5" />
              <circle cx="13" cy="10" r="1.6" fill="var(--color-bg)" stroke="currentColor" strokeWidth="1.5" />
              <circle cx="9" cy="14" r="1.6" fill="var(--color-bg)" stroke="currentColor" strokeWidth="1.5" />
            </svg>
            {(display.highContrast || display.dyslexiaMode) && (
              <span className={styles.lpMobileDisplayDot} aria-hidden="true" />
            )}
          </button>

          <div
            id="landing-display-controls"
            className={styles.displayControls}
            data-mobile-open={mobileDisplayOpen ? 'true' : 'false'}
            role="group"
            aria-label={t('landing.displayGroup')}
          >
            <ThemeSegmented
              themePreference={display.themePreference}
              onChange={display.setThemePreference}
            />
            <span className={styles.headerDivider} aria-hidden="true" />
            <div className={styles.headerToggles}>
              <button
                type="button"
                className={`${styles.button} ${styles.headerPillButton}`}
                data-testid="high-contrast-toggle"
                aria-pressed={display.highContrast}
                title={t('landing.highContrastTitle')}
                onClick={display.toggleHighContrast}
              >
                {t('landing.highContrast')}
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.headerPillButton}`}
                data-testid="dyslexia-toggle"
                aria-pressed={display.dyslexiaMode}
                title={t('landing.dyslexiaTitle')}
                onClick={display.toggleDyslexiaMode}
              >
                {t('landing.dyslexia')}
              </button>
            </div>
            <span className={styles.headerDivider} aria-hidden="true" />
            <LanguageSelector />
          </div>
        </div>
      </header>

      {error !== null && (
        <div className={styles.landingNotices}>
          <div role="alert" className={styles.alert}>
            {error}
          </div>
        </div>
      )}

      {loadingLabel !== null && (
        <div role="status" aria-live="polite" className={styles.landingLoadingToast}>
          <span className={styles.spinner} aria-hidden="true" />
          <div className={styles.loadingStatusBody}>
            <span>{loadingLabel}</span>
            {loadingProgress !== null && (
              <div
                className={styles.parseProgress}
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(loadingProgress * 100)}
                aria-label={t('app.openingDocument')}
                title={loadingProgressDetail ?? undefined}
              >
                <div
                  className={styles.parseProgressFill}
                  style={
                    {
                      '--progress-scale': String(Math.max(0, Math.min(1, loadingProgress))),
                    } as CSSProperties
                  }
                />
              </div>
            )}
          </div>
        </div>
      )}

      <main className={styles.lpMain}>
        <section className={styles.lpHero} aria-labelledby="landing-heading">
          <h1 id="landing-heading" className={styles.lpHeading}>
            {t('landing.heading')}
          </h1>
          <p className={styles.lpTagline}>{t('landing.tagline')}</p>

          <div
            className={styles.lpDrop}
            onKeyDown={(event) => {
              // Escape closes the address form from either the toggle or its field, and returns focus.
              if (event.key === 'Escape' && linkFormOpen) {
                event.preventDefault();
                setLinkFormOpen(false);
                requestAnimationFrame(() => linkToggleRef.current?.focus());
              }
            }}
          >
            <div className={styles.lpDropActions}>
              <button
                type="button"
                className={styles.lpPrimaryButton}
                disabled={busy}
                onClick={() => fileInputRef.current?.click()}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 18 18"
                  fill="none"
                  aria-hidden="true"
                  focusable="false"
                >
                  <path d="M9 3.5v11M3.5 9h11" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                </svg>
                {t('landing.openFile')}
              </button>
              <button
                ref={linkToggleRef}
                type="button"
                className={styles.lpGhostButton}
                aria-expanded={linkFormOpen}
                aria-controls="landing-link-form"
                onClick={() => {
                  setLinkFormOpen((open) => {
                    const next = !open;
                    if (next) {
                      requestAnimationFrame(() => addressInputRef.current?.focus());
                    }
                    return next;
                  });
                }}
              >
                {t('landing.openUrl')}
              </button>
            </div>

            {/* Driven by the "Open file" button; hidden so it never takes a Tab stop. */}
            <input
              ref={fileInputRef}
              id="document-file-input"
              hidden
              tabIndex={-1}
              type="file"
              accept=".docx,.odt,.pages,.pptx,.odp,.key,.pdf,.oxps,.xps"
              disabled={busy}
              onChange={handleFileInput}
            />

            {linkFormOpen && (
              <form id="landing-link-form" className={styles.lpLinkForm} onSubmit={handleAddressSubmit}>
                <label className="visually-hidden" htmlFor="document-address-input">
                  {t('landing.documentAddress')}
                </label>
                <input
                  ref={addressInputRef}
                  id="document-address-input"
                  className={styles.lpLinkInput}
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://example.org/document.docx"
                  value={address}
                  onChange={(event) => setAddress(event.currentTarget.value)}
                />
                <button
                  type="submit"
                  className={styles.lpGhostButton}
                  disabled={busy || address.trim() === ''}
                >
                  {t('landing.open')}
                </button>
              </form>
            )}

            <p className={styles.lpDropHint}>{t('landing.dropHint')}</p>
          </div>
        </section>

        <section
          id="odv-landing-browser"
          tabIndex={-1}
          className={styles.lpShowcase}
          aria-labelledby="landing-samples-heading"
        >
          <h2 id="landing-samples-heading" className={styles.lpSectionLabel}>
            {t('landing.samplesHeading')}
          </h2>
          <div className={styles.lpGroupsGrid}>
            {LANDING_FAMILIES.map((family) => (
              <div key={family} className={styles.lpGroup}>
                <h3 id={`landing-group-${family}`} className={styles.lpGroupLabel}>
                  {t(`landing.families.${family}`)}
                </h3>
                <ul className={styles.lpList} aria-labelledby={`landing-group-${family}`}>
                  {LANDING_DOCUMENTS.filter((entry) => entry.family === family).map((entry) => (
                    <li key={entry.id}>
                      <LandingRow entry={entry} busy={busy} onOpen={onOpenRemote} />
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      </main>

      <footer className={styles.lpFooter}>
        <span className={styles.landingFooterMeta}>
          <span>Office Document Viewer</span>
          <span aria-hidden="true">·</span>
          <span>Apache-2.0</span>
          <span aria-hidden="true">·</span>
          <a
            className={styles.landingFooterLink}
            href="https://github.com/aaronshaf/office-document-viewer"
            target="_blank"
            rel="noopener noreferrer"
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 16 16"
              fill="currentColor"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
            </svg>
            <span>GitHub</span>
          </a>
        </span>
        <span className={styles.landingFooterMeta}>
          <span>{t('landing.localFooter')}</span>
          <span aria-hidden="true">·</span>
          <Link className={styles.landingFooterLink} to="/status">
            {t('landing.parityStatus')}
          </Link>
        </span>
      </footer>
    </div>
  );
}
