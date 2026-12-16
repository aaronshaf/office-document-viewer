import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import { GlossaryTerm } from '../StatusTooltip';
import { fmtScore, scoreTone, toneClass, type DeepPageRow } from './statusHelpers';

export function DeepPageSection({
  rows,
  titleByFile,
  ssimDef,
}: {
  readonly rows: readonly DeepPageRow[] | undefined;
  readonly titleByFile: ReadonlyMap<string, string>;
  readonly ssimDef: string;
}) {
  const { t } = useTranslation();
  if (!rows || rows.length === 0) {
    return null;
  }

  return (
    <section className={styles.telemetrySection} aria-labelledby="deep-page-heading">
      <h2 className={styles.sectionHeading} id="deep-page-heading">
        {t('status.deepPages.title', 'Deep-Page Book Parity (first · mid · last)')}
      </h2>
      <p className={styles.sectionSub}>
        {t(
          'status.deepPages.lede',
          'SSIM on page 1, the middle spread, and the final page of long thesis and paper fixtures.',
        )}
      </p>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className="visually-hidden">
            {t('status.deepPages.caption', 'Deep-page SSIM samples for multi-page documents')}
          </caption>
          <thead>
            <tr>
              <th scope="col">{t('status.colDocument')}</th>
              <th scope="col" className={styles.num}>
                {t('status.colPages')}
              </th>
              <th scope="col" className={styles.num}>
                {t('status.deepPages.colFirst', 'First')}
              </th>
              <th scope="col" className={styles.num}>
                {t('status.deepPages.colMid', 'Mid')}
              </th>
              <th scope="col" className={styles.num}>
                {t('status.deepPages.colLast', 'Last')}
              </th>
              <th scope="col" className={styles.num}>
                <GlossaryTerm label={t('status.colSsim')} definition={ssimDef} />
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const label = titleByFile.get(row.file) || row.file.replace(/\.[^.]+$/, '').replace(/-/g, ' ');
              const scores = row.pageSsim;
              const filePath = `/test-documents/${row.file}`;
              return (
                <tr key={row.file}>
                  <td>
                    <Link className={styles.docLink} to="/" search={{ file: filePath }}>
                      {label}
                    </Link>{' '}
                    <span className={styles.fmtTag}>{row.format}</span>
                  </td>
                  <td className={`${styles.num} ${styles.toneMuted}`}>{row.totalPages}</td>
                  <td className={`${styles.num} ${toneClass(scoreTone(scores[0]))}`}>{fmtScore(scores[0])}</td>
                  <td className={`${styles.num} ${toneClass(scoreTone(scores[1]))}`}>{fmtScore(scores[1])}</td>
                  <td className={`${styles.num} ${toneClass(scoreTone(scores[2]))}`}>{fmtScore(scores[2])}</td>
                  <td className={`${styles.num} ${toneClass(scoreTone(row.meanSsim))}`}>
                    {fmtScore(row.meanSsim)}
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
