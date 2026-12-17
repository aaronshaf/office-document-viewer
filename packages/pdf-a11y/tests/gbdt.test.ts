import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  featuresToVector,
  loadGbdtModel,
  predict,
  predictProba,
  scoreRaw,
  type GbdtModel,
  type GbdtModelSpec,
  type GbdtTreeSpec,
} from '../src/model/gbdt.js';
import * as pkg from '../src/index.js';

/** Child encoding helper: leaf index i is written as ~i (= -i - 1). */
const leaf = (i: number): number => -i - 1;

const META = { trainedAt: '2026-01-01T00:00:00Z' } as const;

function spec(partial: {
  trees: GbdtTreeSpec[];
  classes?: string[];
  featureNames?: string[];
  initScore?: number[];
}): GbdtModelSpec {
  const classes = partial.classes ?? ['a', 'b'];
  return {
    format: 'odv-gbdt-v1',
    objective: 'multiclass',
    numClass: classes.length,
    classes,
    featureNames: partial.featureNames ?? ['x', 'y'],
    trees: partial.trees,
    meta: {
      ...META,
      numTrees: partial.trees.length,
      ...(partial.initScore !== undefined ? { initScore: partial.initScore } : {}),
    },
  };
}

/** Single split on `feature` at `threshold`: <= goes to leaf 0, > goes to leaf 1. */
function stump(
  classIndex: number,
  feature: number,
  threshold: number,
  leafValues: [number, number],
  defaultLeft: 0 | 1 = 1,
): GbdtTreeSpec {
  return {
    classIndex,
    split: [feature],
    threshold: [threshold],
    defaultLeft: [defaultLeft],
    left: [leaf(0)],
    right: [leaf(1)],
    leafValue: [leafValues[0], leafValues[1]],
  };
}

function vec(model: GbdtModel, record: Record<string, number | null | undefined>): Float64Array {
  return featuresToVector(model, record);
}

describe('loadGbdtModel: routing and leaf encoding', () => {
  it('routes left when value <= threshold and right when value > threshold', () => {
    const model = loadGbdtModel(spec({ trees: [stump(0, 0, 0.5, [1, 2])] }));
    expect(scoreRaw(model, vec(model, { x: 0.5 }))[0]).toBe(1); // equal goes left
    expect(scoreRaw(model, vec(model, { x: -3 }))[0]).toBe(1);
    expect(scoreRaw(model, vec(model, { x: 0.5000001 }))[0]).toBe(2);
    expect(scoreRaw(model, vec(model, { x: 99 }))[0]).toBe(2);
  });

  it('walks multi-level trees and decodes ~child leaf indices', () => {
    // node 0: x <= 0 ? node 1 : leaf 2
    // node 1: y <= 0 ? leaf 0 : leaf 1
    const tree: GbdtTreeSpec = {
      classIndex: 0,
      split: [0, 1],
      threshold: [0, 0],
      defaultLeft: [0, 0],
      left: [1, leaf(0)],
      right: [leaf(2), leaf(1)],
      leafValue: [10, 20, 30],
    };
    const model = loadGbdtModel(spec({ trees: [tree] }));
    const raw = (x: number, y: number): number => scoreRaw(model, vec(model, { x, y }))[0] as number;
    expect(raw(-1, -1)).toBe(10);
    expect(raw(-1, 1)).toBe(20);
    expect(raw(1, -1)).toBe(30);
    expect(raw(1, 1)).toBe(30);
  });

  it('treats a tree with an empty split array as a single leaf for every row', () => {
    const tree: GbdtTreeSpec = {
      classIndex: 1,
      split: [],
      threshold: [],
      defaultLeft: [],
      left: [],
      right: [],
      leafValue: [7],
    };
    const model = loadGbdtModel(spec({ trees: [tree] }));
    expect(Array.from(scoreRaw(model, vec(model, {})))).toEqual([0, 7]);
    expect(Array.from(scoreRaw(model, vec(model, { x: -5, y: 5 })))).toEqual([0, 7]);
  });

  it('sums leaf values of all trees per class and ignores other classes', () => {
    const model = loadGbdtModel(
      spec({
        trees: [
          stump(0, 0, 0, [1, 2]),
          stump(1, 1, 0, [100, 200]),
          stump(0, 1, 0, [10, 20]),
        ],
      }),
    );
    expect(Array.from(scoreRaw(model, vec(model, { x: 1, y: 1 })))).toEqual([22, 200]);
    expect(Array.from(scoreRaw(model, vec(model, { x: -1, y: -1 })))).toEqual([11, 100]);
  });
});

