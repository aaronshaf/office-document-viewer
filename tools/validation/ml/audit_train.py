"""Real-only recipe (train.py's own booster / weights / early stopping) on the numpy cache, one run per seed.

Same recipe as `train.py --train-sources roundtrip,latex` (outline_* excluded, num_leaves 15, 48 rounds, early stopping on
VAL, class-balanced weights power 0.5), but reads `audit_cache.py`'s npz instead of a 2 GB JSONL so it fits in ~3 GB.
`--labels v3|audit` picks the TRAIN/VAL labels; TEST probabilities are saved so they can be scored against either
TEST label set (frozen v3 / audited) by `audit_eval.py`.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import lightgbm as lgb
import numpy as np

import train as T
from classes import NUM_CLASS


def run(cache: Path, out: Path, labels: str, seed: int, threads: int, drop_kinds: frozenset[str] = frozenset(),
        gt_dir: Path | None = None, drop_unmatched: bool = False) -> dict:
    d = np.load(cache, allow_pickle=True)
    y_all = d["y" if labels == "v3" else "y_audit"].astype(np.int32)
    split = d["split"]
    x = d["x"]
    tr, va, te = (np.where(split == s)[0] for s in ("train", "val", "test"))
    if drop_kinds:  # diagnostic: drop whole documents of these types (see label_audit.doc_kind) from TRAIN and VAL
        from label_audit import load_doc_meta
        meta = load_doc_meta(gt_dir)
        gone = np.array([meta.get(str(x), {}).get("kind") in drop_kinds for x in d["doc"]])
        tr, va = tr[~gone[tr]], va[~gone[va]]
    if drop_unmatched:  # diagnostic: lines no GT block explains (`other` fallback) are unknown, not `other`
        m = d["matched" if labels == "v3" else "matched_audit"]
        tr, va = tr[m[tr] == 1], va[m[va] == 1]
    params = dict(T.DEFAULT_PARAMS)
    params.update(seed=seed, num_threads=threads)
    names = [str(n) for n in d["names"]]
    T.ACTIVE_WEIGHT_POWER = T.DEFAULT_WEIGHT_POWER
    booster = T.train_booster(x[tr], y_all[tr], x[va], y_all[va], names, params,
                              T.DEFAULT_NUM_BOOST_ROUND)
    n_iter = booster.best_iteration or booster.current_iteration()
    proba = np.asarray(booster.predict(x[te], num_iteration=n_iter), dtype=np.float32)
    out.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(out / "test-proba.npz", idx=te, proba=proba)
    booster.save_model(str(out / "model.txt"))
    info = {"labels": labels, "seed": seed, "bestIteration": int(n_iter), "nTrain": len(tr), "nVal": len(va), "nTest": len(te)}
    (out / "run.json").write_text(json.dumps(info) + "\n")
    return info


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--labels", choices=("v3", "audit"), required=True)
    ap.add_argument("--seeds", default="42,1,2")
    ap.add_argument("--threads", type=int, default=6)
    ap.add_argument("--drop-kinds", default="", help="diagnostic: comma list of doc kinds removed from TRAIN/VAL (e.g. thesis/book)")
    ap.add_argument("--gt-dir", type=Path)
    ap.add_argument("--tag", default="")
    ap.add_argument("--drop-unmatched", action="store_true")
    a = ap.parse_args()
    for s in a.seeds.split(","):
        print(run(a.cache, a.out / f"{a.labels}{a.tag}_s{s}", a.labels, int(s), a.threads,
                  frozenset(k for k in a.drop_kinds.split(",") if k), a.gt_dir, a.drop_unmatched), flush=True)
