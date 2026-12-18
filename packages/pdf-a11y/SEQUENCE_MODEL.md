# Sequence line-role model (BiGRU + text) in `pdf-a11y` — implemented, OPT-IN (`?lineRoleModel=seq`), not the default

Status: **wired behind a flag, default OFF.** The shipped default stays the GBDT `model-line-role-v1`. Implementation:
`src/model/seqNet.ts` (container, int8 decode, char-CNN lookup tables, GRU, windows 128/64 + blend, time budget),
`src/model/sequenceLineRoles.ts` (second role provider: same `roles[page][line]` shape as `hybridLineRoles`, page-boundary flags
derived from the page index so `lineFeatures.ts` and the GBDT are untouched), `src/model/remoteSeqModel.ts` (fetch + sha256/size/
format checks), `applyLineRolesToStructure` (shared structure step). Release `model-line-role-seq-v1`, pointer
`tools/validation/ml/model-release-seq.json`, evidence `tools/validation/ml/RELEASE-model-line-role-seq-v1.md`. The text below is the original
design note (kept for the rationale); where it says "design only / not wired" it is superseded by this paragraph.

## Where it hooks

`applyLineRoleModel.ts` already splits the job in two:

1. `hybridLineRoles(doc, usable, options)` → `{ analysis, roles: LineRoleLabel[][] (page-major), linesChanged }`
2. the structure step in `applyLineRoleModel` that only consumes `roles` (demote / re-level / guarded promote).

The sequence model is a second *role provider* with the same output shape, so step 2 is reused unchanged:

```ts
// model/sequenceLineRoles.ts (new)
export interface SeqModel { cfg; norm; weights: Map<string, Float32Array>; featureNames: string[] }
export function sequenceLineRoles(doc: PdfA11yDocumentInput, model: SeqModel, options: PdfA11yOptions = {}): {
  analysis: ReturnType<typeof analyzeDocumentLineRoles>;
  roles: LineRoleLabel[][];            // argmax, same shape as hybridLineRoles().roles
  logProbs?: Float32Array;             // [nLines x 15], optional (hybrid thresholds / confidence)
};
```

`applyLineRoleModel(doc, result, usable)` takes either provider (`usable.kind: 'gbdt' | 'sequence'`); the viewer flag
(`?lineRoleModel=1`) and fall-back-to-heuristic-on-any-error behaviour stay as they are.

Per document:

1. `analysis = analyzeDocumentLineRoles(trainingView(doc))` (same training view: no author hints; the training dump was
   built on it, so `heur_*` and friends match).
2. For every visual line, page-major, in the order of `analysis.pageLines`: `computeLineFeatures(...)` →
   `featuresToVector(featureNames)` (the **same 68 columns** as the GBDT; `outline_*` excluded) → the numeric preprocessing and
   the two page-boundary flags of the input contract (`tools/validation/ml/seq/README.md` § Input contract).
3. Text ids: first 48 code points of the line text → char ids from the manifest vocabulary.
4. Windowing: windows of 128 lines, stride 64, triangular blend of per-line log-probs (exactly `seqlib.predict_logits`).
5. argmax → `LineRoleLabel`.

Not decided yet / needs data before wiring: whether to keep the heuristic-first hybrid policy (`combineRoles`; the
GBDT thresholds were tuned for tree probabilities and **not** re-tuned for the GRU: it wins as a plain argmax), and whether
paragraph promotion stays `off`.

## Loading and integrity

Mirror `remoteModel.ts`: pointer file in git (`modelVersion`, `releaseTag`, asset names, `sha256`, `sizeBytes`, `splitVersion`,
metrics), assets on a GitHub Release, `pnpm models:fetch` verifies size + sha256 and serves them same-origin. Asset =
`manifest.json` (cfg, norm, feature names, vocabulary, tensor table, ~10 KB) + `weights.int8.bin` (0.55 MB for the d=128
model, 0.32 MB for d=96, 0.15 MB for the 1-layer d=96). The browser decodes int8 rows × fp16 scale to `Float32Array` once at
load (≈ 2 MB RAM). No runtime dependency: the network is matmul + GRU gates + a char-CNN (see `gru_infer.mjs`, ~150 lines).
`onnxruntime-web` is the alternative (`export.py` writes a valid ONNX) but its WASM runtime is several MB, 10× the model.

## Execution budget (Worker, per 1,000 lines)

Measured with the unoptimised reference port, Node, single thread, `Float32Array` (`gru_infer.mjs`, char-CNN as a
precomputed embedding×conv lookup table, window of 128 lines, per line):

| model (int8 weights, decoded at load) | params | file | ms / line | s / 1,000 lines (stride 128) | s / 1,000 lines (stride 64, shipped blend) |
|---|---|---|---|---|---|
| 2-layer d=128 + text | 538k | 0.55 MB | 0.54 | 0.54 | 1.1 |
| 2-layer d=96 + text | 315k | 0.32 MB | 0.48 | 0.48 | 0.96 |
| 1-layer d=96 + text | 148k | 0.15 MB | 0.25 | 0.25 | 0.5 |

(A 20-page text PDF at ~50 lines/page is ≈ 1,000 lines; a 200-page thesis ≈ 10,000 lines → 5–11 s for d=128, so run it
chunked in a Worker and degrade progressively.) Cheap wins before WASM: skip stride overlap for the second half of very long
documents, cache char-CNN output per distinct line text (running headers repeat), and drop per-line padding work (most lines
are < 48 chars; the lookup-table CNN already skips pad positions). A WASM-SIMD f32 matvec kernel (the GRU is ~2/3 of the
remaining MACs) typically gives 3–4×, i.e. an estimated 0.15–0.35 s / 1,000 lines for d=128 at stride 64; not measured. Budget
proposal: ≤ 1.5 s per 1,000 lines in a Worker with no main-thread jank, time-boxed (abort ⇒ heuristic output, as today).

## Test plan when implementing

* Golden fixtures generated from Python for a handful of tiny documents: per-line feature vectors (checks that
  `computeLineFeatures` → preprocessing reproduces the Python tensors incl. missing flags and page flags), char ids, and log-probs
  (tolerance 1e-4 for int8 weights; the committed `tools/validation/ml/seq/fixtures/seq-parity.json` already pins the network
  maths for the JS port).
* A page-boundary test (flags) and a >128-line window test (blend), plus the quantised-vs-fp32 argmax agreement on a real
  document (measured on the TEST set: int8 vs fp32 argmax agreement 99.7% of lines, fp16 99.99%).
* Fall-back test: corrupt weights / wrong feature schema ⇒ heuristic output unchanged.

## Risks

* Label-set drift: the model is trained on the dump labeler's ground truth (22.5% unmatched `other` lines in 169-doc TEST);
  `other` / `formula` / `table_cell` gains partly reflect that, heading/list/caption/footnote gains do not.
* Text contract: the first 48 code points of the *dump* `text`; the TS `line.text` normalisation must match exactly
  (whitespace collapsing, ligature handling) — a golden fixture should cover it.
* The page-boundary flags are not in the GBDT feature schema; they are cheap but add to `LINE_FEATURE_SCHEMA_VERSION` handling.
