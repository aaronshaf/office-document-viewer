import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import { GlossaryTerm } from '../StatusTooltip';
import {
  fmtScore,
  PDFJS_CATEGORY_TOOLTIPS,
  scoreTone,
  toneClass,
  type ParityReport,
  type TermResolver,
} from './statusHelpers';

export function PdfjsParitySection({
  pdfjs,
  term,
}: {
  readonly pdfjs: ParityReport['pdfjsParity'] | undefined;
  readonly term: TermResolver;
}) {
  const { t } = useTranslation();
  if (!pdfjs || !Array.isArray(pdfjs.byCategory) || pdfjs.byCategory.length === 0) {
    return null;
  }
  const caption = t(
    'status.pdfjsParity.caption',
    'PDF.js visual parity by upstream fixture category (Apache-2.0 corpus)',
  );

  return (
    <section className={styles.telemetrySection} aria-labelledby="pdfjs-parity-heading">
      <h2 className={styles.sectionHeading} id="pdfjs-parity-heading">
        {t('status.pdfjsParity.title', 'PDF.js Visual Parity (32 Apache-2.0 Fixtures)')}
      </h2>
      <p className={styles.sectionSub}>
        {t('status.pdfjsParity.lede', {
          defaultValue: 'Mean SSIM vs Poppler reference · {{license}} · commit {{sha}}',
          license: pdfjs.upstreamLicense,
          sha: pdfjs.upstreamCommit.slice(0, 7),
        })}
      </p>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className="visually-hidden">{caption}</caption>
          <thead>
            <tr>
              <th scope="col">{t('status.pdfjsParity.colCategory', 'Category')}</th>
              <th scope="col" className={styles.num}>
                {t('status.pdfjsParity.colDocs', 'Docs')}
              </th>
              <th scope="col" className={styles.num}>
                <GlossaryTerm label="SSIM" definition={term('ssim')} />
              </th>
              <th scope="col" className={styles.num}>
                {t('status.pdfjsParity.colMin', 'Min SSIM')}
              </th>
            </tr>
          </thead>
          <tbody>
            {pdfjs.byCategory.map((row) => {
              const tip = PDFJS_CATEGORY_TOOLTIPS[row.category] ?? row.category;
              const tone = scoreTone(row.meanSsim);
              return (
                <tr key={row.category}>
                  <td>
                    <GlossaryTerm label={row.category} definition={tip} />
                  </td>
                  <td className={`${styles.num} ${styles.toneMuted}`}>{row.documents}</td>
                  <td className={`${styles.num} ${toneClass(tone)}`}>{fmtScore(row.meanSsim)}</td>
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
