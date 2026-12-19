"""Score trained checkpoints (seed*.pt) on another npz with the CHECKPOINT's own normalisation / char vocabulary.

  score_ckpt.py --run runs/r2_text_d128 --data data_v4s.npz --out runs3/shipped_d128 [--splits 1 2]
-> out/seed*.npz with val_rows/val_lp/test_rows/test_lp (split 1 / split 2 rows of the new npz; `--splits 2` writes test only).
Used to apply the shipped sequence model (trained on splits-v3 TRAIN) to the splits-v4 rows and to the PMC stress set.
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import torch

import seqlib as S


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", type=Path, required=True)
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--splits", type=int, nargs="+", default=[1, 2])
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    for f in sorted(a.run.glob("seed*.pt")):
        ck = torch.load(f, map_location=S.DEV, weights_only=False)
        c = S.Cfg(**ck["cfg"])
        D = S.load_data(a.data, norm=ck["norm"], relsize=bool(ck["norm"].get("relsize")), doctype=bool(ck["norm"].get("doctype")), page_flag=ck["norm"].get("pageFlag", True))
        assert D.n_feat == ck["n_feat"], (D.n_feat, ck["n_feat"])
        net = S.SeqNet(ck["n_feat"], ck["vocab"], c).to(S.DEV)
        net.load_state_dict(ck["state"])
        out = {}
        for sp in a.splits:
            rows, lp = S.predict_logits(net, D, sp, c.window)
            nm = {1: "val", 2: "test"}[sp]
            out[nm + "_rows"], out[nm + "_lp"] = rows, lp.astype(np.float16)
        np.savez_compressed(a.out / f.with_suffix(".npz").name, **out)
        print(f.name, {k: v.shape for k, v in out.items()}, flush=True)


if __name__ == "__main__":
    main()
