import styles from '../StatusPage.module.css';
import { fmtScore, scoreTone, toneClass } from './statusHelpers';

export interface LineRoleModelPerClass {
  readonly label: string;
  readonly n: number;
  readonly f1Model: number;
  readonly f1Heuristic: number;
  readonly precision: number;
  readonly recall: number;
  /** Hybrid policy (heuristic unless the model is confident); absent for runs before the hybrid existed. */
  readonly f1Hybrid?: number;
}

export interface LineRoleModelHistoryEntry {
  readonly modelVersion: string;
  readonly trainedAt: string;
  /** Scores are only comparable within one splitVersion; absent = 1. */
  readonly splitVersion?: number;
  /** Number of TEST documents the scores were measured on (splitVersion 3 grew TEST from 91 to 169 docs). */
  readonly testDocs?: number;
  readonly macroF1Model: number | null;
  readonly macroF1Heuristic: number | null;
  readonly headingF1Model: number | null;
  readonly headingF1Heuristic: number | null;
  readonly macroF1Hybrid?: number | null;
  readonly headingF1Hybrid?: number | null;
}

/** Mirror of `tools/validation/ml/model-release.json` (the GitHub Release pointer), when a model has been published. */
export interface LineRoleModelRelease {
  readonly repository: string;
  readonly modelVersion: string;
  readonly releaseTag: string;
  readonly assetName: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export function releaseUrl(release: LineRoleModelRelease): string {
  return `https://github.com/${release.repository}/releases/tag/${release.releaseTag}`;
}

export function shortSha(sha256: string): string {
  return sha256.slice(0, 12);
}

export interface LineRoleModelStatus {
  /** Present when a model has been published to a GitHub Release (pointer file exists). */
  readonly release?: LineRoleModelRelease;
  readonly modelVersion: string;
  readonly trainedAt: string;
  readonly sourceCommit?: string | null;
  readonly splitVersion?: number;
  readonly training?: { readonly sources: string; readonly realWeight: number };
  readonly metrics: {
    readonly macroF1: { readonly model: number; readonly heuristic: number; readonly hybrid?: number };
    readonly perClass: readonly LineRoleModelPerClass[];
  };
  readonly levelAgnosticHeadingF1?: {
    readonly model: number | null;
    readonly heuristic: number | null;
    readonly hybrid?: number | null;
  };
  readonly export: { readonly bytes: number; readonly trees: number; readonly iterations: number };
  readonly parity: { readonly passed: boolean; readonly maxAbsDiff: number; readonly rows: number };
  readonly flags: { readonly runtimeActive: boolean; readonly usedFor: readonly string[] };
  readonly history?: readonly LineRoleModelHistoryEntry[];
}

/** Mirror of `tools/validation/ml/model-release-seq.json` (opt-in sequence model release + honest metrics). */
export interface LineRoleSeqModelStatus {
  readonly repository: string;
  readonly modelVersion: string;
  readonly releaseTag: string;
  readonly assetName: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly splitVersion: number;
  readonly trainedAt: string;
  readonly d: number;
  readonly layers: number;
  readonly parity: { readonly maxAbsDiff: number; readonly rows: number };
  readonly metrics: {
    readonly testDocs: number;
    readonly macroF1: number;
    readonly headingF1: number;
    readonly h1: number;
    readonly h2: number;
    readonly h3: number;
    readonly baseline: { readonly macroF1: number; readonly headingF1: number };
    readonly caveats: readonly string[];
  };
}

export const LINE_ROLE_MODEL_REPO_URL =
  'https://github.com/aaronshaf/office-document-viewer/tree/master/tools/validation/ml';

export function sortPerClassBySupport(
  rows: readonly LineRoleModelPerClass[],
): readonly LineRoleModelPerClass[] {
  return [...rows].sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
}

export function f1Delta(model: number, heuristic: number): number {
  if (!Number.isFinite(model) || !Number.isFinite(heuristic)) return 0;
  return model - heuristic;
}

export function deltaToneClass(delta: number): string {
  if (Math.abs(delta) < 0.005) return styles.toneMuted ?? '';
  return toneClass(scoreTone(delta > 0 ? 0.9 : 0.5));
}

export function formatDelta(delta: number): string {
  if (!Number.isFinite(delta)) return '—';
  const sign = delta > 0 ? '+' : '';
  return `${sign}${delta.toFixed(3)}`;
}

/** True when the status JSON carries hybrid-policy metrics (older runs do not). */
export function hasHybridMetrics(model: LineRoleModelStatus): boolean {
  return typeof model.metrics.macroF1.hybrid === 'number';
}

export function formatHybridSummary(model: LineRoleModelStatus): {
  readonly macro: string;
  readonly heading: string;
  readonly headingHeuristic: string;
} {
  const h = model.levelAgnosticHeadingF1;
  return {
    macro: fmtScore(model.metrics.macroF1.hybrid ?? null),
    heading: fmtScore(h?.hybrid ?? null),
    headingHeuristic: fmtScore(h?.heuristic ?? null),
  };
}

export function formatMacroHeadline(model: number, heuristic: number): string {
  return `${fmtScore(model)} vs ${fmtScore(heuristic)} heuristic`;
}

export function historyChartPoints(
  history: readonly LineRoleModelHistoryEntry[],
): readonly { readonly x: number; readonly model: number; readonly heuristic: number; readonly label: string }[] {
  const ordered = [...history].reverse();
  const n = ordered.length;
  if (n < 2) return [];
  return ordered.map((h, i) => ({
    x: n === 1 ? 0.5 : i / (n - 1),
    model: h.macroF1Model ?? 0,
    heuristic: h.macroF1Heuristic ?? 0,
    label: h.modelVersion,
  }));
}

export function historyChartPath(
  points: readonly { readonly x: number; readonly model: number }[],
  width: number,
  height: number,
  padY: number,
): string {
  if (points.length < 2) return '';
  const innerH = height - padY * 2;
  return points
    .map((p, i) => {
      const x = p.x * width;
      const y = padY + (1 - Math.max(0, Math.min(1, p.model))) * innerH;
      return `${i === 0 ? 'M' : 'L'}${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(' ');
}