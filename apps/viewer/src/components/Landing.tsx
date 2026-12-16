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
import type { LandingFilterType } from '../router';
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
] as const;

/** Curated subset of larger, multi-feature showcase documents shown on the Landing page.
 *  Smaller micro-fixtures & visual-parity stress files remain in `public/test-documents/`
 *  for direct `?file=` loading, `/status/`, and automated parity suites without cluttering the demo. */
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
  readonly filterType?: LandingFilterType | undefined;
  readonly searchQuery?: string | undefined;
  readonly onFilterTypeChange?: ((type: LandingFilterType | undefined) => void) | undefined;
  readonly onSearchQueryChange?: ((q: string) => void) | undefined;
  readonly onResetFilters?: (() => void) | undefined;
  readonly onOpenFile: (file: File) => void;
  readonly onOpenRemote: (raw: string) => void;
  readonly display: UseDisplayPreferences;
}

type SampleKind = 'docx' | 'odt' | 'slide' | 'pdf';
type CollectionId = 'academic' | 'stress' | 'fixtures';
type CategoryFilter = 'all' | 'documents' | 'pdfs' | 'presentations';

interface LibraryEntry {
  readonly name: string;
  readonly path: string;
  readonly collection: CollectionId;
  readonly kind: SampleKind;
  /** Upper-case file extension shown in the format pill, e.g. `DOCX`. */
  readonly ext: string;
}

const COLLECTIONS: readonly { readonly id: CollectionId; readonly headingKey: string }[] = [
  { id: 'academic', headingKey: 'landing.collectionAcademic' },
  { id: 'stress', headingKey: 'landing.collectionStress' },
  { id: 'fixtures', headingKey: 'landing.collectionFixtures' },
];

const FORMAT_CHIPS: readonly {
  readonly id: LandingFilterType | 'all';
  /** A translation key for chips that are words, or the literal format name (DOCX, ODT, PDF). */
  readonly label: string;
  readonly labelKey?: string;
}[] = [
  { id: 'all', label: 'All', labelKey: 'landing.chipAll' },
  { id: 'docx', label: 'DOCX' },
  { id: 'odt', label: 'ODT' },
  { id: 'pdf', label: 'PDF' },
  { id: 'slides', label: 'Slides', labelKey: 'landing.chipSlides' },
];

const CATEGORIES: readonly {
  readonly id: CategoryFilter;
  readonly filterType: LandingFilterType | undefined;
  readonly labelKey: string;
  readonly kinds: readonly SampleKind[];
}[] = [
  { id: 'all', filterType: undefined, labelKey: 'landing.categoryAll', kinds: ['docx', 'odt', 'pdf', 'slide'] },
  { id: 'documents', filterType: 'documents', labelKey: 'landing.categoryDocuments', kinds: ['docx', 'odt'] },
  { id: 'pdfs', filterType: 'pdf', labelKey: 'landing.categoryPdfs', kinds: ['pdf'] },
  { id: 'presentations', filterType: 'slides', labelKey: 'landing.categoryPresentations', kinds: ['slide'] },
];

function kindsForFilterType(filterType: LandingFilterType | undefined): readonly SampleKind[] {
  switch (filterType) {
    case 'docx':
      return ['docx'];
    case 'odt':
      return ['odt'];
    case 'pdf':
      return ['pdf'];
    case 'slides':
      return ['slide'];
    case 'documents':
      return ['docx', 'odt'];
    case undefined:
      return ['docx', 'odt', 'pdf', 'slide'];
  }
}

function sampleKind(path: string): SampleKind {
  if (/\.pdf$/i.test(path)) {
    return 'pdf';
  }
  if (/\.(pptx|odp)$/i.test(path)) {
    return 'slide';
  }
  return /\.odt$/i.test(path) ? 'odt' : 'docx';
}

function toEntry(
  sample: { readonly name: string; readonly path: string },
  collection: CollectionId,
): LibraryEntry {
  const ext = /\.([a-z0-9]+)$/i.exec(sample.path)?.[1]?.toUpperCase() ?? 'DOC';
  return { name: sample.name, path: sample.path, collection, kind: sampleKind(sample.path), ext };
}

const LIBRARY: readonly LibraryEntry[] = [
  ...ACADEMIC_SAMPLE_DOCUMENTS.map((sample) => toEntry(sample, 'academic')),
  ...STRESS_SAMPLE_DOCUMENTS.map((sample) => toEntry(sample, 'stress')),
  ...SAMPLE_DOCUMENTS.map((sample) => toEntry(sample, 'fixtures')),
];

