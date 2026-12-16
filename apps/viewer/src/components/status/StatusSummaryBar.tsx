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
  const ext = report.externalDissertations;
  const meanSsim = s.meanSsim ?? null;
  const allMatched = s.pageMatches === s.measured;
  const allExtClean = ext !== undefined && ext.parsedOk === ext.total && ext.irClean === ext.total;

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
          {s.pageMatches} / {s.measured}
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
      {ext !== undefined && (
        <div className={styles.stat} data-testid="external-corpus-stat">
          <div className={styles.statLabel}>
            {t('status.externalCorpus.summaryLabel', 'External Theses')}
          </div>
          <div className={`${styles.statValue}${allExtClean ? ` ${styles.toneGood}` : ''}`}>
            {ext.irClean} / {ext.total}
          </div>
          <div className={styles.statSub}>
            {t('status.externalCorpus.summarySub', {
              defaultValue: '0 IR violations · Mean SSIM {{ssim}}',
              ssim: fmtScore(ext.meanSsim),
            })}
          </div>
        </div>
      )}
    </div>
  );
}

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
  const fprOk =
    bench.maxArtifactFalsePositiveRate !== null &&
    bench.maxArtifactFalsePositiveRate <= 0.002;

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
          {fmtPct(bench.maxArtifactFalsePositiveRate)}
        </div>
        <div className={styles.statSub}>{t('status.maxAcrossCorpus')}</div>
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
