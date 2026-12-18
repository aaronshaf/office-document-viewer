/**
 * Dependency-free runtime for the document-as-sequence line-role network (BiGRU + char-CNN over line text).
 * TypeScript port of `tools/validation/ml/seq/gru_infer.mjs` plus the input contract of
 * `tools/validation/ml/seq/README.md` (§ Input contract): standardisation, missing flags, page flags, char ids, windows
 * of 128 lines / stride 64 with the triangular log-prob blend (exactly `seqlib.predict_logits`).
 *
 * Asset (`odv-seq-v1`, one file, < 1 MB): `ODVSEQ1\0` | u32le manifestLength | manifest JSON (utf-8) | weight bytes.
 * Tensor offsets in the manifest are relative to the start of the weight bytes. Weights are int8 rows with a per-row
 * fp16 scale (or fp16/fp32) and are decoded to `Float32Array` once at load.
 *
 * Everything here is synchronous and pure (no DOM, no network). Callers run it in a Worker and treat any thrown
 * error (including {@link SeqBudgetError}) as "use the fallback path".
 */
import { LINE_ROLE_LABELS } from './lineRoleLabels.js';

export const SEQ_MODEL_FORMAT = 'odv-seq-v1';
export const SEQ_MAGIC = 'ODVSEQ1\0';
/** Characters of line text fed to the char-CNN (code points). */
export const SEQ_TEXT_CHARS = 48;
export const SEQ_WINDOW = 128;
export const SEQ_STRIDE = 64;
const NUM_CLASS = LINE_ROLE_LABELS.length;

export interface SeqNorm {
  readonly featureNames: readonly string[];
  readonly logCols: readonly number[];
  readonly mean: readonly number[];
  readonly std: readonly number[];
  readonly missCols: readonly number[];
  /** Code points of the character vocabulary; id = index + 2 (0 = pad, 1 = unknown). */
  readonly chars: readonly number[];
}

export interface SeqManifest {
  readonly format: typeof SEQ_MODEL_FORMAT;
  readonly cfg: { readonly arch: string; readonly d: number; readonly layers: number; readonly use_text: boolean; readonly char_dim?: number; readonly char_filt?: number; readonly window?: number };
  readonly nFeat: number;
  readonly norm: SeqNorm;
  readonly classes: readonly string[];
  readonly tensors: Readonly<Record<string, SeqTensorSpec>>;
  /** Free-form provenance (trainedAt, metrics, ...). */
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface SeqTensorSpec {
  readonly shape: readonly number[];
  readonly dtype?: 'f16' | 'f32' | 'i8';
  readonly offset: number;
  readonly bytes: number;
  readonly scaleOffset?: number;
  readonly scaleBytes?: number;
}

interface Tensor {
  readonly a: Float32Array;
  readonly shape: readonly number[];
}

export interface SeqModel {
  readonly manifest: SeqManifest;
  readonly d: number;
  readonly layers: number;
  readonly useText: boolean;
  readonly nFeat: number;
  readonly featureNames: readonly string[];
  readonly norm: SeqNorm;
  readonly logColMask: Uint8Array;
  readonly mean: Float64Array;
  readonly std: Float64Array;
  readonly charLut: Int32Array;
  readonly w: Readonly<Record<string, Tensor>>;
  readonly charTables: CharTables | null;
}

interface CharBranch {
  readonly k: number;
  readonly F: number;
  readonly bias: Float32Array;
  readonly taps: readonly Float32Array[];
}
interface CharTables {
  readonly c3: CharBranch;
  readonly c5: CharBranch;
}

export class SeqBudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SeqBudgetError';
  }
}

const f16 = (h: number): number => {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >> 10) & 0x1f;
  const m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? Number.NaN : s * Number.POSITIVE_INFINITY;
  return s * (1 + m / 1024) * 2 ** (e - 15);
};

