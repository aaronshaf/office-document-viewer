import type { OfficeDocumentIR } from '@office-document-viewer/core';
import { useTranslation } from 'react-i18next';
import { requestedLineRoleModelMode } from '../../lib/lineRoleModelLoader';

/**
 * NOT shown in the status bar (it was visual noise there). The element stays in the DOM, `hidden`, as the machine-readable
 * record of which structure source built the PDF outline (tests and debugging read its data-* attributes and title); the
 * human-visible version is the Structure view badge and the /status card. Sources:
 *  - 'sequence model' (opt-in, ?lineRoleModel=seq) / 'learned model' (default GBDT) when a model was applied;
 *  - with ?lineRoleModel=seq requested but unusable for this document: 'learned model (sequence model unavailable)'
 *    (the default GBDT ran instead) or 'heuristics only';
 *  - nothing in the default configuration without a model, as before.
 */
export function LineRoleModelIndicator({ doc }: { readonly doc: OfficeDocumentIR }) {
  const { t } = useTranslation();
  if (doc.kind !== 'pdf') return null;
  const model = doc.a11yInference?.lineRoleModel;
  const requested = requestedLineRoleModelMode();
  const meta = model === undefined
    ? undefined
    : { version: model.modelVersion, tag: model.releaseTag ?? '—', sha: (model.sha256 ?? '').slice(0, 12) };
  if (model !== undefined && meta !== undefined) {
    if (model.kind === 'sequence') {
      return (
        <span hidden data-testid="line-role-model-indicator" data-model-kind="sequence" title={t('viewer.status.lineRoleSeqModelTitle', meta)}>
          {t('viewer.status.lineRoleSeqModel')}
        </span>
      );
    }
    if (requested === 'seq') {
      return (
        <span
          hidden
          data-testid="line-role-model-indicator"
          data-model-kind="gbdt"
          data-fallback="sequence"
         
          title={t('viewer.status.lineRoleSeqFallbackGbdtTitle', { ...meta, reason: model.fellBackFromSequence ?? '—' })}
        >
          {t('viewer.status.lineRoleSeqFallbackGbdt')}
        </span>
      );
    }
    return (
      <span hidden data-testid="line-role-model-indicator" data-model-kind="gbdt" title={t('viewer.status.lineRoleModelTitle', meta)}>
        {t('viewer.status.lineRoleModel')}
      </span>
    );
  }
  if (requested === 'seq') {
    return (
      <span hidden data-testid="line-role-model-indicator" data-model-kind="heuristics" title={t('viewer.status.lineRoleSeqFallbackHeuristicsTitle')}>
        {t('viewer.status.lineRoleSeqFallbackHeuristics')}
      </span>
    );
  }
  return null;
}
