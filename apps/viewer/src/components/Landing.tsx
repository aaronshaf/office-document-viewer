import {
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import styles from '../App.module.css';
import type { UseDisplayPreferences } from '../lib/theme';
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

type SampleKind = 'docx' | 'odt' | 'slide' | 'pdf';
type CollectionId = 'academic' | 'fixtures';
type FormatFilter = 'all' | SampleKind;
type CategoryFilter = 'all' | 'documents' | 'pdfs' | 'presentations';
type LayoutMode = 'list' | 'grid';

interface LibraryEntry {
  readonly name: string;
  readonly path: string;
  readonly collection: CollectionId;
  readonly kind: SampleKind;
  /** Upper-case file extension shown in the format pill, e.g. `DOCX`. */
  readonly ext: string;
}

const COLLECTIONS: readonly { readonly id: CollectionId; readonly heading: string }[] = [
  { id: 'academic', heading: 'Academic sample corpus' },
  { id: 'fixtures', heading: 'Quick test fixtures' },
];

const FORMAT_CHIPS: readonly { readonly id: FormatFilter; readonly label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'docx', label: 'DOCX' },
  { id: 'odt', label: 'ODT' },
  { id: 'pdf', label: 'PDF' },
  { id: 'slide', label: 'Slides' },
];

const CATEGORIES: readonly {
  readonly id: CategoryFilter;
  readonly label: string;
  readonly kinds: readonly SampleKind[];
}[] = [
  { id: 'all', label: 'All files', kinds: ['docx', 'odt', 'pdf', 'slide'] },
  { id: 'documents', label: 'Documents', kinds: ['docx', 'odt'] },
  { id: 'pdfs', label: 'PDFs', kinds: ['pdf'] },
  { id: 'presentations', label: 'Presentations', kinds: ['slide'] },
];

const LAYOUT_STORAGE_KEY = 'odv-landing-layout';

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
  ...SAMPLE_DOCUMENTS.map((sample) => toEntry(sample, 'fixtures')),
];

const COLLECTION_LABEL: Readonly<Record<CollectionId, string>> = {
  academic: 'Academic corpus',
  fixtures: 'Quick fixture',
};

function matchesQuery(entry: LibraryEntry, query: string): boolean {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return true;
  }
  const haystack =
    `${entry.name} ${entry.path} ${entry.ext} ${COLLECTION_LABEL[entry.collection]}`.toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function readStoredLayout(): LayoutMode {
  try {
    return window.localStorage.getItem(LAYOUT_STORAGE_KEY) === 'grid' ? 'grid' : 'list';
  } catch {
    return 'list';
  }
}