/** Splits an `odv-seq-v1` container into its manifest and weight bytes. Throws on a malformed container. */
export function parseSeqContainer(bytes: Uint8Array): { readonly manifest: unknown; readonly weights: Uint8Array } {
  if (bytes.length < 12) throw new Error('sequence model container too short');
  for (let i = 0; i < SEQ_MAGIC.length; i++) {
    if (bytes[i] !== SEQ_MAGIC.charCodeAt(i)) throw new Error('not an odv-seq-v1 container (bad magic)');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mlen = dv.getUint32(8, true);
  if (mlen === 0 || 12 + mlen > bytes.length) throw new Error('sequence model manifest length out of range');
  const manifest: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + mlen)));
  return { manifest, weights: bytes.subarray(12 + mlen) };
}

function isNumArray(v: unknown, n?: number): v is number[] {
  return Array.isArray(v) && (n === undefined || v.length === n) && v.every((x) => typeof x === 'number' && Number.isFinite(x));
}

/** Validates the manifest shape; throws a descriptive Error (the caller falls back to the heuristics). */
export function validateSeqManifest(raw: unknown): SeqManifest {
  const m = raw as Partial<SeqManifest> | null;
  const bad = (why: string): never => {
    throw new Error(`sequence model manifest: ${why}`);
  };
  if (m === null || typeof m !== 'object') return bad('not an object');
  if (m.format !== SEQ_MODEL_FORMAT) return bad(`format must be ${SEQ_MODEL_FORMAT}`);
  const cfg = m.cfg;
  if (cfg === undefined || cfg.arch !== 'gru' || !Number.isInteger(cfg.d) || !Number.isInteger(cfg.layers)) {
    return bad('unsupported cfg (only the gru architecture is supported)');
  }
  if (cfg.d < 1 || cfg.d > 512 || cfg.layers < 1 || cfg.layers > 4) return bad('cfg dimensions out of range');
  const norm = m.norm;
  if (norm === undefined) return bad('norm missing');
  const names = norm.featureNames;
  if (!Array.isArray(names) || names.length === 0 || names.some((n) => typeof n !== 'string')) return bad('norm.featureNames missing');
  if (!isNumArray(norm.mean, names.length) || !isNumArray(norm.std, names.length)) return bad('norm.mean/std length != featureNames');
  if (!isNumArray(norm.logCols) || !isNumArray(norm.missCols) || !isNumArray(norm.chars)) return bad('norm.logCols/missCols/chars malformed');
  if (norm.logCols.some((c) => c < 0 || c >= names.length) || norm.missCols.some((c) => c < 0 || c >= names.length)) {
    return bad('norm column index out of range');
  }
  if (norm.std.some((s) => !(s > 0))) return bad('norm.std must be positive');
  if (m.nFeat !== names.length + norm.missCols.length + 2) return bad('nFeat != features + miss flags + 2 page flags');
  if (!Array.isArray(m.classes) || m.classes.length !== NUM_CLASS || m.classes.some((c, i) => c !== LINE_ROLE_LABELS[i])) {
    return bad('class order differs from the runtime label order');
  }
  if (m.tensors === undefined || typeof m.tensors !== 'object') return bad('tensors missing');
  return m as SeqManifest;
}

