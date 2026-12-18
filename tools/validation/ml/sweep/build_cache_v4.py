#!/usr/bin/env python3
"""Cache for the audited dataset (parquet, float32). Same layout as build_cache.py, but y = label_audit and y_v3 = frozen label_v3.

  uv run --with pyarrow python sweep/build_cache_v4.py --parquet ~/odv-ml-work/datasets/v4-audit-2026-12-18/lines.parquet \
      --b2-docs ~/odv-ml-work/ablate/b2_docs.txt --out ~/odv-ml-work/sweep4/cache

trainval.npz holds splitVersion-3 TRAIN+VAL real docs only; test.npz (TEST, y = label_audit, y_v3 = label_v3) is read only by
final_eval.py. ctx_*/dh_* are derived per document exactly as in build_cache.py (the parquet has neither).
"""
from __future__ import annotations

import argparse
import itertools
import sys
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import CLASS_TO_INDEX  # noqa: E402
from ctx_features import DERIVED_NAMES, derive_doc  # noqa: E402

META = {"doc", "split", "source", "page", "line", "text", "heuristic", "label_v3", "label_audit", "matched_v3", "matched_audit"}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--parquet", type=Path, required=True)
    ap.add_argument("--b2-docs", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    a = ap.parse_args()
    b2 = {d.strip() for d in a.b2_docs.read_text().splitlines() if d.strip()}
    a.out.mkdir(parents=True, exist_ok=True)
    t = pq.read_table(a.parquet, filters=[("source", "in", ["roundtrip", "latex"])])
    cols = t.column_names
    raw = [c for c in cols if c not in META and not c.startswith("outline_")]
    feat_names = sorted(set(raw) | set(DERIVED_NAMES))
    print("rows", t.num_rows, "features", len(feat_names))
    doc_col = t["doc"].to_pylist()
    meta = {k: t[k].to_pylist() for k in ("split", "source", "page", "text", "heuristic", "label_v3", "label_audit", "matched_audit")}
    F = {n: t[n].to_numpy(zero_copy_only=False) for n in raw}  # float32, NaN = missing
    del t
    parts: dict[str, dict[str, list]] = {s: {k: [] for k in ("X", "y", "y_v3", "h", "doc", "page", "matched")} for s in ("trainval", "test")}
    docinfo: dict[str, list[dict]] = {"trainval": [], "test": []}
    start = 0
    for doc_id, grp in itertools.groupby(range(len(doc_col)), key=lambda i: doc_col[i]):
        idx = list(grp)
        lo, hi = idx[0], idx[-1] + 1
        assert idx == list(range(lo, hi))
        rows = []
        for i in range(lo, hi):
            f = {n: (None if np.isnan(F[n][i]) else float(F[n][i])) for n in raw}
            rows.append({"doc": doc_id, "page": meta["page"][i], "text": meta["text"][i] or "", "features": f})
        derive_doc(rows)
        n = hi - lo
        X = np.full((n, len(feat_names)), np.nan, dtype=np.float64)
        for r_i, r in enumerate(rows):
            for j, nm in enumerate(feat_names):
                v = r["features"].get(nm)
                if v is not None:
                    X[r_i, j] = v
        split = meta["split"][lo]
        part = "test" if split == "test" else "trainval"
        corpus = 0 if meta["source"][lo] == "roundtrip" else (2 if doc_id in b2 else 1)
        P = parts[part]
        di = len(docinfo[part])
        P["X"].append(X)
        P["y"].append(np.array([CLASS_TO_INDEX[v] for v in meta["label_audit"][lo:hi]], dtype=np.int8))
        P["y_v3"].append(np.array([CLASS_TO_INDEX[v] for v in meta["label_v3"][lo:hi]], dtype=np.int8))
        P["h"].append(np.array([CLASS_TO_INDEX[v] for v in meta["heuristic"][lo:hi]], dtype=np.int8))
        P["doc"].append(np.full(n, di, dtype=np.int32))
        P["page"].append(np.array(meta["page"][lo:hi], dtype=np.int32))
        P["matched"].append(np.array(meta["matched_audit"][lo:hi], dtype=np.int8))
        docinfo[part].append({"doc": doc_id, "split": split, "corpus": corpus, "n": n, "pages": float(F["doc_pageCount"][lo])})
    assert all(nm in feat_names for nm in DERIVED_NAMES)
    for part, P in parts.items():
        arrs = {k: np.concatenate(v) for k, v in P.items()}
        di = docinfo[part]
        X = arrs.pop("X")
        np.savez(a.out / f"{part}.npz", **arrs, feature_names=np.array(feat_names), doc_names=np.array([d["doc"] for d in di]),
                 doc_split=np.array([d["split"] for d in di]), doc_corpus=np.array([d["corpus"] for d in di], dtype=np.int8),
                 doc_pages=np.array([d["pages"] for d in di]))
        np.save(a.out / f"{part}.X.npy", X)
        np.save(a.out / f"{part}.X32.npy", X.astype(np.float32))
        print(part, X.shape, len(di), "docs", [sum(1 for d in di if d["corpus"] == c) for c in range(3)])


if __name__ == "__main__":
    main()
