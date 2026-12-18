"""Real-data parity artefact for gru_infer.mjs --check-window: one TEST window scored by the *quantised* torch model.

  window_parity.py --ckpt runs/NAME/seed1.pt --mode int8 --data data.npz --out dir     (dir gets manifest.json, weights, window.json)
Then: node gru_infer.mjs --check-window dir dir/window.json     (window.json holds corpus text ids: do not commit)
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

import numpy as np
import torch

import seqlib as S
from quant import quantise


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", type=Path, required=True)
    ap.add_argument("--mode", required=True)
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--lines", type=int, default=128)
    a = ap.parse_args()
    subprocess.run([sys.executable, str(Path(__file__).parent / "quant.py"), "--ckpt", str(a.ckpt), "--mode", a.mode, "--out", str(a.out)], check=True)
    ck = torch.load(a.ckpt, map_location="cpu", weights_only=False)
    deq, _, _ = quantise({k: v.numpy() for k, v in ck["state"].items()}, a.mode)
    c = S.Cfg(**ck["cfg"])
    net = S.SeqNet(ck["n_feat"], ck["vocab"], c).eval()
    net.load_state_dict({k: torch.from_numpy(v) for k, v in deq.items()})
    D = S.load_data(a.data, doctype=bool(ck["norm"].get("doctype")))
    did = int(np.unique(D.doc[D.split == 2])[2])
    s, e = D.docs[did]
    e = min(e, s + a.lines)
    x, t = D.x[s:e].cpu(), D.txt[s:e].cpu()
    with torch.no_grad():
        lp = torch.log_softmax(net(x[None], t[None], torch.ones(1, e - s, dtype=torch.bool)), -1)[0]
    (a.out / "window.json").write_text(json.dumps({"x": x.numpy().round(7).tolist(), "t": t.numpy().tolist(), "expected": lp.numpy().tolist()}))
    print("window", e - s, "lines")


if __name__ == "__main__":
    main()
