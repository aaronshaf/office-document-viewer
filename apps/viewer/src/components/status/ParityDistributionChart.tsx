import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import { GlossaryTerm } from '../StatusTooltip';
import {
  fmtScore,
  scoreTone,
  toneClass,
  type FormatKey,
  type ParityDocument,
} from './statusHelpers';

export interface FormatDistribution {
  readonly format: Exclude<FormatKey, 'all'>;
  readonly label: string;
  readonly total: number;
  readonly measured: number;
  readonly pageMatches: number;
  readonly scores: readonly number[];
  readonly mean: number;
  readonly median: number;
  readonly p25: number;
  readonly p75: number;
  readonly min: number;
  readonly max: number;
}

const CHART_FORMATS: readonly Exclude<FormatKey, 'all'>[] = [
  'pdf',
  'xps',
  'odp',
  'pptx',
  'key',
  'odt',
  'docx',
  'pages',
];

function chartFormatKey(raw: string): Exclude<FormatKey, 'all'> | null {
  const lower = String(raw ?? '').toLowerCase();
  const key = (lower === 'oxps' ? 'xps' : lower) as Exclude<FormatKey, 'all'>;
  return CHART_FORMATS.includes(key) ? key : null;
}
const AXIS_TICKS = [0, 0.25, 0.5, 0.75, 1] as const;

export function percentileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const pos = Math.max(0, Math.min(1, q)) * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * frac;
}

export function computeFormatDistributions(
  docs: readonly ParityDocument[],
): readonly FormatDistribution[] {
  const buckets = new Map<
    Exclude<FormatKey, 'all'>,
    { total: number; pageMatches: number; scores: number[] }
  >();
  for (const fmt of CHART_FORMATS) {
    buckets.set(fmt, { total: 0, pageMatches: 0, scores: [] });
  }
  for (const doc of docs) {
    const key = chartFormatKey(doc.format);
    if (key === null) continue;
    const bucket = buckets.get(key);
    if (!bucket) continue;
    bucket.total += 1;
    if (doc.pageMatch) bucket.pageMatches += 1;
    if (typeof doc.meanSsim === 'number' && Number.isFinite(doc.meanSsim)) {
      bucket.scores.push(Math.max(0, Math.min(1, doc.meanSsim)));
    }
  }

  const rows: FormatDistribution[] = [];
  for (const fmt of CHART_FORMATS) {
    const b = buckets.get(fmt)!;
    if (b.total === 0) continue;
    const sorted = [...b.scores].sort((a, c) => a - c);
    const mean =
      sorted.length > 0 ? sorted.reduce((sum, v) => sum + v, 0) / sorted.length : 0;
    rows.push({
      format: fmt,
      label: fmt.toUpperCase(),
      total: b.total,
      measured: sorted.length,
      pageMatches: b.pageMatches,
      scores: sorted,
      mean,
      median: percentileSorted(sorted, 0.5),
      p25: percentileSorted(sorted, 0.25),
      p75: percentileSorted(sorted, 0.75),
      min: sorted[0] ?? 0,
      max: sorted[sorted.length - 1] ?? 0,
    });
  }

  // Order by mean SSIM descending so strongest format leads visually.
  rows.sort((a, b) => b.mean - a.mean);
  return rows;
}

function distToneAttr(score: number): 'good' | 'warn' | 'bad' {
  const tone = scoreTone(score);
  return tone === 'good' || tone === 'warn' ? tone : 'bad';
}