/** Decodes the weights of a validated manifest into an executable model. Throws on any inconsistency. */
export function loadSeqModel(manifestRaw: unknown, weights: Uint8Array): SeqModel {
  const manifest = validateSeqManifest(manifestRaw);
  const dv = new DataView(weights.buffer, weights.byteOffset, weights.byteLength);
  const w: Record<string, Tensor> = {};
  for (const [k, v] of Object.entries(manifest.tensors)) {
    const dt = v.dtype ?? 'f16';
    const numel = v.shape.reduce((p, q) => p * q, 1);
    let a: Float32Array;
    if (dt === 'f32') {
      if (v.bytes !== numel * 4 || v.offset + v.bytes > weights.length) throw new Error(`tensor ${k}: size mismatch`);
      a = new Float32Array(numel);
      for (let i = 0; i < numel; i++) a[i] = dv.getFloat32(v.offset + 4 * i, true);
    } else if (dt === 'i8') {
      const rows = v.shape[0] ?? 0;
      if (v.bytes !== numel || rows <= 0 || v.offset + v.bytes > weights.length || v.scaleOffset === undefined || v.scaleOffset + 2 * rows > weights.length) {
        throw new Error(`tensor ${k}: size mismatch`);
      }
      a = new Float32Array(numel);
      const per = numel / rows;
      for (let r = 0; r < rows; r++) {
        const sc = f16(dv.getUint16(v.scaleOffset + 2 * r, true)) || 1;
        for (let i = 0; i < per; i++) a[r * per + i] = dv.getInt8(v.offset + r * per + i) * sc;
      }
    } else if (dt === 'f16') {
      if (v.bytes !== numel * 2 || v.offset + v.bytes > weights.length) throw new Error(`tensor ${k}: size mismatch`);
      a = new Float32Array(numel);
      for (let i = 0; i < numel; i++) a[i] = f16(dv.getUint16(v.offset + 2 * i, true));
    } else {
      throw new Error(`tensor ${k}: unsupported dtype`);
    }
    w[k] = { a, shape: v.shape };
  }
  const d = manifest.cfg.d;
  const useText = manifest.cfg.use_text;
  const need = (name: string, ...shape: number[]): Tensor => {
    const t = w[name];
    if (t === undefined || t.shape.length !== shape.length || t.shape.some((s, i) => s !== shape[i])) {
      throw new Error(`tensor ${name}: missing or wrong shape (expected [${shape.join(',')}])`);
    }
    return t;
  };
  let textDim = 0;
  let charTables: CharTables | null = null;
  if (useText) {
    const emb = w['chars.emb.weight'];
    if (emb === undefined || emb.shape.length !== 2) throw new Error('tensor chars.emb.weight: missing');
    const [V, D] = emb.shape as [number, number];
    if (V < manifest.norm.chars.length + 2) throw new Error('char embedding smaller than the vocabulary');
    const branch = (nm: 'c3' | 'c5', k: number): CharBranch => {
      const cw = w[`chars.${nm}.weight`];
      const cb = w[`chars.${nm}.bias`];
      if (cw === undefined || cb === undefined || cw.shape.length !== 3 || cw.shape[1] !== D || cw.shape[2] !== k) {
        throw new Error(`tensor chars.${nm}: missing or wrong shape`);
      }
      const F = cw.shape[0] as number;
      if (cb.a.length !== F) throw new Error(`tensor chars.${nm}.bias: wrong length`);
      // Embedding followed by a conv only sees discrete ids: tab[tap][id*F + f] = sum_d E[id,d] * W[f,d,tap].
      const taps = Array.from({ length: k }, (_, i) => {
        const tab = new Float32Array(V * F);
        for (let id = 0; id < V; id++) {
          for (let f = 0; f < F; f++) {
            let s = 0;
            for (let dd = 0; dd < D; dd++) s += (cw.a[(f * D + dd) * k + i] as number) * (emb.a[id * D + dd] as number);
            tab[id * F + f] = s;
          }
        }
        return tab;
      });
      return { k, F, bias: cb.a, taps };
    };
    charTables = { c3: branch('c3', 3), c5: branch('c5', 5) };
    textDim = charTables.c3.F + charTables.c5.F;
  }
  need('inp.0.weight', d, manifest.nFeat + textDim);
  need('inp.0.bias', d);
  need('inp.1.weight', d);
  need('inp.1.bias', d);
  for (let l = 0; l < manifest.cfg.layers; l++) {
    const din = l === 0 ? d : 2 * d;
    for (const sfx of ['', '_reverse']) {
      need(`rnn.weight_ih_l${l}${sfx}`, 3 * d, din);
      need(`rnn.weight_hh_l${l}${sfx}`, 3 * d, d);
      need(`rnn.bias_ih_l${l}${sfx}`, 3 * d);
      need(`rnn.bias_hh_l${l}${sfx}`, 3 * d);
    }
  }
  need('head.0.weight', 2 * d);
  need('head.0.bias', 2 * d);
  need('head.2.weight', NUM_CLASS, 2 * d);
  need('head.2.bias', NUM_CLASS);

  const norm = manifest.norm;
  const logColMask = new Uint8Array(norm.featureNames.length);
  for (const c of norm.logCols) logColMask[c] = 1;
  const charLut = new Int32Array(65536).fill(1);
  charLut[0] = 0;
  norm.chars.forEach((cp, i) => {
    if (cp > 0 && cp < 65536) charLut[cp] = i + 2;
  });
  return {
    manifest,
    d,
    layers: manifest.cfg.layers,
    useText,
    nFeat: manifest.nFeat,
    featureNames: norm.featureNames,
    norm,
    logColMask,
    mean: Float64Array.from(norm.mean),
    std: Float64Array.from(norm.std),
    charLut,
    w,
    charTables,
  };
}

