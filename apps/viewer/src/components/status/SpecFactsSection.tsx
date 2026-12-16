import { useState } from 'react';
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
  const [hoveredSuite, setHoveredSuite] = useState<string | null>(null);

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
  const activeSuite =
    hoveredSuite !== null ? suites.find((s) => s.name === hoveredSuite) ?? null : null;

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

      {suites.length > 0 && (
        <div className={styles.factsSuitesBlock}>
          <div
            className={styles.factsSuiteStrip}
            role="group"
            aria-label={t('status.specFacts.caption')}
            data-testid="spec-facts-suite-strip"
          >
            {suites.map((suite) => {
              const ok = suite.passed === suite.total;
              const active = hoveredSuite === suite.name;
              return (
                <button
                  key={suite.name}
                  type="button"
                  className={`${styles.factsSuitePip} ${ok ? styles.fillGood : styles.fillWarn}`}
                  data-active={active ? 'true' : undefined}
                  aria-label={`${suite.name}: ${fmt(suite.passed)} / ${fmt(suite.total)}`}
                  onMouseEnter={() => setHoveredSuite(suite.name)}
                  onMouseLeave={() => setHoveredSuite((cur) => (cur === suite.name ? null : cur))}
                  onFocus={() => setHoveredSuite(suite.name)}
                  onBlur={() => setHoveredSuite((cur) => (cur === suite.name ? null : cur))}
                />
              );
            })}
          </div>
          <div className={styles.factsSuiteReadout} aria-live="polite">
            {activeSuite !== null ? (
              <>
                <span className={styles.factsSuiteName}>{activeSuite.name}</span>
                {' · '}
                <span
                  className={
                    activeSuite.passed === activeSuite.total ? styles.toneGood : styles.toneWarn
                  }
                >
                  {fmt(activeSuite.passed)} / {fmt(activeSuite.total)}
                </span>
              </>
            ) : (
              t('status.specFacts.lede', {
                passed: fmt(facts.vectorsPassed),
                total: fmt(facts.vectorsTotal),
              })
            )}
          </div>
        </div>
      )}
    </section>
  );
}
