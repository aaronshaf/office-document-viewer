"""'Unnumbered-heading stress' variant of the splits-v4 npz (DIAGNOSTIC ONLY, never used for training or selection).

  make_stress.py --data data_v4s.npz --out data_v4s_strip.npz
In every VAL/TEST document the section number is removed from every numbered ground-truth HEADING line: the char ids lose the
number token, startsWithNumbering -> 0, numberingDepth -> NaN, and doc_numberedShare is lowered by the stripped fraction. Everything else
(fonts, positions, labels, the heuristic's own class) is unchanged, so a model that relied on "1.2 " to call a line a heading shows up as a drop.
The heuristic's class (`h`, heur_* columns) cannot be recomputed here and still saw the numbers: heuristic rows of this set are optimistic.
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    a = ap.parse_args()
    d = dict(np.load(a.data))
    names = [str(n) for n in d["names"]]
    y, nl, sp, doc = d["y"].astype(int), d["numlen"].astype(int), d["split"], d["doc"]
    sel = (sp > 0) & (y >= 1) & (y <= 6) & (nl > 0)
    x, t = d["x"].copy(), d["txt"].copy()
    x[sel, names.index("startsWithNumbering")] = 0
    x[sel, names.index("numberingDepth")] = np.nan
    cnt = np.bincount(doc).clip(min=1)
    frac = (np.bincount(doc, weights=sel.astype(float)) / cnt)[doc]
    c = names.index("doc_numberedShare")
    x[(sp > 0), c] = np.maximum(0, x[(sp > 0), c] - frac[(sp > 0)])
    for i in np.flatnonzero(sel):
        n = nl[i]
        t[i, :-n] = d["txt"][i, n:]
        t[i, -n:] = 0
    d["x"], d["txt"] = x, t
    d["numlen"] = np.where(sel, 0, d["numlen"]).astype(d["numlen"].dtype)
    np.savez_compressed(a.out, **d)
    print("stripped heading lines:", int(sel.sum()), "of", int(((sp > 0) & (y >= 1) & (y <= 6)).sum()), "VAL+TEST GT headings")


if __name__ == "__main__":
    main()
