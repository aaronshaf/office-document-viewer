"""Runtime-contract fixture for the TypeScript port (`packages/pdf-a11y/src/model/seqNet.ts`).

  make_runtime_fixture.py --ckpt runs/r2_text_d128/seed1.pt --data data.npz --out seq-runtime-fixture.json

One real TEST document (150-260 lines, >= 2 pages) -> raw dump features / text / page per line, plus what the *quantised*
(int8) torch model produces after the full input contract: standardise -> miss flags -> page flags -> char ids -> windows of
128 / stride 64 with the triangular blend. The reference below re-implements the README "Input contract" independently of
`seqlib.load_data` and is cross-checked against `seqlib.predict_logits` on the unrounded document before writing.
Raw features are rounded to 6 significant digits so the fixture stays small; the reference is computed from the rounded
values, so the TS port must reproduce it to float32 accuracy.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import torch

import seqlib as S
from quant import quantise

L, STRIDE = 128, 64


def preprocess(raw: np.ndarray, page: np.ndarray, norm: dict) -> np.ndarray:
    x = raw.astype(np.float64).copy()
    log_cols = norm["logCols"]
    x[:, log_cols] = np.log1p(x[:, log_cols])
    mu, sd = np.array(norm["mean"]), np.array(norm["std"])
    miss_cols = norm["missCols"]
    miss = np.isnan(raw[:, miss_cols]).astype(np.float32)
    z = np.nan_to_num(np.clip((x - mu) / sd, -6, 6), nan=0.0).astype(np.float32)
    newpage = np.r_[1, np.diff(page) != 0].astype(np.float32)
    nextnew = np.r_[newpage[1:], 1].astype(np.float32)
    return np.concatenate([z, miss, np.stack([newpage, nextnew], 1)], 1)


def char_ids(texts: list[str], norm: dict, n: int = 48) -> np.ndarray:
    lut = {int(c): i + 2 for i, c in enumerate(norm["chars"])}
    out = np.zeros((len(texts), n), dtype=np.int64)
    for i, t in enumerate(texts):
        for j, ch in enumerate(list(t)[:n]):
            cp = ord(ch)
            out[i, j] = lut.get(cp, 1) if cp < 65536 else 1
    return out


def blend(net, xf: np.ndarray, ids: np.ndarray) -> np.ndarray:
    n = len(xf)
    acc, wsum = np.zeros((n, 15)), np.zeros(n)
    wvec = np.clip(1 - np.abs(np.arange(L) - (L - 1) / 2) / (L / 2 + 1), 0.05, None)
    for s in range(-(L - STRIDE), n, STRIDE):
        idx = np.arange(s, s + L)
        m = (idx >= 0) & (idx < n)
        ic = np.clip(idx, 0, n - 1)
        x = torch.from_numpy(xf[ic] * m[:, None])[None]
        t = torch.from_numpy(ids[ic])[None]
        with torch.no_grad():
            lp = torch.log_softmax(net(x, t, torch.from_numpy(m)[None]), -1)[0].double().numpy()
        w = wvec * m
        np.add.at(acc, ic, lp * w[:, None])
        np.add.at(wsum, ic, w)
    return acc / np.maximum(wsum, 1e-9)[:, None]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", type=Path, required=True)
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    a = ap.parse_args()
    ck = torch.load(a.ckpt, map_location="cpu", weights_only=False)
    deq, _, _ = quantise({k: v.numpy() for k, v in ck["state"].items()}, "int8")
    net = S.SeqNet(ck["n_feat"], ck["vocab"], S.Cfg(**ck["cfg"])).eval()
    net.load_state_dict({k: torch.from_numpy(v) for k, v in deq.items()})
    norm = ck["norm"]
    d = np.load(a.data)
    names = [str(n) for n in d["names"]]
    D = S.load_data(a.data)
    did = None
    for cand in np.unique(D.doc[D.split == 2]):
        s, e = D.docs[int(cand)]
        if 150 <= e - s <= 260 and len(set(d["page"][s:e])) >= 2:
            did = int(cand)
            break
    assert did is not None, "no suitable TEST doc"
    s, e = D.docs[did]
    raw = d["x"][s:e]
    page = d["page"][s:e]
    texts = ["".join(chr(int(c)) for c in row if c) for row in d["txt"][s:e]]
    ids = char_ids(texts, norm)
    # cross-check the independent reference against seqlib on the unrounded document
    xf0 = preprocess(raw, page, norm)
    assert np.allclose(xf0, D.x[s:e].cpu().numpy(), atol=1e-5), "preprocess != seqlib.load_data"
    assert (ids == D.txt[s:e].cpu().numpy()).all(), "char ids != seqlib"
    rows, lp = S.predict_logits(net.to(S.DEV), D, 2, L)
    net.cpu()
    sel = (rows >= s) & (rows < e)
    ref_full = blend(net, xf0, ids)
    diff = np.abs(ref_full - lp[sel]).max()
    print("independent reference vs seqlib.predict_logits (unrounded): max |diff| =", diff)
    assert diff < 1e-2, diff  # GPU (TF32) vs CPU float32
    # rounded raw -> fixture
    rr = np.vectorize(lambda v: float(f"{v:.6g}"))(raw)
    xf = preprocess(rr, page, norm)
    expected = blend(net, xf, ids)
    out = {
        "doc": f"test-doc-{did}",
        "featureNames": names,
        "norm": {k: norm[k] for k in ("logCols", "mean", "std", "missCols", "chars")},
        "raw": [[None if np.isnan(v) else float(v) for v in row] for row in rr],
        "page": [int(p) for p in page],
        "text": texts,
        "xfHead": np.round(xf[:6], 7).tolist(),
        "idsHead": ids[:6].tolist(),
        "expected": np.round(expected, 6).tolist(),
        "argmax": expected.argmax(1).tolist(),
    }
    a.out.write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False))
    print("wrote", a.out, e - s, "lines,", a.out.stat().st_size, "bytes")


if __name__ == "__main__":
    main()
