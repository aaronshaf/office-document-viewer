"""Stream a combined dump (JSONL) into a compact npz cache for the label audit.

Keeps real rows only (source != synth*), the model feature matrix (outline_* excluded, like the recipe),
and the metadata needed to cluster disagreements. TEST rows are kept but flagged by `split`; audit code must
never fit on / rank them.
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

import numpy as np

from classes import CLASS_TO_INDEX

EXCLUDE = re.compile(r"^outline_")


def build(data: Path, out: Path) -> None:
    names = None
    xs, meta = [], []
    with data.open() as fh:
        for line in fh:
            r = json.loads(line)
            if str(r.get("source", "real")).startswith("synth"):
                continue
            if names is None:
                names = sorted(k for k in r["features"] if not EXCLUDE.search(k))
            f = r["features"]
            xs.append([np.nan if f.get(n) is None else float(f[n]) for n in names])
            meta.append((r["doc"], r["split"], r["page"], r["line"], r["text"], CLASS_TO_INDEX[r["label"]],
                         CLASS_TO_INDEX[r["heuristic"]], int(r.get("matched", 1)), r.get("source", "real")))
    cols = list(zip(*meta))
    np.savez_compressed(
        out, x=np.asarray(xs, dtype=np.float32), names=np.array(names),
        doc=np.array(cols[0]), split=np.array(cols[1]), page=np.array(cols[2], dtype=np.int32),
        line=np.array(cols[3], dtype=np.int32), text=np.array(cols[4], dtype=object),
        y=np.array(cols[5], dtype=np.int16), h=np.array(cols[6], dtype=np.int16),
        matched=np.array(cols[7], dtype=np.int8), source=np.array(cols[8]),
    )


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    a = ap.parse_args()
    build(a.data, a.out)
