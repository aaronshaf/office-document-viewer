# PDF line-role classifier (LightGBM)

Trains a compact multiclass GBDT that labels each text line in a born-digital PDF
(`body`, headings, `list_item`, `caption`, …) for accessibility tagging.

Data, checkpoints, and `suspect-labels.jsonl` live in `~/odv-ml-work/` (outside
this repo). Only scripts, lockfile, this README, and the small parity fixtures
are committed.

## Setup

```bash
cd tools/validation/ml
uv sync
```

## Producing the dataset

```bash
# from the repo root; needs LibreOffice (soffice) and the cached round-trip corpus
bun tools/validation/src/a11y/runPdfA11yBench.ts --dump-features            # full round-trip set (~195 docs)
bun tools/validation/src/a11y/runPdfA11yBench.ts --dump-features --set=core # 12 core fixtures only
# -> tools/validation/.cache/ml/line-features.jsonl (+ .schema.json, .report.json); never commit these
```

The full set is the same candidate list (`collectRoundTripCandidates`) and huge-PDF filter the main PDF a11y
benchmark uses. Labels come from the DOCX/ODT ground truth, matched **per visual line**: each line inherits
the label of the GT block (heading / list item / footnote / table cell / paragraph / caption) that contains
its text (compact NFKC, ligature-expanded, hyphenation- and whitespace-insensitive containment, ties broken by a
monotone reading-order cursor). Standalone page numbers and header/footer text in the page margin bands are
`artifact`; TOC dot-leader lines are `body`; only lines no GT block can be associated with are `other`
(`matched: 0` in the JSONL, per-doc rate in `line-features.jsonl.report.json`).

Heading levels: GT levels are `Heading N` → `hN`. The pipeline (heuristic) uses `h1` for the document-title
tier, so when a document has a `Title`-style paragraph the labeler promotes it to `h1` and shifts the real
headings down one level, putting both columns on the same base. The report also records, per doc, the
benchmark `headingF1` of the real pipeline vs the one rebuilt from the dumped `heuristic` column (they must
agree: the column *is* the pipeline's output).

## Distributing the model (GitHub Releases, not git)

The exported `odv-gbdt-v1.json` (~465 KB) is **never committed** (the staged-file guard rejects
`odv-gbdt-v1*.json` / `line-role-*.json` and `apps/viewer/public/models/**`; tiny parity fixtures stay allowlisted).
Instead:

1. **Pointer** — [`model-release.json`](model-release.json) is the only thing in git: `modelVersion`, `releaseTag`
   (`model-line-role-vN`), `assetName`, `sha256`, `sizeBytes`, `schemaVersion`, `splitVersion`, parity + metric summary.
   It does not exist until the first publish; everything below degrades gracefully without it.
2. **Publish** (explicit, never automatic; always preview first):

   ```bash
   node tools/validation/src/models/publishLineRoleModel.mjs <run>/odv-gbdt-v1.json --dry-run
   node tools/validation/src/models/publishLineRoleModel.mjs <run>/odv-gbdt-v1.json --yes [--gzip] [--tag model-line-role-vN]
   ```

   It validates (format, `meta.schemaVersion`, size < 1 MB, `numTrees`), requires the trainer's sibling
   `metrics.json` (or `--metrics`) with `parity.ok == true` and `splitVersion`, hashes the file, runs
   `gh release create <next tag> <asset>` (tags are immutable; an existing tag is refused), then rewrites the
   pointer. Review and commit the pointer in a normal commit.
3. **Deploy** — `pnpm models:fetch` (run by `.github/workflows/pages.yml` before the build) downloads the asset,
   **verifies sha256 + size against the pointer (mismatch fails the build)**, and writes
   `apps/viewer/public/models/line-role-<modelVersion>.json` + `line-role.manifest.json`, so Pages serves it
   same-origin (release-asset downloads are not CORS-friendly). No pointer, or the asset 404s => it logs a warning
   and exits 0: heuristics stay active and `runtimeActive` stays `false`. Local cache: `tools/validation/.cache/models/`
   (gitignored, like `apps/viewer/public/models/`). `ODV_MODEL_FILE=<path>` verifies a local file instead of downloading.
4. **Runtime** — `loadGbdtModelFromUrl` / `loadGbdtModelFromManifest` (`@office-document-viewer/pdf-a11y`) re-verify
   size + sha256 + schema in the browser. The viewer only calls it behind an opt-in flag, **default OFF**
   (`?lineRoleModel=1` or `VITE_LINE_ROLE_MODEL=1`, `apps/viewer/src/lib/lineRoleModelLoader.ts`); enabling it loads and
   validates the model but does **not** change inference. Flipping `runtimeActive` is a separate, deliberate change.
5. **/status** — the model card shows release version, tag and sha256 prefix (with a link) once the pointer exists.

## Feature groups (iteration 2)

Computed in the shared TS fn (`lineFeatures.ts`), so dump time and inference match:

- document-level: `doc_bodySizePt`, `doc_pageCount`, `doc_minSizeRatio` / `doc_secondSizeRatio` (smallest two
  font-size tiers with >= 1% of characters), `doc_sizeTierCount`, `doc_headingTierCount` (distinct
  heading-candidate tiers: short non-sentence lines larger than body or all-bold), `doc_columnCount`,
  `doc_numberedShare`, `doc_page1AboveBodyFrac` (title-page signal), `doc_isFirstPage`.
- tier-relative: `sizeTierRank[FromBottom]`, `headingTierRank[FromBottom|Frac]`, `sizeRatioToLargestHeadingTier`.
- mono cues: `monoFraction`, `isMonoLine`, `prev_/next_isMono`.
- `outline_*` (PDF bookmarks): **not used in training.** The bench strips `/Outlines` from round-trip PDFs
  (`stripPdfAccessibilityTags`) because LibreOffice generates bookmarks from the very heading styles the GT is
  built from, so they would leak labels; the columns are constant in the dump and `train.py` drops them
  (`--exclude-features`, default `^outline_`). They are live at inference for real PDFs that carry bookmarks,
  but the model has never seen them there, so they are not in its `featureNames`.

## Hybrid policy

`packages/pdf-a11y/src/model/hybrid.ts` (`combineRoles`) mirrors `hybrid.py`: the heuristic role stands unless
the model's argmax clears a per-class probability; toggling heading-vs-not (`headingOverride`,
`headingDemote`) needs high confidence (>= 0.8). Thresholds are tuned on grouped-by-doc out-of-fold
predictions over train+val (`--hybrid-tune oof`, default; `val` = val split only; the first attempt on the 29-doc
val split overfit and lost to the heuristic on test headings), with a penalty whenever the hybrid's
level-agnostic heading F1 is below the heuristic's in any fold. They are exported in `meta.hybrid`
(`meta.schemaVersion` 2) and pinned to TS by `fixtures/hybrid-fixture.json`.

