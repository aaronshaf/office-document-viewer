import { Link } from '@tanstack/react-router';
import { Trans, useTranslation } from 'react-i18next';
import type { StatusSortCol, StatusSortDir } from '../../router';
import styles from '../StatusPage.module.css';
import { GlossaryTerm, TooltipButton } from '../StatusTooltip';
import {
  ariaSortFor,
  fmtPct,
  fmtScore,
  scoreTone,
  sortIndicator,
  toneClass,
  type A11yDoc,
  type ParityReport,
  type TermResolver,
} from './statusHelpers';

export interface A11yBenchmarkTableProps {
  readonly report: ParityReport | null;
  readonly a11ySort: { readonly col: StatusSortCol; readonly dir: StatusSortDir };
  readonly emptyMsg: string | null;
  readonly a11yRows: readonly A11yDoc[];
  readonly titleByFile: ReadonlyMap<string, string>;
  readonly term: TermResolver;
  readonly onSortClick: (col: StatusSortCol) => void;
}

export function A11yBenchmarkTable({
  report,
  a11ySort,
  emptyMsg,
  a11yRows,
  titleByFile,
  term,
  onSortClick,
}: A11yBenchmarkTableProps) {
  const { t } = useTranslation();

  return (
    <>
      <p className={styles.lede}>
        <Trans
          i18nKey="status.a11yLede"
          components={{
            lo: <GlossaryTerm definition={term('libreoffice')} />,
            code: <code />,
          }}
        />
      </p>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className="visually-hidden">{t('status.captionA11y')}</caption>
          <thead>
            <tr>
              <th scope="col" aria-sort={ariaSortFor(a11ySort.col, 'file', a11ySort.dir)}>
                <button type="button" className={styles.sortBtn} onClick={() => onSortClick('file')}>
                  {t('status.colDocument')}{' '}
                  <span aria-hidden="true">{sortIndicator(a11ySort.col, 'file', a11ySort.dir)}</span>
                </button>
              </th>
              <th
                scope="col"
                className={styles.num}
                aria-sort={ariaSortFor(a11ySort.col, 'bodyPreservation', a11ySort.dir)}
              >
                <TooltipButton
                  type="button"
                  className={styles.sortBtn}
                  tooltip={term('bodyRecall')}
                  onClick={() => onSortClick('bodyPreservation')}
                >
                  {t('status.colBodyRecall')}{' '}
                  <span aria-hidden="true">
                    {sortIndicator(a11ySort.col, 'bodyPreservation', a11ySort.dir)}
                  </span>
                </TooltipButton>
              </th>
              <th
                scope="col"
                className={styles.num}
                aria-sort={ariaSortFor(a11ySort.col, 'readingOrderTau', a11ySort.dir)}
              >
                <TooltipButton
                  type="button"
                  className={styles.sortBtn}
                  tooltip={term('readingOrder')}
                  onClick={() => onSortClick('readingOrderTau')}
                >
                  {t('status.colReadingOrder')}{' '}
                  <span aria-hidden="true">
                    {sortIndicator(a11ySort.col, 'readingOrderTau', a11ySort.dir)}
                  </span>
                </TooltipButton>
              </th>
              <th
                scope="col"
                className={styles.num}
                aria-sort={ariaSortFor(a11ySort.col, 'headingF1', a11ySort.dir)}
              >
                <TooltipButton
                  type="button"
                  className={styles.sortBtn}
                  tooltip={term('headings')}
                  onClick={() => onSortClick('headingF1')}
                >
                  {t('status.colHeadings')}{' '}
                  <span aria-hidden="true">{sortIndicator(a11ySort.col, 'headingF1', a11ySort.dir)}</span>
                </TooltipButton>
              </th>
              <th
                scope="col"
                className={styles.num}
                aria-sort={ariaSortFor(a11ySort.col, 'tableF1', a11ySort.dir)}
              >
                <TooltipButton
                  type="button"
                  className={styles.sortBtn}
                  tooltip={term('tables')}
                  onClick={() => onSortClick('tableF1')}
                >
                  {t('status.colTables')}{' '}
                  <span aria-hidden="true">{sortIndicator(a11ySort.col, 'tableF1', a11ySort.dir)}</span>
                </TooltipButton>
              </th>
              <th
                scope="col"
                className={styles.num}
                aria-sort={ariaSortFor(a11ySort.col, 'footnoteF1', a11ySort.dir)}
              >
                <TooltipButton
                  type="button"
                  className={styles.sortBtn}
                  tooltip={term('footnotes')}
                  onClick={() => onSortClick('footnoteF1')}
                >
                  {t('status.colFootnotes')}{' '}
                  <span aria-hidden="true">{sortIndicator(a11ySort.col, 'footnoteF1', a11ySort.dir)}</span>
                </TooltipButton>
              </th>
            </tr>
          </thead>
          <tbody>
            {emptyMsg !== null ? (
              <tr>
                <td colSpan={6} className={styles.emptyState}>
                  <span role="status">{emptyMsg}</span>
                </td>
              </tr>
            ) : !report?.pdfA11yBenchmark?.docs ? (
              <tr>
                <td colSpan={6} className={styles.emptyState}>
                  {t('status.a11yUnavailable')}
                </td>
              </tr>
            ) : (
              a11yRows.map((d) => {
                const file = `/test-documents/${d.file}`;
                const extMatch = d.file.match(/\.([^.]+)$/);
                const fmt = extMatch?.[1] !== undefined ? extMatch[1].toUpperCase() : '';
                const label =
                  titleByFile.get(d.file) ||
                  d.file.replace(/\.(docx|odt)$/i, '').replace(/-/g, ' ');
                const warn: string[] = [];
                if (d.figurePuaClean === false) warn.push(t('status.flagPua'));
                if ((d.artifactFalsePositiveRate ?? 0) > 0.002) {
                  warn.push(t('status.flagFalsePositive', { value: fmtPct(d.artifactFalsePositiveRate) }));
                }
                return (
                  <tr key={d.file}>
                    <td>
                      <Link className={styles.docLink} to="/" search={{ file }}>
                        {label}
                      </Link>{' '}
                      <span className={styles.fmtTag}>{fmt}</span>
                      {warn.map((w) => (
                        <span key={w} className={styles.flagWarn}>
                          {w}
                        </span>
                      ))}
                    </td>
                    <td className={`${styles.num} ${toneClass(scoreTone(d.bodyPreservation))}`}>
                      {fmtPct(d.bodyPreservation)}
                    </td>
                    <td className={`${styles.num} ${toneClass(scoreTone(d.readingOrderTau))}`}>
                      {fmtScore(d.readingOrderTau)}
                    </td>
                    <td className={`${styles.num} ${toneClass(scoreTone(d.headingF1))}`}>
                      {fmtScore(d.headingF1)}
                    </td>
                    <td className={`${styles.num} ${toneClass(scoreTone(d.tableF1))}`}>
                      {fmtScore(d.tableF1)}
                    </td>
                    <td className={`${styles.num} ${toneClass(scoreTone(d.footnoteF1))}`}>
                      {fmtScore(d.footnoteF1)}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
