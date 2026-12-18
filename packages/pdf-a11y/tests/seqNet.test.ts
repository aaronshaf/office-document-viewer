import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  argmaxRoles,
  forwardPlain,
  loadSeqModel,
  LINE_ROLE_LABELS,
  parseSeqContainer,
  runSequenceModel,
  SeqBudgetError,
  validateSeqManifest,
} from '../src/index.js';
import { preprocessLine, SEQ_TEXT_CHARS, textToIds } from '../src/model/seqNet.js';
import { tinySeqContainer } from './helpers/tinySeqModel.js';

const SEQ_DIR = resolve(__dirname, '../../../tools/validation/ml/seq');
const load = (name: string) => JSON.parse(readFileSync(join(SEQ_DIR, 'fixtures', name), 'utf8')) as Record<string, any>;

/** Builds a SeqModel from a gru_infer-style parity fixture (cfg + tensors + base64 weights + x/t/expected). */
function modelFromParity(fx: Record<string, any>) {
  const nFeat = fx.x[0].length as number;
  const V = fx.tensors['chars.emb.weight'].shape[0] as number;
  const names = Array.from({ length: nFeat - 2 }, (_v, i) => `f${String(i).padStart(3, '0')}`);
  const manifest = {
    format: 'odv-seq-v1',
    cfg: fx.cfg,
    nFeat,
    norm: { featureNames: names, logCols: [], mean: names.map(() => 0), std: names.map(() => 1), missCols: [], chars: Array.from({ length: V - 2 }, (_v, i) => 100 + i) },
    classes: [...LINE_ROLE_LABELS],
    tensors: fx.tensors,
  };
  return loadSeqModel(manifest, new Uint8Array(Buffer.from(fx.weightsB64, 'base64')));
}

function maxDiff(got: Float32Array, expected: number[][]): number {
  let mx = 0;
  expected.forEach((row, i) => row.forEach((v, j) => { mx = Math.max(mx, Math.abs((got[i * 15 + j] as number) - v)); }));
  return mx;
}

describe('network parity with the committed random-weight fixtures (reference: numpy/torch)', () => {
  for (const name of ['seq-parity.json', 'seq-parity-int8.json']) {
    it(name, () => {
      const fx = load(name);
      const model = modelFromParity(fx);
      const T = fx.x.length as number;
      const xs = new Float32Array(T * (fx.x[0].length as number));
      fx.x.forEach((row: number[], i: number) => xs.set(row, i * row.length));
      const ts = new Int32Array(T * SEQ_TEXT_CHARS);
      fx.t.forEach((row: number[], i: number) => ts.set(row, i * SEQ_TEXT_CHARS));
      const got = forwardPlain(model, xs, ts, T);
      expect(maxDiff(got, fx.expected)).toBeLessThan(2e-4);
    });
  }
});

describe('input contract on a real document (fixture from the Python reference)', () => {
  const fx = load('seq-runtime-fixture.json');
  const norm = fx.norm as Record<string, number[]>;
  // Preprocessing does not depend on the weights: a tiny model carrying the real norm is enough.
  const tiny = loadSeqModel(...(() => {
    const c = parseSeqContainer(tinySeqContainer({
      weights: 1, useText: true, featureNames: fx.featureNames, missCols: norm['missCols']!, logCols: norm['logCols']!, mean: norm['mean']!, std: norm['std']!, chars: norm['chars']!,
    }));
    return [c.manifest, c.weights] as const;
  })());

  it('standardises, flags missing values and the two page boundaries like the Python tensors', () => {
    const n = fx.raw.length as number;
    const nIn = tiny.nFeat;
    expect(nIn).toBe(fx.xfHead[0].length);
    for (let i = 0; i < fx.xfHead.length; i++) {
      const raw = Float64Array.from((fx.raw[i] as (number | null)[]).map((v) => (v === null ? Number.NaN : v)));
      const newPage = i === 0 || fx.page[i] !== fx.page[i - 1] ? 1 : 0;
      const nextNew = i + 1 >= n || fx.page[i + 1] !== fx.page[i] ? 1 : 0;
      const out = new Float32Array(nIn);
      preprocessLine(tiny, raw, newPage, nextNew, out, 0);
      for (let j = 0; j < nIn; j++) expect(Math.abs((out[j] as number) - fx.xfHead[i][j])).toBeLessThan(2e-6);
    }
  });

  it('maps the first 48 code points to vocabulary ids (0 pad, 1 unknown)', () => {
    for (let i = 0; i < fx.idsHead.length; i++) {
      const ids = new Int32Array(SEQ_TEXT_CHARS);
      textToIds(tiny, fx.text[i], ids, 0);
      expect(Array.from(ids)).toEqual(fx.idsHead[i]);
    }
    const ids = new Int32Array(SEQ_TEXT_CHARS);
    textToIds(tiny, 'a😀b', ids, 0); // astral code point -> unknown, counted as ONE character
    expect(ids[1]).toBe(1);
    expect(ids[3]).toBe(0);
  });

  // The real int8 weights are a release asset (never in git): after `pnpm models:fetch:seq` (or a publish dry run) the
  // asset sits in tools/validation/.cache/models and this runs the full windowed contract against the Python reference.
  const cacheDir = resolve(__dirname, '../../../tools/validation/.cache/models');
  const asset = existsSync(cacheDir) ? readdirSync(cacheDir).find((f) => /^line-role-seq-.*\.bin$/.test(f)) : undefined;
  it.skipIf(asset === undefined)('windowed log-probs match the quantised torch model on a 162-line, 2+-page document', () => {
    const { manifest, weights } = parseSeqContainer(new Uint8Array(readFileSync(join(cacheDir, asset as string))));
    const model = loadSeqModel(manifest, weights);
    expect(model.featureNames).toEqual(fx.featureNames);
    const n = fx.raw.length as number;
    const xf = new Float32Array(n * model.nFeat);
    const ids = new Int32Array(n * SEQ_TEXT_CHARS);
    for (let i = 0; i < n; i++) {
      const raw = Float64Array.from((fx.raw[i] as (number | null)[]).map((v) => (v === null ? Number.NaN : v)));
      preprocessLine(model, raw, i === 0 || fx.page[i] !== fx.page[i - 1] ? 1 : 0, i + 1 >= n || fx.page[i + 1] !== fx.page[i] ? 1 : 0, xf, i * model.nFeat);
      textToIds(model, fx.text[i], ids, i * SEQ_TEXT_CHARS);
    }
    const { logProbs } = runSequenceModel(model, xf, ids, n);
    expect(maxDiff(logProbs, fx.expected)).toBeLessThan(1e-4);
    expect(argmaxRoles(logProbs, n)).toEqual(fx.argmax);
  });
});

