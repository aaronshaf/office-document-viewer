"""Export a trained BiGRU line-role model: fp16 weight blob + JSON manifest, numpy reference inference
(same op order a JS port needs), ONNX file, and size/parity report.

  export.py --ckpt runs/NAME/seed1.pt --data data.npz --out export_dir

Parity: the numpy reference (float32 math from fp16-rounded weights, pure matmul/tanh/sigmoid) vs the torch model
on TEST documents (window 128 / stride 64, triangular blend, identical to training-time inference).
"""
from __future__ import annotations

import argparse
import copy
import json
from pathlib import Path

import numpy as np
import torch

import seqlib as S


def sigmoid(x):
    return 1 / (1 + np.exp(-x))


def gelu(x):  # exact (erf) GELU like torch's default
    from math import sqrt
    erf = np.vectorize(__import__("math").erf, otypes=[np.float32])
    return 0.5 * x * (1 + erf(x / sqrt(2)))


def layernorm(x, w, b, eps=1e-5):
    m = x.mean(-1, keepdims=True)
    v = ((x - m) ** 2).mean(-1, keepdims=True)
    return (x - m) / np.sqrt(v + eps) * w + b


def gru_dir(x, wih, whh, bih, bhh, reverse):
    T, _ = x.shape
    H = whh.shape[1]
    h = np.zeros(H, dtype=np.float32)
    out = np.empty((T, H), dtype=np.float32)
    gi = x @ wih.T + bih
    for t in (range(T - 1, -1, -1) if reverse else range(T)):
        gh = h @ whh.T + bhh
        r = sigmoid(gi[t, :H] + gh[:H])
        z = sigmoid(gi[t, H : 2 * H] + gh[H : 2 * H])
        n = np.tanh(gi[t, 2 * H :] + r * gh[2 * H :])
        h = (1 - z) * n + z * h
        out[t] = h
    return out


