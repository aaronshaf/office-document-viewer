"""Stream combined.jsonl -> compact npz for the sequence models (real rows only; synthetic is never used).

Keeps val/test rows and train rows with source in --train-sources (same filter as train.py B recipe).
Features: sorted feature names minus --exclude regex (same as train.py). NaN is preserved (the model
imputes + adds missing flags). Text: first --chars code points per line (uint16, >65535 -> 1).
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


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--train-sources", default="roundtrip,latex")
    ap.add_argument("--exclude-features", default=r"^outline_")
    ap.add_argument("--feature-names", type=Path, help="metrics.json with featureNames")
    ap.add_argument("--chars", type=int, default=48)
    a = ap.parse_args()
    keep = set(a.train_sources.split(","))
    ex = re.compile(a.exclude_features) if a.exclude_features else None
    if a.feature_names:  # e.g. `featureNames` of a train.py metrics.json (the dump has no sidecar)
        names = json.loads(a.feature_names.read_text())["featureNames"]
    else:
        names = sorted(json.loads(next(a.data.open()))["features"])
    names = sorted(n for n in names if not (ex and ex.search(n)))
    print(len(names), "features")
    XB: list[np.ndarray] = []  # float64 chunks (python lists of floats would need several GB)
    X, Y, H, SP, DOC, PG, LN, M, SRC, TXT = [], [], [], [], [], [], [], [], [], []
    docs: dict[str, int] = {}
    spmap = {"train": 0, "val": 1, "test": 2}
    nan = float("nan")
    with a.data.open() as fh:
        for i, line in enumerate(fh):
            r = json.loads(line)
            if r["split"] == "train" and r.get("source", "real") not in keep:
                continue
            f = r["features"]
            X.append([nan if f.get(n) is None else float(f[n]) for n in names])
            Y.append(CLASS_TO_INDEX[r["label"]])
            H.append(CLASS_TO_INDEX[r["heuristic"]])
            SP.append(spmap[r["split"]])
            DOC.append(docs.setdefault(r["doc"], len(docs)))
            PG.append(r["page"])
            LN.append(r["line"])
            M.append(r.get("matched", 1))
            SRC.append(0 if r.get("source") == "roundtrip" else 1)
            t = r["text"][: a.chars]
            TXT.append([c if (c := ord(ch)) < 65536 else 1 for ch in t] + [0] * (a.chars - len(t)))
            if len(X) >= 50000:
                XB.append(np.array(X, dtype=np.float64)); X = []
            if i % 100000 == 0:
                print(i, flush=True)
    np.savez_compressed(
        a.out,
        x=np.concatenate(XB + [np.array(X, dtype=np.float64).reshape(-1, len(names))]), y=np.array(Y, dtype=np.int16), h=np.array(H, dtype=np.int16),
        split=np.array(SP, dtype=np.int8), doc=np.array(DOC, dtype=np.int32), page=np.array(PG, dtype=np.int32),
        line=np.array(LN, dtype=np.int32), matched=np.array(M, dtype=np.int8), src=np.array(SRC, dtype=np.int8),
        txt=np.array(TXT, dtype=np.uint16), names=np.array(names), docnames=np.array(list(docs)),
    )
    print("rows", len(Y))


if __name__ == "__main__":
    main()
