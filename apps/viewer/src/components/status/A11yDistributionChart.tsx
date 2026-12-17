import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import { percentileSorted } from './ParityDistributionChart';
import { fmtScore, scoreTone, toneClass, type A11yDoc } from './statusHelpers';

export type A11yMetricKey =
  | 'bodyPreservation'
  | 'readingOrderTau'
  | 'headingF1'
  | 'listF1'
  | 'tableF1'
  | 'footnoteF1';

export interface A11yMetricDistribution {
  readonly metric: A11yMetricKey;
  /** Number of PDFs that actually contain this structure (finite score). */
  readonly measured: number;
  /** Sorted ascending, clamped to [0, 1]. */
  readonly scores: readonly number[];
  readonly mean: number;
  readonly median: number;
  readonly p25: number;
  readonly p75: number;
  readonly min: number;
  readonly max: number;
}

/** Display order, with the i18n key of each metric's visible label (shared with the legacy table). */
export const A11Y_METRICS: readonly { readonly key: A11yMetricKey; readonly labelKey: string }[] = [
  { key: 'bodyPreservation', labelKey: 'status.colBodyRecall' },
  { key: 'readingOrderTau', labelKey: 'status.colReadingOrder' },
  { key: 'headingF1', labelKey: 'status.colHeadings' },
  { key: 'listF1', labelKey: 'status.colLists' },
  { key: 'tableF1', labelKey: 'status.colTables' },
  { key: 'footnoteF1', labelKey: 'status.colFootnotes' },
];

const AXIS_TICKS = [0, 0.25, 0.5, 0.75, 1] as const;

export function computeA11yMetricDistributions(
  docs: readonly A11yDoc[],
): readonly A11yMetricDistribution[] {
  const rows = A11Y_METRICS.map(({ key }) => {
    const scores: number[] = [];
    for (const doc of docs) {
      const v = doc[key];
      if (typeof v === 'number' && Number.isFinite(v)) {
        scores.push(Math.max(0, Math.min(1, v)));
      }
    }
    scores.sort((a, b) => a - b);
    const mean = scores.length > 0 ? scores.reduce((sum, v) => sum + v, 0) / scores.length : 0;
    return {
      metric: key,
      measured: scores.length,
      scores,
      mean,
      median: percentileSorted(scores, 0.5),
      p25: percentileSorted(scores, 0.25),
      p75: percentileSorted(scores, 0.75),
      min: scores[0] ?? 0,
      max: scores[scores.length - 1] ?? 0,
    };
  });
  return [...rows].sort((a, b) => {
    if (a.measured === 0 && b.measured === 0) return 0;
    if (a.measured === 0) return 1;
    if (b.measured === 0) return -1;
    return b.mean - a.mean;
  });
}

function distToneAttr(score: number): 'good' | 'warn' | 'bad' {
  const tone = scoreTone(score);
  return tone === 'good' || tone === 'warn' ? tone : 'bad';
}