// ---------------------------------------------------------------------------------------------- input contract

/**
 * One line's network input vector `[z (nNames), miss (nMiss), newPage, nextNewPage]` written to `out[offset ...]`.
 * `raw[i]` is the raw feature value for `featureNames[i]` (NaN = missing). float64 arithmetic like the Python side.
 */
export function preprocessLine(model: SeqModel, raw: ArrayLike<number>, newPage: number, nextNewPage: number, out: Float32Array, offset: number): void {
  const n = model.featureNames.length;
  for (let i = 0; i < n; i++) {
    let v = raw[i] as number;
    if (Number.isNaN(v)) {
      out[offset + i] = 0;
      continue;
    }
    if (model.logColMask[i] === 1) v = Math.log1p(v);
    let z = (v - (model.mean[i] as number)) / (model.std[i] as number);
    if (Number.isNaN(z)) z = 0;
    else if (z > 6) z = 6;
    else if (z < -6) z = -6;
    out[offset + i] = z;
  }
  const miss = model.norm.missCols;
  for (let j = 0; j < miss.length; j++) out[offset + n + j] = Number.isNaN(raw[miss[j] as number] as number) ? 1 : 0;
  out[offset + n + miss.length] = newPage;
  out[offset + n + miss.length + 1] = nextNewPage;
}

/** Char ids of the first {@link SEQ_TEXT_CHARS} Unicode code points (>= 65536 -> unknown). */
export function textToIds(model: SeqModel, text: string, out: Int32Array, offset: number): void {
  let j = 0;
  for (let i = 0; i < text.length && j < SEQ_TEXT_CHARS; ) {
    const cp = text.codePointAt(i) as number;
    i += cp > 0xffff ? 2 : 1;
    out[offset + j++] = cp > 0xffff ? 1 : (model.charLut[cp] as number);
  }
  // remaining entries stay 0 (padding): callers pass a zero-initialised array
}

// ---------------------------------------------------------------------------------------------------- network

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

const erf = (x0: number): number => {
  // Abramowitz-Stegun 7.1.26, |err| < 1.5e-7 (same as the reference port)
  const s = x0 < 0 ? -1 : 1;
  const x = Math.abs(x0);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
};

/** o[j] = b[j] + W[j,:] . x   (W is [dout, din], row-major). */
function linear(x: Float32Array, xo: number, W: Float32Array, b: Float32Array, din: number, dout: number, o: Float32Array, oo: number): void {
  for (let j = 0; j < dout; j++) {
    let s = b[j] as number;
    const r = j * din;
    for (let i = 0; i < din; i++) s += (W[r + i] as number) * (x[xo + i] as number);
    o[oo + j] = s;
  }
}

function layerNorm(x: Float32Array, xo: number, n: number, w: Float32Array, b: Float32Array, o: Float32Array, oo: number): void {
  let m = 0;
  for (let i = 0; i < n; i++) m += x[xo + i] as number;
  m /= n;
  let q = 0;
  for (let i = 0; i < n; i++) q += ((x[xo + i] as number) - m) ** 2;
  q /= n;
  const d = Math.sqrt(q + 1e-5);
  for (let i = 0; i < n; i++) o[oo + i] = (((x[xo + i] as number) - m) / d) * (w[i] as number) + (b[i] as number);
}

