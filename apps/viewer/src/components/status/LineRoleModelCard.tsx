import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import {
  isLineRoleModelEnabled,
  probeLineRoleModel,
  type LineRoleModelLoadState,
} from '../../lib/lineRoleModelLoader';
import { fmtScore } from './statusHelpers';
import {
  LINE_ROLE_MODEL_REPO_URL,
  deltaToneClass,
  formatDelta,
  formatHybridSummary,
  formatMacroHeadline,
  releaseUrl,
  shortSha,
  hasHybridMetrics,
  historyChartPath,
  historyChartPoints,
  sortPerClassBySupport,
  type LineRoleModelStatus,
} from './lineRoleModelHelpers';

export function LineRoleModelCard({ model }: { readonly model: LineRoleModelStatus | undefined }) {
  const { t, i18n } = useTranslation();
  const rows = useMemo(
    () =>
      model
        ? sortPerClassBySupport(model.metrics.perClass).filter((r) => r.n > 0)
        : [],
    [model],
  );
  const [live, setLive] = useState<LineRoleModelLoadState | 'checking'>('checking');
  useEffect(() => {
    let cancelled = false;
    const env = (import.meta as { env?: Record<string, string | undefined> }).env;
    if (!isLineRoleModelEnabled(window.location.search, env?.['VITE_LINE_ROLE_MODEL'])) {
      setLive({ state: 'disabled' });
      return;
    }
    void probeLineRoleModel(env?.['BASE_URL'] ?? '/').then((s) => {
      if (!cancelled) setLive(s);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const history = model?.history ?? [];
  const chartPoints = useMemo(() => historyChartPoints(history), [history]);
  if (!model) return null;

  const macro = model.metrics.macroF1;
  const hybrid = hasHybridMetrics(model);
  const chartW = 280;
  const chartH = 72;
  const modelPath = historyChartPath(chartPoints, chartW, chartH, 8);

  const trainedLabel = (() => {
    try {
      return new Date(model.trainedAt).toLocaleDateString(i18n.language, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
      });
    } catch {
      return model.trainedAt.slice(0, 10);
    }
  })();

  // The build-time flag says the viewer is wired to use the model; the live probe says it actually loads right now.
  const active =
    model.flags.runtimeActive && live !== 'checking' ? live.state === 'active' : model.flags.runtimeActive && live === 'checking';
  const usedFor = model.flags.usedFor ?? [];

  return (
    <section
      className={styles.factsCard}
      aria-labelledby="line-role-model-heading"
      data-testid="line-role-model-card"
    >
      <div className={styles.factsCardHeader}>
        <h2 className={styles.factsCardTitle} id="line-role-model-heading">
          {t('status.lineRoleModel.title')}
        </h2>
        <div className={styles.factsHeaderMeta}>
          <span
            className={active ? styles.toneGood : styles.toneWarn}
            data-testid="line-role-model-badge"
          >
            {active
              ? t('status.lineRoleModel.badgeActive', { uses: usedFor.join(', ') })
              : t('status.lineRoleModel.badgeInactive')}
          </span>
        </div>
      </div>

      <p className={styles.lede}>
        {t('status.lineRoleModel.macroSummary', {
          headline: formatMacroHeadline(macro.model, macro.heuristic),
        })}
      </p>
      <p className={styles.lede} style={{ fontSize: '12px' }} role="status" data-testid="line-role-model-live">
        {live === 'checking'
          ? t('status.lineRoleModel.liveChecking')
          : live.state === 'active'
            ? t('status.lineRoleModel.liveActive', {
                tag: live.manifest.releaseTag ?? '—',
                sha: shortSha(live.manifest.sha256),
              })
            : live.state === 'disabled'
              ? t('status.lineRoleModel.liveDisabled')
              : t('status.lineRoleModel.liveUnavailable', { reason: live.reason })}
      </p>
      <p className={styles.lede} style={{ fontSize: '12px' }} data-testid="line-role-model-caveat">
        {t('status.lineRoleModel.headingCaveat')}
      </p>
      {hybrid && (
        <p className={styles.lede} data-testid="line-role-model-hybrid">
          {t('status.lineRoleModel.hybridSummary', formatHybridSummary(model))}
        </p>
      )}

      {chartPoints.length >= 2 && (
        <figure className={styles.distCard} style={{ marginTop: '0.75rem' }}>
          <figcaption className={styles.distHeader}>
            <span className={styles.distTitle}>{t('status.lineRoleModel.historyTitle')}</span>
          </figcaption>
          <svg
            width="100%"
            viewBox={`0 0 ${chartW} ${chartH}`}
            role="img"
            aria-label={t('status.lineRoleModel.historyAria', {
              n: chartPoints.length,
              latest: fmtScore(chartPoints[chartPoints.length - 1]?.model ?? null),
            })}
          >
            {[0.25, 0.5, 0.75].map((tick) => (
              <line
                key={tick}
                x1={0}
                x2={chartW}
                y1={8 + (1 - tick) * (chartH - 16)}
                y2={8 + (1 - tick) * (chartH - 16)}
                stroke="var(--border-subtle)"
                strokeWidth={0.5}
              />
            ))}
            {modelPath && (
              <path d={modelPath} fill="none" stroke="var(--accent)" strokeWidth={2} />
            )}
          </svg>
        </figure>
      )}

      <div className={styles.tableWrap} style={{ marginTop: '0.75rem' }}>
        <table className={styles.table}>
          <caption className="visually-hidden">{t('status.lineRoleModel.tableCaption')}</caption>
          <thead>
            <tr>
              <th scope="col">{t('status.lineRoleModel.colLabel')}</th>
              <th scope="col" className={styles.num}>
                {t('status.lineRoleModel.colN')}
              </th>
              <th scope="col" className={styles.num}>
                {t('status.lineRoleModel.colModelF1')}
              </th>
              <th scope="col" className={styles.num}>
                {t('status.lineRoleModel.colHeuristicF1')}
              </th>
              {hybrid && (
                <th scope="col" className={styles.num}>
                  {t('status.lineRoleModel.colHybridF1')}
                </th>
              )}
              <th scope="col" className={styles.num}>
                {t('status.lineRoleModel.colDelta')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const delta = row.f1Model - row.f1Heuristic;
              return (
                <tr key={row.label}>
                  <td>{row.label}</td>
                  <td className={styles.num}>{row.n.toLocaleString(i18n.language)}</td>
                  <td className={styles.num}>{fmtScore(row.f1Model)}</td>
                  <td className={styles.num}>{fmtScore(row.f1Heuristic)}</td>
                  {hybrid && (
                    <td className={styles.num}>{row.f1Hybrid === undefined ? '—' : fmtScore(row.f1Hybrid)}</td>
                  )}
                  <td className={`${styles.num} ${deltaToneClass(delta)}`}>{formatDelta(delta)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {model.release && (
        <p className={styles.lede} style={{ fontSize: '12px' }} data-testid="line-role-model-release">
          {t('status.lineRoleModel.release', {
            version: model.release.modelVersion,
            tag: model.release.releaseTag,
            sha: shortSha(model.release.sha256),
          })}{' '}
          <a
            className={styles.footerLink}
            href={releaseUrl(model.release)}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('status.lineRoleModel.releaseLink')}
          </a>
        </p>
      )}

      <p className={styles.lede} style={{ marginTop: '0.75rem', fontSize: '12px' }}>
        {t('status.lineRoleModel.footnote', {
          bytes: model.export.bytes.toLocaleString(i18n.language),
          trees: model.export.trees.toLocaleString(i18n.language),
          parity: model.parity.passed
            ? t('status.lineRoleModel.parityPass')
            : t('status.lineRoleModel.parityFail'),
          trained: trainedLabel,
        })}{' '}
        <a
          className={styles.footerLink}
          href={LINE_ROLE_MODEL_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('status.lineRoleModel.trainerLink')}
        </a>
      </p>
    </section>
  );
}