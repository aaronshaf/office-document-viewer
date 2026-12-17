/**
 * Browser-side scorer for `odv-gbdt-v1` gradient-boosted decision tree models
 * (multiclass). Zero runtime dependencies.
 *
 * Semantics (must match the exporter):
 *  - Each tree's node arrays are indexed by internal node; root = node 0.
 *  - A child value >= 0 is an internal node index; a child < 0 is a leaf with
 *    index `~child` (= -child - 1).
 *  - At a node, `v = features[split[i]]`. If `v` is null/undefined/NaN the
 *    walk goes left iff `defaultLeft[i] === 1`; otherwise left iff `v <= threshold[i]`.
 *  - A tree with no internal nodes is a single leaf with value `leafValue[0]`.
 *  - Raw score for class k = (initScore[k] ?? 0) + sum of leaf values of every
 *    tree whose `classIndex === k`. Probabilities are a stable softmax of raw.
 */

export const GBDT_FORMAT = 'odv-gbdt-v1' as const;

/** One tree as it appears in the exported JSON. */
export interface GbdtTreeSpec {
  readonly classIndex: number;
  readonly split: readonly number[];
  readonly threshold: readonly number[];
  readonly defaultLeft: readonly (0 | 1)[];
  readonly left: readonly number[];
  readonly right: readonly number[];
  readonly leafValue: readonly number[];
}

export interface GbdtMeta {
  readonly trainedAt: string;
  readonly numTrees: number;
  readonly initScore?: readonly number[];
  readonly metrics?: Readonly<Record<string, unknown>>;
  /** Label-set / feature-schema version (2 = `code` class + document-level features). */
  readonly schemaVersion?: number;
  /** Tuned hybrid-policy thresholds (see `hybrid.ts`). */
  readonly hybrid?: Readonly<Record<string, unknown>>;
}

/** The exported JSON document (`format: "odv-gbdt-v1"`). */
export interface GbdtModelSpec {
  readonly format: typeof GBDT_FORMAT;
  readonly objective: 'multiclass';
  readonly numClass: number;
  readonly classes: readonly string[];
  readonly featureNames: readonly string[];
  readonly trees: readonly GbdtTreeSpec[];
  readonly meta: GbdtMeta;
}

/** A tree compiled into typed arrays for the scoring loop. */
export interface GbdtCompiledTree {
  readonly classIndex: number;
  readonly split: Int32Array;
  readonly threshold: Float64Array;
  readonly defaultLeft: Uint8Array;
  readonly left: Int32Array;
  readonly right: Int32Array;
  readonly leafValue: Float64Array;
}

/** A validated model, ready to score. Build with {@link loadGbdtModel}. */
export interface GbdtModel {
  readonly format: typeof GBDT_FORMAT;
  readonly objective: 'multiclass';
  readonly numClass: number;
  readonly classes: readonly string[];
  readonly featureNames: readonly string[];
  readonly meta: GbdtMeta;
  /** Per-class starting score, length `numClass` (zeros when absent). */
  readonly initScore: Float64Array;
  readonly trees: readonly GbdtCompiledTree[];
}

export interface GbdtPrediction {
  readonly label: string;
  readonly prob: number;
  readonly probs: Float64Array;
}

