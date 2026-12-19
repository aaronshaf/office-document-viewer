"""Minimal lexical-feature LightGBM (recipe B + the dump's `lex_*`/`txt_*` text features) on a `prep.py` npz built from
the ml/textfeat dump. Same params / class weights / early stopping on VAL macro-F1 as train.py. Saves per-seed TEST/VAL
probabilities in the evaluate.py `seed*.npz` format (log-probs) so it is a normal `--sys` there.

  lgb_lex.py --data data_lex.npz --out runs/lgb_lex --seeds 42 1 2 [--exclude REGEX]   (--exclude '^(lex_|txt_)' = B)
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

import lightgbm as lgb
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import NUM_CLASS  # noqa: E402
from dataset import balanced_sample_weights  # noqa: E402
from lgb_scores import PARAMS  # noqa: E402


def mf1(y, p):
    cm = np.bincount(y * NUM_CLASS + p, minlength=NUM_CLASS**2).reshape(NUM_CLASS, NUM_CLASS)
    sup, pr, tp = cm.sum(1), cm.sum(0), np.diag(cm)
    return float((2 * tp / np.maximum(sup + pr, 1))[sup > 0].mean())


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--seeds", type=int, nargs="+", default=[42, 1, 2])
    ap.add_argument("--exclude", default="")
    ap.add_argument("--y-key", default="y")
    ap.add_argument("--threads", type=int, default=5)
    a = ap.parse_args()
    d = np.load(a.data)
    names = [str(n) for n in d["names"]]
    keep = [i for i, n in enumerate(names) if not (a.exclude and re.search(a.exclude, n))]
    print(len(keep), "features,", sum(n.startswith(("lex_", "txt_")) for n in np.array(names)[keep]), "lexical")
    x, y, sp = d["x"][:, keep], d[a.y_key].astype(np.int32), d["split"]
    tr, va, te = (np.flatnonzero(sp == k) for k in (0, 1, 2))
    wt, wv = balanced_sample_weights(y[tr], power=0.5), balanced_sample_weights(y[va], power=0.5)

    def feval(preds, ds):
        p = preds.reshape(len(ds.get_label()), NUM_CLASS) if preds.ndim == 1 else preds
        if preds.ndim == 1:
            p = preds.reshape(NUM_CLASS, -1).T
        return "macro_f1", mf1(ds.get_label().astype(int), p.argmax(1)), True

    a.out.mkdir(parents=True, exist_ok=True)
    for seed in a.seeds:
        ds = lgb.Dataset(x[tr], label=y[tr], weight=wt, free_raw_data=False)
        dv = lgb.Dataset(x[va], label=y[va], weight=wv, reference=ds, free_raw_data=False)
        b = lgb.train({**PARAMS, "seed": seed, "num_threads": a.threads}, ds, 400, valid_sets=[dv], feval=feval,
                      callbacks=[lgb.early_stopping(12, verbose=False), lgb.log_evaluation(0)])
        pv, pt = b.predict(x[va]), b.predict(x[te])
        print(f"seed {seed}: best_iter {b.best_iteration} val {mf1(y[va], pv.argmax(1)):.4f} test {mf1(y[te], pt.argmax(1)):.4f}", flush=True)
        np.savez_compressed(a.out / f"seed{seed}.npz", val_rows=va, val_lp=np.log(np.clip(pv, 1e-6, 1)).astype(np.float16),
                            test_rows=te, test_lp=np.log(np.clip(pt, 1e-6, 1)).astype(np.float16))
        b.save_model(str(a.out / f"seed{seed}.txt"))


if __name__ == "__main__":
    main()
