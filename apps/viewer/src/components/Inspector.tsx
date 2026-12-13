import { useMemo } from 'react';
import {
  computeDocumentIntegrity,
  type Diagnostic,
  type DocumentIntegrityReport,
  type OfficeDocumentIR,
} from '@office-document-viewer/core';
import { buildFontPlan } from '@office-document-viewer/renderer';
import styles from '../App.module.css';

export interface InspectorProps {
  readonly doc: OfficeDocumentIR;
  /** Precomputed integrity report; computed from `doc` when omitted. */
  readonly integrity?: DocumentIntegrityReport;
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
  if (doc.kind === 'presentation') {
    return [
      { label: 'Slides', value: counts.slides.toLocaleString() },
      ...common,
      { label: 'Tables', value: counts.tables.toLocaleString() },
      { label: 'Figures', value: counts.figures.toLocaleString() },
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

export function Inspector({ doc, integrity: providedIntegrity }: InspectorProps) {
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
          </section>

          <h2 className={styles.sectionTitle}>Academic telemetry</h2>
          <dl className={styles.metricGrid} data-testid="academic-telemetry">
            {metrics.map((metric) => (
              <div key={metric.label} className={styles.metricCard}>
                <dt>{metric.label}</dt>
                <dd>{metric.value}</dd>
              </div>
            ))}
          </dl>
        </>
      )}

      <h2 className={styles.sectionTitle}>Document</h2>
      <dl className={styles.dl}>
        <dt>Format</dt>
        <dd>
          {doc.format.toUpperCase()} · {doc.kind === 'flow' ? 'flowing' : 'presentation'}
        </dd>
        <dt>Title</dt>
        <dd>{doc.metadata.title ?? '—'}</dd>
        <dt>Author</dt>
        <dd>{doc.metadata.author ?? '—'}</dd>
        <dt>Assets</dt>
        <dd>{assetCount}</dd>
      </dl>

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

      <h2 className={styles.sectionTitle}>Diagnostics</h2>
      {groups.length === 0 ? (
        <p className={styles.muted}>No unhandled OOXML elements were reported.</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className={styles.table}>
            <caption className="visually-hidden">Unhandled OOXML elements grouped by occurrence</caption>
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
    </>
  );
}
