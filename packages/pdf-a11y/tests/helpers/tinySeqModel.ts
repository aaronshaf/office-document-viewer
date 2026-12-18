import { staticLineFeatureNames } from '../../src/index.js';
import { LINE_ROLE_LABELS } from '../../src/model/lineRoleLabels.js';
import { SEQ_MAGIC } from '../../src/model/seqNet.js';

/** Seeded PRNG (mulberry32) so random test models are reproducible. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface TinyOptions {
  readonly d?: number;
  readonly layers?: number;
  readonly useText?: boolean;
  readonly featureNames?: readonly string[];
  readonly missCols?: readonly number[];
  readonly logCols?: readonly number[];
  readonly chars?: readonly number[];
  /** `'body'`: all-zero weights with a large bias for class `body` (every line is body). `number`: random weights with that seed. */
  readonly weights: 'body' | number;
  readonly classes?: readonly string[];
  readonly mean?: readonly number[];
  readonly std?: readonly number[];
}

/** Builds an `odv-seq-v1` container (f32 tensors) around a tiny network. */
export function tinySeqContainer(o: TinyOptions): Uint8Array {
  const d = o.d ?? 4;
  const layers = o.layers ?? 1;
  const useText = o.useText ?? false;
  const names = o.featureNames ?? staticLineFeatureNames().filter((n) => !n.startsWith('outline_')).slice().sort();
  const missCols = o.missCols ?? [];
  const nFeat = names.length + missCols.length + 2;
  const chars = o.chars ?? [97, 98, 99];
  const V = chars.length + 2;
  const charDim = 4;
  const filt = 3;
  const shapes: Record<string, number[]> = {};
  if (useText) {
    shapes['chars.emb.weight'] = [V, charDim];
    shapes['chars.c3.weight'] = [filt, charDim, 3];
    shapes['chars.c3.bias'] = [filt];
    shapes['chars.c5.weight'] = [filt, charDim, 5];
    shapes['chars.c5.bias'] = [filt];
  }
  shapes['inp.0.weight'] = [d, nFeat + (useText ? 2 * filt : 0)];
  shapes['inp.0.bias'] = [d];
  shapes['inp.1.weight'] = [d];
  shapes['inp.1.bias'] = [d];
  for (let l = 0; l < layers; l++) {
    for (const sfx of ['', '_reverse']) {
      shapes[`rnn.weight_ih_l${l}${sfx}`] = [3 * d, l === 0 ? d : 2 * d];
      shapes[`rnn.weight_hh_l${l}${sfx}`] = [3 * d, d];
      shapes[`rnn.bias_ih_l${l}${sfx}`] = [3 * d];
      shapes[`rnn.bias_hh_l${l}${sfx}`] = [3 * d];
    }
  }
  shapes['head.0.weight'] = [2 * d];
  shapes['head.0.bias'] = [2 * d];
  shapes['head.2.weight'] = [LINE_ROLE_LABELS.length, 2 * d];
  shapes['head.2.bias'] = [LINE_ROLE_LABELS.length];
  const rnd = o.weights === 'body' ? null : prng(o.weights);
  const tensors: Record<string, unknown> = {};
  const chunks: Float32Array[] = [];
  let offset = 0;
  for (const [k, shape] of Object.entries(shapes)) {
    const n = shape.reduce((p, q) => p * q, 1);
    const a = new Float32Array(n);
    if (rnd !== null) {
      for (let i = 0; i < n; i++) a[i] = (rnd() - 0.5) * 0.8;
      if (k.endsWith('.1.weight') || k === 'head.0.weight') a.fill(1);
    } else if (k === 'head.2.bias') {
      a[0] = 12;
    }
    tensors[k] = { shape, dtype: 'f32', offset, bytes: n * 4 };
    chunks.push(a);
    offset += n * 4;
  }
  const manifest = {
    format: 'odv-seq-v1',
    cfg: { arch: 'gru', d, layers, use_text: useText },
    nFeat,
    norm: {
      featureNames: names,
      logCols: o.logCols ?? [],
      mean: o.mean ?? names.map(() => 0),
      std: o.std ?? names.map(() => 1),
      missCols,
      chars,
    },
    classes: o.classes ?? [...LINE_ROLE_LABELS],
    tensors,
    meta: { trainedAt: '2026-01-01T00:00:00Z' },
  };
  const m = new TextEncoder().encode(JSON.stringify(manifest));
  const out = new Uint8Array(12 + m.length + offset);
  for (let i = 0; i < SEQ_MAGIC.length; i++) out[i] = SEQ_MAGIC.charCodeAt(i);
  new DataView(out.buffer).setUint32(8, m.length, true);
  out.set(m, 12);
  let p = 12 + m.length;
  for (const c of chunks) {
    out.set(new Uint8Array(c.buffer), p);
    p += c.byteLength;
  }
  return out;
}