describe('loadGbdtModel: missing values', () => {
  const leftDefault = loadGbdtModel(spec({ trees: [stump(0, 0, 0.5, [1, 2], 1)] }));
  const rightDefault = loadGbdtModel(spec({ trees: [stump(0, 0, 0.5, [1, 2], 0)] }));

  it.each([
    ['null', { x: null }],
    ['undefined', { x: undefined }],
    ['NaN', { x: Number.NaN }],
    ['absent key', {}],
  ])('sends %s to the left child when defaultLeft is 1', (_label, record) => {
    expect(scoreRaw(leftDefault, vec(leftDefault, record))[0]).toBe(1);
  });

  it.each([
    ['null', { x: null }],
    ['undefined', { x: undefined }],
    ['NaN', { x: Number.NaN }],
    ['absent key', {}],
  ])('sends %s to the right child when defaultLeft is 0', (_label, record) => {
    expect(scoreRaw(rightDefault, vec(rightDefault, record))[0]).toBe(2);
  });

  it('applies defaultLeft per node, not per tree', () => {
    // node 0 on x (defaultLeft 0 -> right), node 1 on y (defaultLeft 1 -> left)
    const tree: GbdtTreeSpec = {
      classIndex: 0,
      split: [0, 1],
      threshold: [0, 0],
      defaultLeft: [0, 1],
      left: [1, leaf(0)],
      right: [leaf(1), leaf(2)],
      leafValue: [1, 2, 3],
    };
    const model = loadGbdtModel(spec({ trees: [tree] }));
    // x missing -> right -> leaf 1
    expect(scoreRaw(model, vec(model, { y: 5 }))[0]).toBe(2);
    // x present and left -> y missing -> left -> leaf 0
    expect(scoreRaw(model, vec(model, { x: -1 }))[0]).toBe(1);
  });
});

