import { useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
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

function sampleKind(path: string): SampleKind {
  if (/\.pdf$/i.test(path)) {
    return 'pdf';
  }
  if (/\.(pptx|odp)$/i.test(path)) {
    return 'slide';
  }
  return /\.odt$/i.test(path) ? 'odt' : 'docx';
}

function SampleGlyph({ kind }: { readonly kind: SampleKind }) {
  if (kind === 'slide') {
    return (
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect x="2" y="3" width="12" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
        <path d="M8 11v2.5M5.5 13.5h5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4 2h5l3 3v8.5a.5.5 0 0 1-.5.5h-7a.5.5 0 0 1-.5-.5v-11A.5.5 0 0 1 4 2Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path
        d={
          kind === 'odt'
            ? 'M6 8h4M6 10.5h2.5'
            : kind === 'pdf'
              ? 'M6 8.5h4M6 11h4'
              : 'M6 7.5h4M6 10h4M6 12h2'
        }
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

interface SampleButtonProps {
  readonly sample: { readonly name: string; readonly path: string };
  readonly busy: boolean;
  readonly onOpen: (path: string) => void;
}

/** Single-line hairline row; the format badge is decorative so the button's accessible name stays clean. */
function SampleButton({ sample, busy, onOpen }: SampleButtonProps) {
  const kind = sampleKind(sample.path);
  const badgeClass = `${styles.sampleBadge} ${
    kind === 'slide'
      ? styles.sampleBadgeSlide
      : kind === 'odt' || kind === 'pdf'
        ? styles.sampleBadgeOdt
        : ''
  }`;
  return (
    <button
      type="button"
      className={styles.sampleButton}
      disabled={busy}
      onClick={() => onOpen(sample.path)}
    >
      <span className={badgeClass} aria-hidden="true">
        <SampleGlyph kind={kind} />
      </span>
      <span className={styles.sampleName}>{sample.name}</span>
      <span className={styles.samplePath} title={sample.path}>
        {sample.path}
      </span>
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
  const [dragging, setDragging] = useState(false);
  const [address, setAddress] = useState('');
  const busy = loadingLabel !== null;

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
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
    <div className={styles.landing}>
      <header className={styles.landingHeader}>
        <span className={styles.brand}>
          <span className={styles.brandMark} aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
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

      <main className={styles.landingMain}>
        <section className={styles.hero} aria-labelledby="landing-heading">
          <h1 id="landing-heading">Open an Office document</h1>
          <p className={styles.lede}>
            Read Word (.docx), OpenDocument (.odt), PowerPoint (.pptx), Impress (.odp), and PDF
            (.pdf) files with faithful layout, then inspect the structure behind them.
          </p>
          <p className={styles.privacy}>100% client-side — your files never leave your browser.</p>
        </section>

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

        <div className={styles.cards}>
          <div className={styles.landingLeft}>
            <section className={styles.card} aria-labelledby="dropzone-heading">
              <h2 id="dropzone-heading">Choose a file</h2>
              <p className={styles.cardHint}>
                Drag a .docx, .odt, .pptx, .odp, or .pdf file onto the area below, or pick it from your
                computer.
              </p>

              <div
                className={`${styles.dropzone} ${dragging ? styles.dropzoneActive : ''}`}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
              >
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
                  id="document-file-input"
                  className={styles.fileInput}
                  type="file"
                  accept=".docx,.odt,.pptx,.odp,.pdf"
                  disabled={busy}
                  onChange={handleFileInput}
                />
              </div>
            </section>

            <aside className={styles.card} aria-labelledby="sources-heading">
              <h2 id="sources-heading">Open from a link</h2>
              <p className={styles.cardHint}>
                Enter a path on this site, or an https:// address that allows cross-origin
                requests.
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
            </aside>
          </div>

          <section className={styles.card} aria-labelledby="library-heading">
            <h2 id="library-heading">Sample library</h2>
            <p className={styles.cardHint}>
              Bundled documents for trying the viewer without uploading anything.
            </p>

            <h3 className={styles.label}>Academic sample corpus</h3>
            <ul className={styles.sampleList} aria-label="Academic sample corpus">
              {ACADEMIC_SAMPLE_DOCUMENTS.map((sample) => (
                <li key={sample.path}>
                  <SampleButton sample={sample} busy={busy} onOpen={onOpenRemote} />
                </li>
              ))}
            </ul>

            <h3 className={styles.label}>Validation &amp; torture samples</h3>
            <ul className={styles.sampleList} aria-label="Validation and torture samples">
              {SAMPLE_DOCUMENTS.map((sample) => (
                <li key={sample.path}>
                  <SampleButton sample={sample} busy={busy} onOpen={onOpenRemote} />
                </li>
              ))}
            </ul>
          </section>
        </div>
      </main>
    </div>
  );
}
