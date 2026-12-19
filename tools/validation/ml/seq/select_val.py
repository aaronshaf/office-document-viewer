"""Variant selection on VAL ONLY (never TEST): score = mean of the seed-mean VAL macro-F1 on the ORIGINAL VAL documents and on the
numbering-STRIPPED copy of the same VAL documents (`make_stress.py`; section numbers removed from every numbered GT heading).
Rationale: the failure under study is dependence on heading numbers; a variant must not trade ordinary VAL quality for robustness
(first term) nor keep the dependence (second term). The labels are the run's own training labels (`--y-key`).

  select_val.py --data data_v4s.npz --runs runs --family A B C ... [--y-key y]
`runs/<name>` must hold seed*.npz (val_lp) and `runs/<name>_stripval/seed*.npz` (`score_ckpt.py --splits 1` on the stripped npz).
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np

import sys
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import NUM_CLASS  # noqa: E402


def f1s(y, p):
    cm = np.bincount(y * NUM_CLASS + p, minlength=NUM_CLASS**2).reshape(NUM_CLASS, NUM_CLASS)
    sup, pr, tp = cm.sum(1), cm.sum(0), np.diag(cm)
    f = 2 * tp / np.maximum(sup + pr, 1)
    h = slice(1, 7)
    return float(f[sup > 0].mean()), float(2 * cm[h, h].sum() / max(sup[h].sum() + pr[h].sum(), 1))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--runs", type=Path, required=True)
    ap.add_argument("--family", nargs="+", required=True)
    ap.add_argument("--y-key", default="y")
    a = ap.parse_args()
    d = np.load(a.data)
    y = d[a.y_key].astype(int)
    out = []
    for name in a.family:
        r = {}
        for tag, dd in (("orig", a.runs / name), ("strip", a.runs / f"{name}_stripval")):
            ms, hs = [], []
            for f in sorted(dd.glob("seed*.npz")):
                z = np.load(f)
                m, h = f1s(y[z["val_rows"]], z["val_lp"].astype(np.float32).argmax(1))
                ms.append(m); hs.append(h)
            r[tag] = (np.mean(ms), np.std(ms), np.mean(hs), len(ms))
        out.append((name, r, (r["orig"][0] + r["strip"][0]) / 2))
    print("| variant | VAL macro (orig) | VAL macro (stripped) | VAL heading F1 (orig / stripped) | score = mean macro | seeds |\n|---|---|---|---|---|---|")
    for name, r, sc in out:
        print(f"| {name} | {r['orig'][0]:.4f} ±{r['orig'][1]:.4f} | {r['strip'][0]:.4f} ±{r['strip'][1]:.4f} | {r['orig'][2]:.3f} / {r['strip'][2]:.3f} | {sc:.4f} | {r['orig'][3]} |")
    best = max(out, key=lambda t: t[2])
    print(f"\nselected on VAL: **{best[0]}** (score {best[2]:.4f})")


if __name__ == "__main__":
    main()
