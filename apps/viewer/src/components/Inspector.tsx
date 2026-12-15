import { useCallback, useMemo, useState } from 'react';
import {
  computeDocumentIntegrity,
  exportDocumentToMarkdown,
  type Diagnostic,
  type DocumentIntegrityReport,
  type OfficeDocumentIR,
  type PdfA11yInferenceSummary,
  type PdfDocumentIR,
  type RevisionViewMode,
} from '@office-document-viewer/core';
import { buildFontPlan, exportSelfContainedHtml } from '@office-document-viewer/renderer';
import styles from '../App.module.css';
import { formatApaCitation, formatBibTeX } from '../lib/citation';
import {
  extractDocumentReferences,
  referencesToBibTeX,
  referencesToCslJson,
  referencesToRIS,
} from '../lib/references';
import { pdfToMarkdown } from '../lib/pdfExport';

/** Writes text to the clipboard, falling back to a hidden textarea when the async API is unavailable. */
async function writeClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.left = '-9999px';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    document.body.removeChild(textarea);
  }
}

export interface InspectorProps {
  readonly doc: OfficeDocumentIR;
  /** Display name used for exported integrity filenames. */
  readonly documentTitle?: string;
  /** Precomputed integrity report; computed from `doc` when omitted. */
  readonly integrity?: DocumentIntegrityReport;
  /** Active revision view used for Markdown export (`final`, `all-markup`, or `original`). */
  readonly revisionMode?: RevisionViewMode;
  /** When true, tracked revisions appear in Markdown export (superseded by `revisionMode`). */
  readonly showMarkup?: boolean;
  /** Reader highlights and notes to embed in archival HTML export. */
  readonly readerNotes?: readonly {
    readonly quote?: string;
    readonly note: string;
    readonly color?: string;
  }[];
}

function safeExportBasename(title: string | undefined): string {
  const raw =
    title === undefined || title.trim() === ''
      ? 'document'
      : title.trim().replace(/\.[a-z0-9]+$/i, '');
  const safe = raw.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '');
  return safe === '' ? 'document' : safe;
}

