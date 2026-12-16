import { useTranslation } from 'react-i18next';
import styles from '../StatusPage.module.css';
import { GlossaryTerm } from '../StatusTooltip';
import { fillClass, fmtKiB, toneClass, type ScoreTone, type WasmIslandRow } from './statusHelpers';

export function WasmIslandsSection({
  islands,
}: {
  readonly islands: readonly WasmIslandRow[] | undefined;
}) {
  const { t } = useTranslation();
  if (!islands || islands.length === 0) {
    return null;
  }
  const brotliTip = t(
    'status.wasm.brotliTip',
    'Brotli-compressed transfer size (quality 11) compared to the CI brotli budget.',
  );
  const rawTip = t(
    'status.wasm.rawTip',
    'Uncompressed WebAssembly binary size compared to the CI raw budget.',
  );

  return (
    <section className={styles.telemetrySection} aria-labelledby="wasm-islands-heading">
      <h2 className={styles.sectionHeading} id="wasm-islands-heading">
        {t('status.wasm.title', 'Zero-Server WASM Island Budgets')}
      </h2>
      <p className={styles.sectionSub}>
        {t(
          'status.wasm.lede',
          'Client-side Rust WASM modules loaded on demand; bars show Brotli size vs CI ceiling.',
        )}
      </p>
      <div className={styles.tableWrap}>
        <table className={styles.table}>
          <caption className="visually-hidden">
            {t('status.wasm.caption', 'WASM island binary sizes versus CI budgets')}
          </caption>
          <thead>
            <tr>
              <th scope="col">{t('status.wasm.colIsland', 'Island')}</th>
              <th scope="col" className={styles.num}>
                <GlossaryTerm label={t('status.wasm.colRaw', 'Raw KiB')} definition={rawTip} />
              </th>
              <th scope="col" className={styles.num}>
                <GlossaryTerm label={t('status.wasm.colBrotli', 'Brotli KiB')} definition={brotliTip} />
              </th>
              <th scope="col">{t('status.wasm.colBudget', 'Brotli budget')}</th>
            </tr>
          </thead>
          <tbody>
            {islands.map((island) => {
              if (island.skipped) {
                return (
                  <tr key={island.id}>
                    <td>
                      <code className={styles.islandId}>{island.id}</code>
                    </td>
                    <td colSpan={3} className={styles.emptyState}>
                      {t('status.wasm.skipped', 'Not built (optional island)')}
                    </td>
                  </tr>
                );
              }
              const brotliPct = Math.min(
                100,
                Math.round((island.brotliBytes / Math.max(1, island.brotliBudgetBytes)) * 100),
              );
              const brotliTone: ScoreTone =
                island.brotliBytes > island.brotliBudgetBytes
                  ? 'bad'
                  : brotliPct >= 85
                    ? 'warn'
                    : 'good';
              const rawTone: ScoreTone =
                island.rawBytes > island.rawBudgetBytes ? 'bad' : island.ok ? 'good' : 'warn';
              return (
                <tr key={island.id}>
                  <td>
                    <code className={styles.islandId}>{island.id}</code>
                  </td>
                  <td className={`${styles.num} ${toneClass(rawTone)}`}>
                    {fmtKiB(island.rawBytes)} / {fmtKiB(island.rawBudgetBytes)}
                  </td>
                  <td className={`${styles.num} ${toneClass(brotliTone)}`}>
                    {fmtKiB(island.brotliBytes)} / {fmtKiB(island.brotliBudgetBytes)}
                  </td>
                  <td>
                    <span className={styles.budgetCell}>
                      <span className={styles.bar} aria-hidden="true">
                        <span
                          className={`${styles.barFill} ${fillClass(brotliTone)}`}
                          style={{ width: `${brotliPct}%` }}
                        />
                      </span>
                      <span className={styles.budgetPct}>{brotliPct}%</span>
                    </span>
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
