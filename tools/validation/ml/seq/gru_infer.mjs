// Dependency-free reference port of the BiGRU line-role network (what a browser/worker implementation needs).
// Usage: node gru_infer.mjs --check fixtures/seq-parity.json     (parity vs the numpy/torch reference)
// Weights: manifest.json + weights.fp16.bin (see export.py). Inputs per line: preprocessed feature vector x[nFeat]
// and char ids t[48] (0 pad, 1 unk, norm.chars index + 2). Output: log-probabilities [T][15].
import { readFileSync } from 'node:fs';

const f16 = (h) => {
  const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
};
const erf = (x) => { // Abramowitz-Stegun 7.1.26, |err| < 1.5e-7
  const s = Math.sign(x); x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
};
const sigmoid = (x) => 1 / (1 + Math.exp(-x));

export function loadWeights(manifest, bin) {
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const w = {};
  for (const [k, v] of Object.entries(manifest.tensors)) {
    const n = v.bytes / 2, a = new Float32Array(n);
    for (let i = 0; i < n; i++) a[i] = f16(dv.getUint16(v.offset + 2 * i, true));
    w[k] = { a, shape: v.shape };
  }
  return w;
}

const linear = (x, W, b, din, dout) => { // x [din] -> [dout]; W [dout, din]
  const o = new Float32Array(dout);
  for (let j = 0; j < dout; j++) { let s = b[j]; const r = j * din; for (let i = 0; i < din; i++) s += W[r + i] * x[i]; o[j] = s; }
  return o;
};
const layerNorm = (x, w, b) => {
  let m = 0; for (const v of x) m += v; m /= x.length;
  let q = 0; for (const v of x) q += (v - m) ** 2; q /= x.length;
  const o = new Float32Array(x.length); const d = Math.sqrt(q + 1e-5);
  for (let i = 0; i < x.length; i++) o[i] = (x[i] - m) / d * w[i] + b[i];
  return o;
};

function charCnn(w, ids) { // ids [C] -> Float32Array(2*filters)
  const E = w['chars.emb.weight'], D = E.shape[1], C = ids.length, out = [];
  const any = ids.some((v) => v !== 0);
  for (const [nm, k] of [['c3', 3], ['c5', 5]]) {
    const W = w[`chars.${nm}.weight`].a, B = w[`chars.${nm}.bias`].a, F = w[`chars.${nm}.weight`].shape[0], pad = k >> 1;
    const best = new Float32Array(F).fill(-1e4);
    for (let p = 0; p < C; p++) {
      if (ids[p] === 0) continue;
      for (let f = 0; f < F; f++) {
        let s = B[f];
        for (let d = 0; d < D; d++) for (let i = 0; i < k; i++) {
          const q = p + i - pad; if (q < 0 || q >= C) continue;
          s += W[(f * D + d) * k + i] * E.a[ids[q] * D + d];
        }
        if (s < 0) s = 0;
        if (s > best[f]) best[f] = s;
      }
    }
    for (let f = 0; f < F; f++) out.push(any ? best[f] : 0);
  }
  return Float32Array.from(out);
}

function gruDir(w, l, sfx, X, H, reverse) { // X [T][din]
  const Wih = w[`rnn.weight_ih_l${l}${sfx}`].a, Whh = w[`rnn.weight_hh_l${l}${sfx}`].a;
  const Bih = w[`rnn.bias_ih_l${l}${sfx}`].a, Bhh = w[`rnn.bias_hh_l${l}${sfx}`].a;
  const din = X[0].length, T = X.length, out = new Array(T);
  let h = new Float32Array(H);
  for (let s = 0; s < T; s++) {
    const t = reverse ? T - 1 - s : s;
    const gi = linear(X[t], Wih, Bih, din, 3 * H), gh = linear(h, Whh, Bhh, H, 3 * H);
    const nh = new Float32Array(H);
    for (let j = 0; j < H; j++) {
      const r = sigmoid(gi[j] + gh[j]), z = sigmoid(gi[H + j] + gh[H + j]);
      const n = Math.tanh(gi[2 * H + j] + r * gh[2 * H + j]);
      nh[j] = (1 - z) * n + z * h[j];
    }
    h = nh; out[t] = h;
  }
  return out;
}

export function forward(w, cfg, xs, ts) { // xs [T][nFeat], ts [T][48] -> [T][15] log-probs
  const d = cfg.d;
  let H = xs.map((x, i) => {
    let v = x;
    if (cfg.use_text) { const c = charCnn(w, ts[i]); v = new Float32Array(x.length + c.length); v.set(x); v.set(c, x.length); }
    const p = linear(v, w['inp.0.weight'].a, w['inp.0.bias'].a, v.length, d);
    const n = layerNorm(p, w['inp.1.weight'].a, w['inp.1.bias'].a);
    return n.map((u) => 0.5 * u * (1 + erf(u / Math.SQRT2)));
  });
  for (let l = 0; l < cfg.layers; l++) {
    const f = gruDir(w, l, '', H, d, false), b = gruDir(w, l, '_reverse', H, d, true);
    H = f.map((v, i) => { const o = new Float32Array(2 * d); o.set(v); o.set(b[i], d); return o; });
  }
  return H.map((h) => {
    const n = layerNorm(h, w['head.0.weight'].a, w['head.0.bias'].a);
    const lg = linear(n, w['head.2.weight'].a, w['head.2.bias'].a, n.length, 15);
    const mx = Math.max(...lg); let s = 0; for (const v of lg) s += Math.exp(v - mx);
    return Array.from(lg, (v) => v - mx - Math.log(s));
  });
}

if (process.argv[2] === '--check') {
  const fx = JSON.parse(readFileSync(process.argv[3], 'utf8'));
  const man = { tensors: fx.tensors }, bin = Buffer.from(fx.weightsB64, 'base64');
  const w = loadWeights(man, bin);
  const got = forward(w, fx.cfg, fx.x, fx.t);
  let mx = 0; got.forEach((r, i) => r.forEach((v, j) => { mx = Math.max(mx, Math.abs(v - fx.expected[i][j])); }));
  console.log(`max |logp - expected| = ${mx.toExponential(2)} over ${got.length} lines`);
  process.exit(mx < 2e-4 ? 0 : 1);
}
