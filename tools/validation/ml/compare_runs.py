#!/usr/bin/env python3
"""Markdown comparison of training runs (metrics.json files): model-only vs hybrid vs heuristic on TEST."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

FOCUS = ["h1", "h2", "h3", "list_item", "artifact", "table_cell", "code"]


def cell(v: float | None, n: int | None = None) -> str:
    if v is None:
        return "—"
    return f"{v:.3f}"


def row_for(label: str, m: dict) -> dict[str, str]:
    out: dict[str, str] = {}
    hyb = (m.get("hybrid") or {}).get("test") or {}
    heur_pc = m["heuristic"]["perClass"]
    for kind, block in (("model", m["model"]), ("hybrid", hyb)):
        if not block:
            continue
        pc = block["perClass"]
        d = {
            "macro": block["macroF1"],
            **{c: (pc[c]["f1"] if pc.get(c, {}).get("support", 0) > 0 else None) for c in FOCUS},
        }
        head = (m["headingAnyLevel"].get(kind) if kind == "model" else (hyb.get("headingAnyLevel"))) or {}
        d["heading"] = head.get("f1")
        out[kind] = d
    out["heuristic"] = {
        "macro": m["heuristic"]["macroF1"],
        **{c: (heur_pc[c]["f1"] if heur_pc.get(c, {}).get("support", 0) > 0 else None) for c in FOCUS},
        "heading": m["headingAnyLevel"]["heuristic"]["f1"],
    }
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("runs", nargs="+", help="label=path/to/metrics.json")
    args = ap.parse_args()
    cols = ["macro-F1", *FOCUS, "heading-any F1"]
    print("| run | policy | " + " | ".join(cols) + " |")
    print("|" + "---|" * (len(cols) + 2))
    for spec in args.runs:
        label, path = spec.split("=", 1)
        m = json.loads(Path(path).read_text())
        r = row_for(label, m)
        h = r["heuristic"]
        print(f"| {label} | heuristic | {cell(h['macro'])} | " + " | ".join(cell(h[c]) for c in FOCUS) + f" | {cell(h['heading'])} |")
        for kind in ("model", "hybrid"):
            if kind in r:
                d = r[kind]
                print(f"| {label} | {kind} | {cell(d['macro'])} | " + " | ".join(cell(d[c]) for c in FOCUS) + f" | {cell(d['heading'])} |")


if __name__ == "__main__":
    main()
