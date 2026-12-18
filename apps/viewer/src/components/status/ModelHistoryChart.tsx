import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import { DEFAULT_HISTORY_DIMS, buildHistoryChart } from './historyChart';
import type { LineRoleModelHistoryEntry } from './lineRoleModelHelpers';
import { fmtScore } from './statusHelpers';

const D = DEFAULT_HISTORY_DIMS;

function shortVersion(version: string): string {
  // "2026-12-18-e31a023c" -> "12-18 · e31a"
  const m = /^\d{4}-(\d{2}-\d{2})-([0-9a-f]{4})/.exec(version);
  return m ? `${m[1]} · ${m[2]}` : version.slice(-8);
}

export function ModelHistoryChart({ history }: { readonly history: readonly LineRoleModelHistoryEntry[] }) {
  const { t } = useTranslation();
  const chart = useMemo(() => buildHistoryChart(history), [history]);
  if (!chart) return null;

  const last = chart.points[chart.points.length - 1];
  if (!last) return null;
  const hasHeuristic = chart.points.some((p) => p.heuristic !== null);
  const modelLabelY = last.yModel;
  let heuristicLabelY = last.yHeuristic ?? 0;
  if (last.yHeuristic !== null && Math.abs(heuristicLabelY - modelLabelY) < 14) {
    heuristicLabelY = modelLabelY + (heuristicLabelY >= modelLabelY ? 14 : -14);
  }
  const plotBottom = D.height - D.bottom;

  return (
    <figure className={styles.distCard} style={{ marginTop: '0.75rem' }} data-testid="line-role-model-history">
      <figcaption className={styles.distHeader}>
        <span className={styles.distTitle}>{t('status.lineRoleModel.historyTitle')}</span>
      </figcaption>
      <svg
        width="100%"
        viewBox={`0 0 ${D.width} ${D.height}`}
        role="img"
        aria-label={t('status.lineRoleModel.historyAria', { n: chart.points.length, latest: fmtScore(last.model) })}
        style={{ display: 'block', overflow: 'visible', fontFamily: 'inherit' }}
      >
        {chart.bands.map((b, i) => (
          <g key={`band-${b.splitVersion}-${i}`}>
            <rect
              x={b.x0}
              y={D.top}
              width={Math.max(0, b.x1 - b.x0)}
              height={plotBottom - D.top}
              fill={i % 2 === 0 ? 'var(--border-subtle)' : 'transparent'}
              opacity={0.7}
            />
            {i > 0 && (
              <line x1={b.x0} x2={b.x0} y1={D.top - 6} y2={plotBottom} stroke="var(--border)" strokeDasharray="3 3" />
            )}
            <text x={b.x0 + 6} y={D.top - 10} fontSize={10.5} fill="var(--text-muted)">
              {b.testDocs !== null
                ? t('status.lineRoleModel.historyBand', { v: b.splitVersion, n: b.testDocs })
                : t('status.lineRoleModel.historyBandNoDocs', { v: b.splitVersion })}
            </text>
          </g>
        ))}

        {chart.ticks.map((tick) => (
          <g key={tick.value}>
            <line x1={D.left} x2={D.width - D.right} y1={tick.y} y2={tick.y} stroke="var(--border)" strokeWidth={0.6} />
            <text x={D.left - 8} y={tick.y + 3.5} fontSize={10.5} textAnchor="end" fill="var(--text-muted)">
              {tick.value.toFixed(2)}
            </text>
          </g>
        ))}

        {hasHeuristic &&
          chart.heuristicPaths.map((d, i) => (
            <path
              key={`h-${i}`}
              d={d}
              fill="none"
              stroke="var(--text-muted)"
              strokeWidth={1.5}
              strokeDasharray="5 4"
              vectorEffect="non-scaling-stroke"
            />
          ))}
        {chart.modelPaths.map((d, i) => (
          <path
            key={`m-${i}`}
            d={d}
            fill="none"
            stroke="var(--accent)"
            strokeWidth={2.25}
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}

        {hasHeuristic &&
          chart.points.map(
            (p) =>
              p.yHeuristic !== null && (
                <circle key={`hp-${p.index}`} cx={p.x} cy={p.yHeuristic} r={2.75} fill="var(--surface)" stroke="var(--text-muted)" strokeWidth={1.25} />
              ),
          )}
        {chart.points.map((p) => (
          <g key={`p-${p.index}`}>
            <circle
              cx={p.x}
              cy={p.yModel}
              r={4.5}
              fill="var(--accent)"
              stroke="var(--surface)"
              strokeWidth={1.5}
              tabIndex={0}
              aria-label={t('status.lineRoleModel.historyPoint', {
                version: p.version,
                macro: fmtScore(p.model),
                heuristic: fmtScore(p.heuristic),
                heading: fmtScore(p.heading),
              })}
            >
              <title>
                {t('status.lineRoleModel.historyPoint', {
                  version: p.version,
                  macro: fmtScore(p.model),
                  heuristic: fmtScore(p.heuristic),
                  heading: fmtScore(p.heading),
                })}
              </title>
            </circle>
            <text x={p.x} y={p.yModel - 10} fontSize={10.5} fontWeight={600} textAnchor="middle" fill="var(--text)">
              {p.model.toFixed(3)}
            </text>
            <text x={p.x} y={plotBottom + 16} fontSize={10} textAnchor="middle" fill="var(--text-muted)">
              {shortVersion(p.version)}
            </text>
          </g>
        ))}

        <text x={D.width - D.right + 10} y={modelLabelY + 3.5} fontSize={11} fontWeight={600} fill="var(--accent)">
          {t('status.lineRoleModel.historyModel')}
        </text>
        {last.yHeuristic !== null && (
          <text x={D.width - D.right + 10} y={heuristicLabelY + 3.5} fontSize={11} fill="var(--text-muted)">
            {t('status.lineRoleModel.historyHeuristic')}
          </text>
        )}
        <text x={D.left} y={D.height - 6} fontSize={10.5} fill="var(--text-muted)">
          {t('status.lineRoleModel.historyXAxis')}
        </text>
      </svg>
      <p className={styles.lede} style={{ fontSize: '12px', margin: '6px 0 0' }} data-testid="line-role-model-history-note">
        {t('status.lineRoleModel.historyNote')}
      </p>
      <table className="visually-hidden">
        <caption>{t('status.lineRoleModel.historyTitle')}</caption>
        <thead>
          <tr>
            <th scope="col">{t('status.lineRoleModel.historyColRun')}</th>
            <th scope="col">{t('status.lineRoleModel.historyColTestSet')}</th>
            <th scope="col">{t('status.lineRoleModel.historyModel')}</th>
            <th scope="col">{t('status.lineRoleModel.historyHeuristic')}</th>
          </tr>
        </thead>
        <tbody>
          {chart.points.map((p) => (
            <tr key={p.index}>
              <td>{p.version}</td>
              <td>{`v${p.splitVersion}${p.testDocs !== null ? ` · ${p.testDocs}` : ''}`}</td>
              <td>{fmtScore(p.model)}</td>
              <td>{fmtScore(p.heuristic)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
