"""Out-of-fold predictions over real TRAIN+VAL docs only (grouped k-fold by document). TEST is never read."""
from __future__ import annotations

import argparse
from pathlib import Path

import lightgbm as lgb
import numpy as np
from sklearn.model_selection import GroupKFold

import train as T
from classes import NUM_CLASS
from dataset import balanced_sample_weights


def oof(cache: Path, out: Path, folds: int, threads: int, labels: str = "v3", seed: int = 42) -> None:
    d = np.load(cache, allow_pickle=True)
    keep = np.where(d["split"] != "test")[0]  # TEST rows are dropped here, before anything is fit
    x, y, docs = d["x"][keep], d["y" if labels == "v3" else "y_audit"][keep].astype(np.int32), d["doc"][keep]
    params = dict(T.DEFAULT_PARAMS)
    params.update(seed=seed, num_class=NUM_CLASS, objective="multiclass", zero_as_missing=False, num_threads=threads,
                  verbose=-1)
    params["num_leaves"] = min(T.DEFAULT_NUM_LEAVES, T.MAX_NUM_LEAVES)
    p = np.zeros((len(keep), NUM_CLASS), dtype=np.float32)
    fold = np.zeros(len(keep), dtype=np.int8)
    for fi, (tr, te) in enumerate(GroupKFold(n_splits=folds).split(x, y, groups=docs)):
        w = balanced_sample_weights(y[tr], power=T.DEFAULT_WEIGHT_POWER)
        b = lgb.train(params, lgb.Dataset(x[tr], label=y[tr], weight=w), num_boost_round=T.DEFAULT_NUM_BOOST_ROUND)
        p[te] = b.predict(x[te]); fold[te] = fi
        print(f"fold {fi}: {len(te)} rows", flush=True)
    np.savez_compressed(out, idx=keep, proba=p, fold=fold)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--folds", type=int, default=5)
    ap.add_argument("--threads", type=int, default=6)
    ap.add_argument("--labels", choices=("v3", "audit"), default="v3")
    a = ap.parse_args()
    oof(a.cache, a.out, a.folds, a.threads, a.labels)
