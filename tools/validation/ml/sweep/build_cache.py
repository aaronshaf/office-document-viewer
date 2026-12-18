#!/usr/bin/env python3
"""Build the compact numpy cache the sweep uses (real docs only; synthetic rows are never used by recipe B).

  python sweep/build_cache.py --data ~/odv-ml-work/ablate/combined3.jsonl --b2-docs ~/odv-ml-work/ablate/b2_docs.txt \
      --out ~/odv-ml-work/sweep3/cache

Writes two files so selection code can never touch TEST by accident:
  trainval.npz  (splitVersion-3 TRAIN + VAL real docs)   <- used by the Optuna study / CV
  test.npz      (splitVersion-3 TEST,  169 docs)         <- only final_eval.py loads this

`ctx_*` / `dh_*` (schema v3) are derived with ctx_features.derive_doc for EVERY doc, because the splitVersion-3
dump has neither (batch 2 was dumped before they existed). The two font-family flags are TS-only and absent.
"""
from __future__ import annotations

import argparse
import itertools
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import CLASS_TO_INDEX  # noqa: E402
from ctx_features import DERIVED_NAMES, derive_doc  # noqa: E402

CORPORA = ["roundtrip", "arxiv_b1", "arxiv_b2"]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--b2-docs", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    a = ap.parse_args()
    b2 = {d.strip() for d in a.b2_docs.read_text().splitlines() if d.strip()}
    a.out.mkdir(parents=True, exist_ok=True)
    feat_names: list[str] | None = None
    parts: dict[str, dict[str, list]] = {s: {k: [] for k in ("X", "y", "h", "doc", "page", "matched")} for s in ("trainval", "test")}
    docinfo: dict[str, list[dict]] = {"trainval": [], "test": []}
    with a.data.open(encoding="utf-8") as fh:
        rows = (json.loads(l) for l in fh if l.strip())
        for doc_id, grp in itertools.groupby(rows, key=lambda r: r["doc"]):
            doc = list(grp)
            src = doc[0].get("source")
            if src not in ("roundtrip", "latex"):
                continue
            derive_doc(doc)
            if feat_names is None:
                feat_names = sorted(k for k in doc[0]["features"] if not k.startswith("outline_"))
                assert all(n in feat_names for n in DERIVED_NAMES)
            part = "test" if doc[0]["split"] == "test" else "trainval"
            corpus = 0 if src == "roundtrip" else (2 if doc_id in b2 else 1)
            di = len(docinfo[part])
            n = len(doc)
            X = np.full((n, len(feat_names)), np.nan, dtype=np.float64)
            for i, r in enumerate(doc):
                f = r["features"]
                for j, nm in enumerate(feat_names):
                    v = f.get(nm)
                    if v is not None:
                        X[i, j] = float(v)
            P = parts[part]
            P["X"].append(X)
            P["y"].append(np.array([CLASS_TO_INDEX[r["label"]] for r in doc], dtype=np.int8))
            P["h"].append(np.array([CLASS_TO_INDEX[r["heuristic"]] for r in doc], dtype=np.int8))
            P["doc"].append(np.full(n, di, dtype=np.int32))
            P["page"].append(np.array([r["page"] for r in doc], dtype=np.int32))
            P["matched"].append(np.array([r.get("matched", 1) for r in doc], dtype=np.int8))
            docinfo[part].append({"doc": doc_id, "split": doc[0]["split"], "corpus": corpus, "n": n,
                                  "pages": float(doc[0]["features"].get("doc_pageCount") or 0)})
    for part, P in parts.items():
        arrs = {k: np.concatenate(v) for k, v in P.items()}
        di = docinfo[part]
        np.savez(a.out / f"{part}.npz", **arrs, feature_names=np.array(feat_names),
                 doc_names=np.array([d["doc"] for d in di]), doc_split=np.array([d["split"] for d in di]),
                 doc_corpus=np.array([d["corpus"] for d in di], dtype=np.int8),
                 doc_pages=np.array([d["pages"] for d in di]))
        print(part, arrs["X"].shape, len(di), "docs", {CORPORA[c]: sum(1 for d in di if d["corpus"] == c) for c in range(3)})
    for part in parts:  # memory-mappable copies shared by all workers (float32 for the sweep, float64 for the final fit/eval)
        X = np.load(a.out / f"{part}.npz")["X"]
        np.save(a.out / f"{part}.X.npy", X)
        np.save(a.out / f"{part}.X32.npy", X.astype(np.float32))
    (a.out / "features.json").write_text(json.dumps(feat_names))


if __name__ == "__main__":
    main()