function charCnn(model: SeqModel, ids: Int32Array, io: number, out: Float32Array, oo: number): void {
  const tabs = model.charTables as CharTables;
  const C = SEQ_TEXT_CHARS;
  let any = false;
  for (let p = 0; p < C; p++) if (ids[io + p] !== 0) any = true;
  let off = oo;
  for (const br of [tabs.c3, tabs.c5]) {
    const { k, F, bias, taps } = br;
    const pad = k >> 1;
    const best = new Float32Array(F).fill(-1e4);
    const acc = new Float32Array(F);
    for (let p = 0; p < C; p++) {
      if (ids[io + p] === 0) continue;
      acc.set(bias);
      for (let i = 0; i < k; i++) {
        const q = p + i - pad;
        if (q < 0 || q >= C) continue;
        const tab = taps[i] as Float32Array;
        const o = (ids[io + q] as number) * F;
        for (let f = 0; f < F; f++) acc[f] = (acc[f] as number) + (tab[o + f] as number);
      }
      for (let f = 0; f < F; f++) {
        const v = (acc[f] as number) < 0 ? 0 : (acc[f] as number);
        if (v > (best[f] as number)) best[f] = v;
      }
    }
    for (let f = 0; f < F; f++) out[off + f] = any ? (best[f] as number) : 0;
    off += F;
  }
}

/** inp(x ++ charCnn(t)) -> layer norm -> GELU for one real line. Writes `d` values to `out[oo...]`. */
function embedLine(model: SeqModel, xf: Float32Array, xo: number, ids: Int32Array, io: number, out: Float32Array, oo: number, scratch: Float32Array): void {
  const { d, nFeat, w } = model;
  const textDim = model.useText ? (model.charTables as CharTables).c3.F + (model.charTables as CharTables).c5.F : 0;
  const din = nFeat + textDim;
  const v = scratch.subarray(0, din);
  for (let i = 0; i < nFeat; i++) v[i] = xf[xo + i] as number;
  if (model.useText) charCnn(model, ids, io, v, nFeat);
  const p = new Float32Array(d);
  linear(v, 0, (w['inp.0.weight'] as Tensor).a, (w['inp.0.bias'] as Tensor).a, din, d, p, 0);
  layerNorm(p, 0, d, (w['inp.1.weight'] as Tensor).a, (w['inp.1.bias'] as Tensor).a, p, 0);
  for (let i = 0; i < d; i++) {
    const u = p[i] as number;
    out[oo + i] = 0.5 * u * (1 + erf(u / Math.SQRT2));
  }
}

/** One bidirectional GRU layer over T positions. `zeroRows[t] = 1` marks an all-zero input row (gi = input bias). */
function gruLayer(model: SeqModel, l: number, din: number, T: number, input: Float32Array, zeroRows: Uint8Array | null, out: Float32Array): void {
  const d = model.d;
  const d3 = 3 * d;
  const gi = new Float32Array(T * d3);
  const gh = new Float32Array(d3);
  let h = new Float32Array(d);
  let hn = new Float32Array(d);
  for (let dir = 0; dir < 2; dir++) {
    const sfx = dir === 0 ? '' : '_reverse';
    const Wih = (model.w[`rnn.weight_ih_l${l}${sfx}`] as Tensor).a;
    const Whh = (model.w[`rnn.weight_hh_l${l}${sfx}`] as Tensor).a;
    const Bih = (model.w[`rnn.bias_ih_l${l}${sfx}`] as Tensor).a;
    const Bhh = (model.w[`rnn.bias_hh_l${l}${sfx}`] as Tensor).a;
    for (let t = 0; t < T; t++) {
      if (zeroRows !== null && zeroRows[t] === 1) gi.set(Bih, t * d3);
      else linear(input, t * din, Wih, Bih, din, d3, gi, t * d3);
    }
    h.fill(0);
    for (let s = 0; s < T; s++) {
      const t = dir === 0 ? s : T - 1 - s;
      linear(h, 0, Whh, Bhh, d, d3, gh, 0);
      const g = t * d3;
      for (let j = 0; j < d; j++) {
        const r = sigmoid((gi[g + j] as number) + (gh[j] as number));
        const z = sigmoid((gi[g + d + j] as number) + (gh[d + j] as number));
        const n = Math.tanh((gi[g + 2 * d + j] as number) + r * (gh[2 * d + j] as number));
        const v = (1 - z) * n + z * (h[j] as number);
        hn[j] = v;
        out[t * 2 * d + dir * d + j] = v;
      }
      const sw = h;
      h = hn;
      hn = sw;
    }
  }
}

