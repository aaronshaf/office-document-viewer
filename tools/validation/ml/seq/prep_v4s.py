"""splitVersion-4 npz for the sequence models (real rows only) with BOTH label conventions, batch groups and numbering info.

  prep_v4s.py --data combined4.jsonl --out data_v4s.npz [--audit-parquet lines.parquet] [--splits splits-v4.json]

Rows/features/order = `prep.py` on combined4.jsonl (same filter: TRAIN real = roundtrip+latex, all VAL/TEST). Extra arrays:
  y        frozen v3 labeller labels (the dump's `label`)            y_audit  label_audit where the v4-audit dataset has the row,
                                                                      else the dump label (batch 3 was never re-audited)
  group    0 round-trip, 1 arXiv batch 1, 2 batch 2, 3 batch 3       numlen   leading section-number token length of the text (0 = none)
  audited  1 where y_audit comes from the audit dataset
float32 features (the dump values are float32-exact to ~1e-7; the v3 npz are float64 casts of the same json numbers).
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import CLASS_TO_INDEX  # noqa: E402
from numbering import numbering_len  # noqa: E402

W = Path.home() / "odv-ml-work"
HERE = Path(__file__).resolve().parent


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, default=W / "ablate/combined4.jsonl")
    ap.add_argument("--out", type=Path, default=W / "seq3/data_v4s.npz")
    ap.add_argument("--audit-parquet", type=Path, default=W / "datasets/v4-audit-2026-12-18/lines.parquet")
    ap.add_argument("--splits", type=Path, default=HERE.parent / "splits/splits-v4.json")
    ap.add_argument("--splits-v3", type=Path, default=HERE.parent / "splits/splits-v3.json")
    ap.add_argument("--b2-docs", type=Path, default=W / "ablate/b2_docs.txt")
    ap.add_argument("--train-sources", default="roundtrip,latex")
    ap.add_argument("--exclude-features", default=r"^outline_")
    ap.add_argument("--feature-names", type=Path, default=W / "ablate/runs3/B3_s42/metrics.json")
    ap.add_argument("--chars", type=int, default=48)
    ap.add_argument("--force-split", choices=["train", "val", "test"], help="put every row in this split (diagnostic sets, e.g. the PMC stress set)")
    ap.add_argument("--group", type=int, help="constant `group` id for every doc (diagnostic sets)")
    a = ap.parse_args()
    keep = set(a.train_sources.split(","))
    names = sorted(n for n in json.loads(a.feature_names.read_text())["featureNames"] if not re.search(a.exclude_features, n))
    v3 = set(json.loads(a.splits_v3.read_text())["docs"])
    b2 = set(a.b2_docs.read_text().split())
    audit: dict[tuple, str] = {}
    if a.audit_parquet.exists():
        import pyarrow.parquet as pq
        pf = pq.ParquetFile(a.audit_parquet)
        for b in pf.iter_batches(batch_size=200000, columns=["doc", "page", "line", "label_audit"]):
            d = b.to_pydict()
            for k in zip(d["doc"], d["page"], d["line"], d["label_audit"]):
                audit[k[:3]] = k[3]
        print("audit rows", len(audit), flush=True)
    xs, buf = [], []
    cols = {k: [] for k in ("y", "y_audit", "audited", "h", "split", "doc", "page", "line", "matched", "src", "group", "numlen")}
    txt = []
    docs: dict[str, int] = {}
    spmap = {"train": 0, "val": 1, "test": 2}
    nan = np.float32("nan")
    with a.data.open() as fh:
        for i, line in enumerate(fh):
            r = json.loads(line)
            if a.force_split:
                r["split"] = a.force_split
            elif r["split"] == "train" and r.get("source", "real") not in keep:
                continue
            f = r["features"]
            buf.append([nan if f.get(n) is None else f[n] for n in names])
            if len(buf) >= 50000:
                xs.append(np.array(buf, dtype=np.float32)); buf = []
            y = CLASS_TO_INDEX[r["label"]]
            al = audit.get((r["doc"], r["page"], r["line"]))
            cols["y"].append(y)
            cols["y_audit"].append(y if al is None else CLASS_TO_INDEX[al])
            cols["audited"].append(al is not None)
            cols["h"].append(CLASS_TO_INDEX[r["heuristic"]])
            cols["split"].append(spmap[r["split"]])
            cols["doc"].append(docs.setdefault(r["doc"], len(docs)))
            cols["page"].append(r["page"]); cols["line"].append(r["line"]); cols["matched"].append(r.get("matched", 1))
            cols["src"].append(0 if r.get("source") == "roundtrip" else 1)
            dn = r["doc"]
            cols["group"].append(a.group if a.group is not None else 0 if dn.startswith("roundtrip/") else 3 if dn not in v3 else 2 if dn in b2 else 1)
            cols["numlen"].append(min(numbering_len(r["text"]), 255))
            t = r["text"][: a.chars]
            txt.append([c if (c := ord(ch)) < 65536 else 1 for ch in t] + [0] * (a.chars - len(t)))
            if i % 200000 == 0:
                print(i, len(cols["y"]), flush=True)
    dt = {"y": np.int16, "y_audit": np.int16, "audited": np.int8, "h": np.int16, "split": np.int8, "doc": np.int32, "page": np.int32,
          "line": np.int32, "matched": np.int8, "src": np.int8, "group": np.int8, "numlen": np.int16}
    np.savez_compressed(
        a.out, x=np.concatenate(xs + [np.array(buf, dtype=np.float32).reshape(-1, len(names))]), txt=np.array(txt, dtype=np.uint16),
        names=np.array(names), docnames=np.array(list(docs)), **{k: np.array(v, dtype=dt[k]) for k, v in cols.items()},
    )
    print("rows", len(cols["y"]), "docs", len(docs))


if __name__ == "__main__":
    main()