describe('windowing, budget and validation', () => {
  const container = parseSeqContainer(tinySeqContainer({ weights: 7, d: 6, layers: 2, useText: true }));
  const model = loadSeqModel(container.manifest, container.weights);
  const inputs = (n: number) => {
    const xf = new Float32Array(n * model.nFeat);
    for (let i = 0; i < xf.length; i++) xf[i] = Math.sin(i * 0.37);
    const ids = new Int32Array(n * SEQ_TEXT_CHARS);
    for (let i = 0; i < n; i++) for (let j = 0; j < 10; j++) ids[i * SEQ_TEXT_CHARS + j] = (i + j) % 5;
    return { xf, ids };
  };

  it('emits normalised log-probabilities for every line of a multi-window document', () => {
    const n = 300;
    const { xf, ids } = inputs(n);
    const { logProbs, stats } = runSequenceModel(model, xf, ids, n);
    expect(stats.windows).toBe(Math.ceil((n + 64) / 64));
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let c = 0; c < 15; c++) s += Math.exp(logProbs[i * 15 + c] as number);
      expect(s).toBeGreaterThan(0.99);
      expect(s).toBeLessThan(1.01);
    }
  });

  it('is deterministic and handles an empty document', () => {
    const { xf, ids } = inputs(70);
    const a = runSequenceModel(model, xf, ids, 70).logProbs;
    const b = runSequenceModel(model, xf, ids, 70).logProbs;
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(runSequenceModel(model, new Float32Array(0), new Int32Array(0), 0).logProbs.length).toBe(0);
  });

  it('aborts with SeqBudgetError when the budget is exceeded and degrades (no overlap) when it can', () => {
    const n = 640;
    const { xf, ids } = inputs(n);
    let t = 0;
    const clock = () => (t += 10); // every read costs 10 ms
    expect(() => runSequenceModel(model, xf, ids, n, { budgetMs: 25, now: clock, degrade: false })).toThrow(SeqBudgetError);
    t = 0;
    const full = runSequenceModel(model, xf, ids, n, { budgetMs: 10_000, now: clock });
    expect(full.stats.degraded).toBe(false);
    t = 0;
    const tight = runSequenceModel(model, xf, ids, n, { budgetMs: 105, now: clock });
    expect(tight.stats.degraded).toBe(true);
    expect(tight.stats.windows).toBeLessThan(full.stats.windows);
    expect(tight.logProbs.every((v) => Number.isFinite(v))).toBe(true);
  });

  it('rejects corrupt containers and manifests', () => {
    const good = tinySeqContainer({ weights: 'body' });
    const badMagic = good.slice();
    badMagic[0] = 0;
    expect(() => parseSeqContainer(badMagic)).toThrow(/magic/);
    expect(() => parseSeqContainer(good.slice(0, 10))).toThrow();
    const wrongClasses = parseSeqContainer(tinySeqContainer({ weights: 'body', classes: [...LINE_ROLE_LABELS].reverse() }));
    expect(() => validateSeqManifest(wrongClasses.manifest)).toThrow(/class order/);
    const c = parseSeqContainer(good);
    expect(() => loadSeqModel(c.manifest, c.weights.subarray(0, c.weights.length - 8))).toThrow(/size mismatch|exceeds|wrong/);
    expect(() => validateSeqManifest({ ...(c.manifest as object), nFeat: 3 })).toThrow(/nFeat/);
  });
});