export function ParityDistributionChart({
  docs,
  corpusMean,
  activeFormat,
  onFormatClick,
  ssimTooltip,
}: {
  readonly docs: readonly ParityDocument[];
  readonly corpusMean: number | null;
  readonly activeFormat: FormatKey;
  readonly onFormatClick: (f: FormatKey) => void;
  readonly ssimTooltip?: string;
}) {
  const { t } = useTranslation();
  const [hoveredFormat, setHoveredFormat] = useState<Exclude<FormatKey, 'all'> | null>(null);

  const distributions = useMemo(() => computeFormatDistributions(docs), [docs]);

  const corpusStats = useMemo(() => {
    const allScores = distributions
      .flatMap((d) => d.scores)
      .sort((a, b) => a - b);
    const mean =
      corpusMean !== null && Number.isFinite(corpusMean)
        ? corpusMean
        : allScores.length > 0
          ? allScores.reduce((sum, v) => sum + v, 0) / allScores.length
          : null;
    const median = allScores.length > 0 ? percentileSorted(allScores, 0.5) : null;
    return { measured: allScores.length, mean, median };
  }, [corpusMean, distributions]);

  if (distributions.length === 0) {
    return (
      <figure
        className={`${styles.distCard} ${styles.distCardSkeleton}`}
        data-testid="parity-distribution-chart"
        aria-label={t('status.chart.ariaLabel')}
      />
    );
  }

  const inspectedFormat =
    hoveredFormat ?? (activeFormat !== 'all' ? activeFormat : null);
  const inspectedRow =
    inspectedFormat !== null
      ? distributions.find((d) => d.format === inspectedFormat) ?? null
      : null;

  const readout =
    inspectedRow !== null
      ? t('status.chart.formatSummary', {
          format: inspectedRow.label,
          median: fmtScore(inspectedRow.median),
          p25: fmtScore(inspectedRow.p25),
          p75: fmtScore(inspectedRow.p75),
          matched: inspectedRow.pageMatches,
          total: inspectedRow.total,
        })
      : t('status.chart.corpusSummary', {
          n: corpusStats.measured,
          mean: fmtScore(corpusStats.mean),
          median: fmtScore(corpusStats.median),
        });

  const meanPct =
    corpusStats.mean !== null ? Math.max(0, Math.min(100, corpusStats.mean * 100)) : null;

  return (
    <figure
      className={styles.distCard}
      data-testid="parity-distribution-chart"
      aria-label={t('status.chart.ariaLabel')}
    >
      <figcaption className={styles.distHeader}>
        <div className={styles.distHeadingGroup}>
          <span className={styles.distTitle}>
            {(() => {
              const title = t('status.chart.title');
              const idx = ssimTooltip ? title.indexOf('SSIM') : -1;
              if (idx < 0 || !ssimTooltip) return title;
              return (
                <>
                  {title.slice(0, idx)}
                  <GlossaryTerm label="SSIM" definition={ssimTooltip} />
                  {title.slice(idx + 4)}
                </>
              );
            })()}
          </span>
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
        {/* Continuous vertical corpus-mean reference line aligned to the center track column. */}
        {meanPct !== null && (
          <div className={styles.distOverlayGrid} aria-hidden="true">
            <div />
            <div className={styles.distOverlayLane}>
              {AXIS_TICKS.map((tick) => (
                <span
                  key={tick}
                  className={styles.distGridLine}
                  style={{ left: `${tick * 100}%` }}
                />
              ))}
              <span
                className={styles.distCorpusMeanLine}
                style={{ left: `${meanPct}%` }}
              />
            </div>
            <div />
          </div>
        )}

        <div className={styles.distRows} role="group" aria-label={t('status.chart.ariaLabel')}>
          {distributions.map((row) => {
            const isSelected = activeFormat === row.format;
            const isDimmed = activeFormat !== 'all' && !isSelected;
            const tone = distToneAttr(row.mean);
            const iqrLeft = row.p25 * 100;
            const iqrWidth = Math.max(0.6, (row.p75 - row.p25) * 100);
            const meanLeft = row.mean * 100;
            return (
              <button
                key={row.format}
                type="button"
                className={styles.distRow}
                data-tone={tone}
                data-selected={isSelected ? 'true' : undefined}
                data-dimmed={isDimmed ? 'true' : undefined}
                aria-pressed={isSelected}
                onMouseEnter={() => setHoveredFormat(row.format)}
                onMouseLeave={() => setHoveredFormat((cur) => (cur === row.format ? null : cur))}
                onFocus={() => setHoveredFormat(row.format)}
                onBlur={() => setHoveredFormat((cur) => (cur === row.format ? null : cur))}
                onClick={() => onFormatClick(isSelected ? 'all' : row.format)}
              >
                <span className={styles.distFormatLabel}>
                  <span className="visually-hidden">{t('status.chart.rowPrefix')} </span>
                  {row.label}
                </span>
                <span className={styles.distTrack} aria-hidden="true">
                  <span className={styles.distBaseline} />
                  <span
                    className={styles.distIqrBand}
                    style={{ left: `${iqrLeft}%`, width: `${iqrWidth}%` }}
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
                  <span
                    className={styles.distMeanMarker}
                    style={{ left: `${meanLeft}%` }}
                  />
                </span>
                <span className={styles.distMetrics}>
                  <span className={`${styles.distMeanValue} ${toneClass(scoreTone(row.mean))}`}>
                    {' '}
                    {fmtScore(row.mean)}
                  </span>
                  <span className={styles.distMatchRatio}>
                    {' '}
                    {row.pageMatches}/{row.total}
                  </span>
                  <span className="visually-hidden">
                    {t('status.chart.rowSuffix', { median: fmtScore(row.median) })}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <div className={styles.distAxisRow} aria-hidden="true">
          <div />
          <div className={styles.distAxisLane}>
            {AXIS_TICKS.filter(
              (tick) =>
                tick === 0 ||
                tick === 1 ||
                corpusStats.mean === null ||
                Math.abs(tick - corpusStats.mean) >= 0.09,
            ).map((tick) => (
              <span
                key={tick}
                className={styles.distAxisTick}
                data-edge={tick === 0 ? 'start' : tick === 1 ? 'end' : undefined}
                style={{ left: `${tick * 100}%` }}
              >
                {tick.toFixed(2)}
              </span>
            ))}
            {meanPct !== null && (
              <span
                className={styles.distMeanCaption}
                style={{ left: `${meanPct}%` }}
              >
                {t('status.chart.meanTick', { value: fmtScore(corpusStats.mean) })}
              </span>
            )}
          </div>
          <div />
        </div>
      </div>
    </figure>
  );
}
