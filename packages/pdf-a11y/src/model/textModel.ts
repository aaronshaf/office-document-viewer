/**
 * Scorer for the `odv-textlr-v1` companion model: a hashed char 2-4-gram multinomial logistic regression over the
 * line text whose class probabilities (`txt_p_<class>`) are extra GBDT features (feature schema v5, `ml/textfeat`).
 * Mirrors `tools/validation/ml/text_stack.py` (`normalize`, `_ngram_chunk`, `dequant_proba`); pinned by
 * `tools/validation/ml/fixtures/textlr-fixture.json`.
 */
import { LINE_ROLE_LABELS } from './lineRoleLabels.js';

export interface TextModelJson {
  readonly format: 'odv-textlr-v1';
  readonly classes: readonly string[];
  readonly buckets: number;
  readonly weights: { readonly dtype: 'int8'; readonly shape: readonly [number, number]; readonly scale: readonly number[]; readonly b64: string };
  readonly bias: readonly number[];
}

export interface TextModel {
  readonly classes: readonly string[];
  readonly buckets: number;
  readonly weights: Int8Array;
  readonly scale: Float64Array;
  readonly bias: Float64Array;
}

const HEAD = 64; // first 64 code points only (the training dumps keep just the first 80 chars of each line)
const START = 2;
const END = 3;
const FNV_OFFSET = 2166136261;
const FNV_PRIME = 16777619;
const NGRAMS = [2, 3, 4] as const;

export function parseTextModel(json: TextModelJson): TextModel {
  if (json.format !== 'odv-textlr-v1') throw new Error(`unsupported text model format ${String(json.format)}`);
  const [k, nb] = json.weights.shape;
  if (nb !== json.buckets || (nb & (nb - 1)) !== 0 || k !== json.classes.length || json.bias.length !== k) {
    throw new Error('text model shape mismatch');
  }
  const bin = atob(json.weights.b64);
  if (bin.length !== k * nb) throw new Error('text model weight size mismatch');
  const weights = new Int8Array(k * nb);
  for (let i = 0; i < bin.length; i++) weights[i] = (bin.charCodeAt(i) << 24) >> 24;
  return { classes: json.classes, buckets: nb, weights, scale: Float64Array.from(json.weights.scale), bias: Float64Array.from(json.bias) };
}

/** Code points of the normalised text (trim, whitespace -> ' ', decimal digits -> '0', first 64 code points, markers). */
export function normalizeForTextModel(text: string): number[] {
  const out: number[] = [];
  for (const c of text.trim()) {
    if (/\s/u.test(c)) out.push(32);
    else if (/\p{Nd}/u.test(c)) out.push(48);
    else out.push(c.codePointAt(0)!);
  }
  return [START, ...out.slice(0, HEAD), END];
}

/** Distinct hashed n-gram buckets of the text. */
export function textModelBuckets(text: string, buckets: number): number[] {
  const seq = normalizeForTextModel(text);
  const seen = new Set<number>();
  for (const k of NGRAMS) {
    for (let i = 0; i + k <= seq.length; i++) {
      let h = FNV_OFFSET;
      for (let j = 0; j < k; j++) h = Math.imul((h ^ seq[i + j]!) | 0, FNV_PRIME) >>> 0;
      seen.add((h & (buckets - 1)) >>> 0);
    }
  }
  return [...seen];
}

/** Class probabilities (same order as `model.classes`). */
export function scoreTextModel(model: TextModel, text: string): number[] {
  const idx = textModelBuckets(text, model.buckets);
  const k = model.classes.length;
  const scale = 1 / Math.sqrt(Math.max(idx.length, 1));
  const z = new Array<number>(k);
  let max = -Infinity;
  for (let c = 0; c < k; c++) {
    let s = 0;
    const base = c * model.buckets;
    for (const b of idx) s += model.weights[base + b]!;
    z[c] = s * model.scale[c]! * scale + model.bias[c]!;
    if (z[c]! > max) max = z[c]!;
  }
  let sum = 0;
  for (let c = 0; c < k; c++) {
    z[c] = Math.exp(z[c]! - max);
    sum += z[c]!;
  }
  return z.map((v) => v / sum);
}

/** `txt_p_<label>` feature columns for one line, keyed like the training dump. */
export function textModelFeatures(model: TextModel, text: string): Record<string, number> {
  const p = scoreTextModel(model, text);
  const out: Record<string, number> = {};
  model.classes.forEach((c, i) => {
    if ((LINE_ROLE_LABELS as readonly string[]).includes(c)) out[`txt_p_${c}`] = p[i]!;
  });
  return out;
}
