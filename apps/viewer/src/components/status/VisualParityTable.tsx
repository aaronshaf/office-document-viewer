import { Link } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import type { StatusSortCol, StatusSortDir } from '../../router';
import styles from '../StatusPage.module.css';
import { GlossaryTerm, TooltipButton } from '../StatusTooltip';
import {
  ariaSortFor,
  fillClass,
  fmtScore,
  FORMATS,
  scoreTone,
  sortIndicator,
  toneClass,
  type FormatKey,
  type ParityDocument,
  type TermResolver,
} from './statusHelpers';

export interface VisualParityTableProps {
  readonly format: FormatKey;
  readonly formatCounts: Readonly<Record<string, number>>;
  readonly visualSort: { readonly col: StatusSortCol; readonly dir: StatusSortDir };
  readonly emptyMsg: string | null;
  readonly visualRows: readonly ParityDocument[];
  readonly term: TermResolver;
  readonly onFormatClick: (f: FormatKey) => void;
  readonly onSortClick: (col: StatusSortCol) => void;
}

export function VisualParityTable({
  format,
  formatCounts,
  visualSort,
  emptyMsg,
  visualRows,
  term,
  onFormatClick,
  onSortClick,
}: VisualParityTableProps) {
  const { t } = useTranslation();

  return (
    <>
      <div className={styles.toolbar}>
        <div className={styles.filters} role="group" aria-label={t('status.filterFormat')}>
          {FORMATS.filter((f) => f === 'all' || (formatCounts[f] ?? 0) > 0).map((f) => {
            const label = f === 'all' ? t('status.all') : f.toUpperCase();
            const pressed = format === f;
            return (
              <button
                key={f}
                type="button"
                className={styles.filterBtn}
                aria-pressed={pressed}
                onClick={() => onFormatClick(f)}
              >
                {label} <span className={styles.tabCount}>{formatCounts[f] ?? 0}</span>
              </button>
            );
          })}
        </div>
      </div>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className="visually-hidden">{t('status.captionVisual')}</caption>
          <thead>
            <tr>
              <th scope="col" aria-sort={ariaSortFor(visualSort.col, 'title', visualSort.dir)}>
                <button type="button" className={styles.sortBtn} onClick={() => onSortClick('title')}>
                  {t('status.colDocument')}{' '}
                  <span aria-hidden="true">{sortIndicator(visualSort.col, 'title', visualSort.dir)}</span>
                </button>
              </th>
              <th scope="col">{t('status.colFormat')}</th>
              <th
                scope="col"
                className={styles.num}
                aria-sort={ariaSortFor(visualSort.col, 'pages', visualSort.dir)}
              >
                <TooltipButton
                  type="button"
                  className={styles.sortBtn}
                  tooltip={term('pages')}
                  onClick={() => onSortClick('pages')}
                >
                  {t('status.colPages')}{' '}
                  <span aria-hidden="true">{sortIndicator(visualSort.col, 'pages', visualSort.dir)}</span>
                </TooltipButton>
              </th>
              <th
                scope="col"
                className={styles.num}
                aria-sort={ariaSortFor(visualSort.col, 'ssim', visualSort.dir)}
              >
                <TooltipButton
                  type="button"
                  className={styles.sortBtn}
                  tooltip={term('ssim')}
                  onClick={() => onSortClick('ssim')}
                >
                  {t('status.colSsim')}{' '}
                  <span aria-hidden="true">{sortIndicator(visualSort.col, 'ssim', visualSort.dir)}</span>
                </TooltipButton>
              </th>
            </tr>
          </thead>
          <tbody>
            {emptyMsg !== null ? (
              <tr>
                <td colSpan={4} className={styles.emptyState}>
                  <span role="status">{emptyMsg}</span>
                </td>
              </tr>
            ) : visualRows.length === 0 ? (
              <tr>
                <td colSpan={4} className={styles.emptyState}>
                  {t('status.noMatch')}
                </td>
              </tr>
            ) : (
              visualRows.map((d) => {
                const fmtUpper = d.format.toUpperCase();
                const refTool = fmtUpper === 'PDF' ? 'Poppler' : 'LibreOffice';
                const isSlide = fmtUpper === 'PPTX' || fmtUpper === 'ODP';
                const hasCounts = d.odvPages !== null && d.refPages !== null;
                const deltaSign = d.pageDelta > 0 ? `+${d.pageDelta}` : `${d.pageDelta}`;
                let pagesText: string;
                let pagesTitle: string;
                if (hasCounts) {
                  const unit = t(isSlide ? 'status.unitSlide' : 'status.unitPage', { count: d.odvPages });
                  pagesText = d.pageMatch ? `${d.odvPages}` : t('status.versus', { n: d.odvPages, m: d.refPages });
                  pagesTitle = d.pageMatch
                    ? t('status.pagesMatch', { n: d.odvPages, unit, tool: refTool })
                    : t('status.pagesMismatch', {
                        n: d.odvPages,
                        unit,
                        ref: d.refPages,
                        tool: refTool,
                        delta: deltaSign,
                      });
                } else {
                  // The upstream baseline records only a match verdict, not page counts.
                  pagesText = d.pageMatch ? '✓' : '✗';
                  pagesTitle = t(d.pageMatch ? 'status.pagesMatchNoCount' : 'status.pagesMismatchNoCount', {
                    tool: refTool,
                  });
                }
                const pagesClass = d.pageMatch ? styles.toneMuted : styles.toneWarn;
                const tone = scoreTone(d.meanSsim);
                const pct =
                  d.meanSsim !== null && d.meanSsim !== undefined
                    ? Math.max(0, Math.min(100, Math.round(d.meanSsim * 100)))
                    : 0;
                const deep = d.deepPageSamples;
                return (
                  <tr key={d.file}>
                    <td>
                      {d.openable === false ? (
                        <span className={styles.docTitle}>{d.title}</span>
                      ) : (
                        <Link
                          className={styles.docLink}
                          to="/"
                          search={{ file: `/test-documents/${d.file}` }}
                        >
                          {d.title}
                        </Link>
                      )}
                      {deep !== undefined && deep.sampledPages.length > 0 && (
                        <>
                          {' '}
                          <span className={styles.docNote}>
                            <GlossaryTerm
                              label={deep.sampledPages.map((n) => t('status.samplePage', { n })).join(' · ')}
                              definition={t('status.deepPagesInline', {
                                detail: deep.sampledPages
                                  .map((n, i) => `${t('status.samplePage', { n })} ${fmtScore(deep.pageSsim[i])}`)
                                  .join(' · '),
                              })}
                              subtle
                            />
                          </span>
                        </>
                      )}
                    </td>
                    <td>
                      <span className={styles.fmtTag}>{fmtUpper}</span>
                    </td>
                    <td className={`${styles.num} ${pagesClass}`}>
                      <GlossaryTerm label={pagesText} definition={pagesTitle} subtle />
                    </td>
                    <td className={styles.num}>
                      <span className={styles.ssimCell}>
                        <span className={toneClass(tone)}>{fmtScore(d.meanSsim)}</span>
                        <span className={styles.bar} aria-hidden="true">
                          <span
                            className={`${styles.barFill} ${fillClass(tone)}`}
                            style={{ width: `${pct}%` }}
                          />
                        </span>
                      </span>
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
