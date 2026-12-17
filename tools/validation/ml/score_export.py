#!/usr/bin/env python3
"""Score JSONL rows with an odv-gbdt-v1 export (no LightGBM required)."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

from dataset import load_jsonl
from odv_gbdt import load_model, predict_proba_one, predict_proba_rows


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True, help="odv-gbdt-v1 JSON")
    parser.add_argument("--data", type=Path, help="JSONL rows with a features object")
    parser.add_argument("--split", choices=("train", "val", "test"), help="optional split filter")
    parser.add_argument("--out", type=Path, help="optional JSONL of {doc,page,line,proba,pred}")
    parser.add_argument(
        "--features-json",
        type=str,
        help="score a single features object given as JSON",
    )
    args = parser.parse_args()

    model = load_model(args.model)
    if args.features_json:
        feats = json.loads(args.features_json)
        proba = predict_proba_one(model, feats)
        pred = model["classes"][int(np.argmax(proba))]
        print(json.dumps({"proba": [float(x) for x in proba], "pred": pred}))
        return

    if args.data is None:
        parser.error("provide --data or --features-json")

    rows = load_jsonl(args.data)
    if args.split:
        rows = [r for r in rows if r.get("split") == args.split]
    proba = predict_proba_rows(model, rows)
    classes = model["classes"]
    if args.out:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        with args.out.open("w", encoding="utf-8") as fh:
            for row, p in zip(rows, proba):
                pred = classes[int(np.argmax(p))]
                rec = {
                    "doc": row.get("doc"),
                    "page": row.get("page"),
                    "line": row.get("line"),
                    "pred": pred,
                    "proba": [float(x) for x in p],
                }
                fh.write(json.dumps(rec, separators=(",", ":")) + "\n")
        print(f"wrote {len(rows)} predictions -> {args.out}", file=sys.stderr)
    else:
        for row, p in zip(rows, proba):
            pred = classes[int(np.argmax(p))]
            rec = {
                "doc": row.get("doc"),
                "page": row.get("page"),
                "line": row.get("line"),
                "pred": pred,
                "proba": [float(x) for x in p],
            }
            print(json.dumps(rec, separators=(",", ":")))


if __name__ == "__main__":
    main()
