/**
 * Hybrid line-role policy: the heuristic role is the default; the GBDT's argmax overrides it only when
 * its probability clears a per-class threshold. Thresholds are tuned on the validation split by the Python
 * trainer (`tools/validation/ml/hybrid.py`, which mirrors this function exactly) and shipped in the model's
 * `meta.hybrid`.
 *
 * Rules (m = model argmax, p = its probability):
 *  - m equals the heuristic role -> that role.
 *  - m is a heading (h1..h6) and the heuristic is ALSO a heading (only the level disagrees):
 *    the model wins iff p >= minProb[m].
 *  - m is a heading but the heuristic is not: the model must be highly confident (p >= headingOverride);
 *    a heading the heuristic did not see needs more than agreement-free evidence.
 *  - m is not a heading but the heuristic is (a demotion): the model wins iff p >= headingDemote.
 *  - m is any other class: the model wins iff p >= minProb[m].
 *  - otherwise the heuristic role stands.
 * A threshold above 1 disables overriding to that class.
 */
import { LINE_ROLE_LABELS, type LineRoleLabel } from './lineRoleLabels.js';

export interface HybridThresholds {
  readonly minProb: Readonly<Partial<Record<LineRoleLabel, number>>>;
  /** Probability needed to introduce a heading where the heuristic found none. */
  readonly headingOverride: number;
  /** Probability needed to turn a heuristic heading into a non-heading. Defaults to disabled when absent. */
  readonly headingDemote?: number;
}

const HEADING_RE = /^h[1-6]$/;

export function isHeadingRole(label: LineRoleLabel): boolean {
  return HEADING_RE.test(label);
}

/** Reads `meta.hybrid` from an exported model; returns undefined when absent or malformed. */
export function hybridThresholdsFromMeta(meta: { readonly hybrid?: unknown } | undefined): HybridThresholds | undefined {
  const h = meta?.hybrid;
  if (typeof h !== 'object' || h === null) return undefined;
  const rec = h as Record<string, unknown>;
  const mp = rec['minProb'];
  const ho = rec['headingOverride'];
  if (typeof mp !== 'object' || mp === null || typeof ho !== 'number' || !Number.isFinite(ho)) return undefined;
  const minProb: Partial<Record<LineRoleLabel, number>> = {};
  for (const label of LINE_ROLE_LABELS) {
    const v = (mp as Record<string, unknown>)[label];
    if (typeof v === 'number' && Number.isFinite(v)) minProb[label] = v;
  }
  const hd = rec['headingDemote'];
  return { minProb, headingOverride: ho, ...(typeof hd === 'number' && Number.isFinite(hd) ? { headingDemote: hd } : {}) };
}

/**
 * @param heuristicRole role from the rule-based pipeline
 * @param modelProbs class probabilities in {@link LINE_ROLE_LABELS} order (length may exceed the label list; extras are ignored)
 */
export function combineRoles(
  heuristicRole: LineRoleLabel,
  modelProbs: ArrayLike<number>,
  thresholds: HybridThresholds,
): LineRoleLabel {
  let best = -1;
  let p = -Infinity;
  const n = Math.min(modelProbs.length, LINE_ROLE_LABELS.length);
  for (let i = 0; i < n; i++) {
    const v = modelProbs[i] as number;
    if (v > p) {
      p = v;
      best = i;
    }
  }
  if (best < 0) return heuristicRole;
  const modelRole = LINE_ROLE_LABELS[best] as LineRoleLabel;
  if (modelRole === heuristicRole) return heuristicRole;
  const modelHeading = isHeadingRole(modelRole);
  const heuristicHeading = isHeadingRole(heuristicRole);
  const need =
    modelHeading && !heuristicHeading
      ? thresholds.headingOverride
      : !modelHeading && heuristicHeading
        ? (thresholds.headingDemote ?? Number.POSITIVE_INFINITY)
        : (thresholds.minProb[modelRole] ?? Number.POSITIVE_INFINITY);
  return p >= need ? modelRole : heuristicRole;
}
