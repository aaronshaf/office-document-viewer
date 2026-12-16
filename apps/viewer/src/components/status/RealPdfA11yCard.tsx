import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import { fmtPct, type RealPdfA11yCorpusSummary } from './statusHelpers';

export function RealPdfA11yCard({
  corpus,
}: {
  readonly corpus: RealPdfA11yCorpusSummary | undefined;
}) {
  const { t, i18n } = useTranslation();
  if (!corpus || !(corpus.totalPdfs > 0)) return null;

  const fmt = (n: number) => n.toLocaleString(i18n.language);
  const tagged = Math.max(0, corpus.originallyTagged);
  const untagged = Math.max(0, corpus.originallyUntagged);
  const split = tagged + untagged;
  const pct = (n: number) => (split > 0 ? (n / split) * 100 : 0);
  const allParsed = corpus.inferredOk === corpus.totalPdfs;
  const allPuaClean = corpus.inferredOk > 0 && corpus.puaCleanCount === corpus.inferredOk;

  return (
    <section
      className={styles.factsCard}
      aria-labelledby="real-pdf-a11y-heading"
      data-testid="real-pdf-a11y-card"
    >
      <div className={styles.factsCardHeader}>
        <h2 className={styles.factsCardTitle} id="real-pdf-a11y-heading">
          {t('status.realPdf.title')}
        </h2>
        <div className={styles.factsHeaderMeta}>
          <span className={allParsed ? styles.toneGood : styles.toneWarn}>
            {t('status.realPdf.parsed', {
              parsed: fmt(corpus.inferredOk),
              total: fmt(corpus.totalPdfs),
            })}
          </span>
          <span className={styles.factsHeaderSuites}>
            {' · '}
            <span className={allPuaClean ? styles.toneGood : styles.toneWarn}>
              {t('status.realPdf.puaClean', {
                clean: fmt(corpus.puaCleanCount),
                parsed: fmt(corpus.inferredOk),
              })}
            </span>
          </span>
        </div>
      </div>

      <div className={styles.factsBlock}>
        <div
          className={styles.factsBar}
          role="img"
          aria-label={t('status.realPdf.barLabel', {
            tagged: fmt(tagged),
            untagged: fmt(untagged),
          })}
        >
          {tagged > 0 && (
            <span
              className={`${styles.factsBarSegment} ${styles.fillGood}`}
              style={{ width: `${pct(tagged)}%` }}
            />
          )}
          {untagged > 0 && (
            <span
              className={`${styles.factsBarSegment} ${styles.fillWarn}`}
              style={{ width: `${pct(untagged)}%` }}
            />
          )}
        </div>
        <ul className={`${styles.factsBreakdown} ${styles.factsBreakdownFour}`}>
          <li className={styles.factsBreakdownItem}>
            <span className={styles.factsBreakdownTop}>{t('status.realPdf.textRetention')}</span>
            <span className={styles.factsBreakdownValues}>
              <span className={styles.factsCount}>{fmtPct(corpus.meanTextRetention)}</span>
            </span>
          </li>
          <li className={styles.factsBreakdownItem}>
            <span className={styles.factsBreakdownTop}>
              <span className={`${styles.factsSwatch} ${styles.fillGood}`} aria-hidden="true" />
              <span className={`${styles.factsSwatch} ${styles.fillWarn}`} aria-hidden="true" />
              {t('status.realPdf.taggedUntagged')}
            </span>
            <span className={styles.factsBreakdownValues}>
              <span className={styles.factsCount}>
                {fmt(tagged)} / {fmt(untagged)}
              </span>
            </span>
          </li>
          <li className={styles.factsBreakdownItem}>
            <span className={styles.factsBreakdownTop}>{t('status.realPdf.headingsTables')}</span>
            <span className={styles.factsBreakdownValues}>
              <span className={styles.factsCount}>
                {fmt(corpus.totals.headings)} · {fmt(corpus.totals.tables)}
              </span>
            </span>
          </li>
          <li className={styles.factsBreakdownItem}>
            <span className={styles.factsBreakdownTop}>{t('status.realPdf.listsFootnotes')}</span>
            <span className={styles.factsBreakdownValues}>
              <span className={styles.factsCount}>
                {fmt(corpus.totals.lists)} · {fmt(corpus.totals.footnotes)}
              </span>
            </span>
          </li>
        </ul>
      </div>
    </section>
  );
}