describe('loadGbdtModel: initScore and softmax', () => {
  it('adds per-class initScore to the raw scores', () => {
    const model = loadGbdtModel(
      spec({ trees: [stump(0, 0, 0, [1, 2])], initScore: [0.5, -0.25] }),
    );
    expect(Array.from(scoreRaw(model, vec(model, { x: -1 })))).toEqual([1.5, -0.25]);
    expect(Array.from(scoreRaw(model, vec(model, { x: 1 })))).toEqual([2.5, -0.25]);
  });

  it('defaults initScore to zeros when absent', () => {
    const model = loadGbdtModel(spec({ trees: [] }));
    expect(Array.from(model.initScore)).toEqual([0, 0]);
  });

  it('computes softmax probabilities that match a manual calculation', () => {
    const model = loadGbdtModel(
      spec({
        classes: ['a', 'b', 'c'],
        trees: [stump(0, 0, 0, [1, 0]), stump(1, 0, 0, [0, 2]), stump(2, 0, 0, [-1, 0.5])],
      }),
    );
    const raw = [1, 0, -1]; // x = -1 selects the leaf-0 value of each class's stump
    const z = raw.map((r) => Math.exp(r));
    const total = z.reduce((a, b) => a + b, 0);
    const probs = predictProba(model, vec(model, { x: -1 }));
    expect(probs.length).toBe(3);
    probs.forEach((p, k) => expect(p).toBeCloseTo((z[k] as number) / total, 12));
    expect(probs.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
  });

  it('stays finite for very large raw scores', () => {
    const model = loadGbdtModel(
      spec({ trees: [stump(0, 0, 0, [1000, 1000]), stump(1, 0, 0, [999, 999])] }),
    );
    const probs = predictProba(model, vec(model, { x: 1 }));
    expect(Number.isFinite(probs[0])).toBe(true);
    expect(probs[0]).toBeCloseTo(1 / (1 + Math.exp(-1)), 12);
    expect(probs[1]).toBeCloseTo(1 / (1 + Math.exp(1)), 12);
  });

  it('predict returns the argmax label, its probability and the full distribution', () => {
    const model = loadGbdtModel(
      spec({
        classes: ['paragraph', 'heading', 'list'],
        trees: [stump(1, 0, 0, [0, 3]), stump(2, 0, 0, [0, 1])],
      }),
    );
    const result = predict(model, vec(model, { x: 1 }));
    expect(result.label).toBe('heading');
    expect(result.prob).toBeCloseTo(result.probs[1] as number, 12);
    expect(result.probs.length).toBe(3);
    expect(result.prob).toBeGreaterThan(result.probs[2] as number);
  });

  it('breaks probability ties toward the lower class index', () => {
    const model = loadGbdtModel(spec({ trees: [stump(0, 0, 0, [5, 5]), stump(1, 0, 0, [5, 5])] }));
    const result = predict(model, vec(model, { x: 0 }));
    expect(result.label).toBe('a');
    expect(result.probs[0]).toBeCloseTo(0.5, 12);
  });

  it('writes into caller-provided buffers without allocating new ones', () => {
    const model = loadGbdtModel(spec({ trees: [stump(0, 0, 0, [1, 2])] }));
    const out = new Float64Array(2);
    const returned = predictProba(model, vec(model, { x: 1 }), out);
    expect(returned).toBe(out);
    expect(out[0] + out[1]).toBeCloseTo(1, 12);
  });
});

describe('featuresToVector', () => {
  const model = loadGbdtModel(spec({ trees: [], featureNames: ['alpha', 'beta', 'gamma'] }));

  it('maps records onto featureNames order', () => {
    const v = featuresToVector(model, { gamma: 3, alpha: 1, beta: 2, extra: 9 });
    expect(Array.from(v)).toEqual([1, 2, 3]);
  });

  it('maps missing, null and undefined values to NaN', () => {
    const v = featuresToVector(model, { alpha: null, beta: undefined });
    expect(Number.isNaN(v[0])).toBe(true);
    expect(Number.isNaN(v[1])).toBe(true);
    expect(Number.isNaN(v[2])).toBe(true);
  });

  it('does not read inherited properties such as "constructor"', () => {
    const named = loadGbdtModel(spec({ trees: [], featureNames: ['constructor'] }));
    expect(Number.isNaN(featuresToVector(named, {})[0])).toBe(true);
  });

  it('reuses an out buffer and rejects one of the wrong length', () => {
    const out = new Float64Array(3);
    expect(featuresToVector(model, { alpha: 1 }, out)).toBe(out);
    expect(() => featuresToVector(model, {}, new Float64Array(2))).toThrow(/out length/);
  });

  it('rejects a feature vector whose length does not match the model', () => {
    expect(() => scoreRaw(model, new Float64Array(2))).toThrow(/vector length/);
  });
});

describe('loadGbdtModel: validation', () => {
  const base = (): GbdtModelSpec =>
    spec({
      trees: [
        {
          classIndex: 0,
          split: [0],
          threshold: [0.5],
          defaultLeft: [1],
          left: [leaf(0)],
          right: [leaf(1)],
          leafValue: [1, 2],
        },
      ],
    });

  const mutate = (fn: (doc: Record<string, unknown>) => void): unknown => {
    const doc = JSON.parse(JSON.stringify(base())) as Record<string, unknown>;
    fn(doc);
    return doc;
  };
  const tree0 = (doc: Record<string, unknown>): Record<string, unknown> =>
    (doc['trees'] as Record<string, unknown>[])[0] as Record<string, unknown>;

  it('accepts the unmodified base document', () => {
    expect(() => loadGbdtModel(base())).not.toThrow();
  });

  it.each<[string, unknown, RegExp]>([
    ['non-object document', 'nope', /document must be an object/],
    ['array document', [], /document must be an object/],
    ['wrong format', mutate((d) => (d['format'] = 'odv-gbdt-v2')), /format must be "odv-gbdt-v1"/],
    ['wrong objective', mutate((d) => (d['objective'] = 'binary')), /objective must be "multiclass"/],
    ['numClass mismatch', mutate((d) => (d['numClass'] = 3)), /numClass \(3\) must equal classes.length \(2\)/],
    ['non-integer numClass', mutate((d) => (d['numClass'] = 2.5)), /numClass must be a positive integer/],
    ['non-string class', mutate((d) => (d['classes'] = ['a', 7])), /classes\[1\] must be a string/],
    ['duplicate feature name', mutate((d) => (d['featureNames'] = ['x', 'x'])), /duplicate "x"/],
    ['threshold length mismatch', mutate((d) => (tree0(d)['threshold'] = [0.5, 0.1])), /threshold length must be 1/],
    ['leafValue length mismatch', mutate((d) => (tree0(d)['leafValue'] = [1, 2, 3])), /leafValue length must be 2/],
    ['feature index out of range', mutate((d) => (tree0(d)['split'] = [2])), /feature index\) must be an integer in \[0, 2\)/],
    ['classIndex out of range', mutate((d) => (tree0(d)['classIndex'] = 2)), /classIndex must be an integer in \[0, 2\)/],
    ['defaultLeft not 0/1', mutate((d) => (tree0(d)['defaultLeft'] = [2])), /defaultLeft\[0\] must be 0 or 1/],
    ['non-finite threshold', mutate((d) => (tree0(d)['threshold'] = [Number.NaN])), /threshold\[0\] must be a finite number/],
    ['non-finite leaf value', mutate((d) => (tree0(d)['leafValue'] = [1, Number.POSITIVE_INFINITY])), /leafValue\[1\] must be a finite number/],
    ['internal child out of range', mutate((d) => (tree0(d)['left'] = [1])), /internal index 1 out of range \[0, 1\)/],
    ['leaf index out of range', mutate((d) => (tree0(d)['right'] = [-4])), /leaf index 3 out of range/],
    ['child is not an integer', mutate((d) => (tree0(d)['left'] = [0.5])), /must be an integer/],
    ['cycle back to root', mutate((d) => {
      // Two internal nodes; node 1 points back at root (which would loop forever).
      tree0(d)['split'] = [0, 0];
      tree0(d)['threshold'] = [0.5, 0.5];
      tree0(d)['defaultLeft'] = [1, 1];
      tree0(d)['left'] = [1, 0];
      tree0(d)['right'] = [leaf(0), leaf(1)];
      tree0(d)['leafValue'] = [1, 2, 3];
    }), /internal node 0 is referenced more than once/],
    ['unreachable internal node', mutate((d) => {
      tree0(d)['split'] = [0, 0];
      tree0(d)['threshold'] = [0.5, 0.5];
      tree0(d)['defaultLeft'] = [1, 1];
      tree0(d)['left'] = [leaf(0), leaf(2)];
      tree0(d)['right'] = [leaf(1), leaf(2)];
      tree0(d)['leafValue'] = [1, 2, 3];
    }), /unreachable/],
    ['numTrees mismatch', mutate((d) => ((d['meta'] as Record<string, unknown>)['numTrees'] = 2)), /numTrees \(2\) must equal trees.length \(1\)/],
    ['initScore length mismatch', mutate((d) => ((d['meta'] as Record<string, unknown>)['initScore'] = [0])), /initScore length \(1\) must equal numClass \(2\)/],
    ['missing trainedAt', mutate((d) => delete (d['meta'] as Record<string, unknown>)['trainedAt']), /trainedAt must be a string/],
    ['missing trees', mutate((d) => delete d['trees']), /trees must be an array/],
  ])('rejects %s', (_label, doc, pattern) => {
    expect(() => loadGbdtModel(doc)).toThrow(pattern);
  });

  it('prefixes every error so callers can identify model-load failures', () => {
    expect(() => loadGbdtModel({})).toThrow(/^invalid GBDT model: /);
  });
});

