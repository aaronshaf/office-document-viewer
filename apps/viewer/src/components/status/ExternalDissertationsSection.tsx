import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import { GlossaryTerm } from '../StatusTooltip';
import {
  fmtScore,
  scoreTone,
  toneClass,
  type ParityReport,
  type TermResolver,
} from './statusHelpers';

export function ExternalDissertationsSection({
  external,
  term,
}: {
  readonly external: ParityReport['externalDissertations'] | undefined;
  readonly term: TermResolver;
}) {
  const { t } = useTranslation();
  if (!external || !Array.isArray(external.byFormat) || external.byFormat.length === 0) {
    return null;
  }

  const caption = t(
    'status.externalCorpus.caption',
    'External open-access thesis and dissertation parity breakdown by format',
  );
  const licenseSummary = external.licenses.slice(0, 3).join(' / ');

  return (
    <section
      className={styles.telemetrySection}
      aria-labelledby="external-dissertations-heading"
      data-testid="external-dissertations-section"
    >
      <h2 className={styles.sectionHeading} id="external-dissertations-heading">
        {t('status.externalCorpus.title', {
          defaultValue: 'External Dissertation Corpus ({{total}} Open-Access Theses)',
          total: external.total,
        })}
      </h2>
      <p className={styles.sectionSub}>
        {t('status.externalCorpus.lede', {
          defaultValue:
            '{{parsedOk}}/{{total}} parsed · {{irClean}}/{{total}} zero IR violations · Mean SSIM {{meanSsim}} · Zero binaries in Git (Zenodo {{licenses}})',
          parsedOk: external.parsedOk,
          irClean: external.irClean,
          total: external.total,
          meanSsim: fmtScore(external.meanSsim),
          licenses: licenseSummary || 'CC-BY',
        })}
      </p>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className="visually-hidden">{caption}</caption>
          <thead>
            <tr>
              <th scope="col">{t('status.externalCorpus.colFormat', 'Format')}</th>
              <th scope="col" className={styles.num}>
                {t('status.externalCorpus.colDocs', 'Docs')}
              </th>
              <th scope="col" className={styles.num}>
                {t('status.externalCorpus.colClean', 'IR Clean')}
              </th>
              <th scope="col" className={styles.num}>
                {t('status.externalCorpus.colPages', 'Exact Pages')}
              </th>
              <th scope="col" className={styles.num}>
                <GlossaryTerm label="SSIM" definition={term('ssim')} />
              </th>
              <th scope="col" className={styles.num}>
                {t('status.externalCorpus.colMin', 'Min SSIM')}
              </th>
            </tr>
          </thead>
          <tbody>
            {external.byFormat.map((row) => {
              const allClean = row.parseOk === row.total && row.irClean === row.total;
              return (
                <tr key={row.format}>
                  <td>
                    <span className={styles.fmt}>{row.format.toUpperCase()}</span>
                  </td>
                  <td className={`${styles.num} ${styles.toneMuted}`}>{row.total}</td>
                  <td className={`${styles.num} ${allClean ? styles.toneGood : styles.toneWarn}`}>
                    {row.irClean}/{row.total}
                  </td>
                  <td className={`${styles.num} ${styles.toneMuted}`}>
                    {row.ssimMeasured > 0 ? `${row.exactPageMatches}/${row.ssimMeasured}` : '—'}
                  </td>
                  <td className={`${styles.num} ${toneClass(scoreTone(row.meanSsim))}`}>
                    {fmtScore(row.meanSsim)}
                  </td>
                  <td className={`${styles.num} ${toneClass(scoreTone(row.minSsim))}`}>
                    {fmtScore(row.minSsim)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
