import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import { GlossaryTerm } from '../StatusTooltip';
import type { ParityReport, TermResolver } from './statusHelpers';

export function SpecFactsSection({
  facts,
  term,
}: {
  readonly facts: ParityReport['facts'] | undefined;
  readonly term: TermResolver;
}) {
  const { t, i18n } = useTranslation();
  const by = facts?.byStatus;
  const suites = Array.isArray(facts?.suites) ? facts.suites : [];
  const validBy =
    by !== undefined &&
    [by.implemented, by.partial, by.unimplemented].every((n) => Number.isFinite(n) && n >= 0);
  if (!facts || (!validBy && suites.length === 0)) {
    return null;
  }

  const total = validBy ? by.implemented + by.partial + by.unimplemented : 0;
  const fmt = (n: number) => n.toLocaleString(i18n.language);
  const pct = (n: number) => (total > 0 ? (n / total) * 100 : 0);
  const segments = validBy
    ? ([
        { key: 'implemented', n: by.implemented, fill: styles.fillGood, tone: styles.toneGood, label: t('status.specFacts.implemented'), tip: term('factsImplemented') },
        { key: 'partial', n: by.partial, fill: styles.fillWarn, tone: styles.toneWarn, label: t('status.specFacts.partial'), tip: term('factsPartial') },
        { key: 'unimplemented', n: by.unimplemented, fill: styles.fillBad, tone: styles.toneBad, label: t('status.specFacts.unimplemented'), tip: term('factsUnimplemented') },
      ] as const)
    : [];

  return (
    <section
      className={styles.telemetrySection}
      aria-labelledby="spec-facts-heading"
      data-testid="spec-facts-conformance"
    >
      <h2 className={styles.sectionHeading} id="spec-facts-heading">
        <GlossaryTerm label={t('status.specFacts.title')} definition={term('specFacts')} />
      </h2>
      <p className={styles.sectionSub}>
        {t('status.specFacts.lede', {
          passed: facts.vectorsPassed,
          total: facts.vectorsTotal,
        })}
      </p>
      {validBy && (
        <div className={styles.factsBlock}>
          <div
            className={styles.factsBar}
            role="img"
            aria-label={t('status.specFacts.barLabel', {
              implemented: fmt(by.implemented),
              partial: fmt(by.partial),
              unimplemented: fmt(by.unimplemented),
            })}
          >
            {segments.map((seg) =>
              seg.n > 0 ? (
                <span
                  key={seg.key}
                  className={`${styles.factsBarSegment} ${seg.fill}`}
                  style={{ width: `${pct(seg.n)}%` }}
                />
              ) : null,
            )}
          </div>
          <ul className={styles.factsLegend}>
            {segments.map((seg) => (
              <li key={seg.key} className={styles.factsLegendItem}>
                <span className={`${styles.factsSwatch} ${seg.fill}`} aria-hidden="true" />
                <GlossaryTerm label={seg.label} definition={seg.tip} />
                <span className={`${styles.factsCount} ${seg.tone}`}>{fmt(seg.n)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {suites.length > 0 && (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className="visually-hidden">{t('status.specFacts.caption')}</caption>
            <thead>
              <tr>
                <th scope="col">
                  <GlossaryTerm label={t('status.specFacts.colSuite')} definition={term('factsSuites')} />
                </th>
                <th scope="col" className={styles.num}>
                  {t('status.specFacts.colPassed')}
                </th>
                <th scope="col" className={styles.num}>
                  {t('status.specFacts.colTotal')}
                </th>
              </tr>
            </thead>
            <tbody>
              {suites.map((suite) => (
                <tr key={suite.name}>
                  <th scope="row" className={styles.suiteName}>
                    {suite.name}
                  </th>
                  <td
                    className={`${styles.num} ${suite.passed === suite.total ? styles.toneGood : styles.toneWarn}`}
                  >
                    {fmt(suite.passed)}
                  </td>
                  <td className={`${styles.num} ${styles.toneMuted}`}>{fmt(suite.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
