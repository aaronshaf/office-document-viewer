#!/usr/bin/env python3
"""Append-only results leaderboard: ~/odv-ml-work/leaderboard.jsonl (one JSON row per evaluated model).

  leaderboard.py add RUN_DIR --dataset-version corpus-v4 [--note TEXT] [--recipe B] [--name NAME]
  leaderboard.py show [--last N]

`add` reads RUN_DIR/metrics.json written by train.py. Rows are only ever appended (never edited), so other agents may append
concurrently (a single O_APPEND write per row). TEST fields are present when train.py evaluated TEST (it always does); VAL fields
use the model's argmax macro-F1 on VAL (`valMacroF1`) and, when the hybrid was tuned, hybrid VAL. Compare rows only within one
splitVersion (TEST changes between versions).
"""
from __future__ import annotations

import argparse
import json
import os
import time
from pathlib import Path

BOARD = Path(os.environ.get("ODV_LEADERBOARD", Path.home() / "odv-ml-work" / "leaderboard.jsonl"))


def row_from_run(run: Path, dataset_version: str, note: str, recipe: str, name: str | None) -> dict:
    m = json.loads((run / "metrics.json").read_text())
    head = m.get("headingAnyLevel", {})
    hyb = m.get("hybrid", {})
    return {
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "name": name or run.name,
        "runDir": str(run),
        "datasetVersion": dataset_version,
        "splitVersion": m.get("splitVersion"),
        "recipe": recipe,
        "trainSources": m.get("trainSources"),
        "realWeight": m.get("realWeight"),
        "seed": (m.get("params") or {}).get("seed"),
        "params": {k: v for k, v in (m.get("params") or {}).items() if k != "seed"},
        "excludedFeatures": m.get("excludedFeatures"),
        "nTrain": m.get("nTrain"), "nVal": m.get("nVal"), "nTest": m.get("nTest"),
        "splitDocs": m.get("splitDocs"),
        "val": {"macroF1": m.get("valMacroF1"), "heuristicMacroF1": hyb.get("valHeuristicMacroF1"),
                "hybridMacroF1": (hyb.get("val") or {}).get("macroF1"),
                "hybridHeadingF1": ((hyb.get("val") or {}).get("headingAnyLevel") or {}).get("f1")},
        "test": {"macroF1": (m.get("model") or {}).get("macroF1"), "heuristicMacroF1": (m.get("heuristic") or {}).get("macroF1"),
                 "headingF1": (head.get("model") or {}).get("f1"), "heuristicHeadingF1": (head.get("heuristic") or {}).get("f1"),
                 "hybridMacroF1": (hyb.get("test") or {}).get("macroF1"),
                 "perClassF1": {k: v.get("f1") for k, v in ((m.get("model") or {}).get("perClass") or {}).items()}},
        "parityOk": (m.get("parity") or {}).get("ok"),
        "note": note,
    }


def append(row: dict) -> None:
    BOARD.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(BOARD, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        os.write(fd, (json.dumps(row, separators=(",", ":")) + "\n").encode())
    finally:
        os.close(fd)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("add")
    a.add_argument("run_dir", type=Path)
    a.add_argument("--dataset-version", required=True)
    a.add_argument("--note", default="")
    a.add_argument("--recipe", default="B")
    a.add_argument("--name")
    s = sub.add_parser("show")
    s.add_argument("--last", type=int, default=20)
    args = ap.parse_args()
    if args.cmd == "add":
        row = row_from_run(args.run_dir, args.dataset_version, args.note, args.recipe, args.name)
        append(row)
        print(f"appended {row['name']} split v{row['splitVersion']} val={row['val']['macroF1']} test={row['test']['macroF1']}")
    else:
        rows = [json.loads(l) for l in BOARD.read_text().splitlines() if l.strip()] if BOARD.exists() else []
        print(f"{'ts':20s} {'name':22s} {'data':12s} sv  {'val':>6s} {'test':>6s} {'headF1':>6s}  note")
        for r in rows[-args.last:]:
            print(f"{r['ts']:20s} {str(r['name'])[:22]:22s} {str(r.get('datasetVersion'))[:12]:12s} {r.get('splitVersion')!s:3s} "
                  f"{(r['val'].get('macroF1') or 0):6.3f} {(r['test'].get('macroF1') or 0):6.3f} {(r['test'].get('headingF1') or 0):6.3f}  {r.get('note', '')[:40]}")


if __name__ == "__main__":
    main()