describe('package exports', () => {
  it('exposes the GBDT API as named exports without dropping existing ones', () => {
    expect(typeof pkg.loadGbdtModel).toBe('function');
    expect(typeof pkg.featuresToVector).toBe('function');
    expect(typeof pkg.scoreRaw).toBe('function');
    expect(typeof pkg.predictProba).toBe('function');
    expect(typeof pkg.predict).toBe('function');
    expect(pkg.GBDT_FORMAT).toBe('odv-gbdt-v1');
    expect(typeof pkg.inferPdfAccessibility).toBe('function');
    expect(typeof pkg.renderAccessibleHtml).toBe('function');
  });
});

// ---------------------------------------------------------------------------
// Parity against the exporter's fixtures (produced by a separate task). Skipped
// cleanly when the fixtures have not been generated.
// ---------------------------------------------------------------------------

const FIXTURE_DIR = fileURLToPath(new URL('../../../tools/validation/ml/fixtures/', import.meta.url));
const PARITY_MODEL = `${FIXTURE_DIR}parity-model.json`;
const PARITY_FIXTURE = `${FIXTURE_DIR}parity-fixture.json`;
const parityPresent = existsSync(PARITY_MODEL) && existsSync(PARITY_FIXTURE);

interface ParityCase {
  readonly features: Record<string, number | null>;
  readonly expected: number[];
}

