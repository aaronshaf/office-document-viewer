"""Weight quantisation of a trained BiGRU checkpoint: fp32 / fp16 / int8 (symmetric, per-output-row fp16 scale).

  quant.py --ckpt runs/NAME/seed1.pt --mode int8 --out dir [--window-json window.json --data data.npz]

* int8: every tensor with >= 2 dims (char embedding, conv kernels, linear, GRU weight_ih/hh) is stored as int8 with one
  fp16 scale per leading-dim row (`w ~ q * scale`, `q = round(w / scale)`, `scale = max|row| / 127`); 1-D tensors
  (biases, LayerNorm) stay fp16. Activations stay float32 (weight-only quantisation).
* fp16: all tensors fp16.
`dequantised_state()` returns the fp32 tensors the *quantised* model computes with: loading them into SeqNet gives the
"quantised torch model" that gru_infer.mjs must reproduce, and that `run_quant.py` scores on VAL/TEST.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import torch


def quantise(sd: dict[str, np.ndarray], mode: str):
    """Returns (deq_state, blob_bytes, manifest_tensors)."""
    deq, blob, man = {}, bytearray(), {}
    scales = bytearray()
    scale_entries = {}
    for k, v in sd.items():
        v = v.astype(np.float32)
        if mode == "fp32":
            deq[k] = v
            man[k] = {"shape": list(v.shape), "dtype": "f32", "offset": len(blob), "bytes": v.nbytes}
            blob += v.tobytes()
        elif mode == "fp16" or v.ndim < 2:
            h = v.astype(np.float16)
            deq[k] = h.astype(np.float32)
            man[k] = {"shape": list(v.shape), "dtype": "f16", "offset": len(blob), "bytes": h.nbytes}
            blob += h.tobytes()
        else:
            flat = v.reshape(v.shape[0], -1)
            sc = (np.abs(flat).max(1) / 127.0).astype(np.float16)
            scf = np.where(sc.astype(np.float32) > 0, sc.astype(np.float32), 1.0)
            q = np.clip(np.round(flat / scf[:, None]), -127, 127).astype(np.int8)
            deq[k] = (q.astype(np.float32) * scf[:, None]).reshape(v.shape)
            man[k] = {"shape": list(v.shape), "dtype": "i8", "offset": len(blob), "bytes": q.nbytes}
            blob += q.tobytes()
            scale_entries[k] = sc.tobytes()
    if mode == "int8":
        for k, sb in scale_entries.items():  # scales after all payloads, so the int8 region stays contiguous
            man[k]["scaleOffset"], man[k]["scaleBytes"] = len(blob), len(sb)
            blob += sb
    return deq, bytes(blob), man


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", type=Path, required=True)
    ap.add_argument("--mode", choices=["fp32", "fp16", "int8"], required=True)
    ap.add_argument("--out", type=Path, required=True)
    a = ap.parse_args()
    ck = torch.load(a.ckpt, map_location="cpu", weights_only=False)
    sd = {k: v.numpy() for k, v in ck["state"].items()}
    deq, blob, man = quantise(sd, a.mode)
    a.out.mkdir(parents=True, exist_ok=True)
    (a.out / f"weights.{a.mode}.bin").write_bytes(blob)
    (a.out / "manifest.json").write_text(json.dumps({"cfg": ck["cfg"], "norm": ck["norm"], "nFeat": ck["n_feat"], "format": a.mode, "tensors": man}))
    print(a.mode, len(blob), "bytes", sum(v.size for v in sd.values()), "params")


if __name__ == "__main__":
    main()