/**
 * Network forward over one window of `T` positions (`T` = {@link SEQ_WINDOW}). `H0[t*d...]` = embedded input of the
 * real positions (masked positions are zero rows, as in training). Writes log-probabilities `[T][15]` for every
 * position (callers use only the real ones).
 */
export function forwardWindow(model: SeqModel, T: number, H0: Float32Array, masked: Uint8Array, out: Float32Array): void {
  const { d, w } = model;
  let H: Float32Array = H0;
  let din = d;
  for (let l = 0; l < model.layers; l++) {
    const next = new Float32Array(T * 2 * d);
    gruLayer(model, l, din, T, H, l === 0 ? masked : null, next);
    H = next;
    din = 2 * d;
  }
  const n = new Float32Array(2 * d);
  const hw = (w['head.0.weight'] as Tensor).a;
  const hb = (w['head.0.bias'] as Tensor).a;
  const ow = (w['head.2.weight'] as Tensor).a;
  const ob = (w['head.2.bias'] as Tensor).a;
  const lg = new Float32Array(NUM_CLASS);
  for (let t = 0; t < T; t++) {
    if (masked[t] === 1) continue;
    layerNorm(H, t * 2 * d, 2 * d, hw, hb, n, 0);
    linear(n, 0, ow, ob, 2 * d, NUM_CLASS, lg, 0);
    let mx = -Infinity;
    for (let c = 0; c < NUM_CLASS; c++) if ((lg[c] as number) > mx) mx = lg[c] as number;
    let s = 0;
    for (let c = 0; c < NUM_CLASS; c++) s += Math.exp((lg[c] as number) - mx);
    const ls = Math.log(s);
    for (let c = 0; c < NUM_CLASS; c++) out[t * NUM_CLASS + c] = (lg[c] as number) - mx - ls;
  }
}

export interface SeqRunOptions {
  /** Wall-clock budget in ms for the whole document; exceeding it throws {@link SeqBudgetError}. Default: unlimited. */
  readonly budgetMs?: number;
  /** Clock in ms (tests inject one). Defaults to `performance.now()` / `Date.now()`. */
  readonly now?: () => number;
  /**
   * When the projected time at stride 64 exceeds the remaining budget, continue with stride 128 (no overlap) for the
   * remaining windows instead of aborting. Default true.
   */
  readonly degrade?: boolean;
}

export interface SeqRunStats {
  readonly lines: number;
  readonly windows: number;
  readonly ms: number;
  /** True when the overlap was dropped for part of the document to stay inside the budget. */
  readonly degraded: boolean;
}

const defaultNow = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/**
 * Sliding-window inference over a whole document. `xf` is `[n][nFeat]` (see {@link preprocessLine}), `ids` is
 * `[n][48]`. Returns blended per-line log-probabilities `[n][15]`.
 */
