"""Score fp16 / int8 weight-quantised copies of trained checkpoints on VAL/TEST (same sliding-window inference).

  run_quant.py --run runs/r2_text_d96 --modes fp16 int8   -> runs/r2_text_d96_{fp16,int8}/seed*.npz (+ summary.json)
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import torch

import seqlib as S
from quant import quantise


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, default=Path.home() / "odv-ml-work/seq/data.npz")
    ap.add_argument("--run", type=Path, required=True)
    ap.add_argument("--modes", nargs="+", default=["fp16", "int8"])
    a = ap.parse_args()
    D = S.load_data(a.data)
    for mode in a.modes:
        od = a.run.with_name(a.run.name + "_" + mode)
        od.mkdir(exist_ok=True)
        res = []
        for f in sorted(a.run.glob("seed*.pt")):
            ck = torch.load(f, map_location=S.DEV, weights_only=False)
            deq, blob, _ = quantise({k: v.cpu().numpy() for k, v in ck["state"].items()}, mode)
            c = S.Cfg(**ck["cfg"])
            net = S.SeqNet(ck["n_feat"], ck["vocab"], c).to(S.DEV)
            net.load_state_dict({k: torch.from_numpy(v) for k, v in deq.items()})
            out = {}
            for sp, nm in ((1, "val"), (2, "test")):
                rows, lp = S.predict_logits(net, D, sp, c.window)
                out[nm + "_rows"], out[nm + "_lp"] = rows, lp.astype(np.float16)
            np.savez_compressed(od / f.with_suffix(".npz").name, **out)
            y = D.y.cpu().numpy()
            r = {"seed": c.seed, "bytes": len(blob), "val_macroF1": S.macro_f1(y[out["val_rows"]], out["val_lp"].astype(np.float32).argmax(1)),
                 "test_macroF1": S.macro_f1(y[out["test_rows"]], out["test_lp"].astype(np.float32).argmax(1))}
            res.append(r)
            print(od.name, json.dumps(r), flush=True)
        (od / "summary.json").write_text(json.dumps({"cfg": ck["cfg"], "runs": res}, indent=1))


if __name__ == "__main__":
    main()
