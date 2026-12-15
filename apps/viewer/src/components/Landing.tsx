import {
  useRef,
  useState,
  type CSSProperties,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
} from 'react';
import styles from '../App.module.css';
import type { UseDisplayPreferences } from '../lib/theme';
import type { LandingFilterType } from '../router';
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

export const STRESS_SAMPLE_DOCUMENTS = [
  {
    name: 'IRS Form 1040 — 207 AcroForm Fields & 906 Vector Paths (.pdf)',
    path: '/test-documents/irs-form-1040.pdf',
  },
  {
    name: 'TraceMonkey PLDI Paper — 14 Pages, 604 Paths & 90 Images (.pdf)',
    path: '/test-documents/pdfjs-tracemonkey.pdf',
  },
  {
    name: 'Vector Canvas Curves, Paths & Clipping Stress (.pdf)',
    path: '/test-documents/pdfjs-canvas-vectors.pdf',
  },
  {
    name: 'DeviceCMYK JPEG Color Space Conversion (.pdf)',
    path: '/test-documents/pdfjs-cmyk-jpeg.pdf',
  },
  {
    name: 'PDF Transparency & Blend Modes — 32 Images (.pdf)',
    path: '/test-documents/pdfjs-blendmode.pdf',
  },
  {
    name: 'Color-Key Image Masking Stress (.pdf)',
    path: '/test-documents/pdfjs-colorkeymask.pdf',
  },
  {
    name: 'Arabic RTL Logical-Order PDF (.pdf)',
    path: '/test-documents/pdfjs-arabic-rtl.pdf',
  },
  {
    name: 'Mixed Page Rotations — 0°/90°/180°/270° (.pdf)',
    path: '/test-documents/pdfjs-rotation-mixed.pdf',
  },
  {
    name: 'Interactive AcroForm Text Widgets (.pdf)',
    path: '/test-documents/pdfjs-text-widget.pdf',
  },
  {
    name: 'NTU Bilingual Chinese/English Dissertation — 25 Pages (.docx)',
    path: '/test-documents/ntu-dissertation-bilingual.docx',
  },
  {
    name: 'Complicated Layout — TOC Leaders, Nested Lists & GridTable4 (.docx)',
    path: '/test-documents/oxpt-complicated-layout.docx',
  },
  {
    name: 'Heavy Multi-Equation OMML Math Torture (.docx)',
    path: '/test-documents/docling-multi-omml.docx',
  },
  {
    name: 'Embedded SmartArt Diagram & Fallback (.docx)',
    path: '/test-documents/tika-smartart-diagram.docx',
  },
  {
    name: 'Hebrew RTL Bidi Table Torture (.docx)',
    path: '/test-documents/oxpt-rtl-table.docx',
  },
  {
    name: 'Rotated Text Frame & Floating Anchor (.docx)',
    path: '/test-documents/lo-exotic-rotated-textframe.docx',
  },
  {
    name: 'Modern Extended ChartEx Document (.docx)',
    path: '/test-documents/poi-chartex-modern.docx',
  },
  {
    name: 'ODT Contextual Spacing & Multi-Section Flow (.odt)',
    path: '/test-documents/lo-odt-contextual-sections.odt',
  },
  {
    name: 'ODT Floating Images & No-Body-Wrap (.odt)',
    path: '/test-documents/lo-odt-floating-wrap.odt',
  },
  {
    name: 'ODT Form Controls & Z-Index Layering (.odt)',
    path: '/test-documents/lo-odt-form-zindex.odt',
  },
  {
    name: '28-Slide Keyframes Stress Deck — 1,149 Elements (.pptx)',
    path: '/test-documents/poi-keyframes-shapes.pptx',
  },
  {
    name: '11-Slide Presentation with Comments — 84 Elements (.pptx)',
    path: '/test-documents/poi-comments-deck.pptx',
  },
  {
    name: 'Master & Layout Placeholder Color Inheritance (.pptx)',
    path: '/test-documents/poi-placeholder-colors.pptx',
  },
  {
    name: 'ODP Tiled Bitmap Background & 39 Objects (.odp)',
    path: '/test-documents/lo-odp-tile-background.odp',
  },
  {
    name: 'ODP Resilient Malformed Dash Enum Parsing (.odp)',
    path: '/test-documents/lo-odp-invalid-enums.odp',
  },
  {
    name: 'ODP Slide Table Cell Fills & Borders (.odp)',
    path: '/test-documents/lo-slides-table-fill.odp',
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

const COLLECTIONS: readonly { readonly id: CollectionId; readonly heading: string }[] = [
  { id: 'academic', heading: 'Academic sample corpus' },
  { id: 'stress', heading: 'Stress & edge-case tests' },
  { id: 'fixtures', heading: 'Quick test fixtures' },
];

const FORMAT_CHIPS: readonly {
  readonly id: LandingFilterType | 'all';
  readonly label: string;
}[] = [
  { id: 'all', label: 'All' },
  { id: 'docx', label: 'DOCX' },
  { id: 'odt', label: 'ODT' },
  { id: 'pdf', label: 'PDF' },
  { id: 'slides', label: 'Slides' },
];

const CATEGORIES: readonly {
  readonly id: CategoryFilter;
  readonly filterType: LandingFilterType | undefined;
  readonly label: string;
  readonly kinds: readonly SampleKind[];
}[] = [
  { id: 'all', filterType: undefined, label: 'All files', kinds: ['docx', 'odt', 'pdf', 'slide'] },
  { id: 'documents', filterType: 'documents', label: 'Documents', kinds: ['docx', 'odt'] },
  { id: 'pdfs', filterType: 'pdf', label: 'PDFs', kinds: ['pdf'] },
  { id: 'presentations', filterType: 'slides', label: 'Presentations', kinds: ['slide'] },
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

const COLLECTION_LABEL: Readonly<Record<CollectionId, string>> = {
  academic: 'Academic corpus',
  stress: 'Stress test',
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

function hasFiles(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

const FORMAT_ICON_CLASS: Readonly<Record<SampleKind, string>> = {
  docx: styles.formatIconDocx ?? '',
  odt: styles.formatIconOdt ?? '',
  pdf: styles.formatIconPdf ?? '',
  slide: styles.formatIconSlide ?? '',
};

/** Compact rounded-square file-type glyph colored via `--doc-fill`. */
function FormatIcon({ kind, size = 18 }: { readonly kind: SampleKind; readonly size?: number }) {
  return (
    <svg
      className={`${styles.formatIcon} ${FORMAT_ICON_CLASS[kind]}`}
      width={size}
      height={size}
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="1.5" y="1.5" width="15" height="15" rx="3" fill="var(--doc-fill)" />
      {kind === 'slide' ? (
        <rect
          x="4.5"
          y="5.5"
          width="9"
          height="7"
          rx="1"
          stroke="var(--color-doc-ink)"
          strokeWidth="1.4"
        />
      ) : (
        <path
          d={
            kind === 'odt'
              ? 'M5 6.5h8M5 9.25h8M5 12h4.5'
              : kind === 'pdf'
                ? 'M5.5 6.25h7M5.5 9h7M5.5 11.75h4.5'
                : 'M5 6.25h8M5 9h8M5 11.75h5'
          }
          stroke="var(--color-doc-ink)"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}

function CollectionIcon() {
  return (
    <svg
      className={styles.sampleCollectionIcon}
      width="15"
      height="15"
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M2.5 5.25A1.25 1.25 0 0 1 3.75 4h3.1l1.4 1.5h6a1.25 1.25 0 0 1 1.25 1.25v6A1.25 1.25 0 0 1 14.25 14H3.75a1.25 1.25 0 0 1-1.25-1.25v-7.5Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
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

/** One list row; the type and collection are decorative so the button's accessible name stays the title. */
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
      <span className={styles.sampleRowType} aria-hidden="true">
        {formatColumnLabel(entry)}
      </span>
      <span className={styles.sampleRowCollection} aria-hidden="true">
        <CollectionIcon />
        <span>{COLLECTION_LABEL[entry.collection]}</span>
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
  filterType,
  searchQuery,
  onFilterTypeChange,
  onSearchQueryChange,
  onResetFilters,
  onOpenFile,
  onOpenRemote,
  display,
}: LandingProps) {
  const [dragging, setDragging] = useState(false);
  const [address, setAddress] = useState('');
  const [linkFormOpen, setLinkFormOpen] = useState(false);
  const [localQuery, setLocalQuery] = useState('');
  const [localFilterType, setLocalFilterType] = useState<LandingFilterType | undefined>(undefined);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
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
    (entry) => allowedKinds.includes(entry.kind) && matchesQuery(entry, query),
  );
  const filtersActive = query.trim() !== '' || activeFilterType !== undefined;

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
        Skip to documents
      </a>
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
                aria-label="Opening document"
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
                aria-pressed={activeFilterType === item.filterType}
                onClick={() => setActiveFilterType(item.filterType)}
              >
                <CategoryIcon id={item.id} />
                <span className={styles.railNavLabel}>{item.label}</span>
                <span className={styles.railNavCount}>{countFor(item.kinds)}</span>
              </button>
            ))}
          </nav>

          <label className="visually-hidden" htmlFor="document-file-input">
            Choose a document (.docx, .odt, .pptx, .odp, .pdf)
          </label>
          <input
            ref={fileInputRef}
            id="document-file-input"
            className="visually-hidden"
            type="file"
            accept=".docx,.odt,.pptx,.odp,.pdf"
            disabled={busy}
            onChange={handleFileInput}
          />

          <div className={styles.railDivider} role="separator" />

          <div className={styles.railSection}>
            <button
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
              <span className={styles.railNavLabel}>Open from link</span>
            </button>
            {linkFormOpen && (
              <form id="landing-link-form" className={styles.railForm} onSubmit={handleAddressSubmit}>
                <label className="visually-hidden" htmlFor="document-address-input">
                  Document address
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
                  Open
                </button>
              </form>
            )}
          </div>

          <p className={styles.privacyNote}>Drop a file anywhere · Local only</p>
        </div>

        <section
          id="odv-landing-browser"
          tabIndex={-1}
          className={styles.landingBrowser}
          aria-labelledby="landing-heading"
        >
          <div className={styles.browserHeading}>
            <div className={styles.browserHeadingText}>
              <h1 id="landing-heading">Open an Office document</h1>
              <p className={styles.lede}>
                Word, OpenDocument, PowerPoint, Impress, and PDF — rendered locally.
              </p>
            </div>
            <div className={styles.formatChips} role="group" aria-label="Filter by format">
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
                    {chip.label}
                  </button>
                );
              })}
            </div>
          </div>

          <section className={styles.library} aria-label="Sample library">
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
                <div className={styles.libraryColumns} aria-hidden="true">
                  <span>Name</span>
                  <span>Type</span>
                  <span className={styles.libraryColumnCollection}>Location</span>
                </div>
                {COLLECTIONS.map((collection) => {
                  const entries = visible.filter((entry) => entry.collection === collection.id);
                  if (entries.length === 0) {
                    return null;
                  }
                  return (
                    <div key={collection.id} className={styles.libraryGroup}>
                      <h2 className={styles.libraryGroupHeading}>{collection.heading}</h2>
                      <ul className={styles.sampleList} aria-label={collection.heading}>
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

          <footer className={styles.landingFooter} aria-label="Application information">
            <span className={styles.landingFooterMeta}>
              <span>Office Document Viewer</span>
              <span aria-hidden="true">·</span>
              <span>Apache-2.0</span>
            </span>
            <span className={styles.landingFooterMeta}>
              <span>DOCX · ODT · PPTX · ODP · PDF</span>
              <span aria-hidden="true">·</span>
              <span>100% client-side, zero uploads</span>
            </span>
          </footer>
        </section>
      </main>
    </div>
  );
}