export function runSequenceModel(
  model: SeqModel,
  xf: Float32Array,
  ids: Int32Array,
  n: number,
  options: SeqRunOptions = {},
): { readonly logProbs: Float32Array; readonly stats: SeqRunStats } {
  const now = options.now ?? defaultNow;
  const t0 = now();
  const { d, nFeat } = model;
  const L = SEQ_WINDOW;
  const acc = new Float32Array(n * NUM_CLASS);
  const wsum = new Float32Array(n);
  const wvec = new Float32Array(L);
  for (let j = 0; j < L; j++) wvec[j] = Math.max(0.05, 1 - Math.abs(j - (L - 1) / 2) / (L / 2 + 1));
  const scratch = new Float32Array(nFeat + 4 * SEQ_WINDOW);
  const embedded = new Float32Array(n * d);
  const embeddedDone = new Uint8Array(n);
  const H0 = new Float32Array(L * d);
  const masked = new Uint8Array(L);
  const wout = new Float32Array(L * NUM_CLASS);
  let windows = 0;
  let degraded = false;
  let stride = SEQ_STRIDE;
  let start = -(L - SEQ_STRIDE);
  let firstWindowsMs = 0;
  while (start < n) {
    for (let j = 0; j < L; j++) {
      const i = start + j;
      if (i < 0 || i >= n) {
        masked[j] = 1;
        H0.fill(0, j * d, (j + 1) * d);
        continue;
      }
      masked[j] = 0;
      if (embeddedDone[i] !== 1) {
        embedLine(model, xf, i * nFeat, ids, i * SEQ_TEXT_CHARS, embedded, i * d, scratch);
        embeddedDone[i] = 1;
      }
      H0.set(embedded.subarray(i * d, (i + 1) * d), j * d);
    }
    forwardWindow(model, L, H0, masked, wout);
    for (let j = 0; j < L; j++) {
      const i = start + j;
      if (masked[j] === 1) continue;
      const wt = wvec[j] as number;
      wsum[i] = (wsum[i] as number) + wt;
      for (let c = 0; c < NUM_CLASS; c++) acc[i * NUM_CLASS + c] = (acc[i * NUM_CLASS + c] as number) + (wout[j * NUM_CLASS + c] as number) * wt;
    }
    windows += 1;
    const elapsed = now() - t0;
    if (options.budgetMs !== undefined) {
      if (elapsed > options.budgetMs) throw new SeqBudgetError(`sequence model exceeded its ${options.budgetMs} ms budget after ${windows} windows`);
      if (windows === 2) firstWindowsMs = elapsed;
      if (options.degrade !== false && !degraded && windows >= 2) {
        const perWindow = firstWindowsMs / 2;
        const remainingWindows = Math.ceil(Math.max(0, n - (start + stride)) / stride);
        if (perWindow * remainingWindows > options.budgetMs - elapsed) {
          // Drop the overlap for the rest of the document: half the windows, every line still covered once.
          degraded = true;
          stride = L;
        }
      }
    }
    start += stride;
  }
  const logProbs = new Float32Array(n * NUM_CLASS);
  for (let i = 0; i < n; i++) {
    const ws = Math.max(wsum[i] as number, 1e-9);
    for (let c = 0; c < NUM_CLASS; c++) logProbs[i * NUM_CLASS + c] = (acc[i * NUM_CLASS + c] as number) / ws;
  }
  return { logProbs, stats: { lines: n, windows, ms: now() - t0, degraded } };
}

/** Raw network forward without windowing (parity fixtures): `xs` `[T][nFeat]`, `ts` `[T][48]` -> log-probs `[T][15]`. */
export function forwardPlain(model: SeqModel, xs: Float32Array, ts: Int32Array, T: number): Float32Array {
  const { d, nFeat } = model;
  const scratch = new Float32Array(nFeat + 4 * SEQ_WINDOW);
  const H0 = new Float32Array(T * d);
  for (let i = 0; i < T; i++) embedLine(model, xs, i * nFeat, ts, i * SEQ_TEXT_CHARS, H0, i * d, scratch);
  const out = new Float32Array(T * NUM_CLASS);
  forwardWindow(model, T, H0, new Uint8Array(T), out);
  return out;
}

/** argmax class label per line. */
export function argmaxRoles(logProbs: Float32Array, n: number): number[] {
  const out: number[] = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    let best = 0;
    let bv = -Infinity;
    for (let c = 0; c < NUM_CLASS; c++) {
      const v = logProbs[i * NUM_CLASS + c] as number;
      if (v > bv) {
        bv = v;
        best = c;
      }
    }
    out[i] = best;
  }
  return out;
}