function academicIntegrityParagraph(
  doc: OfficeDocumentIR,
  integrity: DocumentIntegrityReport,
): string {
  const title = doc.metadata.title?.trim() || 'Untitled document';
  const grade =
    integrity.grade === 'verified'
      ? 'verified integrity'
      : integrity.grade === 'advisory'
        ? 'advisory integrity (warnings only)'
        : 'degraded integrity';
  const { counts } = integrity;
  const reading =
    integrity.readingTimeMinutes === 0
      ? 'negligible reading time'
      : `approximately ${integrity.readingTimeMinutes} minute${integrity.readingTimeMinutes === 1 ? '' : 's'} reading time`;
  const structure =
    doc.kind === 'pdf'
      ? `${doc.pages.length} pages, ${counts.tables} tables, ${counts.figures} figures`
      : doc.kind === 'presentation'
      ? `${counts.slides} slides, ${counts.tables} tables, ${counts.figures} figures`
      : `${counts.headings} headings, ${counts.tables} tables, ${counts.figures} figures, ${counts.equations} equations, ${counts.footnotes} footnotes, ${counts.endnotes} endnotes, ${counts.comments} comments`;
  const diagnostics = `${integrity.errorCount} errors, ${integrity.warningCount} warnings, ${integrity.irViolationCount} invariant violation${integrity.irViolationCount === 1 ? '' : 's'}`;
  return (
    `${title} (${doc.format.toUpperCase()}) was assessed with ${grade}: ` +
    `${integrity.wordCount.toLocaleString()} words (${reading}); ` +
    `structure includes ${structure}; ` +
    `fonts declared ${integrity.fonts.total} (${integrity.fonts.embedded} embedded); ` +
    `parser diagnostics: ${diagnostics}.`
  );
}

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? singular : pluralForm}`;
}

function integritySummary(integrity: DocumentIntegrityReport): {
  readonly label: string;
  readonly detail: string;
  readonly className: string;
} {
  switch (integrity.grade) {
    case 'verified':
      return {
        label: '✓ Verified Integrity',
        detail: '0 errors · 0 dropped-content warnings · all invariants passed',
        className: styles.integrityVerified ?? '',
      };
    case 'advisory':
      return {
        label: '⚠ Advisory',
        detail: `${plural(integrity.warningCount, 'warning')} · 0 errors · all invariants passed`,
        className: styles.integrityAdvisory ?? '',
      };
    case 'degraded':
      return {
        label: '✕ Degraded',
        detail: `${plural(integrity.errorCount, 'error')} · ${plural(integrity.irViolationCount, 'invariant violation')}${
          integrity.warningCount > 0 ? ` · ${plural(integrity.warningCount, 'warning')}` : ''
        }`,
        className: styles.integrityDegraded ?? '',
      };
  }
}

interface Metric {
  readonly label: string;
  readonly value: string;
}

function telemetryMetrics(doc: OfficeDocumentIR, integrity: DocumentIntegrityReport): Metric[] {
  const { counts } = integrity;
  const readingTime =
    integrity.readingTimeMinutes === 0 ? '—' : `~${integrity.readingTimeMinutes} min`;
  const common: Metric[] = [
    { label: 'Words', value: integrity.wordCount.toLocaleString() },
    { label: 'Reading time', value: readingTime },
  ];
  if (doc.kind === 'pdf') {
    const pages = doc.pages;
    const sum = (pick: (page: PdfDocumentIR['pages'][number]) => number): number =>
      pages.reduce((total, page) => total + pick(page), 0);
    return [
      { label: 'Pages', value: pages.length.toLocaleString() },
      { label: 'Words', value: integrity.wordCount.toLocaleString() },
      { label: 'Images', value: sum((page) => page.images.length).toLocaleString() },
      { label: 'Vector Paths', value: sum((page) => page.paths.length).toLocaleString() },
      { label: 'Annotations', value: sum((page) => page.annotations.length).toLocaleString() },
      { label: 'Fonts', value: integrity.fonts.total.toLocaleString() },
    ];
  }
  if (doc.kind === 'presentation') {
    const slideComments = doc.slides.reduce(
      (sum, slide) => sum + (slide.comments?.length ?? 0),
      0,
    );
    return [
      { label: 'Slides', value: counts.slides.toLocaleString() },
      ...common,
      { label: 'Tables', value: counts.tables.toLocaleString() },
      { label: 'Figures', value: counts.figures.toLocaleString() },
      { label: 'Comments', value: slideComments.toLocaleString() },
    ];
  }
  return [
    ...common,
    { label: 'Headings', value: counts.headings.toLocaleString() },
    { label: 'Tables', value: counts.tables.toLocaleString() },
    { label: 'Figures', value: counts.figures.toLocaleString() },
    { label: 'Equations', value: counts.equations.toLocaleString() },
    { label: 'Footnotes', value: counts.footnotes.toLocaleString() },
    { label: 'Endnotes', value: counts.endnotes.toLocaleString() },
    { label: 'Comments', value: counts.comments.toLocaleString() },
    {
      label: 'Revisions',
      value: (counts.trackedInsertions + counts.trackedDeletions).toLocaleString(),
    },
  ];
}

interface DiagnosticGroup {
  readonly severity: Diagnostic['severity'];
  readonly code: string;
  readonly part: string;
  readonly qname: string;
  readonly message: string;
  readonly count: number;
}

/** Collapses repeated diagnostics (same severity, code, part and element) into one row with a summed count. */
export function groupDiagnostics(diagnostics: readonly Diagnostic[]): DiagnosticGroup[] {
  const groups = new Map<string, DiagnosticGroup>();
  for (const diagnostic of diagnostics) {
    const qname = diagnostic.qname ?? '';
    const key = [diagnostic.severity, diagnostic.code, diagnostic.part, qname].join('\u0000');
    const existing = groups.get(key);
    if (existing) {
      groups.set(key, { ...existing, count: existing.count + diagnostic.count });
    } else {
      groups.set(key, {
        severity: diagnostic.severity,
        code: diagnostic.code,
        part: diagnostic.part,
        qname,
        message: diagnostic.message,
        count: diagnostic.count,
      });
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

function severityClass(severity: Diagnostic['severity']): string {
  switch (severity) {
    case 'error':
      return styles.severityError ?? '';
    case 'warning':
      return styles.severityWarning ?? '';
    case 'info':
      return styles.severityInfo ?? '';
  }
}

function yesNo(value: boolean | undefined): string {
  return value === true ? 'Yes' : 'No';
}

function allowedLabel(value: boolean): string {
  return value ? 'Allowed' : 'Restricted';
}

const PDF_A11Y_SOURCE_LABELS: Record<PdfA11yInferenceSummary['source'], string> = {
  'struct-tree': 'Author-tagged',
  hybrid: 'Hybrid (tagged + inferred)',
  inferred: 'Inferred from layout',
};

/** Non-zero inferred counts as a concise, comma-separated breakdown for the Inspector readout. */
function pdfA11yInferenceBreakdown(summary: PdfA11yInferenceSummary): string {
  const parts: string[] = [];
  const add = (count: number, label: string): void => {
    if (count > 0) {
      parts.push(`${count} ${label}`);
    }
  };
  add(summary.multiColumnPages, 'multi-col page(s)');
  if ((summary.headingsInferred ?? 0) > 0) {
    add(summary.headingsInferred ?? 0, 'heading(s)');
  }
  if ((summary.tablesInferred ?? 0) > 0) {
    add(summary.tablesInferred ?? 0, 'table(s)');
  }
  if ((summary.footnotesInferred ?? 0) > 0) {
    add(summary.footnotesInferred ?? 0, 'footnote(s)');
  }
  add(summary.artifactsFiltered, 'artifact(s) filtered');
  add(summary.listsInferred, 'list(s)');
  add(summary.codeBlocksInferred, 'code block(s)');
  add(summary.formLabelsInferred, 'form label(s)');
  add(summary.figuresInferred, 'figure(s)');
  return parts.join(', ');
}

/** PDF-only Inspector cards: document properties, permissions, signatures, and optional-content layers. */
function PdfInspectorCards({ doc }: { readonly doc: PdfDocumentIR }) {
  const permissions = doc.permissions;
  const signatures = doc.signatures ?? [];
  const ocgs = doc.ocgs ?? [];
  const a11y = doc.a11yInference;
  const breakdown = a11y !== undefined ? pdfA11yInferenceBreakdown(a11y) : '';
  return (
    <>
      <div className={styles.inspectorSection} data-testid="pdf-properties">
        <h2 className={styles.sectionTitle}>PDF properties</h2>
        <dl className={styles.dl}>
          <dt>PDF Version</dt>
          <dd>{doc.pdfVersion}</dd>
          <dt>Tagged PDF</dt>
          <dd>{yesNo(doc.tagged)}</dd>
          <dt>Linearized</dt>
          <dd>{yesNo(doc.linearized)}</dd>
          {doc.encryption !== undefined && (
            <>
              <dt>Encryption</dt>
              <dd>
                {doc.encryption.cipher} (V{doc.encryption.v} R{doc.encryption.r})
              </dd>
            </>
          )}
          {a11y !== undefined && (
            <>
              <dt>Accessibility semantics</dt>
              <dd data-testid="pdf-a11y-inference">
                {PDF_A11Y_SOURCE_LABELS[a11y.source]}
                {breakdown !== '' ? ` · ${breakdown}` : ''}
              </dd>
            </>
          )}
        </dl>
      </div>

      {permissions !== undefined && (
        <div className={styles.inspectorSection} data-testid="pdf-permissions">
          <h2 className={styles.sectionTitle}>Permissions</h2>
          <dl className={styles.dl}>
            <dt>Print</dt>
            <dd>{allowedLabel(permissions.print)}</dd>
            <dt>Copy</dt>
            <dd>{allowedLabel(permissions.copy)}</dd>
            <dt>Modify</dt>
            <dd>{allowedLabel(permissions.modify)}</dd>
            <dt>Fill Forms</dt>
            <dd>{allowedLabel(permissions.fillForms)}</dd>
          </dl>
        </div>
      )}

      {signatures.length > 0 && (
        <div className={styles.inspectorSection} data-testid="pdf-signatures">
          <h2 className={styles.sectionTitle}>Digital Signatures ({signatures.length})</h2>
          <ul className={styles.chipList}>
            {signatures.map((signature, index) => (
              <li
                key={`${signature.name ?? 'signature'}-${index}`}
                className={styles.chip}
                title={[signature.reason, signature.location].filter(Boolean).join(' · ')}
              >
                {signature.name ?? `Signature ${index + 1}`}
                {' · '}
                {signature.byteRangeValid ? 'ByteRange Valid' : 'ByteRange Invalid'}
                {signature.docMdpP !== undefined ? ` · DocMDP P${signature.docMdpP}` : ''}
                {signature.reason !== undefined ? ` · ${signature.reason}` : ''}
                {signature.location !== undefined ? ` · ${signature.location}` : ''}
              </li>
            ))}
          </ul>
        </div>
      )}

      {ocgs.length > 0 && (
        <div className={styles.inspectorSection} data-testid="pdf-layers">
          <h2 className={styles.sectionTitle}>Layers ({ocgs.length})</h2>
          <ul className={styles.chipList}>
            {ocgs.map((layer) => (
              <li key={layer.id} className={styles.chip}>
                {layer.name} · {layer.visible ? 'Visible' : 'Hidden'}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

export function Inspector({
  doc,
  documentTitle,
  integrity: providedIntegrity,
  revisionMode,
  showMarkup = false,
  readerNotes,
}: InspectorProps) {
  const effectiveRevisionMode: RevisionViewMode =
    revisionMode ?? (showMarkup ? 'all-markup' : 'final');
  const fontPlan = [...buildFontPlan(doc)].sort((a, b) =>
    a.requestedName.localeCompare(b.requestedName),
  );
  const groups = groupDiagnostics(doc.diagnostics);
  const assetCount = Object.keys(doc.assets).length;
  const computedIntegrity = useMemo(
    () => (providedIntegrity === undefined ? computeDocumentIntegrity(doc) : undefined),
    [doc, providedIntegrity],
  );
  const integrity = providedIntegrity ?? computedIntegrity;
  const summary = integrity === undefined ? undefined : integritySummary(integrity);
  const metrics = integrity === undefined ? [] : telemetryMetrics(doc, integrity);
  const [copyAnnounced, setCopyAnnounced] = useState('');

  const markdownForExport = useMemo(
    () =>
      doc.kind === 'pdf'
        ? pdfToMarkdown(doc, { includeFrontmatter: true })
        : exportDocumentToMarkdown(doc, {
            revisionMode: effectiveRevisionMode,
            includeFrontmatter: true,
          }),
    [doc, effectiveRevisionMode],
  );

  const downloadIntegrityJson = useCallback(() => {
    if (integrity === undefined) {
      return;
    }
    const payload = {
      format: doc.format,
      metadata: doc.metadata,
      integrity,
      fontPlan,
      diagnostics: doc.diagnostics,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${safeExportBasename(documentTitle)}-integrity.json`;
    anchor.click();
    URL.revokeObjectURL(url);
  }, [doc, documentTitle, fontPlan, integrity]);

  const copyIntegritySummary = useCallback(async () => {
    if (integrity === undefined) {
      return;
    }
    const text = academicIntegrityParagraph(doc, integrity);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    setCopyAnnounced('Copied');
    window.setTimeout(() => {
      setCopyAnnounced('');
    }, 2000);
  }, [doc, integrity]);

  const copyCitation = useCallback(async (text: string, announcement: string) => {
    await writeClipboard(text);
    setCopyAnnounced(announcement);
    window.setTimeout(() => {
      setCopyAnnounced('');
    }, 2000);
  }, []);

  const references = useMemo(() => extractDocumentReferences(doc), [doc]);

  const downloadReferences = useCallback(
    (content: string, extension: string, mime: string) => {
      const blob = new Blob([content], { type: `${mime};charset=utf-8` });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${safeExportBasename(documentTitle)}-references.${extension}`;
      anchor.click();
      URL.revokeObjectURL(url);
    },
    [documentTitle],
  );

  const downloadMarkdown = useCallback(() => {
    if (markdownForExport === null) {
      return;
    }
    const blob = new Blob([markdownForExport], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${safeExportBasename(documentTitle)}.md`;
    anchor.click();
    URL.revokeObjectURL(url);
  }, [documentTitle, markdownForExport]);

  const downloadArchivalHtml = useCallback(() => {
    const html = exportSelfContainedHtml(doc, {
      ...(documentTitle !== undefined ? { title: documentTitle } : {}),
      mode: 'page-sheet',
      theme: 'light',
      revisionMode: effectiveRevisionMode,
      ...(readerNotes !== undefined ? { notes: readerNotes } : {}),
    });
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${safeExportBasename(documentTitle)}-archival.html`;
    anchor.click();
    URL.revokeObjectURL(url);
  }, [doc, documentTitle, effectiveRevisionMode, readerNotes]);

  const copyMarkdown = useCallback(async () => {
    if (markdownForExport === null) {
      return;
    }
    try {
      await navigator.clipboard.writeText(markdownForExport);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = markdownForExport;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    setCopyAnnounced('Copied Markdown');
    window.setTimeout(() => {
      setCopyAnnounced('');
    }, 2000);
  }, [markdownForExport]);

  return (
    <>
      {integrity !== undefined && summary !== undefined && (
        <>
          <section
            className={`${styles.integrityBanner} ${summary.className}`}
            data-testid="integrity-badge"
            data-grade={integrity.grade}
            aria-label="Document integrity"
          >
            <span className={styles.integrityPill}>{summary.label}</span>
            <p className={styles.integrityDetail}>{summary.detail}</p>
            <div className={styles.integrityActions}>
              <button
                type="button"
                className={`${styles.button} ${styles.buttonSecondary}`}
                data-testid="download-integrity-json"
                onClick={downloadIntegrityJson}
              >
                Download Integrity JSON
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.buttonSecondary}`}
                onClick={() => {
                  void copyIntegritySummary();
                }}
              >
                Copy Summary
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.buttonSecondary}`}
                data-testid="copy-bibtex"
                onClick={() => {
                  void copyCitation(formatBibTeX(doc, documentTitle), 'Copied BibTeX');
                }}
              >
                Copy BibTeX
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.buttonSecondary}`}
                data-testid="copy-apa"
                onClick={() => {
                  void copyCitation(formatApaCitation(doc, documentTitle), 'Copied APA');
                }}
              >
                Copy APA
              </button>
              {markdownForExport !== null && (
                <>
                  <button
                    type="button"
                    className={`${styles.button} ${styles.buttonSecondary}`}
                    onClick={downloadMarkdown}
                  >
                    Export Markdown
                  </button>
                  <button
                    type="button"
                    className={`${styles.button} ${styles.buttonSecondary}`}
                    data-testid="export-archival-html"
                    onClick={downloadArchivalHtml}
                  >
                    Export Archival HTML
                  </button>
                  <button
                    type="button"
                    className={`${styles.button} ${styles.buttonSecondary}`}
                    onClick={() => {
                      void copyMarkdown();
                    }}
                  >
                    Copy Markdown
                  </button>
                </>
              )}
              <span className={styles.copyStatus} aria-live="polite">
                {copyAnnounced}
              </span>
            </div>
          </section>

          <div className={styles.inspectorSection}>
            <h2 className={styles.sectionTitle}>Telemetry</h2>
            <dl className={styles.metricGrid} data-testid="academic-telemetry">
              {metrics.map((metric) => (
                <div key={metric.label} className={styles.metricCard}>
                  <dt>{metric.label}</dt>
                  <dd>{metric.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        </>
      )}

      {references.length > 0 && (
        <div className={styles.inspectorSection} data-testid="references-ledger">
          <h2 className={styles.sectionTitle}>References ({references.length})</h2>
          <ul className={styles.referenceList} aria-label="Extracted references">
            {references.map((ref) => (
              <li key={ref.id} className={styles.referenceItem}>
                <span className={styles.referenceTitle}>{ref.title}</span>
                <a
                  className={styles.referenceLink}
                  href={ref.url}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {ref.doi === undefined ? ref.url : `doi:${ref.doi}`}
                </a>
              </li>
            ))}
          </ul>
          <div className={styles.referenceActions}>
            <button
              type="button"
              className={`${styles.button} ${styles.buttonSecondary}`}
              data-testid="copy-references-bibtex"
              onClick={() => {
                void copyCitation(referencesToBibTeX(references), 'Copied BibTeX references');
              }}
            >
              Copy BibTeX
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.buttonSecondary}`}
              data-testid="download-references-bib"
              onClick={() => {
                downloadReferences(referencesToBibTeX(references), 'bib', 'application/x-bibtex');
              }}
            >
              .bib
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.buttonSecondary}`}
              data-testid="download-references-ris"
              onClick={() => {
                downloadReferences(
                  referencesToRIS(references),
                  'ris',
                  'application/x-research-info-systems',
                );
              }}
            >
              .ris
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.buttonSecondary}`}
              data-testid="download-references-csl"
              onClick={() => {
                downloadReferences(
                  referencesToCslJson(references),
                  'json',
                  'application/vnd.citationstyles.csl+json',
                );
              }}
            >
              CSL-JSON
            </button>
          </div>
        </div>
      )}

      <div className={styles.inspectorSection}>
        <h2 className={styles.sectionTitle}>Document</h2>
        <dl className={styles.dl}>
          <dt>Format</dt>
          <dd>
            {doc.kind === 'pdf'
              ? `PDF ${doc.pdfVersion} · fixed-page`
              : `${doc.format.toUpperCase()} · ${doc.kind === 'flow' ? 'flowing' : 'presentation'}`}
          </dd>
          <dt>Title</dt>
          <dd>{doc.metadata.title ?? '—'}</dd>
          <dt>Author</dt>
          <dd>{doc.metadata.author ?? '—'}</dd>
          <dt>Assets</dt>
          <dd>{assetCount}</dd>
          {doc.kind === 'presentation' && doc.showSettings !== undefined && (
            <>
              <dt>Show mode</dt>
              <dd>
                {doc.showSettings.mode}
                {doc.showSettings.loop ? ' (Loop)' : ''}
              </dd>
            </>
          )}
          {doc.kind === 'presentation' &&
            doc.customShows !== undefined &&
            doc.customShows.length > 0 && (
              <>
                <dt>Custom shows</dt>
                <dd>
                  {doc.customShows
                    .map((show) => `${show.name} (${show.slideIndices.length})`)
                    .join(', ')}
                </dd>
              </>
            )}
        </dl>
      </div>

      {doc.kind === 'pdf' && <PdfInspectorCards doc={doc} />}

      <div className={styles.inspectorSection}>
        <h2 className={styles.sectionTitle}>Fonts ({fontPlan.length})</h2>
        {fontPlan.length === 0 ? (
          <p className={styles.muted}>No fonts declared.</p>
        ) : (
          <ul className={styles.chipList}>
            {fontPlan.map((entry) => (
              <li
                key={entry.requestedName}
                className={styles.chip}
                title={`${entry.source}: ${entry.resolvedStack}`}
              >
                {entry.twinName ? `${entry.requestedName} → ${entry.twinName}` : entry.requestedName}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className={styles.inspectorSection}>
        <h2 className={styles.sectionTitle}>Detected scripts</h2>
        {doc.detectedScripts.length === 0 ? (
          <p className={styles.muted}>None detected.</p>
        ) : (
          <ul className={styles.chipList}>
            {doc.detectedScripts.map((script) => (
              <li key={script} className={styles.chip}>
                {script}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className={styles.inspectorSection}>
        <h2 className={styles.sectionTitle}>Diagnostics</h2>
        {groups.length === 0 ? (
          <p className={styles.muted}>No unhandled OOXML elements were reported.</p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className={styles.table}>
              <caption className="visually-hidden">
                Unhandled OOXML elements grouped by occurrence
              </caption>
              <thead>
                <tr>
                  <th scope="col">Count</th>
                  <th scope="col">Severity</th>
                  <th scope="col">Element</th>
                  <th scope="col">Part</th>
                </tr>
              </thead>
              <tbody>
                {groups.map((group) => (
                  <tr key={`${group.severity}|${group.code}|${group.part}|${group.qname}`}>
                    <td>{group.count}</td>
                    <td className={severityClass(group.severity)}>{group.severity}</td>
                    <td>
                      {group.qname || group.code}
                      <br />
                      <span className={styles.muted}>{group.message}</span>
                    </td>
                    <td>{group.part}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
