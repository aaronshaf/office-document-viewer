"""Pack a checkpoint into the single-file `odv-seq-v1` container the viewer loads (python twin of `packContainer` in
tools/validation/src/models/lineRoleSeqRelease.mjs): int8 rows + fp16 scales via quant.py, no publishing.

  pack_container.py --ckpt runs/NAME/seed1.pt --out model.bin [--mode int8]
Prints size and the manifest summary. The file lives in ~/odv-ml-work (never committed).
"""
from __future__ import annotations

import argparse
import json
import struct
from pathlib import Path

import sys

import torch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from quant import quantise


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--mode", default="int8")
    a = ap.parse_args()
    ck = torch.load(a.ckpt, map_location="cpu", weights_only=False)
    if "featureNames" not in ck["norm"]:  # checkpoints of the round-1/2 runs predate the field; same 68 names as the B3 recipe
        ck["norm"]["featureNames"] = json.loads((Path.home() / "odv-ml-work/ablate/runs3/B3_s42/metrics.json").read_text())["featureNames"]
    _, blob, tensors = quantise({k: v.numpy() for k, v in ck["state"].items()}, a.mode)
    man = {"format": "odv-seq-v1", "cfg": ck["cfg"], "nFeat": ck["n_feat"], "norm": ck["norm"], "tensors": tensors, "classes": None}
    from classes import CLASSES
    man["classes"] = list(CLASSES)
    m = json.dumps(man).encode()
    a.out.write_bytes(b"ODVSEQ1\0" + struct.pack("<I", len(m)) + m + blob)
    print(f"{a.out}: {a.out.stat().st_size} bytes ({len(blob)} weight bytes), nFeat={ck['n_feat']}, relsize={ck['norm'].get('relsize', False)}")


if __name__ == "__main__":
    main()
