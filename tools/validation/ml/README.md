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
`artifact`, `table_cell`, `formula`, `other`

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

`train.py` already checks that `score_export` probabilities match LightGBM
`predict_proba` to `1e-5` on the test split.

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
