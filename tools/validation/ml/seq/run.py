"""Train/evaluate one sequence-model config, 1..n seeds; saves TEST/VAL log-probs per seed.

  run.py --name gru_feat --arch gru --window 128 [--text] [--stack scores.npz] --seeds 1 2 3
"""
from __future__ import annotations

import argparse
import json
import time
from dataclasses import asdict
from pathlib import Path

import numpy as np
import torch

import seqlib as S


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, default=Path.home() / "odv-ml-work/seq/data.npz")
    ap.add_argument("--out", type=Path, default=Path.home() / "odv-ml-work/seq/runs")
    ap.add_argument("--name", required=True)
    ap.add_argument("--doctype", action="store_true", help="add paper/report/thesis flags from doc_pageCount")
    ap.add_argument("--arch", default="gru", choices=["gru", "tf", "mlp"])
    ap.add_argument("--d", type=int, default=96)
    ap.add_argument("--layers", type=int, default=2)
    ap.add_argument("--window", type=int, default=128)
    ap.add_argument("--text", action="store_true")
    ap.add_argument("--stack", type=Path)
    ap.add_argument("--distill", type=float, default=0.0, help="soft-target weight; teacher = --stack scores (not used as input)")
    ap.add_argument("--drop", type=float, default=0.2)
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--epochs", type=int, default=40)
    ap.add_argument("--sched", default="onecycle", choices=["onecycle", "plateau"])
    ap.add_argument("--patience", type=int, default=8)
    ap.add_argument("--max-minutes", type=float, default=30.0)
    ap.add_argument("--y-key", default="y", help="label array of the npz used for TRAIN/early-stop (y | y_audit)")
    ap.add_argument("--strip", type=float, default=0.0, help="P(doc unnumbered) per epoch: strip heading numbering (text + features)")
    ap.add_argument("--numdrop", type=float, default=0.0, help="label-blind numbering dropout probability per numbered line")
    ap.add_argument("--up-unnum", type=float, default=1.0, help="loss multiplier for unnumbered (and stripped) heading lines")
    ap.add_argument("--relsize", action="store_true", help="append the large-relative-to-body features")
    ap.add_argument("--hard", type=Path, help="oof_hard.py output: rows flagged as hard examples get loss weight --hard-w")
    ap.add_argument("--hard-w", type=float, default=3.0)
    ap.add_argument("--seeds", type=int, nargs="+", default=[1, 2, 3])
    a = ap.parse_args()
    D = S.load_data(a.data, a.stack, as_input=a.distill == 0, teacher=a.distill > 0, doctype=a.doctype, y_key=a.y_key, relsize=a.relsize)
    if a.hard:
        h = np.load(a.hard)
        w = np.ones(len(D.y), dtype=np.float32)
        w[h["rows"][h["hard"]]] = a.hard_w
        D.row_w = torch.from_numpy(w).to(S.DEV)
        print("hard rows", int(h["hard"].sum()), "weight", a.hard_w)
    od = a.out / a.name
    od.mkdir(parents=True, exist_ok=True)
    summary = []
    for seed in a.seeds:
        c = S.Cfg(arch=a.arch, d=a.d, layers=a.layers, window=a.window, use_text=a.text, drop=a.drop, lr=a.lr,
                  epochs=a.epochs, seed=seed, sched=a.sched, patience=a.patience, stack=a.stack is not None and a.distill == 0, distill=a.distill,
                  strip_p=a.strip, numdrop_p=a.numdrop, up_unnum=a.up_unnum, relsize=a.relsize)
        t0 = time.time()
        log = open(od / f"seed{seed}.log", "w")
        def lg(m):
            print(m, file=log, flush=True)
        net, best, nparam, hist = S.train_one(D, c, lg, a.max_minutes)
        out = {}
        for sp, nm in ((1, "val"), (2, "test")):
            rows, lp = S.predict_logits(net, D, sp, c.window)
            out[nm + "_rows"], out[nm + "_lp"] = rows, lp.astype(np.float16)
        np.savez_compressed(od / f"seed{seed}.npz", **out)
        torch.save({"cfg": asdict(c), "state": net.state_dict(), "norm": D.norm, "n_feat": D.n_feat, "vocab": D.vocab}, od / f"seed{seed}.pt")
        yt = D.y[torch.from_numpy(out["test_rows"]).to(S.DEV)].cpu().numpy()
        tm = S.macro_f1(yt, out["test_lp"].astype(np.float32).argmax(1))
        r = {"seed": seed, "val_macroF1": best, "test_macroF1": tm, "params": nparam, "epochs": len(hist), "sec": time.time() - t0}
        summary.append(r)
        print(a.name, json.dumps(r), flush=True)
    (od / "summary.json").write_text(json.dumps({"cfg": asdict(c), "runs": summary}, indent=1))


if __name__ == "__main__":
    main()