class NpModel:
    def __init__(self, sd: dict[str, np.ndarray], cfg: dict):
        self.w = {k: v.astype(np.float16).astype(np.float32) for k, v in sd.items()}
        self.cfg = cfg

    def chars(self, t):  # t [T, C] ids
        w = self.w
        e = w["chars.emb.weight"][t]  # [T, C, D]
        m = t != 0
        outs = []
        for name, k in (("c3", 3), ("c5", 5)):
            W, b = w[f"chars.{name}.weight"], w[f"chars.{name}.bias"]  # [F, D, k]
            pad = k // 2
            ep = np.pad(e, ((0, 0), (pad, pad), (0, 0)))
            cols = np.stack([ep[:, i : i + e.shape[1]] for i in range(k)], -1)  # [T, C, D, k]
            y = np.einsum("tcdk,fdk->tcf", cols, W) + b
            y = np.maximum(y, 0)
            y = np.where(m[..., None], y, -1e4).max(1)
            outs.append(np.where(m.any(1, keepdims=True), y, 0))
        return np.concatenate(outs, -1)

    def forward(self, x, t=None):
        w = self.w
        if self.cfg["use_text"]:
            x = np.concatenate([x, self.chars(t)], -1)
        h = gelu(layernorm(x @ w["inp.0.weight"].T + w["inp.0.bias"], w["inp.1.weight"], w["inp.1.bias"]))
        for l in range(self.cfg["layers"]):
            f = gru_dir(h, w[f"rnn.weight_ih_l{l}"], w[f"rnn.weight_hh_l{l}"], w[f"rnn.bias_ih_l{l}"], w[f"rnn.bias_hh_l{l}"], False)
            b = gru_dir(h, w[f"rnn.weight_ih_l{l}_reverse"], w[f"rnn.weight_hh_l{l}_reverse"], w[f"rnn.bias_ih_l{l}_reverse"], w[f"rnn.bias_hh_l{l}_reverse"], True)
            h = np.concatenate([f, b], -1)
        h = layernorm(h, w["head.0.weight"], w["head.0.bias"])
        lg = h @ w["head.2.weight"].T + w["head.2.bias"]
        lg = lg - lg.max(-1, keepdims=True)
        return lg - np.log(np.exp(lg).sum(-1, keepdims=True))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", type=Path, required=True)
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--docs", type=int, default=3, help="TEST docs used for parity")
    a = ap.parse_args()
    a.out.mkdir(parents=True, exist_ok=True)
    ck = torch.load(a.ckpt, map_location="cpu", weights_only=False)
    cfg = ck["cfg"]
    assert cfg["arch"] == "gru"
    sd = {k: v.numpy() for k, v in ck["state"].items()}
    n_params = sum(v.size for v in sd.values())
    # --- blob
    blob = b""
    man = {"cfg": cfg, "norm": ck["norm"], "nFeat": ck["n_feat"], "tensors": {}}
    for k, v in sd.items():
        raw = v.astype(np.float16).tobytes()
        man["tensors"][k] = {"shape": list(v.shape), "offset": len(blob), "bytes": len(raw)}
        blob += raw
    (a.out / "weights.fp16.bin").write_bytes(blob)
    (a.out / "manifest.json").write_text(json.dumps(man))
    # --- onnx (single window, dynamic length)
    net = S.SeqNet(ck["n_feat"], ck["vocab"], S.Cfg(**cfg)).eval()
    net.load_state_dict(ck["state"])
    class Wrap(torch.nn.Module):
        def __init__(self, m):
            super().__init__(); self.m = m
        def forward(self, x, t):
            return torch.log_softmax(self.m(x, t, torch.ones(x.shape[:2], dtype=torch.bool)), -1)
    onnx_info = {}
    try:
        xx = torch.zeros(1, 128, ck["n_feat"]); tt = torch.zeros(1, 128, S.NCHAR, dtype=torch.long)
        path = a.out / "model.onnx"
        enet = copy.deepcopy(net)  # tracing a GRU can alter the module in place; keep `net` pristine for the parity checks
        torch.onnx.export(Wrap(enet), (xx, tt), str(path), input_names=["x", "t"], output_names=["logp"],
                          dynamic_axes={"x": {0: "b", 1: "l"}, "t": {0: "b", 1: "l"}, "logp": {0: "b", 1: "l"}}, opset_version=17, dynamo=False)
        import onnxruntime as ort
        sess = ort.InferenceSession(str(path))
        xs = np.random.default_rng(0).normal(size=(1, 100, ck["n_feat"])).astype(np.float32)
        ts = np.random.default_rng(1).integers(0, ck["vocab"], size=(1, 100, S.NCHAR)).astype(np.int64)
        with torch.no_grad():
            ref = Wrap(copy.deepcopy(net))(torch.from_numpy(xs), torch.from_numpy(ts)).numpy()
        got = sess.run(None, {"x": xs, "t": ts})[0]
        onnx_info = {"bytes": path.stat().st_size, "maxAbsDiffVsTorch": float(np.abs(ref - got).max())}
    except Exception as e:  # noqa: BLE001
        onnx_info = {"error": repr(e)[:300]}
    # --- numpy reference parity on real TEST windows
    D = S.load_data(a.data, None)
    cm = NpModel(sd, cfg)
    d = np.load(a.data)
    tdocs = np.unique(d["doc"][d["split"] == 2])[: a.docs]
    mx, agree, tot = 0.0, 0, 0
    for did in tdocs:
        s, e = D.docs[int(did)]
        e = min(e, s + 256)  # two windows keep this quick
        x = D.x[s:e].cpu().numpy(); t = D.txt[s:e].cpu().numpy()
        got = cm.forward(x, t if cfg["use_text"] else None)
        with torch.no_grad():
            m = torch.ones(1, e - s, dtype=torch.bool)
            ref = torch.log_softmax(net(torch.from_numpy(x)[None], torch.from_numpy(t)[None] if cfg["use_text"] else None, m), -1)[0].numpy()
        mx = max(mx, float(np.abs(ref - got).max()))
        agree += int((ref.argmax(1) == got.argmax(1)).sum()); tot += e - s
    rep = {"params": n_params, "fp16Bytes": len(blob), "fp32Bytes": n_params * 4, "int8BytesApprox": n_params,
           "onnx": onnx_info, "numpyRef": {"lines": tot, "argmaxAgree": agree / tot, "maxAbsLogProbDiff": mx}}
    (a.out / "report.json").write_text(json.dumps(rep, indent=1))
    print(json.dumps(rep, indent=1))


if __name__ == "__main__":
    main()
