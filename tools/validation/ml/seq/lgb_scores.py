"""LightGBM recipe-B scores on the cached npz: model-B test/val probabilities and grouped OOF train scores.

  lgb_scores.py --data data.npz --out scores_s42.npz --seed 42 [--rounds 48]

Same params / class-balanced weights (power 0.5) as train.py; val+test come from the model fit on all of TRAIN
(identical recipe to B3_s*), train rows get 5-fold document-grouped OOF probabilities (for stacking inputs).
Early stopping on VAL macro-F1 is replaced by a fixed round count (B3 stopped at 48) so the folds are comparable.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

import lightgbm as lgb
import numpy as np
from sklearn.model_selection import GroupKFold

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import NUM_CLASS  # noqa: E402
from dataset import balanced_sample_weights  # noqa: E402

PARAMS = {
    "objective": "multiclass", "num_class": NUM_CLASS, "metric": "multi_logloss", "boosting_type": "gbdt",
    "num_leaves": 15, "learning_rate": 0.08, "min_data_in_leaf": 8, "feature_fraction": 0.85, "lambda_l2": 1.0,
    "verbosity": -1, "zero_as_missing": False, "force_col_wise": True, "deterministic": True,
    "feature_pre_filter": False, "num_threads": 6,
}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--rounds", type=int, default=48)
    ap.add_argument("--folds", type=int, default=5)
    a = ap.parse_args()
    d = np.load(a.data)
    x, y, sp, doc = d["x"], d["y"].astype(np.int32), d["split"], d["doc"]
    params = {**PARAMS, "seed": a.seed}
    tr = np.where(sp == 0)[0]
    w = balanced_sample_weights(y[tr], power=0.5)
    out = np.zeros((len(y), NUM_CLASS), dtype=np.float32)
    full = lgb.train(params, lgb.Dataset(x[tr], label=y[tr], weight=w, free_raw_data=False), num_boost_round=a.rounds)
    other = np.where(sp != 0)[0]
    out[other] = full.predict(x[other])
    for tri, tei in GroupKFold(n_splits=a.folds).split(tr, groups=doc[tr]):
        b = lgb.train(params, lgb.Dataset(x[tr[tri]], label=y[tr[tri]], weight=w[tri], free_raw_data=False), num_boost_round=a.rounds)
        out[tr[tei]] = b.predict(x[tr[tei]])
    np.savez_compressed(a.out, proba=out)
    for s, nm in ((1, "val"), (2, "test")):
        m = sp == s
        p = out[m].argmax(1)
        yy = y[m]
        f1 = []
        for k in range(NUM_CLASS):
            sup, pr, tp = (yy == k).sum(), (p == k).sum(), ((yy == k) & (p == k)).sum()
            if sup:
                f1.append(2 * tp / (sup + pr))
        print(nm, "macro-F1", round(float(np.mean(f1)), 4))
    full.save_model(str(a.out.with_suffix(".txt")))


if __name__ == "__main__":
    main()