`compare_runs.py label=metrics.json ...` prints the heuristic / model / hybrid test table. Ablation flags:
`--exclude-features REGEX`, `--merge-code-into-other`.

## Splits and ablation (splitVersion 2)

`make_split.py` merges three `--dump-features` JSONLs into one file with a **fixed per-group hash split**
(`sha256(groupKey)`, append-only: a new document never moves an old one; `-odt` twins and all files of one
Zenodo record share a group; manifest in `splits/splits-v2.json`):

```bash
bun tools/validation/src/a11y/runPdfA11yBench.ts --dump-features=$W/ablate/synth.jsonl --set=synth    --gt-dir=$W/synth
bun tools/validation/src/a11y/runPdfA11yBench.ts --dump-features=$W/ablate/latex.jsonl --set=external --gt-dir=$W/latex
uv run python make_split.py --roundtrip $W/line-features.jsonl --synth $W/ablate/synth.jsonl \
  --latex $W/ablate/latex.jsonl --out $W/ablate/combined.jsonl --manifest splits/splits-v2.json
uv run python train.py --data $W/ablate/combined.jsonl --out $W/ablate/runs/B --train-sources roundtrip,latex
uv run python bootstrap_ci.py --data $W/ablate/combined.jsonl --run B=$W/ablate/runs/B ...
```

- TRAIN = all 500 synthetic docs + 60% of real (round-trip 102 docs, arXiv 105); VAL = 20% real (44 + 32 docs,
  early stopping and model/weight selection); TEST = 20% real (49 + 42 = 91 docs, 76k lines). Synthetic is never
  evaluated on. The "7 well-tagged real PDFs" are not in the local corpus cache, so `--tagged` (always TEST) was not used.
