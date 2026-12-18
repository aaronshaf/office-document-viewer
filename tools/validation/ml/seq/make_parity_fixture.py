"""Tiny random-weight BiGRU parity fixture for the JS reference port (committed, a few KB; no trained weights).

  python make_parity_fixture.py && node gru_infer.mjs --check fixtures/seq-parity.json
"""
from __future__ import annotations

import base64
import json
from pathlib import Path

import numpy as np
import torch

import seqlib as S
from export import NpModel


def main() -> None:
    torch.manual_seed(7)
    c = S.Cfg(arch="gru", d=8, layers=2, use_text=True, char_dim=4, char_filt=4)
    net = S.SeqNet(6, 20, c).eval()
    sd = {k: v.detach().numpy() for k, v in net.state_dict().items()}
    blob, tensors = b"", {}
    for k, v in sd.items():
        raw = v.astype(np.float16).tobytes()
        tensors[k] = {"shape": list(v.shape), "offset": len(blob), "bytes": len(raw)}
        blob += raw
    rng = np.random.default_rng(1)
    x = rng.normal(size=(12, 6)).astype(np.float32).round(4)
    t = rng.integers(0, 20, size=(12, S.NCHAR))
    t[:, 20:] = 0
    t[3] = 0  # an empty line
    cfg = {"arch": "gru", "d": 8, "layers": 2, "use_text": True}
    exp = NpModel(sd, cfg).forward(x, t)
    with torch.no_grad():
        ref = torch.log_softmax(net(torch.from_numpy(x)[None], torch.from_numpy(t)[None], torch.ones(1, 12, dtype=torch.bool)), -1)[0].numpy()
    print("numpy(fp16 weights) vs torch(fp32 weights) max diff:", float(np.abs(exp - ref).max()))
    out = {"cfg": cfg, "tensors": tensors, "weightsB64": base64.b64encode(blob).decode(), "x": x.tolist(), "t": t.tolist(), "expected": exp.round(6).tolist()}
    p = Path(__file__).parent / "fixtures" / "seq-parity.json"
    p.write_text(json.dumps(out, separators=(",", ":")))
    print(p, p.stat().st_size, "bytes")


if __name__ == "__main__":
    main()
