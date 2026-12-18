"""Pick the Viterbi transition weight alpha on VAL (macro-F1) for a run directory, report TEST once.

  decode_eval.py --data data.npz --run runs/NAME [--alphas 0 .25 .5 1 2]
Writes viterbi_seedN.npz (test_rows, test_pred) for evaluate.py-style analysis.
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np

import seqlib as S
from decode import pmi_matrix, viterbi_docs


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--run", type=Path, required=True)
    ap.add_argument("--alphas", type=float, nargs="+", default=[0, 0.25, 0.5, 1.0, 2.0])
    a = ap.parse_args()
    d = np.load(a.data)
    y, doc, sp = d["y"].astype(int), d["doc"], d["split"]
    pmi = pmi_matrix(y, doc, sp == 0)
    for f in sorted(a.run.glob("seed*.npz")):
        z = np.load(f)
        vr, tr = z["val_rows"], z["test_rows"]
        vs = {al: S.macro_f1(y[vr], viterbi_docs(z["val_lp"].astype(np.float32), doc[vr], pmi, al)) for al in a.alphas}
        best = max(vs, key=vs.get)
        tp = viterbi_docs(z["test_lp"].astype(np.float32), doc[tr], pmi, best)
        t0 = S.macro_f1(y[tr], z["test_lp"].astype(np.float32).argmax(1))
        print(f"{f.name}: val " + " ".join(f"a={k}:{v:.4f}" for k, v in vs.items()) + f" | alpha*={best} test {t0:.4f} -> {S.macro_f1(y[tr], tp):.4f}")
        np.savez_compressed(f.with_name("viterbi_" + f.name), test_rows=tr, test_pred=tp, alpha=best)


if __name__ == "__main__":
    main()