- `train.py --train-sources synth|roundtrip,latex|all --real-weight W`; hybrid thresholds are tuned on **real**
  out-of-fold rows only. `outline_*` stays excluded.
- Synthetic `code` blocks are tagged `role: other` by the generator; `externalGtCorpus.ts` now maps blocks that
  are in `codeBlocks` to `code` (1,994 synthetic code lines instead of 1).
- **Comparability break:** `model-status.json` carries `splitVersion` (history entries without it are version 1).
  Scores across versions are not comparable (new TEST is 2x larger and half arXiv; the heuristic itself moves
  from 0.419 to 0.349 macro-F1).

Results on the same TEST (heuristic macro-F1 0.349; heading = level-agnostic F1; real weight picked on VAL only;
single seed):

| run | macro-F1 | val macro-F1 | h1 | h2 | h3 | list | table_cell | caption | footnote | code | heading F1 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| heuristic | 0.349 | - | 0.327 | 0.573 | 0.530 | 0.717 | 0.000 | 0.019 | 0.655 | 0.721 | 0.668 |
| A synthetic only (model) | 0.282 | 0.259 | 0.369 | 0.562 | 0.431 | 0.476 | 0.000 | 0.081 | 0.000 | 0.610 | 0.525 |
| A hybrid | 0.375 | 0.338 | 0.335 | 0.579 | 0.529 | 0.718 | 0.000 | 0.071 | 0.762 | 0.665 | 0.668 |
| **B real only (model)** | **0.594** | **0.573** | 0.410 | 0.749 | 0.630 | 0.751 | 0.439 | 0.407 | 0.836 | 0.911 | 0.685 |
| B hybrid | 0.573 | 0.558 | 0.426 | 0.687 | 0.607 | 0.749 | 0.438 | 0.410 | 0.832 | 0.904 | 0.691 |
| C synth+real w=1 (model) | 0.446 | 0.530 | 0.414 | 0.643 | 0.570 | 0.742 | 0.387 | 0.320 | 0.668 | 0.033 | 0.657 |
| C w=3 (model) | 0.515 | 0.521 | 0.380 | 0.711 | 0.640 | 0.751 | 0.448 | 0.380 | 0.699 | 0.031 | 0.670 |
| C w=5 (model) | 0.511 | 0.513 | 0.389 | 0.715 | 0.647 | 0.752 | 0.437 | 0.397 | 0.719 | 0.030 | 0.700 |

Document-level paired bootstrap on TEST (300 resamples, `bootstrap_ci.py`): 95% intervals are about
+-0.04 on macro-F1 and +-0.06 on heading F1.

| system | macro-F1 | delta vs heuristic | heading F1 | delta vs heuristic |
|---|---|---|---|---|
| heuristic | 0.334 [0.286, 0.377] | - | 0.666 [0.603, 0.718] | - |
| A model | 0.271 | -0.063 (sig) | 0.528 | -0.138 (sig) |
| A hybrid | 0.362 | +0.028 (sig) | 0.666 | 0.000 |
| B model | 0.585 [0.543, 0.619] | +0.250 (sig) | 0.685 | +0.019 (n.s.) |
| B hybrid | 0.559 | +0.225 (sig) | 0.689 | +0.023 [+0.009, +0.039] (sig, small) |
| C w=1 / 3 / 5 model | 0.469 / 0.520 / 0.515 | +0.135 / +0.186 / +0.181 (sig) | 0.657 / 0.672 / 0.701 | n.s. |

Reading: (1) real data matters most - B beats A by ~0.3 macro-F1 (significant); synthetic-only is worse than the
heuristic on headings. (2) Adding synthetic to real did **not** help on this TEST (C < B on VAL and TEST; weights
1/3/5 are within noise of each other, w=1 is best on VAL). Largest damage is `code`: TEST code is 1,544 lines of
which 1,522 are one document, so `code`/macro-F1 are high-variance, but C predicts that document as `body` while B
gets it right - the synthetic code lines (line-numbered, different gutter) appear to teach a synthetic-specific cue.
(3) The macro-F1 gain over the heuristic is mostly classes the heuristic never emits (`table_cell`, `other`,
`formula`); level-agnostic heading F1 improves only +0.02 (n.s. for the model, marginally significant for the
hybrid), i.e. heading quality is roughly unchanged within noise. (4) Synthetic `table_cell` labels are nearly absent
(table lines merge several cells; the containment labeler cannot match them), so synthetic data teaches no tables.
Best by VAL macro-F1: B (real-only), exported as the `/status` model (465 KB, parity PASS; weights not committed,
`runtimeActive` stays false).