describe.skipIf(!parityPresent)('parity with exporter fixtures', () => {
  it('matches expected probabilities within 1e-5', () => {
    const model = loadGbdtModel(JSON.parse(readFileSync(PARITY_MODEL, 'utf8')));
    const cases = JSON.parse(readFileSync(PARITY_FIXTURE, 'utf8')) as ParityCase[];
    expect(cases.length).toBeGreaterThan(0);
    const out = new Float64Array(model.numClass);
    for (const [i, c] of cases.entries()) {
      const probs = predictProba(model, featuresToVector(model, c.features), out);
      expect(probs.length, `case ${i} length`).toBe(c.expected.length);
      c.expected.forEach((e, k) => {
        const diff = Math.abs((probs[k] as number) - e);
        expect(diff, `case ${i} class ${k}: got ${probs[k]}, expected ${e}`).toBeLessThanOrEqual(1e-5);
      });
    }
  });
});

// ---------------------------------------------------------------------------
// Speed check: 10k rows against a synthetic 300-tree, 31-leaf, 3-class model.
// The assertion is deliberately loose so slow CI runners do not flake; the
// measured rate is logged for the report.
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random binary tree with `numInternal` splits (and numInternal + 1 leaves). */
function randomTree(
  rng: () => number,
  numInternal: number,
  numFeatures: number,
  classIndex: number,
): GbdtTreeSpec {
  const split: number[] = [];
  const threshold: number[] = [];
  const defaultLeft: (0 | 1)[] = [];
  const left: number[] = [];
  const right: number[] = [];
  const open: Array<{ node: number; side: 0 | 1 }> = [{ node: -1, side: 0 }];
  const place = (slot: { node: number; side: 0 | 1 }, value: number): void => {
    if (slot.node < 0) return;
    if (slot.side === 0) left[slot.node] = value;
    else right[slot.node] = value;
  };
  for (let i = 0; i < numInternal; i++) {
    const slot = open.splice(Math.floor(rng() * open.length), 1)[0] as { node: number; side: 0 | 1 };
    place(slot, i);
    split.push(Math.floor(rng() * numFeatures));
    threshold.push(rng() * 2 - 1);
    defaultLeft.push(rng() < 0.5 ? 1 : 0);
    left.push(0);
    right.push(0);
    open.push({ node: i, side: 0 }, { node: i, side: 1 });
  }
  open.forEach((slot, k) => place(slot, leaf(k)));
  const leafValue = Array.from({ length: numInternal + 1 }, () => rng() * 0.2 - 0.1);
  return { classIndex, split, threshold, defaultLeft, left, right, leafValue };
}

describe('scoring speed', () => {
  it('scores 10k rows against a 300-tree, 31-leaf model', () => {
    const numFeatures = 40;
    const numClass = 3;
    const rng = mulberry32(12345);
    const trees = Array.from({ length: 300 }, (_, t) => randomTree(rng, 30, numFeatures, t % numClass));
    const featureNames = Array.from({ length: numFeatures }, (_, f) => `f${f}`);
    const model = loadGbdtModel(
      spec({
        classes: ['paragraph', 'heading', 'list'],
        featureNames,
        trees,
      }),
    );

    const rows = 10_000;
    const matrix = new Float64Array(rows * numFeatures);
    for (let i = 0; i < matrix.length; i++) {
      // ~5% missing values so the default-direction branch is exercised too.
      matrix[i] = rng() < 0.05 ? Number.NaN : rng() * 2 - 1;
    }
    const rowVec = new Float64Array(numFeatures);
    const out = new Float64Array(numClass);
    const runAll = (): number => {
      let checksum = 0;
      for (let r = 0; r < rows; r++) {
        rowVec.set(matrix.subarray(r * numFeatures, (r + 1) * numFeatures));
        checksum += predictProba(model, rowVec, out)[0] as number;
      }
      return checksum;
    };

    runAll(); // warm up JIT
    const start = performance.now();
    const checksum = runAll();
    const elapsedMs = performance.now() - start;
    const rowsPerSec = Math.round(rows / (elapsedMs / 1000));

    console.log(
      `[gbdt speed] ${rows} rows, ${trees.length} trees x ${model.trees[0]!.leafValue.length} leaves, ` +
        `${numClass} classes: ${elapsedMs.toFixed(1)} ms, ${rowsPerSec.toLocaleString('en-US')} rows/sec ` +
        `(checksum ${checksum.toFixed(3)})`,
    );

    expect(Number.isFinite(checksum)).toBe(true);
    expect(rowsPerSec).toBeGreaterThan(1_000);
  });
});