function hasFiles(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

const FORMAT_ICON_CLASS: Readonly<Record<SampleKind, string>> = {
  docx: styles.formatIconDocx ?? '',
  odt: styles.formatIconOdt ?? '',
  pdf: styles.formatIconPdf ?? '',
  slide: styles.formatIconSlide ?? '',
};

const FORMAT_PILL_CLASS: Readonly<Record<SampleKind, string>> = {
  docx: styles.formatPillDocx ?? '',
  odt: styles.formatPillOdt ?? '',
  pdf: styles.formatPillPdf ?? '',
  slide: styles.formatPillSlide ?? '',
};

/** Filled dog-ear page glyph; the fill colour comes from the format class (`--doc-fill`). */
function FormatIcon({ kind, size = 22 }: { readonly kind: SampleKind; readonly size?: number }) {
  return (
    <svg
      className={`${styles.formatIcon} ${FORMAT_ICON_CLASS[kind]}`}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M4 1.5h7.5L16 6v11.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-15a1 1 0 0 1 1-1Z"
        fill="var(--doc-fill)"
      />
      <path d="M11.5 1.5V5a1 1 0 0 0 1 1H16l-4.5-4.5Z" fill="var(--color-doc-fold)" />
      {kind === 'slide' ? (
        <rect
          x="5.5"
          y="9"
          width="8"
          height="5.5"
          rx="1"
          stroke="var(--color-doc-ink)"
          strokeWidth="1.3"
        />
      ) : (
        <path
          d={
            kind === 'odt'
              ? 'M6 10h8M6 12.5h5'
              : kind === 'pdf'
                ? 'M6 10h8M6 12.5h8M6 15h4'
                : 'M6 9.5h8M6 12h8M6 14.5h5'
          }
          stroke="var(--color-doc-ink)"
          strokeWidth="1.3"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}

function FormatPill({ entry }: { readonly entry: LibraryEntry }) {
  return (
    <span className={`${styles.formatPill} ${FORMAT_PILL_CLASS[entry.kind]}`} aria-hidden="true">
      {entry.ext}
    </span>
  );
}

interface SampleItemProps {
  readonly entry: LibraryEntry;
  readonly busy: boolean;
  readonly onOpen: (path: string) => void;
}

/** One list row; the pill and collection are decorative so the button's accessible name stays the title. */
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
        <FormatIcon kind={entry.kind} />
        <span className={styles.sampleName}>{entry.name}</span>
      </span>
      <span className={styles.sampleRowType}>
        <FormatPill entry={entry} />
      </span>
      <span className={styles.sampleRowCollection} aria-hidden="true">
        {COLLECTION_LABEL[entry.collection]}
      </span>
    </button>
  );
}

/** One grid card: a quiet page-sheet thumbnail above the title and format pill. */
function SampleCard({ entry, busy, onOpen }: SampleItemProps) {
  return (
    <button
      type="button"
      className={styles.sampleCard}
      disabled={busy}
      title={entry.path}
      onClick={() => onOpen(entry.path)}
    >
      <span
        className={`${styles.sampleThumb} ${entry.kind === 'slide' ? styles.sampleThumbSlide : ''}`}
        aria-hidden="true"
      >
        <span className={styles.sampleSheet}>
          <span className={styles.sampleSheetLine} />
          <span className={styles.sampleSheetLine} />
          <span className={styles.sampleSheetLine} />
          <span className={`${styles.sampleSheetLine} ${styles.sampleSheetLineShort}`} />
        </span>
      </span>
      <span className={styles.sampleCardFooter}>
        <FormatIcon kind={entry.kind} size={20} />
        <span className={styles.sampleCardTitle}>{entry.name}</span>
        <FormatPill entry={entry} />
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
  return (
    <svg {...common}>
      <path
        d="M4.5 2.5h6l3 3v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d={id === 'pdfs' ? 'M6.5 9.5h5M6.5 12h5' : 'M6.5 8.5h5M6.5 11h3'}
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
  onOpenFile,
  onOpenRemote,
  display,
}: LandingProps) {
  const [dragging, setDragging] = useState(false);
  const [address, setAddress] = useState('');
  const [query, setQuery] = useState('');
  const [format, setFormat] = useState<FormatFilter>('all');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [layout, setLayout] = useState<LayoutMode>(readStoredLayout);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const busy = loadingLabel !== null;

  const categoryKinds = CATEGORIES.find((item) => item.id === category)?.kinds ?? [];
  const visible = LIBRARY.filter(
    (entry) =>
      (format === 'all' || entry.kind === format) &&
      categoryKinds.includes(entry.kind) &&
      matchesQuery(entry, query),
  );
  const filtersActive = query.trim() !== '' || format !== 'all' || category !== 'all';

  const resetFilters = () => {
    setQuery('');
    setFormat('all');
    setCategory('all');
  };

  const chooseLayout = (next: LayoutMode) => {
    setLayout(next);
    try {
      window.localStorage.setItem(LAYOUT_STORAGE_KEY, next);
    } catch {
      // Storage can be unavailable (private mode); the choice then lasts for this visit only.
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
      <header className={styles.landingHeader}>
        <span className={styles.brand}>
          <span className={styles.brandMark} aria-hidden="true">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
              <path
                d="M3.5 2.5h6l3 3v8a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinejoin="round"
              />
              <path
                d="M5.5 8h5M5.5 10.75h3.5"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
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
            aria-label="Search sample documents"
            placeholder="Search sample documents…"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          {query !== '' && (
            <button
              type="button"
              className={styles.landingSearchClear}
              aria-label="Clear search"
              onClick={() => {
                setQuery('');
                searchInputRef.current?.focus();
              }}
            >
              <span aria-hidden="true">×</span>
            </button>
          )}
        </div>

        <div className={styles.displayControls} role="group" aria-label="Display">
          <ThemeSegmented
            themePreference={display.themePreference}
            onChange={display.setThemePreference}
          />
          <button
            type="button"
            className={styles.button}
            data-testid="high-contrast-toggle"
            aria-pressed={display.highContrast}
            title="High contrast (works in Light and Dark)"
            onClick={display.toggleHighContrast}
          >
            High Contrast
          </button>
          <button
            type="button"
            className={styles.button}
            data-testid="dyslexia-toggle"
            aria-pressed={display.dyslexiaMode}
            title="Dyslexia-friendly font and spacing"
            onClick={display.toggleDyslexiaMode}
          >
            Dyslexia
          </button>
        </div>
      </header>

      {(error !== null || loadingLabel !== null) && (
        <div className={styles.landingNotices}>
          {error !== null && (
            <div role="alert" className={styles.alert}>
              {error}
            </div>
          )}

          {loadingLabel !== null && (
            <div role="status" aria-live="polite" className={styles.status}>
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
                    aria-label="Opening document"
                    title={loadingProgressDetail ?? undefined}
                  >
                    <div
                      className={styles.parseProgressFill}
                      style={{ width: `${Math.round(loadingProgress * 100)}%` }}
                    />
                  </div>
                )}
              </div>
            </div>
          )}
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
              width="22"
              height="22"
              viewBox="0 0 22 22"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              <path d="M11 4.5v13M4.5 11h13" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
            Open file
          </button>

          <nav className={styles.landingNav} aria-label="File categories">
            {CATEGORIES.map((item) => (
              <button
                key={item.id}
                type="button"
                className={styles.railNavItem}
                aria-pressed={category === item.id}
                onClick={() => {
                  setCategory(item.id);
                  setFormat('all');
                }}
              >
                <CategoryIcon id={item.id} />
                <span className={styles.railNavLabel}>{item.label}</span>
                <span className={styles.railNavCount}>{countFor(item.kinds)}</span>
              </button>
            ))}
          </nav>

          <section className={styles.card} aria-labelledby="dropzone-heading">
            <h2 id="dropzone-heading">Choose a file</h2>
            <p className={styles.cardHint}>
              Drag a .docx, .odt, .pptx, .odp, or .pdf file anywhere on this page, or pick it from
              your computer.
            </p>

            <div className={`${styles.dropzone} ${dragging ? styles.dropzoneActive : ''}`}>
              <span className={styles.dropzoneIcon} aria-hidden="true">
                <svg width="18" height="18" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M8 10.5V3m0 0L5 6m3-3 3 3M3 11.5v1a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-1"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
              <p className={styles.dropzoneTitle}>Drop your document here</p>
              <p className={styles.dropzoneNote}>or</p>
              <label className="visually-hidden" htmlFor="document-file-input">
                Choose a document (.docx, .odt, .pptx, .odp, .pdf)
              </label>
              <input
                ref={fileInputRef}
                id="document-file-input"
                className={styles.fileInput}
                type="file"
                accept=".docx,.odt,.pptx,.odp,.pdf"
                disabled={busy}
                onChange={handleFileInput}
              />
            </div>
          </section>

          <section className={styles.card} aria-labelledby="sources-heading">
            <h2 id="sources-heading">Open from a link</h2>
            <p className={styles.cardHint}>
              Enter a path on this site, or an https:// address that allows cross-origin requests.
            </p>
            <form className={styles.form} onSubmit={handleAddressSubmit}>
              <label className={styles.label} htmlFor="document-address-input">
                Document address
              </label>
              <input
                id="document-address-input"
                className={styles.textInput}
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
                className={styles.button}
                disabled={busy || address.trim() === ''}
              >
                Open address
              </button>
            </form>
          </section>

          <p className={styles.privacyNote}>100% client-side — your files never leave your browser</p>
        </div>

        <section className={styles.landingBrowser} aria-labelledby="landing-heading">
          <div className={styles.browserHeading}>
            <div className={styles.browserHeadingText}>
              <h1 id="landing-heading">Open an Office document</h1>
              <p className={styles.lede}>
                Read Word, OpenDocument, PowerPoint, Impress, and PDF files with faithful layout,
                then inspect the structure behind them.
              </p>
            </div>
            <div className={styles.layoutToggle} role="group" aria-label="Library layout">
              <button
                type="button"
                className={styles.layoutToggleButton}
                aria-label="List view"
                aria-pressed={layout === 'list'}
                onClick={() => chooseLayout('list')}
              >
                <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true" focusable="false">
                  <path
                    d="M6.5 5h8M6.5 9h8M6.5 13h8M3.5 5h.01M3.5 9h.01M3.5 13h.01"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                  />
                </svg>
              </button>
              <button
                type="button"
                className={styles.layoutToggleButton}
                aria-label="Grid view"
                aria-pressed={layout === 'grid'}
                onClick={() => chooseLayout('grid')}
              >
                <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden="true" focusable="false">
                  <rect x="3" y="3" width="4.75" height="4.75" rx="1" stroke="currentColor" strokeWidth="1.6" />
                  <rect x="10.25" y="3" width="4.75" height="4.75" rx="1" stroke="currentColor" strokeWidth="1.6" />
                  <rect x="3" y="10.25" width="4.75" height="4.75" rx="1" stroke="currentColor" strokeWidth="1.6" />
                  <rect x="10.25" y="10.25" width="4.75" height="4.75" rx="1" stroke="currentColor" strokeWidth="1.6" />
                </svg>
              </button>
            </div>
          </div>

          <section className={styles.library} aria-labelledby="library-heading">
            <div className={styles.libraryHeading}>
              <h2 id="library-heading">Sample library</h2>
              <div className={styles.formatChips} role="group" aria-label="Filter by format">
                {FORMAT_CHIPS.map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    className={styles.formatChip}
                    aria-pressed={format === chip.id && (chip.id !== 'all' || category === 'all')}
                    onClick={() => {
                      setFormat(chip.id);
                      setCategory('all');
                    }}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>
            <p className={`${styles.cardHint} ${styles.libraryHint}`}>
              Bundled documents for trying the viewer without uploading anything.
            </p>
            <p className="visually-hidden" role="status" aria-live="polite">
              {filtersActive ? `${visible.length} of ${LIBRARY.length} documents shown` : ''}
            </p>

            {visible.length === 0 ? (
              <div className={styles.emptyState}>
                <p className={styles.emptyTitle}>No matching documents</p>
                <p className={styles.emptyHint}>Try a different name, format, or clear the filters.</p>
                <button type="button" className={styles.emptyReset} onClick={resetFilters}>
                  Reset filters
                </button>
              </div>
            ) : (
              <>
                {layout === 'list' && (
                  <div className={styles.libraryColumns} aria-hidden="true">
                    <span>Name</span>
                    <span>Type</span>
                    <span className={styles.libraryColumnCollection}>Collection</span>
                  </div>
                )}
                {COLLECTIONS.map((collection) => {
                  const entries = visible.filter((entry) => entry.collection === collection.id);
                  if (entries.length === 0) {
                    return null;
                  }
                  return (
                    <div key={collection.id} className={styles.libraryGroup}>
                      <h3 className={styles.libraryGroupHeading}>{collection.heading}</h3>
                      <ul
                        className={layout === 'grid' ? styles.sampleGrid : styles.sampleList}
                        aria-label={collection.heading}
                      >
                        {entries.map((entry) => (
                          <li key={entry.path}>
                            {layout === 'grid' ? (
                              <SampleCard entry={entry} busy={busy} onOpen={onOpenRemote} />
                            ) : (
                              <SampleRow entry={entry} busy={busy} onOpen={onOpenRemote} />
                            )}
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </>
            )}
          </section>
        </section>
      </main>
    </div>
  );
}
