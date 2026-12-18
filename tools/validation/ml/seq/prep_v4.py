"""v4-audit parquet (ml/audit canonical dataset) -> npz in the `prep.py` layout, with both label columns.

  y = label_audit (train/early-stop on this), y_v3 = frozen v3 label; matched = matched_audit, matched_v3 kept.
  Same real-only train filter as recipe B; `^outline_` dropped; features sorted by name (= the v3 order).
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import CLASS_TO_INDEX  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--parquet", type=Path, default=Path.home() / "odv-ml-work/datasets/v4-audit-2026-12-18/lines.parquet")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--train-sources", default="roundtrip,latex")
    ap.add_argument("--chars", type=int, default=48)
    a = ap.parse_args()
    keep = set(a.train_sources.split(","))
    pf = pq.ParquetFile(a.parquet)
    names = sorted(n for n in pf.schema_arrow.names[11:] if not re.search(r"^outline_", n))
    out: dict[str, list] = {k: [] for k in ("x", "y", "y_v3", "h", "split", "doc", "page", "line", "matched", "matched_v3", "src", "txt")}
    docs: dict[str, int] = {}
    spmap = {"train": 0, "val": 1, "test": 2}
    for b in pf.iter_batches(batch_size=100000):
        d = b.to_pydict()
        n = len(d["doc"])
        ok = np.array([not (d["split"][i] == "train" and d["source"][i] not in keep) for i in range(n)])
        idx = np.flatnonzero(ok)
        out["x"].append(np.stack([np.array(d[k], dtype=np.float64) if None not in d[k] else np.array([np.nan if v is None else v for v in d[k]], dtype=np.float64) for k in names], 1)[idx])
        out["y"].append(np.array([CLASS_TO_INDEX[d["label_audit"][i]] for i in idx], dtype=np.int16))
        out["y_v3"].append(np.array([CLASS_TO_INDEX[d["label_v3"][i]] for i in idx], dtype=np.int16))
        out["h"].append(np.array([CLASS_TO_INDEX[d["heuristic"][i]] for i in idx], dtype=np.int16))
        out["split"].append(np.array([spmap[d["split"][i]] for i in idx], dtype=np.int8))
        out["doc"].append(np.array([docs.setdefault(d["doc"][i], len(docs)) for i in idx], dtype=np.int32))
        out["page"].append(np.array([d["page"][i] for i in idx], dtype=np.int32))
        out["line"].append(np.array([d["line"][i] for i in idx], dtype=np.int32))
        out["matched"].append(np.array([d["matched_audit"][i] for i in idx], dtype=np.int8))
        out["matched_v3"].append(np.array([d["matched_v3"][i] for i in idx], dtype=np.int8))
        out["src"].append(np.array([0 if d["source"][i] == "roundtrip" else 1 for i in idx], dtype=np.int8))
        t = np.zeros((len(idx), a.chars), dtype=np.uint16)
        for r, i in enumerate(idx):
            s = d["text"][i][: a.chars]
            t[r, : len(s)] = [c if (c := ord(ch)) < 65536 else 1 for ch in s]
        out["txt"].append(t)
        print(sum(len(v) for v in out["y"]), flush=True)
    np.savez_compressed(a.out, **{k: np.concatenate(v) for k, v in out.items()}, names=np.array(names), docnames=np.array(list(docs)))


if __name__ == "__main__":
    main()