function invalid(message: string): never {
  throw new Error(`invalid GBDT model: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireArray(value: unknown, where: string): readonly unknown[] {
  if (!Array.isArray(value)) invalid(`${where} must be an array`);
  return value;
}

function requireIndex(value: unknown, bound: number, where: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= bound) {
    invalid(`${where} must be an integer in [0, ${bound}), got ${String(value)}`);
  }
  return value;
}

function requireFinite(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    invalid(`${where} must be a finite number, got ${String(value)}`);
  }
  return value;
}

/**
 * Validates a parsed `odv-gbdt-v1` document and compiles it into typed arrays.
 * Throws a descriptive `Error` ("invalid GBDT model: ...") on any inconsistency,
 * including out-of-range indices and child references that do not form a tree
 * rooted at node 0 (so scoring always terminates).
 */
export function loadGbdtModel(json: unknown): GbdtModel {
  if (!isRecord(json)) invalid('document must be an object');

  if (json['format'] !== GBDT_FORMAT) {
    invalid(`format must be "${GBDT_FORMAT}", got ${JSON.stringify(json['format'])}`);
  }
  if (json['objective'] !== 'multiclass') {
    invalid(`objective must be "multiclass", got ${JSON.stringify(json['objective'])}`);
  }

  const numClass = json['numClass'];
  if (typeof numClass !== 'number' || !Number.isInteger(numClass) || numClass < 1) {
    invalid(`numClass must be a positive integer, got ${String(numClass)}`);
  }

  const classes = requireArray(json['classes'], 'classes');
  classes.forEach((c, i) => {
    if (typeof c !== 'string') invalid(`classes[${i}] must be a string`);
  });
  if (classes.length !== numClass) {
    invalid(`numClass (${numClass}) must equal classes.length (${classes.length})`);
  }

  const featureNamesRaw = requireArray(json['featureNames'], 'featureNames');
  const seenNames = new Set<string>();
  featureNamesRaw.forEach((name, i) => {
    if (typeof name !== 'string') invalid(`featureNames[${i}] must be a string`);
    if (seenNames.has(name)) invalid(`featureNames contains duplicate "${name}"`);
    seenNames.add(name);
  });
  const featureNames = featureNamesRaw as readonly string[];
  const featureCount = featureNames.length;

  const meta = json['meta'];
  if (!isRecord(meta)) invalid('meta must be an object');
  if (typeof meta['trainedAt'] !== 'string') invalid('meta.trainedAt must be a string');
  const initScore = new Float64Array(numClass);
  if (meta['initScore'] !== undefined) {
    const init = requireArray(meta['initScore'], 'meta.initScore');
    if (init.length !== numClass) {
      invalid(`meta.initScore length (${init.length}) must equal numClass (${numClass})`);
    }
    init.forEach((x, k) => {
      initScore[k] = requireFinite(x, `meta.initScore[${k}]`);
    });
  }

  const treesRaw = requireArray(json['trees'], 'trees');
  if (meta['numTrees'] !== treesRaw.length) {
    invalid(`meta.numTrees (${String(meta['numTrees'])}) must equal trees.length (${treesRaw.length})`);
  }

  const trees = treesRaw.map((raw, t) => compileTree(raw, t, numClass, featureCount));

  return {
    format: GBDT_FORMAT,
    objective: 'multiclass',
    numClass,
    classes: classes as readonly string[],
    featureNames,
    meta: meta as unknown as GbdtMeta,
    initScore,
    trees,
  };
}

function compileTree(
  raw: unknown,
  t: number,
  numClass: number,
  featureCount: number,
): GbdtCompiledTree {
  const where = `trees[${t}]`;
  if (!isRecord(raw)) invalid(`${where} must be an object`);

  const classIndex = requireIndex(raw['classIndex'], numClass, `${where}.classIndex`);

  const split = requireArray(raw['split'], `${where}.split`);
  const n = split.length;
  const threshold = requireArray(raw['threshold'], `${where}.threshold`);
  const defaultLeft = requireArray(raw['defaultLeft'], `${where}.defaultLeft`);
  const left = requireArray(raw['left'], `${where}.left`);
  const right = requireArray(raw['right'], `${where}.right`);
  const leafValue = requireArray(raw['leafValue'], `${where}.leafValue`);

  if (threshold.length !== n) invalid(`${where}.threshold length must be ${n}, got ${threshold.length}`);
  if (defaultLeft.length !== n) invalid(`${where}.defaultLeft length must be ${n}, got ${defaultLeft.length}`);
  if (left.length !== n) invalid(`${where}.left length must be ${n}, got ${left.length}`);
  if (right.length !== n) invalid(`${where}.right length must be ${n}, got ${right.length}`);
  // A binary tree with n internal nodes has exactly n + 1 leaves. A single-leaf
  // tree (n = 0) carries exactly one value.
  if (leafValue.length !== n + 1) {
    invalid(`${where}.leafValue length must be ${n + 1} (split.length + 1), got ${leafValue.length}`);
  }

  const splitArr = new Int32Array(n);
  const thresholdArr = new Float64Array(n);
  const defaultLeftArr = new Uint8Array(n);
  const leftArr = new Int32Array(n);
  const rightArr = new Int32Array(n);
  const leafArr = new Float64Array(n + 1);

  for (let i = 0; i < n; i++) {
    splitArr[i] = requireIndex(split[i], featureCount, `${where}.split[${i}] (feature index)`);
    thresholdArr[i] = requireFinite(threshold[i], `${where}.threshold[${i}]`);
    const dl = defaultLeft[i];
    if (dl !== 0 && dl !== 1) invalid(`${where}.defaultLeft[${i}] must be 0 or 1, got ${String(dl)}`);
    defaultLeftArr[i] = dl;
    leftArr[i] = validateChild(left[i], n, `${where}.left[${i}]`);
    rightArr[i] = validateChild(right[i], n, `${where}.right[${i}]`);
  }
  for (let k = 0; k <= n; k++) {
    leafArr[k] = requireFinite(leafValue[k], `${where}.leafValue[${k}]`);
  }

  checkTreeStructure(leftArr, rightArr, n, where);

  return {
    classIndex,
    split: splitArr,
    threshold: thresholdArr,
    defaultLeft: defaultLeftArr,
    left: leftArr,
    right: rightArr,
    leafValue: leafArr,
  };
}

/** A child is either an internal node in [0, n) or a leaf encoded as ~leafIndex in [~n, -1]. */
function validateChild(value: unknown, n: number, where: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    invalid(`${where} must be an integer, got ${String(value)}`);
  }
  if (value >= 0) {
    if (value >= n) invalid(`${where} internal index ${value} out of range [0, ${n})`);
  } else if (-value - 1 > n) {
    invalid(`${where} leaf index ${-value - 1} out of range [0, ${n + 1})`);
  }
  return value;
}

/**
 * Confirms the child arrays describe a tree rooted at node 0: every internal
 * node except the root is referenced exactly once, every leaf exactly once, and
 * nothing is unreachable. This rules out cycles, so scoring always terminates.
 */
function checkTreeStructure(left: Int32Array, right: Int32Array, n: number, where: string): void {
  if (n === 0) return;
  const internalSeen = new Uint8Array(n);
  const leafSeen = new Uint8Array(n + 1);
  internalSeen[0] = 1;
  const stack: number[] = [0];
  let visited = 1;
  while (stack.length > 0) {
    const node = stack.pop() as number;
    for (const child of [left[node] as number, right[node] as number]) {
      if (child >= 0) {
        if (internalSeen[child] === 1) invalid(`${where} internal node ${child} is referenced more than once`);
        internalSeen[child] = 1;
        visited++;
        stack.push(child);
      } else {
        const leaf = -child - 1;
        if (leafSeen[leaf] === 1) invalid(`${where} leaf ${leaf} is referenced more than once`);
        leafSeen[leaf] = 1;
      }
    }
  }
  if (visited !== n) invalid(`${where} has ${n - visited} unreachable internal node(s)`);
  for (let k = 0; k <= n; k++) {
    if (leafSeen[k] !== 1) invalid(`${where} leaf ${k} is unreachable`);
  }
}

/**
 * Maps a named feature record onto the model's feature order. Missing keys,
 * null and undefined become NaN (routed by each node's `defaultLeft`).
 * Pass `out` to reuse a buffer across rows and avoid allocation.
 */
export function featuresToVector(
  model: GbdtModel,
  record: Readonly<Record<string, number | null | undefined>>,
  out?: Float64Array,
): Float64Array {
  const names = model.featureNames;
  const vec = out ?? new Float64Array(names.length);
  if (vec.length !== names.length) {
    throw new RangeError(`featuresToVector: out length ${vec.length} must equal featureNames length ${names.length}`);
  }
  for (let i = 0; i < names.length; i++) {
    const name = names[i] as string;
    const v = Object.hasOwn(record, name) ? record[name] : undefined;
    vec[i] = typeof v === 'number' ? v : NaN;
  }
  return vec;
}

/**
 * Raw (pre-softmax) class scores for a feature vector in model feature order.
 * Pass `out` (length `numClass`) to reuse a buffer.
 */
export function scoreRaw(model: GbdtModel, vec: Float64Array, out?: Float64Array): Float64Array {
  const K = model.numClass;
  if (vec.length !== model.featureNames.length) {
    throw new RangeError(`scoreRaw: vector length ${vec.length} must equal featureNames length ${model.featureNames.length}`);
  }
  const raw = out ?? new Float64Array(K);
  if (raw.length !== K) throw new RangeError(`scoreRaw: out length ${raw.length} must equal numClass ${K}`);
  raw.set(model.initScore);

  const trees = model.trees;
  for (let t = 0; t < trees.length; t++) {
    const tr = trees[t] as GbdtCompiledTree;
    let leaf: number;
    if (tr.split.length === 0) {
      leaf = tr.leafValue[0] as number;
    } else {
      const split = tr.split;
      const threshold = tr.threshold;
      const defaultLeft = tr.defaultLeft;
      const left = tr.left;
      const right = tr.right;
      let node = 0;
      let child: number;
      for (;;) {
        const v = vec[split[node] as number] as number;
        const goLeft = v !== v ? defaultLeft[node] === 1 : v <= (threshold[node] as number);
        child = goLeft ? (left[node] as number) : (right[node] as number);
        if (child < 0) break;
        node = child;
      }
      leaf = tr.leafValue[-child - 1] as number;
    }
    raw[tr.classIndex] = (raw[tr.classIndex] as number) + leaf;
  }
  return raw;
}

/**
 * Class probabilities via numerically stable softmax. Pass `out` (length
 * `numClass`) to reuse a buffer; it is scored into and normalized in place.
 */
export function predictProba(model: GbdtModel, vec: Float64Array, out?: Float64Array): Float64Array {
  const probs = scoreRaw(model, vec, out);
  let max = -Infinity;
  for (let k = 0; k < probs.length; k++) {
    const x = probs[k] as number;
    if (x > max) max = x;
  }
  let sum = 0;
  for (let k = 0; k < probs.length; k++) {
    const e = Math.exp((probs[k] as number) - max);
    probs[k] = e;
    sum += e;
  }
  for (let k = 0; k < probs.length; k++) probs[k] = (probs[k] as number) / sum;
  return probs;
}

/** Most probable class label with its probability and the full distribution. Ties go to the lower class index. */
export function predict(model: GbdtModel, vec: Float64Array): GbdtPrediction {
  const probs = predictProba(model, vec);
  let best = 0;
  for (let k = 1; k < probs.length; k++) {
    if ((probs[k] as number) > (probs[best] as number)) best = k;
  }
  return {
    label: model.classes[best] as string,
    prob: probs[best] as number,
    probs,
  };
}
