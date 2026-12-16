import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import { GlossaryTerm } from '../StatusTooltip';
import {
  fmtPct,
  fmtScore,
  scoreTone,
  toneClass,
  type ParityReport,
  type TermResolver,
} from './statusHelpers';

export function VisualSummaryBar({
  report,
  term,
}: {
  readonly report: ParityReport | null;
  readonly term: TermResolver;
}) {
  const { t, i18n } = useTranslation();
  if (!report) {
    return <div className={styles.summaryBar} role="group" aria-label={t('status.visualSummaryLabel')} />;
  }
  const s = report.summary;
  const facts = report.facts;
  const meanSsim = s.meanSsim ?? null;
  const allMatched = s.pageMatches === s.total;

  return (
    <div className={styles.summaryBar} role="group" aria-label={t('status.visualSummaryLabel')}>
      <div className={styles.stat}>
        <div className={styles.statLabel}>
          {t('status.meanVisual')}{' '}
          <GlossaryTerm label="SSIM" definition={term('ssim')} />
        </div>
        <div className={`${styles.statValue} ${toneClass(scoreTone(meanSsim))}`}>
          {fmtScore(meanSsim)}
        </div>
        <div className={styles.statSub}>
          {t('status.documentsDpi', { n: s.measured, dpi: report.dpi })}
        </div>
      </div>
      <div className={styles.stat}>
        <div className={styles.statLabel}>
          <GlossaryTerm label={t('status.exactPageMatches')} definition={term('pages')} />
        </div>
        <div className={`${styles.statValue}${allMatched ? ` ${styles.toneGood}` : ''}`}>
          {s.pageMatches} / {s.total}
        </div>
        <div className={styles.statSub}>
          {t('status.vsReferences')}{' '}
          <GlossaryTerm label="LibreOffice" definition={term('libreoffice')} />{' '}
          &amp;{' '}
          <GlossaryTerm label="Poppler" definition={term('poppler')} />
        </div>
      </div>
      <div className={styles.stat}>
        <div className={styles.statLabel}>
          <GlossaryTerm label={t('status.specConformance')} definition={term('specFacts')} />
        </div>
        <div className={`${styles.statValue} ${styles.toneGood}`}>
          {facts.vectorsPassed} / {facts.vectorsTotal}
        </div>
        <div className={styles.statSub}>
          {t('status.factsVerified', {
            mapped: facts.factsMapped.toLocaleString(i18n.language),
            total: facts.factsTotal.toLocaleString(i18n.language),
          })}
        </div>
      </div>
    </div>
  );
}

/** Artifact false-positive ceiling (0.2%) above which the corpus headline turns red. */
const FPR_TARGET = 0.002;

export function A11ySummaryBar({
  report,
  term,
}: {
  readonly report: ParityReport | null;
  readonly term: TermResolver;
}) {
  const { t } = useTranslation();
  const bench = report?.pdfA11yBenchmark;
  if (!bench) {
    return <div className={styles.summaryBar} role="group" aria-label={t('status.a11ySummaryLabel')} />;
  }
  const puaCleanCount = bench.docs.filter((d) => d.figurePuaClean === true).length;
  const maxFpr = bench.maxArtifactFalsePositiveRate;
  const p95Fpr = bench.p95ArtifactFalsePositiveRate ?? null;
  // At corpus scale a single outlier dominates the max; headline the p95 and keep the max as context.
  const showP95 = maxFpr !== null && maxFpr > FPR_TARGET && p95Fpr !== null;
  const headlineFpr = showP95 ? p95Fpr : maxFpr;
  const fprOk = headlineFpr !== null && headlineFpr <= FPR_TARGET;

  return (
    <div className={styles.summaryBar} role="group" aria-label={t('status.a11ySummaryLabel')}>
      <div className={styles.stat}>
        <div className={styles.statLabel}>
          <GlossaryTerm label={t('status.meanBodyRecall')} definition={term('bodyRecall')} />
        </div>
        <div className={`${styles.statValue} ${toneClass(scoreTone(bench.meanBodyPreservation))}`}>
          {fmtPct(bench.meanBodyPreservation)}
        </div>
        <div className={styles.statSub}>{t('status.untaggedRecall', { n: bench.measuredDocs })}</div>
      </div>
      <div className={styles.stat}>
        <div className={styles.statLabel}>
          <GlossaryTerm label={t('status.artifactFalsePositives')} definition={term('artifactFpr')} />
        </div>
        <div className={`${styles.statValue} ${fprOk ? styles.toneGood : styles.toneBad}`}>
          {fmtPct(headlineFpr)}
        </div>
        <div className={styles.statSub}>
          {showP95
            ? t('status.a11yChart.fprP95Sub', { max: fmtPct(maxFpr) })
            : t('status.maxAcrossCorpus')}
        </div>
      </div>
      <div className={styles.stat}>
        <div className={styles.statLabel}>
          <GlossaryTerm label={t('status.puaClean')} definition={term('pua')} />
        </div>
        <div
          className={`${styles.statValue} ${bench.allPuaClean ? styles.toneGood : styles.toneBad}`}
        >
          {puaCleanCount} / {bench.measuredDocs}
        </div>
        <div className={styles.statSub}>{t('status.zeroPuaLeaks')}</div>
      </div>
    </div>
  );
}