const COLLECTION_SHORT_LABEL_KEY: Readonly<Record<CollectionId, string>> = {
  academic: 'landing.collectionShortAcademic',
  stress: 'landing.collectionShortStress',
  fixtures: 'landing.collectionShortFixtures',
};

function matchesQuery(entry: LibraryEntry, query: string, collectionLabel: string): boolean {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return true;
  }
  const haystack =
    `${entry.name} ${entry.path} ${entry.ext} ${collectionLabel}`.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function hasFiles(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

const FORMAT_TYPE_LABEL: Readonly<Record<SampleKind, string>> = {
  docx: 'Word',
  odt: 'OpenDocument',
  pdf: 'PDF',
  slide: 'Slides',
};

function formatColumnLabel(entry: LibraryEntry): string {
  if (entry.kind === 'slide') {
    return entry.ext === 'ODP' ? 'Impress' : 'PowerPoint';
  }
  return FORMAT_TYPE_LABEL[entry.kind];
}

interface SampleItemProps {
  readonly entry: LibraryEntry;
  readonly busy: boolean;
  readonly onOpen: (path: string) => void;
}

/** One list row; the type is decorative so the button's accessible name stays the title. */
function SampleRow({ entry, busy, onOpen }: SampleItemProps) {
  return (
    <button
      type="button"
      className={styles.sampleRow}
      disabled={busy}
      title={entry.path}
      onClick={() => onOpen(entry.path)}
    >
      <span className={styles.sampleRowName}>
        <FormatIcon format={entry.ext} size={18} className={styles.formatIcon} />
        <span className={styles.sampleName}>{entry.name}</span>
      </span>
      <span className={styles.sampleRowType} aria-hidden="true">
        {formatColumnLabel(entry)}
      </span>
    </button>
  );
}

function CategoryIcon({ id }: { readonly id: CategoryFilter }) {
  const common = {
    width: 18,
    height: 18,
    viewBox: '0 0 18 18',
    fill: 'none',
    'aria-hidden': true,
    focusable: false,
  } as const;
  if (id === 'presentations') {
    return (
      <svg {...common}>
        <rect x="2.5" y="3.5" width="13" height="9" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
        <path d="M9 12.5v2.5M6 15h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  if (id === 'all') {
    return (
      <svg {...common}>
        <path
          d="M2.5 5.5a1.5 1.5 0 0 1 1.5-1.5h3l1.5 1.75H14a1.5 1.5 0 0 1 1.5 1.5V13a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 13V5.5Z"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (id === 'pdfs') {
    return (
      <svg {...common}>
        <path
          d="M4.5 2.5h6l3 3v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Z"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
        <path
          d="M10.5 2.5v3h3"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinejoin="round"
        />
        <rect
          x="6"
          y="8.5"
          width="6"
          height="4.25"
          rx="0.75"
          stroke="currentColor"
          strokeWidth="1.35"
        />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path
        d="M4.5 2.5h6l3 3v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d="M6.5 8.5h5M6.5 11.25h3.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function Landing({
  error,
  loadingLabel,
  loadingProgress,
  loadingProgressDetail,
  filterType,
  searchQuery,
  onFilterTypeChange,
  onSearchQueryChange,
  onResetFilters,
  onOpenFile,
  onOpenRemote,
  display,
}: LandingProps) {
  const { t } = useTranslation();
  const [dragging, setDragging] = useState(false);
  const [address, setAddress] = useState('');
  const [linkFormOpen, setLinkFormOpen] = useState(false);
  const [localQuery, setLocalQuery] = useState('');
  const [localFilterType, setLocalFilterType] = useState<LandingFilterType | undefined>(undefined);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const linkToggleRef = useRef<HTMLButtonElement>(null);
  const busy = loadingLabel !== null;

  const activeFilterType = onFilterTypeChange !== undefined ? filterType : localFilterType;
  const query = onSearchQueryChange !== undefined ? (searchQuery ?? '') : localQuery;

  const setActiveFilterType = (next: LandingFilterType | undefined) => {
    if (onFilterTypeChange !== undefined) {
      onFilterTypeChange(next);
    } else {
      setLocalFilterType(next);
    }
  };

  const setQuery = (next: string) => {
    if (onSearchQueryChange !== undefined) {
      onSearchQueryChange(next);
    } else {
      setLocalQuery(next);
    }
  };

  const allowedKinds = kindsForFilterType(activeFilterType);
  const visible = LIBRARY.filter(
    (entry) =>
      allowedKinds.includes(entry.kind) &&
      matchesQuery(entry, query, t(COLLECTION_SHORT_LABEL_KEY[entry.collection] ?? '')),
  );
  const filtersActive = query.trim() !== '' || activeFilterType !== undefined;

  useEffect(() => {
    return registerLandingWebMcpTools({
      items: LIBRARY.map((entry) => ({
        name: entry.name,
        path: entry.path,
        format: entry.ext,
      })),
      onOpenSample: onOpenRemote,
    });
  }, [onOpenRemote]);

  const resetFilters = () => {
    if (onResetFilters !== undefined) {
      onResetFilters();
    } else {
      setLocalQuery('');
      setLocalFilterType(undefined);
    }
  };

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

  const countFor = (kinds: readonly SampleKind[]) =>
    LIBRARY.filter((entry) => kinds.includes(entry.kind)).length;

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
      <header className={styles.landingHeader}>
        <span className={styles.brand}>
          <span className={styles.brandMark} aria-hidden="true">
            <svg width="26" height="26" viewBox="0 0 32 32" fill="none">
              <path d="M5 5.5A3.5 3.5 0 0 1 8.5 2H17v8.5A4.5 4.5 0 0 0 21.5 15H27v11.5a3.5 3.5 0 0 1-3.5 3.5h-15A3.5 3.5 0 0 1 5 26.5v-21Z" fill="#2563eb" />
              <path d="M20.25 2.75a.75.75 0 0 1 1.28-.53l5.75 5.75a.75.75 0 0 1-.53 1.28H22a1.75 1.75 0 0 1-1.75-1.75V2.75Z" fill="#60a5fa" />
            </svg>
          </span>
          Office Document Viewer
        </span>

        <div className={styles.landingSearch} role="search">
          <svg
            className={styles.landingSearchIcon}
            width="18"
            height="18"
            viewBox="0 0 18 18"
            fill="none"
            aria-hidden="true"
            focusable="false"
          >
            <circle cx="7.75" cy="7.75" r="4.75" stroke="currentColor" strokeWidth="1.6" />
            <path d="m11.5 11.5 3.5 3.5" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </svg>
          <input
            ref={searchInputRef}
            className={styles.landingSearchInput}
            type="search"
            aria-label={t('landing.searchLabel')}
            placeholder={t('landing.searchPlaceholder')}
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          {query !== '' && (
            <button
              type="button"
              className={styles.landingSearchClear}
              aria-label={t('landing.clearSearch')}
              onClick={() => {
                setQuery('');
                searchInputRef.current?.focus();
              }}
            >
              <span aria-hidden="true">×</span>
            </button>
          )}
        </div>

        <div className={styles.displayControls} role="group" aria-label={t('landing.displayGroup')}>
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

      <main className={styles.landingShell}>
        <div className={styles.landingRail}>
          <button
            type="button"
            className={styles.openFileButton}
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 18 18"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M9 3.5v11M3.5 9h11" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
            {t('landing.openFile')}
          </button>

          <nav className={styles.landingNav} aria-label={t('landing.categoriesNav')}>
            {CATEGORIES.map((item) => (
              <button
                key={item.id}
                type="button"
                className={styles.railNavItem}
                aria-pressed={activeFilterType === item.filterType}
                onClick={() => setActiveFilterType(item.filterType)}
              >
                <CategoryIcon id={item.id} />
                <span className={styles.railNavLabel}>{t(item.labelKey)}</span>
                <span className={styles.railNavCount}>{countFor(item.kinds)}</span>
              </button>
            ))}
          </nav>

          {/* Driven by the "Open file" button; hidden so it never takes a Tab stop. */}
          <input
            ref={fileInputRef}
            id="document-file-input"
            hidden
            tabIndex={-1}
            type="file"
            accept=".docx,.odt,.pptx,.odp,.pdf"
            disabled={busy}
            onChange={handleFileInput}
          />

          <div className={styles.railDivider} role="separator" />

          <div
            className={styles.railSection}
            onKeyDown={(event) => {
              // Escape closes the address form from either the disclosure or its field, and returns focus.
              if (event.key === 'Escape' && linkFormOpen) {
                event.preventDefault();
                setLinkFormOpen(false);
                requestAnimationFrame(() => linkToggleRef.current?.focus());
              }
            }}
          >
            <button
              ref={linkToggleRef}
              type="button"
              className={styles.railNavItem}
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
              <svg
                width="18"
                height="18"
                viewBox="0 0 18 18"
                fill="none"
                aria-hidden="true"
                focusable="false"
              >
                <path
                  d="M7.5 10.5 10.5 7.5M6.25 8.5 4.75 10a2.5 2.5 0 0 0 3.54 3.54l1.5-1.5M11.75 9.5l1.5-1.5a2.5 2.5 0 0 0-3.54-3.54l-1.5 1.5"
                  stroke="currentColor"
                  strokeWidth="1.45"
                  strokeLinecap="round"
                />
              </svg>
              <span className={styles.railNavLabel}>{t('landing.openFromLink')}</span>
            </button>
            {linkFormOpen && (
              <form id="landing-link-form" className={styles.railForm} onSubmit={handleAddressSubmit}>
                <label className="visually-hidden" htmlFor="document-address-input">
                  {t('landing.documentAddress')}
                </label>
                <input
                  ref={addressInputRef}
                  id="document-address-input"
                  className={styles.railInput}
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="/test-documents/english-en.docx"
                  value={address}
                  onChange={(event) => setAddress(event.currentTarget.value)}
                />
                <button
                  type="submit"
                  className={styles.railSubmitButton}
                  disabled={busy || address.trim() === ''}
                >
                  {t('landing.open')}
                </button>
              </form>
            )}
          </div>

          <p className={styles.privacyNote}>{t('landing.dropHint')}</p>
        </div>

        <section
          id="odv-landing-browser"
          tabIndex={-1}
          className={styles.landingBrowser}
          aria-labelledby="landing-heading"
        >
          <div className={styles.browserHeading}>
            <div className={styles.browserHeadingText}>
              <h1 id="landing-heading">{t('landing.heading')}</h1>
              <p className={styles.lede}>{t('landing.lede')}</p>
            </div>
            <div className={styles.formatChips} role="group" aria-label={t('landing.filterByFormat')}>
              {FORMAT_CHIPS.map((chip) => {
                const targetType = chip.id === 'all' ? undefined : chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    className={styles.formatChip}
                    aria-pressed={activeFilterType === targetType}
                    onClick={() => setActiveFilterType(targetType)}
                  >
                    {chip.labelKey ? t(chip.labelKey) : chip.label}
                  </button>
                );
              })}
            </div>
          </div>

          <section className={styles.library} aria-label={t('landing.library')}>
            <p className="visually-hidden" role="status" aria-live="polite">
              {filtersActive
                ? t('landing.shownCount', { shown: visible.length, total: LIBRARY.length })
                : ''}
            </p>

            {visible.length === 0 ? (
              <div className={styles.emptyState}>
                <p className={styles.emptyTitle}>{t('landing.emptyTitle')}</p>
                <p className={styles.emptyHint}>{t('landing.emptyHint')}</p>
                <button type="button" className={styles.emptyReset} onClick={resetFilters}>
                  {t('landing.resetFilters')}
                </button>
              </div>
            ) : (
              <>
                <div className={styles.libraryColumns} aria-hidden="true">
                  <span>{t('landing.columnName')}</span>
                  <span>{t('landing.columnType')}</span>
                </div>
                {COLLECTIONS.map((collection) => {
                  const entries = visible.filter((entry) => entry.collection === collection.id);
                  if (entries.length === 0) {
                    return null;
                  }
                  return (
                    <div key={collection.id} className={styles.libraryGroup}>
                      <h2 className={styles.libraryGroupHeading}>{t(collection.headingKey)}</h2>
                      <ul className={styles.sampleList} aria-label={t(collection.headingKey)}>
                        {entries.map((entry) => (
                          <li key={entry.path}>
                            <SampleRow entry={entry} busy={busy} onOpen={onOpenRemote} />
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </>
            )}
          </section>

          <footer className={styles.landingFooter}>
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
              <span>DOCX · ODT · PPTX · ODP · PDF</span>
              <span aria-hidden="true">·</span>
              <span>{t('landing.privacyFooter')}</span>
              <span aria-hidden="true">·</span>
              <Link className={styles.landingFooterLink} to="/status">
                {t('landing.parityStatus')}
              </Link>
            </span>
          </footer>
        </section>
      </main>
    </div>
  );
}
