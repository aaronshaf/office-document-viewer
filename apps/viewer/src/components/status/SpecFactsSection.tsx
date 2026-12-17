import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import { GlossaryTerm } from '../StatusTooltip';
import { OFFICE_FORMAT_FACTS_REPO_URL, type ParityReport, type TermResolver } from './statusHelpers';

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
  const fmtShare = (n: number) => `${pct(n).toFixed(1)}%`;

  const segments = validBy
    ? ([
        {
          key: 'implemented',
          n: by.implemented,
          fill: styles.fillGood,
          tone: styles.toneGood,
          label: t('status.specFacts.implemented'),
          tip: term('factsImplemented'),
        },
        {
          key: 'partial',
          n: by.partial,
          fill: styles.fillWarn,
          tone: styles.toneWarn,
          label: t('status.specFacts.partial'),
          tip: term('factsPartial'),
        },
        {
          key: 'unimplemented',
          n: by.unimplemented,
          fill: styles.fillBad,
          tone: styles.toneBad,
          label: t('status.specFacts.unimplemented'),
          tip: term('factsUnimplemented'),
        },
      ] as const)
    : [];

  const passingSuites = suites.filter((s) => s.passed === s.total).length;
  const allVectorsPass = facts.vectorsPassed === facts.vectorsTotal && facts.vectorsTotal > 0;

  return (
    <section
      className={styles.factsCard}
      aria-labelledby="spec-facts-heading"
      data-testid="spec-facts-conformance"
    >
      <div className={styles.factsCardHeader}>
        <h2 className={styles.factsCardTitle} id="spec-facts-heading">
          <GlossaryTerm label={t('status.specFacts.title')} definition={term('specFacts')} />
        </h2>
        <div className={styles.factsHeaderMeta}>
          <span className={allVectorsPass ? styles.toneGood : styles.toneWarn}>
            {fmt(facts.vectorsPassed)} / {fmt(facts.vectorsTotal)}
          </span>
          {suites.length > 0 && (
            <span className={styles.factsHeaderSuites}>
              {' · '}
              {fmt(passingSuites)}/{fmt(suites.length)}{' '}
              <GlossaryTerm
                label={t('status.specFacts.suitesLabel')}
                definition={term('factsSuites')}
              />
            </span>
          )}
          <span className={styles.factsHeaderSuites}>
            {' · '}
            <a
              className={styles.footerLink}
              href={OFFICE_FORMAT_FACTS_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
            >
              office-format-facts
            </a>
          </span>
        </div>
      </div>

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
          <ul className={styles.factsBreakdown}>
            {segments.map((seg) => (
              <li key={seg.key} className={styles.factsBreakdownItem}>
                <span className={styles.factsBreakdownTop}>
                  <span className={`${styles.factsSwatch} ${seg.fill}`} aria-hidden="true" />
                  <GlossaryTerm label={seg.label} definition={seg.tip} />
                </span>
                <span className={styles.factsBreakdownValues}>
                  <span className={`${styles.factsCount} ${seg.tone}`}>{fmt(seg.n)}</span>
                  <span className={styles.factsShare}>{fmtShare(seg.n)}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
