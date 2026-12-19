"""Hard-example mining for TRAIN: K-fold (by document) out-of-fold predictions of the baseline BiGRU+text, then flag GT heading lines
the OOF model does NOT call a heading (demoted / missed). `run.py --hard OUT --hard-w W` multiplies their loss weight.

  oof_hard.py --data data_v4s.npz --out runs/oof_hard.npz [--folds 3] [--d 128] [--y-key y]
Each fold model: same recipe as the baselines (plateau, patience 12, early stop on the REAL VAL split), seed 1, trained on the other folds
only; the held-out fold's TRAIN documents are scored with it. Output: rows (TRAIN row ids), p_head (OOF P(any heading)), hard (bool),
numbered (bool), plus a mining summary printed (hard rate by numbered / unnumbered).
"""
from __future__ import annotations

import argparse
import hashlib
from pathlib import Path

import numpy as np
import torch

import seqlib as S


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--folds", type=int, default=3)
    ap.add_argument("--d", type=int, default=128)
    ap.add_argument("--y-key", default="y")
    ap.add_argument("--max-minutes", type=float, default=25.0)
    ap.add_argument("--thresh", type=float, default=0.5, help="hard = GT heading with OOF P(heading) below this")
    a = ap.parse_args()
    D = S.load_data(a.data, y_key=a.y_key)
    names = np.load(a.data)["docnames"]
    fold_of_doc = np.array([int(hashlib.sha256(str(n).encode()).hexdigest(), 16) % a.folds for n in names])
    row_fold = fold_of_doc[D.doc]
    tr = np.flatnonzero(D.split == 0)
    orig = D.split.copy()
    p_head = np.zeros(len(tr), dtype=np.float32)
    for k in range(a.folds):
        D.split = orig.copy()
        D.split[(orig == 0) & (row_fold == k)] = 3  # held out, never trained on
        c = S.Cfg(arch="gru", d=a.d, layers=2, use_text=True, window=128, epochs=150, patience=12, sched="plateau", seed=1)
        net, best, _, hist = S.train_one(D, c, lambda m: None, a.max_minutes)
        rows, lp = S.predict_logits(net, D, 3, 128)
        pos = np.searchsorted(tr, rows)
        p_head[pos] = np.exp(lp[:, 1:7]).sum(1)
        print(f"fold {k}: val macro {best:.4f}, {len(hist)} epochs, {len(rows)} OOF rows", flush=True)
    y = D.y.cpu().numpy()[tr]
    nl = np.load(a.data)["numlen"][tr]
    gh = (y >= 1) & (y <= 6)
    hard = gh & (p_head < a.thresh)
    np.savez_compressed(a.out, rows=tr, p_head=p_head, hard=hard, numbered=nl > 0)
    for nm, m in (("numbered", nl > 0), ("unnumbered", nl == 0)):
        print(f"{nm}: GT headings {int((gh & m).sum())}, hard (OOF demoted) {int((hard & m).sum())} = {100 * (hard & m).sum() / max((gh & m).sum(), 1):.1f}%")


if __name__ == "__main__":
    main()
