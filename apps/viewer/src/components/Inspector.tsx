import { useCallback, useMemo, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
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
import inspectorStyles from './Inspector.module.css';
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

type Translate = TFunction;

function integritySummary(
  integrity: DocumentIntegrityReport,
  t: Translate,
): {
  readonly label: string;
  readonly detail: string;
  readonly className: string;
} {
  switch (integrity.grade) {
    case 'verified':
      return {
        label: t('inspector.integrityVerifiedLabel'),
        detail: t('inspector.integrityVerifiedDetail'),
        className: styles.integrityVerified ?? '',
      };
    case 'advisory':
      return {
        label: t('inspector.integrityAdvisoryLabel'),
        detail: t('inspector.integrityAdvisoryDetail', {
          warnings: t('inspector.countWarning', { count: integrity.warningCount }),
        }),
        className: styles.integrityAdvisory ?? '',
      };
    case 'degraded':
      return {
        label: t('inspector.integrityDegradedLabel'),
        detail: `${t('inspector.integrityDegradedDetail', {
          errors: t('inspector.countError', { count: integrity.errorCount }),
          violations: t('inspector.countViolation', { count: integrity.irViolationCount }),
        })}${
          integrity.warningCount > 0
            ? t('inspector.integrityDegradedWarnings', {
                warnings: t('inspector.countWarning', { count: integrity.warningCount }),
              })
            : ''
        }`,
        className: styles.integrityDegraded ?? '',
      };
  }
}

interface Metric {
  readonly labelKey: string;
  readonly value: string;
}

function telemetryMetrics(
  doc: OfficeDocumentIR,
  integrity: DocumentIntegrityReport,
  t: Translate,
): Metric[] {
  const { counts } = integrity;
  const readingTime =
    integrity.readingTimeMinutes === 0
      ? '—'
      : t('inspector.readingMinutes', { n: integrity.readingTimeMinutes });
  const common: Metric[] = [
    { labelKey: 'inspector.metric.words', value: integrity.wordCount.toLocaleString() },
    { labelKey: 'inspector.metric.readingTime', value: readingTime },
  ];
  if (doc.kind === 'pdf') {
    const pages = doc.pages;
    const sum = (pick: (page: PdfDocumentIR['pages'][number]) => number): number =>
      pages.reduce((total, page) => total + pick(page), 0);
    return [
      { labelKey: 'inspector.metric.pages', value: pages.length.toLocaleString() },
      { labelKey: 'inspector.metric.words', value: integrity.wordCount.toLocaleString() },
      { labelKey: 'inspector.metric.images', value: sum((page) => page.images.length).toLocaleString() },
      { labelKey: 'inspector.metric.vectorPaths', value: sum((page) => page.paths.length).toLocaleString() },
      { labelKey: 'inspector.metric.annotations', value: sum((page) => page.annotations.length).toLocaleString() },
      { labelKey: 'inspector.metric.fonts', value: integrity.fonts.total.toLocaleString() },
    ];
  }
  if (doc.kind === 'presentation') {
    const slideComments = doc.slides.reduce(
      (sum, slide) => sum + (slide.comments?.length ?? 0),
      0,
    );
    return [
      { labelKey: 'inspector.metric.slides', value: counts.slides.toLocaleString() },
      ...common,
      { labelKey: 'inspector.metric.tables', value: counts.tables.toLocaleString() },
      { labelKey: 'inspector.metric.figures', value: counts.figures.toLocaleString() },
      { labelKey: 'inspector.metric.comments', value: slideComments.toLocaleString() },
    ];
  }
  return [
    ...common,
    { labelKey: 'inspector.metric.headings', value: counts.headings.toLocaleString() },
    { labelKey: 'inspector.metric.tables', value: counts.tables.toLocaleString() },
    { labelKey: 'inspector.metric.figures', value: counts.figures.toLocaleString() },
    { labelKey: 'inspector.metric.equations', value: counts.equations.toLocaleString() },
    { labelKey: 'inspector.metric.footnotes', value: counts.footnotes.toLocaleString() },
    { labelKey: 'inspector.metric.endnotes', value: counts.endnotes.toLocaleString() },
    { labelKey: 'inspector.metric.comments', value: counts.comments.toLocaleString() },
    {
      labelKey: 'inspector.metric.revisions',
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

function yesNo(value: boolean | undefined, t: Translate): string {
  return value === true ? t('common.yes') : t('common.no');
}

function allowedLabel(value: boolean, t: Translate): string {
  return value ? t('inspector.allowed') : t('inspector.restricted');
}

type PdfSignature = NonNullable<PdfDocumentIR['signatures']>[number];

interface PdfSignatureLtvInfo {
  readonly dssPresent: boolean;
  readonly hasLtvMaterial: boolean;
  readonly certCount: number;
  readonly ocspCount: number;
  readonly crlCount: number;
  readonly vriCount: number;
  readonly vriMatched?: boolean;
  readonly vriTimestamp?: string;
  readonly hasTimestampToken?: boolean;
}

type PdfSignatureWithLtv = PdfSignature & { readonly ltv?: PdfSignatureLtvInfo };

function byteRangeBadgeClass(valid: boolean): string {
  return valid ? inspectorStyles.badgeOk ?? '' : inspectorStyles.badgeBad ?? '';
}

function cryptoStatusBadgeClass(status: PdfSignature['cryptoStatus']): string {
  switch (status) {
    case 'intact':
      return inspectorStyles.badgeOk ?? '';
    case 'modified':
      return inspectorStyles.badgeBad ?? '';
    case 'unverified':
    case 'unsupported':
      return inspectorStyles.badgeWarn ?? '';
    default:
      return inspectorStyles.badgeNeutral ?? '';
  }
}

function formatLtvSummary(ltv: PdfSignatureLtvInfo): string {
  const parts: string[] = [];
  parts.push(ltv.dssPresent ? 'DSS catalog present' : 'No DSS dictionary');
  if (ltv.hasLtvMaterial) {
    parts.push('LTV material attached');
  }
  parts.push(
    `${ltv.certCount} cert(s), ${ltv.ocspCount} OCSP, ${ltv.crlCount} CRL, ${ltv.vriCount} VRI`,
  );
  if (ltv.vriMatched === true) {
    parts.push('VRI entry matched');
  } else if (ltv.vriMatched === false) {
    parts.push('VRI entry not matched');
  }
  if (ltv.hasTimestampToken === true) {
    parts.push('Document timestamp token');
  }
  if (ltv.vriTimestamp !== undefined && ltv.vriTimestamp !== '') {
    parts.push(`VRI time: ${ltv.vriTimestamp}`);
  }
  return parts.join(' · ');
}

/** One-line, translated summary of a `/FieldMDP` transform: which form fields the signature locks. */
function fieldMdpSummary(fieldMdp: NonNullable<PdfSignature['fieldMdp']>, t: Translate): string {
  const fields = fieldMdp.fields.slice(0, 6).join(', ') + (fieldMdp.fields.length > 6 ? '…' : '');
  switch (fieldMdp.action) {
    case 'All':
      return t('inspector.fieldMdpAll');
    case 'Include':
      return t('inspector.fieldMdpInclude', { fields });
    case 'Exclude':
      return t('inspector.fieldMdpExclude', { fields });
  }
}

/** Translated label for the local CMS digest check; an unchecked signature (no verdict) is named as such. */
function cryptoStatusLabel(status: PdfSignature['cryptoStatus'], t: Translate): string {
  switch (status) {
    case 'intact':
      return t('inspector.cryptoStatus.intact');
    case 'modified':
      return t('inspector.cryptoStatus.modified');
    case 'unverified':
      return t('inspector.cryptoStatus.unverified');
    case 'unsupported':
      return t('inspector.cryptoStatus.unsupported');
    default:
      return t('inspector.cryptoStatus.notChecked');
  }
}

function pdfA11ySourceLabel(source: PdfA11yInferenceSummary['source'], t: Translate): string {
  switch (source) {
    case 'struct-tree':
      return t('inspector.a11ySource.authorTagged');
    case 'hybrid':
      return t('inspector.a11ySource.hybrid');
    case 'inferred':
      return t('inspector.a11ySource.inferred');
  }
}

/** Non-zero inferred counts as a concise, comma-separated breakdown for the Inspector readout. */
function pdfA11yInferenceBreakdown(summary: PdfA11yInferenceSummary, t: Translate): string {
  const parts: string[] = [];
  const add = (count: number, key: string): void => {
    if (count > 0) {
      parts.push(t(key, { count }));
    }
  };
  add(summary.multiColumnPages, 'inspector.breakdown.multiColumn');
  add(summary.headingsInferred ?? 0, 'inspector.breakdown.headings');
  add(summary.tablesInferred ?? 0, 'inspector.breakdown.tables');
  add(summary.footnotesInferred ?? 0, 'inspector.breakdown.footnotes');
  add(summary.artifactsFiltered, 'inspector.breakdown.artifacts');
  add(summary.listsInferred, 'inspector.breakdown.lists');
  add(summary.codeBlocksInferred, 'inspector.breakdown.codeBlocks');
  add(summary.formLabelsInferred, 'inspector.breakdown.formLabels');
  add(summary.figuresInferred, 'inspector.breakdown.figures');
  return parts.join(', ');
}

/** PDF-only Inspector cards: document properties, permissions, signatures, and optional-content layers. */
function PdfInspectorCards({ doc }: { readonly doc: PdfDocumentIR }) {
  const { t } = useTranslation();
  const permissions = doc.permissions;
  const signatures = doc.signatures ?? [];
  const ocgs = doc.ocgs ?? [];
  const a11y = doc.a11yInference;
  const breakdown = a11y !== undefined ? pdfA11yInferenceBreakdown(a11y, t) : '';
  return (
    <>
      <div className={styles.inspectorSection} data-testid="pdf-properties">
        <h2 className={styles.sectionTitle}>{t('inspector.pdfProperties')}</h2>
        <dl className={styles.dl}>
          <dt>{t('inspector.pdfVersion')}</dt>
          <dd>{doc.pdfVersion}</dd>
          <dt>{t('inspector.taggedPdf')}</dt>
          <dd>{yesNo(doc.tagged, t)}</dd>
          <dt>{t('inspector.linearized')}</dt>
          <dd>{yesNo(doc.linearized, t)}</dd>
          {doc.encryption !== undefined && (
            <>
              <dt>{t('inspector.encryption')}</dt>
              <dd>
                {doc.encryption.cipher} (V{doc.encryption.v} R{doc.encryption.r})
              </dd>
            </>
          )}
          {(doc.pdfProfiles?.pdfA !== undefined ||
            doc.pdfProfiles?.pdfUA !== undefined ||
            doc.pdfProfiles?.pdfX !== undefined) && (
            <>
              <dt>{t('inspector.pdfProfiles')}</dt>
              <dd data-testid="pdf-profiles">
                <span className={inspectorStyles.profileBadges} title={t('inspector.pdfProfilesTitle')}>
                  {doc.pdfProfiles?.pdfA !== undefined && (
                    <span
                      className={`${inspectorStyles.badge} ${inspectorStyles.badgeNeutral}`}
                      data-testid="pdf-profile-pdfa"
                    >
                      {doc.pdfProfiles.pdfA}
                    </span>
                  )}
                  {doc.pdfProfiles?.pdfUA !== undefined && (
                    <span
                      className={`${inspectorStyles.badge} ${inspectorStyles.badgeNeutral}`}
                      data-testid="pdf-profile-pdfua"
                    >
                      {doc.pdfProfiles.pdfUA}
                    </span>
                  )}
                  {doc.pdfProfiles?.pdfX !== undefined && (
                    <span
                      className={`${inspectorStyles.badge} ${inspectorStyles.badgeNeutral}`}
                      data-testid="pdf-profile-pdfx"
                    >
                      {doc.pdfProfiles.pdfX}
                    </span>
                  )}
                </span>
              </dd>
            </>
          )}
          {a11y !== undefined && (
            <>
              <dt>{t('inspector.a11ySemantics')}</dt>
              <dd data-testid="pdf-a11y-inference">
                {pdfA11ySourceLabel(a11y.source, t)}
                {breakdown !== '' ? ` · ${breakdown}` : ''}
              </dd>
            </>
          )}
        </dl>
      </div>

      {permissions !== undefined && (
        <div className={styles.inspectorSection} data-testid="pdf-permissions">
          <h2 className={styles.sectionTitle}>{t('inspector.permissions')}</h2>
          <dl className={styles.dl}>
            <dt>{t('inspector.permPrint')}</dt>
            <dd>{allowedLabel(permissions.print, t)}</dd>
            <dt>{t('inspector.permCopy')}</dt>
            <dd>{allowedLabel(permissions.copy, t)}</dd>
            <dt>{t('inspector.permModify')}</dt>
            <dd>{allowedLabel(permissions.modify, t)}</dd>
            <dt>{t('inspector.permFillForms')}</dt>
            <dd>{allowedLabel(permissions.fillForms, t)}</dd>
          </dl>
        </div>
      )}

      {signatures.length > 0 && (
        <div className={styles.inspectorSection} data-testid="pdf-signatures">
          <h2 className={styles.sectionTitle}>
            {t('inspector.signaturesHeading', { count: signatures.length })}
          </h2>
          <ul className={inspectorStyles.signatureList}>
            {(signatures as readonly PdfSignatureWithLtv[]).map((signature, index) => (
              <li
                key={`${signature.name ?? 'signature'}-${index}`}
                className={inspectorStyles.signatureRow}
                title={[signature.reason, signature.location].filter(Boolean).join(' · ')}
              >
                <span className={inspectorStyles.signatureTitle}>
                  {signature.name ?? t('inspector.signatureFallback', { n: index + 1 })}
                </span>
                <span
                  className={`${inspectorStyles.badge} ${byteRangeBadgeClass(signature.byteRangeValid)}`}
                >
                  {signature.byteRangeValid
                    ? t('inspector.byteRangeValid')
                    : t('inspector.byteRangeInvalid')}
                </span>
                <span
                  className={`${inspectorStyles.badge} ${cryptoStatusBadgeClass(signature.cryptoStatus)}`}
                >
                  {cryptoStatusLabel(signature.cryptoStatus, t)}
                </span>
                {(signature.reason !== undefined || signature.location !== undefined) && (
                  <span className={inspectorStyles.signatureMeta}>
                    {[signature.reason, signature.location].filter(Boolean).join(' · ')}
                  </span>
                )}
                {signature.docMdpP !== undefined && (
                  <span className={inspectorStyles.signatureMeta}>
                    {t('inspector.docMdp', { p: signature.docMdpP })}
                  </span>
                )}
                {signature.isDocTimeStamp === true && (
                  <span
                    className={`${inspectorStyles.badge} ${inspectorStyles.badgeNeutral}`}
                    data-testid="pdf-signature-doctimestamp"
                  >
                    {t('inspector.docTimeStamp')}
                  </span>
                )}
                {signature.fieldMdp !== undefined && (
                  <span className={inspectorStyles.signatureMeta} data-testid="pdf-signature-fieldmdp">
                    {fieldMdpSummary(signature.fieldMdp, t)}
                  </span>
                )}
                {signature.ltv?.vriMatched === true && (
                  <span
                    className={`${inspectorStyles.badge} ${inspectorStyles.badgeOk}`}
                    data-testid="pdf-signature-vri-matched"
                  >
                    {t('inspector.vriMatched')}
                  </span>
                )}
                {signature.shadowAttackRisk === true && (
                  <span
                    className={`${inspectorStyles.badge} ${inspectorStyles.badgeWarn}`}
                    role="note"
                    title={t('inspector.shadowAttackRiskTitle')}
                    data-testid="pdf-signature-shadow-attack"
                  >
                    {t('inspector.shadowAttackRisk')}
                  </span>
                )}
              </li>
            ))}
          </ul>
          {(signatures as readonly PdfSignatureWithLtv[]).map((signature, index) => (
            <dl
              key={`crypto-${signature.name ?? 'signature'}-${index}`}
              className={inspectorStyles.signatureCryptoGrid}
              data-testid="pdf-signature-crypto"
              data-crypto-status={signature.cryptoStatus ?? 'unchecked'}
            >
              <dt>{t('inspector.signatureSigner')}</dt>
              <dd>{signature.signerSubject ?? t('inspector.signatureSignerUnknown')}</dd>
              <dt>{t('inspector.signatureDigest')}</dt>
              <dd>{signature.digestAlgorithm ?? t('inspector.signatureDigestUnknown')}</dd>
              <dt>{t('inspector.signatureCryptoStatus')}</dt>
              <dd>{cryptoStatusLabel(signature.cryptoStatus, t)}</dd>
            </dl>
          ))}
          {(signatures as readonly PdfSignatureWithLtv[])
            .map((signature, index) =>
              signature.ltv !== undefined ? (
                <div
                  key={`ltv-${signature.name ?? 'signature'}-${index}`}
                  className={inspectorStyles.ltvBlock}
                  data-testid="pdf-signature-ltv"
                >
                  <strong>PAdES / DSS (LTV)</strong>
                  {' — '}
                  {formatLtvSummary(signature.ltv)}
                </div>
              ) : null,
            )
            .filter(Boolean)}
        </div>
      )}

      {ocgs.length > 0 && (
        <div className={styles.inspectorSection} data-testid="pdf-layers">
          <h2 className={styles.sectionTitle}>{t('inspector.layersHeading', { count: ocgs.length })}</h2>
          <ul className={styles.chipList}>
            {ocgs.map((layer) => (
              <li key={layer.id} className={styles.chip}>
                {layer.name} · {layer.visible ? t('inspector.visible') : t('inspector.hidden')}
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
  const { t } = useTranslation();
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
  const summary = integrity === undefined ? undefined : integritySummary(integrity, t);
  const metrics = integrity === undefined ? [] : telemetryMetrics(doc, integrity, t);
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
    setCopyAnnounced(t('inspector.copied'));
    window.setTimeout(() => {
      setCopyAnnounced('');
    }, 2000);
  }, [doc, integrity, t]);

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
    setCopyAnnounced(t('inspector.copiedMarkdown'));
    window.setTimeout(() => {
      setCopyAnnounced('');
    }, 2000);
  }, [markdownForExport, t]);

  return (
    <>
      {integrity !== undefined && summary !== undefined && (
        <>
          <section
            className={`${styles.integrityBanner} ${summary.className}`}
            data-testid="integrity-badge"
            data-grade={integrity.grade}
            aria-label={t('inspector.integrityRegion')}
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
                {t('inspector.downloadIntegrityJson')}
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.buttonSecondary}`}
                onClick={() => {
                  void copyIntegritySummary();
                }}
              >
                {t('inspector.copySummary')}
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.buttonSecondary}`}
                data-testid="copy-bibtex"
                onClick={() => {
                  void copyCitation(formatBibTeX(doc, documentTitle), t('inspector.copiedBibtex'));
                }}
              >
                {t('inspector.copyBibtex')}
              </button>
              <button
                type="button"
                className={`${styles.button} ${styles.buttonSecondary}`}
                data-testid="copy-apa"
                onClick={() => {
                  void copyCitation(formatApaCitation(doc, documentTitle), t('inspector.copiedApa'));
                }}
              >
                {t('inspector.copyApa')}
              </button>
              {markdownForExport !== null && (
                <>
                  <button
                    type="button"
                    className={`${styles.button} ${styles.buttonSecondary}`}
                    onClick={downloadMarkdown}
                  >
                    {t('inspector.exportMarkdown')}
                  </button>
                  <button
                    type="button"
                    className={`${styles.button} ${styles.buttonSecondary}`}
                    data-testid="export-archival-html"
                    onClick={downloadArchivalHtml}
                  >
                    {t('inspector.exportArchivalHtml')}
                  </button>
                  <button
                    type="button"
                    className={`${styles.button} ${styles.buttonSecondary}`}
                    onClick={() => {
                      void copyMarkdown();
                    }}
                  >
                    {t('inspector.copyMarkdown')}
                  </button>
                </>
              )}
              <span className={styles.copyStatus} aria-live="polite">
                {copyAnnounced}
              </span>
            </div>
          </section>

          <div className={styles.inspectorSection}>
            <h2 className={styles.sectionTitle}>{t('inspector.telemetry')}</h2>
            <dl className={styles.metricGrid} data-testid="academic-telemetry">
              {metrics.map((metric) => (
                <div key={metric.labelKey} className={styles.metricCard}>
                  <dt>{t(metric.labelKey)}</dt>
                  <dd>{metric.value}</dd>
                </div>
              ))}
            </dl>
          </div>
        </>
      )}

      {references.length > 0 && (
        <div className={styles.inspectorSection} data-testid="references-ledger">
          <h2 className={styles.sectionTitle}>
            {t('inspector.referencesHeading', { count: references.length })}
          </h2>
          <ul className={styles.referenceList} aria-label={t('inspector.extractedReferences')}>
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
                void copyCitation(referencesToBibTeX(references), t('inspector.copiedBibtexReferences'));
              }}
            >
              {t('inspector.copyBibtex')}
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
        <h2 className={styles.sectionTitle}>{t('inspector.documentHeading')}</h2>
        <dl className={styles.dl}>
          <dt>{t('inspector.format')}</dt>
          <dd>
            {doc.kind === 'pdf'
              ? t('inspector.formatPdf', { version: doc.pdfVersion, layout: t('inspector.fixedPage') })
              : t('inspector.formatOther', {
                  format: doc.format.toUpperCase(),
                  kind:
                    doc.kind === 'flow'
                      ? t('inspector.flowing')
                      : t('inspector.presentationKind'),
                })}
          </dd>
          <dt>{t('inspector.title')}</dt>
          <dd>{doc.metadata.title ?? '—'}</dd>
          <dt>{t('inspector.author')}</dt>
          <dd>{doc.metadata.author ?? '—'}</dd>
          <dt>{t('inspector.assets')}</dt>
          <dd>{assetCount}</dd>
          {doc.kind === 'presentation' && doc.showSettings !== undefined && (
            <>
              <dt>{t('inspector.showMode')}</dt>
              <dd>
                {doc.showSettings.mode}
                {doc.showSettings.loop ? t('inspector.loopSuffix') : ''}
              </dd>
            </>
          )}
          {doc.kind === 'presentation' &&
            doc.customShows !== undefined &&
            doc.customShows.length > 0 && (
              <>
                <dt>{t('inspector.customShows')}</dt>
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

      <div className={styles.inspectorSection} id="odv-inspector-fonts">
        <h2 className={styles.sectionTitle}>{t('inspector.fontsHeading', { count: fontPlan.length })}</h2>
        {fontPlan.length === 0 ? (
          <p className={styles.muted}>{t('inspector.noFonts')}</p>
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
        <h2 className={styles.sectionTitle}>{t('inspector.detectedScripts')}</h2>
        {doc.detectedScripts.length === 0 ? (
          <p className={styles.muted}>{t('inspector.noneDetected')}</p>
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
        <h2 className={styles.sectionTitle}>{t('inspector.diagnostics')}</h2>
        {groups.length === 0 ? (
          <p className={styles.muted}>{t('inspector.noDiagnostics')}</p>
        ) : (
          <div className={inspectorStyles.diagnosticsScroll}>
            <table className={styles.table}>
              <caption className="visually-hidden">{t('inspector.diagnosticsCaption')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('inspector.colCount')}</th>
                  <th scope="col">{t('inspector.colSeverity')}</th>
                  <th scope="col">{t('inspector.colElement')}</th>
                  <th scope="col">{t('inspector.colPart')}</th>
                </tr>
              </thead>
              <tbody>
                {groups.map((group) => (
                  <tr key={`${group.severity}|${group.code}|${group.part}|${group.qname}`}>
                    <td>{group.count}</td>
                    <td className={severityClass(group.severity)}>
                      {t(`inspector.severity.${group.severity}`)}
                    </td>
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