## Input contract

JSONL, one object per line:

```json
{
  "doc": "doc-id",
  "split": "train",
  "page": 1,
  "line": 0,
  "text": "Introduction",
  "label": "h1",
  "heuristic": "body",
  "features": {"font_size": 22.0, "is_bold": 1}
}
```

`split` is `train` | `val` | `test`. Documents must not appear in more than one
split. `label` and `heuristic` use this fixed class order (index = class id):

`body`, `h1`, `h2`, `h3`, `h4`, `h5`, `h6`, `list_item`, `caption`, `footnote`,
`artifact`, `table_cell`, `formula`, `other`, `code`

`code` (monospace blocks, label-set v2) is appended LAST because class ids are positional; the TS list is
`packages/pdf-a11y/src/model/lineRoleLabels.ts`. Its GT comes from the benchmark's code-block ground truth
(`A11yBodyBlock.kind === 'code'`, mono-font styles in the source DOCX/ODT); the heuristic emits it for
monospace-run code blocks.

Optional sidecar `<file>.schema.json` may list `featureNames`. The trainer
derives the feature list from the data (sorted) and stores it in the model.

## Commands

Synthetic smoke test (no real PDFs required):

```bash
cd tools/validation/ml
uv sync

uv run python make_synthetic.py \
  --out ~/odv-ml-work/synthetic.jsonl

uv run python train.py \
  --data ~/odv-ml-work/synthetic.jsonl \
  --out ~/odv-ml-work/run \
  --work-dir ~/odv-ml-work \
  --emit-fixtures ./fixtures
```

Optional Optuna search (N trials, maximize val macro-F1) and/or retrain on the
top-K gain features:

```bash
uv run python train.py \
  --data ~/odv-ml-work/synthetic.jsonl \
  --out ~/odv-ml-work/run-tuned \
  --work-dir ~/odv-ml-work \
  --tune 20 \
  --prune-features 12
```

Score rows with the exported JSON (no LightGBM):

```bash
uv run python score_export.py \
  --model ~/odv-ml-work/run/odv-gbdt-v1.json \
  --data ~/odv-ml-work/synthetic.jsonl \
  --split test \
  --out ~/odv-ml-work/run/preds.jsonl
```

`train.py` checks that `score_export` probabilities match LightGBM `predict` (same iteration count) to `1e-5`
on the full test split plus a seeded sample of train/val rows, and **exits non-zero (no fixtures written)** if
it does not. Regression test for the exporter: `uv run python test_export_parity.py`.

Export exactness: split thresholds are written at full float64 precision. (Rounding them to 6 significant
digits broke parity on real data — thresholds are midpoints between adjacent training values.) Nodes whose
`missing_type` is `None` are exported with `defaultLeft = (0 <= threshold)` because LightGBM maps NaN to 0.0
there.

## Outputs

| Path | Committed? |
| --- | --- |
| `--out/odv-gbdt-v1.json` | no (work dir) |
| `--out/model.txt` | no |
| `--out/metrics.json` | no |
| `--work-dir/suspect-labels.jsonl` | no |
| `fixtures/parity-model.json` | yes (< 200 KB) |
| `fixtures/parity-fixture.json` | yes (≤ 50 rows) |

`metrics.json` has per-class precision/recall/F1 for the model and the
`heuristic` baseline, macro-F1, confusion matrix, and gain importances.

Label-noise report: lines where the model predicts a *different* class with
probability > 0.9, top 200, written to `suspect-labels.jsonl`.

## Export format `odv-gbdt-v1`

Numerical splits only. Walk left when `value <= threshold`. Null/NaN goes left
iff `defaultLeft == 1`. Child `>= 0` is an internal node; child `< 0` is a leaf
encoded as `~leafIndex` (`-(leaf+1)`). Raw score for class `k` is
`initScore[k] + sum(leafValue)` over that class's trees; probabilities are
softmax.

The TypeScript scorer should consume `fixtures/parity-model.json` against
`fixtures/parity-fixture.json` (`expected` is the probability vector).
