import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import { GlossaryTerm } from '../StatusTooltip';
import {
  fmtScore,
  OFFICE_FORMAT_FACTS_REPO_URL,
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
          <a
            className={styles.footerLink}
            href={OFFICE_FORMAT_FACTS_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('status.factsVerified', {
              mapped: facts.factsMapped.toLocaleString(i18n.language),
              total: facts.factsTotal.toLocaleString(i18n.language),
            })}
          </a>
        </div>
      </div>
    </div>
  );
}
