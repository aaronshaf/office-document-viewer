/**
 * Sequence (BiGRU + text) line-role provider: the second role provider next to `hybridLineRoles`. Produces the same
 * `roles[page][line]` shape, so the structure step (`applyLineRolesToStructure`: demote / re-level / guarded promote)
 * is shared. Plain argmax — the GBDT's heuristic-first hybrid thresholds do not apply (see SEQUENCE_MODEL.md).
 *
 * Input contract: `tools/validation/ml/seq/README.md` § Input contract. The 68 numeric columns are the GBDT's
 * `computeLineFeatures` columns (schema v3, `outline_*` excluded) matched BY NAME; the two page-boundary flags are
 * derived here from the page index of each line, so `lineFeatures.ts` and the GBDT model are untouched.
 */
import { applyLineRolesToStructure, trainingView, type ApplyLineRoleModelOptions, type ApplyLineRoleModelResult } from './applyLineRoleModel.js';
import { buildTextKeyPageCounts, computeLineFeatures, LINE_FEATURE_SCHEMA_VERSION, staticLineFeatureNames } from './lineFeatures.js';
import { analyzeDocumentLineRoles } from './lineRoleInference.js';
import { LINE_ROLE_LABELS, type LineRoleLabel } from './lineRoleLabels.js';
import {
  argmaxRoles,
  preprocessLine,
  runSequenceModel,
  SEQ_TEXT_CHARS,
  textToIds,
  type SeqModel,
  type SeqRunOptions,
  type SeqRunStats,
} from './seqNet.js';
import type { PdfA11yDocument, PdfA11yDocumentInput, PdfA11yOptions } from '../types.js';

/** A sequence model the runtime can drive. */
export interface UsableSeqModel {
  readonly kind: 'sequence';
  readonly model: SeqModel;
  /** Time budget per document (ms); exceeding it aborts to the fallback path. */
  readonly budgetMs: number;
}

/** Default per-document budget: 12 s covers ~10,000 lines at stride 64; longer documents degrade, then abort. */
export const SEQ_DEFAULT_BUDGET_MS = 12_000;

/**
 * Checks that the model can be scored by THIS runtime's feature builder (every feature it asks for exists by name,
 * the feature schema is not newer than the runtime's). Throws a descriptive Error otherwise.
 */
export function assertUsableSeqModel(model: SeqModel, budgetMs: number = SEQ_DEFAULT_BUDGET_MS): UsableSeqModel {
  const schema = model.manifest.meta?.['schemaVersion'];
  if (typeof schema === 'number' && schema > LINE_FEATURE_SCHEMA_VERSION) {
    throw new Error(`sequence model schemaVersion ${schema} is newer than runtime ${LINE_FEATURE_SCHEMA_VERSION}`);
  }
  const known = new Set(staticLineFeatureNames());
  const missing = model.featureNames.filter((n) => !known.has(n));
  if (missing.length > 0) throw new Error(`sequence model needs unknown features: ${missing.slice(0, 5).join(', ')}`);
  return { kind: 'sequence', model, budgetMs };
}

/**
 * The two page-boundary inputs of the contract, from the number of lines on each page (page-major order):
 * `newPage[i]` = 1 for the first line of the document or of a page, `nextNewPage[i]` = `newPage[i + 1]` (1 for the last line).
 */
export function pageBoundaryFlags(linesPerPage: readonly number[]): { readonly newPage: Uint8Array; readonly nextNewPage: Uint8Array } {
  let n = 0;
  for (const c of linesPerPage) n += c;
  const newPage = new Uint8Array(n);
  let k = 0;
  for (const c of linesPerPage) {
    if (c > 0) newPage[k] = 1;
    k += c;
  }
  const nextNewPage = new Uint8Array(n);
  for (let i = 0; i < n; i++) nextNewPage[i] = i + 1 >= n ? 1 : (newPage[i + 1] as number);
  return { newPage, nextNewPage };
}

export interface SequenceLineRolesResult {
  readonly analysis: ReturnType<typeof analyzeDocumentLineRoles>;
  readonly roles: readonly (readonly LineRoleLabel[])[];
  /** Blended per-line log-probabilities `[nLines][15]`, page-major line order. */
  readonly logProbs: Float32Array;
  /** Lines whose model role differs from the heuristic role. */
  readonly linesChanged: number;
  readonly stats: SeqRunStats;
}

export function sequenceLineRoles(
  doc: PdfA11yDocumentInput,
  usable: UsableSeqModel,
  options: PdfA11yOptions & Pick<SeqRunOptions, 'now' | 'degrade'> & { readonly budgetMs?: number } = {},
): SequenceLineRolesResult {
  const { model } = usable;
  const analysis = analyzeDocumentLineRoles(trainingView(doc), options);
  const textKeyCounts = buildTextKeyPageCounts(analysis);
  let n = 0;
  for (const lines of analysis.pageLines) n += lines.length;
  const nIn = model.nFeat;
  const xf = new Float32Array(n * nIn);
  const ids = new Int32Array(n * SEQ_TEXT_CHARS);
  const raw = new Float64Array(model.featureNames.length);
  const heur: LineRoleLabel[] = [];
  const flags = pageBoundaryFlags(analysis.pageLines.map((lines) => lines.length));
  let k = 0;
  analysis.pageLines.forEach((lines, p) => {
    lines.forEach((line, i) => {
      const role = analysis.rolesByPage[p]?.[i] ?? { label: 'body' as const, confidence: 0.5 };
      heur.push(role.label);
      const f = computeLineFeatures({ analysis, pageIndex: p, lineIndex: i, role, textKeyCounts });
      for (let c = 0; c < raw.length; c++) {
        const v = Object.hasOwn(f, model.featureNames[c] as string) ? f[model.featureNames[c] as string] : undefined;
        raw[c] = typeof v === 'number' ? v : Number.NaN;
      }
      preprocessLine(model, raw, flags.newPage[k] as number, flags.nextNewPage[k] as number, xf, k * nIn);
      textToIds(model, line.text, ids, k * SEQ_TEXT_CHARS);
      k += 1;
    });
  });
  const run = runSequenceModel(model, xf, ids, n, {
    budgetMs: options.budgetMs ?? usable.budgetMs,
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.degrade !== undefined ? { degrade: options.degrade } : {}),
  });
  const best = argmaxRoles(run.logProbs, n);
  let linesChanged = 0;
  let q = 0;
  const roles = analysis.pageLines.map((lines) =>
    lines.map((): LineRoleLabel => {
      const label = LINE_ROLE_LABELS[best[q] as number] as LineRoleLabel;
      if (label !== heur[q]) linesChanged += 1;
      q += 1;
      return label;
    }),
  );
  return { analysis, roles, logProbs: run.logProbs, linesChanged, stats: run.stats };
}

export interface ApplySequenceLineRoleModelResult extends ApplyLineRoleModelResult {
  readonly seq: SeqRunStats;
}

/** Sequence-model counterpart of `applyLineRoleModel` (same scope: heading demote / re-level, promotion per options). */
export function applySequenceLineRoleModel(
  doc: PdfA11yDocumentInput,
  result: PdfA11yDocument,
  usable: UsableSeqModel,
  options: PdfA11yOptions & ApplyLineRoleModelOptions & Pick<SeqRunOptions, 'now' | 'degrade'> & { readonly budgetMs?: number } = {},
): ApplySequenceLineRoleModelResult {
  const { analysis, roles, linesChanged, stats } = sequenceLineRoles(doc, usable, options);
  return { ...applyLineRolesToStructure(analysis, roles, linesChanged, result, { demote: 'guarded', ...options }), seq: stats };
}