export function A11yDistributionChart({ docs }: { readonly docs: readonly A11yDoc[] }) {
  const { t } = useTranslation();
  const [hovered, setHovered] = useState<A11yMetricKey | null>(null);
  const [pinned, setPinned] = useState<A11yMetricKey | null>(null);

  const rows = useMemo(() => computeA11yMetricDistributions(docs), [docs]);
  const labelOf = (key: A11yMetricKey): string =>
    t(A11Y_METRICS.find((m) => m.key === key)?.labelKey ?? key);

  if (docs.length === 0 || rows.every((r) => r.measured === 0)) {
    return (
      <figure
        className={`${styles.distCard} ${styles.distCardWideLabels} ${styles.distCardSkeleton}`}
        data-testid="a11y-distribution-chart"
        aria-label={t('status.a11yChart.ariaLabel')}
      />
    );
  }

  const inspectedKey = hovered ?? pinned;
  const inspected = inspectedKey !== null ? rows.find((r) => r.metric === inspectedKey) : undefined;
  const readout = inspected
    ? t('status.a11yChart.metricSummary', {
        metric: labelOf(inspected.metric),
        median: fmtScore(inspected.median),
        p25: fmtScore(inspected.p25),
        p75: fmtScore(inspected.p75),
        mean: fmtScore(inspected.mean),
        n: inspected.measured,
      })
    : t('status.a11yChart.defaultReadout', { n: docs.length });

  return (
    <figure
      className={`${styles.distCard} ${styles.distCardWideLabels}`}
      data-testid="a11y-distribution-chart"
      aria-label={t('status.a11yChart.ariaLabel')}
    >
      <figcaption className={styles.distHeader}>
        <div className={styles.distHeadingGroup}>
          <span className={styles.distTitle}>{t('status.a11yChart.title')}</span>
          <span className={styles.distLegend} aria-hidden="true">
            <span className={styles.distLegendItem}>
              <span className={styles.distLegendTick} />
              {t('status.chart.legendDoc')}
            </span>
            <span className={styles.distLegendItem}>
              <span className={styles.distLegendIqr} />
              {t('status.chart.legendIqr')}
            </span>
            <span className={styles.distLegendItem}>
              <span className={styles.distLegendMean} />
              {t('status.chart.legendMean')}
            </span>
          </span>
        </div>
        <div className={styles.distReadout} aria-live="polite">
          {readout}
        </div>
      </figcaption>

      <div className={styles.distPlot}>
        <div className={styles.distOverlayGrid} aria-hidden="true">
          <div />
          <div className={styles.distOverlayLane}>
            {AXIS_TICKS.map((tick) => (
              <span key={tick} className={styles.distGridLine} style={{ left: `${tick * 100}%` }} />
            ))}
          </div>
          <div />
        </div>

        <div className={styles.distRows} role="group" aria-label={t('status.a11yChart.ariaLabel')}>
          {rows.map((row) => {
            const label = labelOf(row.metric);
            const isSelected = pinned === row.metric;
            const isDimmed = pinned !== null && !isSelected;
            const empty = row.measured === 0;
            const tone = distToneAttr(row.mean);
            const iqrWidth = Math.max(0.6, (row.p75 - row.p25) * 100);
            return (
              <button
                key={row.metric}
                type="button"
                className={styles.distRow}
                data-tone={empty ? 'bad' : tone}
                data-metric={row.metric}
                data-selected={isSelected ? 'true' : undefined}
                data-dimmed={isDimmed ? 'true' : undefined}
                aria-pressed={isSelected}
                onMouseEnter={() => setHovered(row.metric)}
                onMouseLeave={() => setHovered((cur) => (cur === row.metric ? null : cur))}
                onFocus={() => setHovered(row.metric)}
                onBlur={() => setHovered((cur) => (cur === row.metric ? null : cur))}
                onClick={() => setPinned((cur) => (cur === row.metric ? null : row.metric))}
              >
                <span className={styles.distFormatLabel}>
                  <span className="visually-hidden">{t('status.a11yChart.rowPrefix')} </span>
                  {label}
                </span>
                <span className={styles.distTrack} aria-hidden="true">
                  <span className={styles.distBaseline} />
                  {!empty && (
                    <>
                      <span
                        className={styles.distIqrBand}
                        style={{ left: `${row.p25 * 100}%`, width: `${iqrWidth}%` }}
                      />
                      <svg
                        className={styles.distTicksSvg}
                        viewBox="0 0 500 24"
                        preserveAspectRatio="none"
                      >
                        {row.scores.map((score, idx) => (
                          <rect
                            key={idx}
                            x={Math.max(0, Math.min(498.5, score * 500 - 0.75))}
                            y={4}
                            width={1.5}
                            height={16}
                            rx={0.5}
                            className={styles.distDocTick}
                          />
                        ))}
                      </svg>
                      <span className={styles.distMeanMarker} style={{ left: `${row.mean * 100}%` }} />
                    </>
                  )}
                </span>
                <span className={styles.distMetrics}>
                  <span
                    className={`${styles.distMeanValue} ${empty ? '' : toneClass(scoreTone(row.mean))}`}
                  >
                    {' '}
                    {empty ? '—' : fmtScore(row.mean)}
                  </span>
                  <span className={styles.distMatchRatio}> {row.measured}</span>
                  <span className="visually-hidden">
                    {t('status.a11yChart.rowSuffix', {
                      median: fmtScore(empty ? null : row.median),
                      n: row.measured,
                    })}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <div className={styles.distAxisRow} aria-hidden="true">
          <div />
          <div className={styles.distAxisLane}>
            {AXIS_TICKS.map((tick) => (
              <span
                key={tick}
                className={styles.distAxisTick}
                data-edge={tick === 0 ? 'start' : tick === 1 ? 'end' : undefined}
                style={{ left: `${tick * 100}%` }}
              >
                {tick.toFixed(2)}
              </span>
            ))}
          </div>
          <div />
        </div>
      </div>
    </figure>
  );
}
