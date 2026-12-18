#!/usr/bin/env python3
"""How many synthetic GT tables / cells survive into the ML line dump, and how they are labeled.

The pipeline's table detector removes detected tables' spans from the line stream (`consumedSpanIds`), so only
cells of *undetected* tables become lines. This reports, per table style and overall:

  tables            GT tables
  surviving tables  tables with at least one non-numeric cell appearing as (part of) a dump line
  table_cell lines  dump lines labeled `table_cell`
  mislabeled        dump lines that are exactly a GT cell (or a run of one row's cells) but not labeled table_cell

  table_coverage.py --dump features.jsonl --gt-dir <batch dir containing gt/>
"""

from __future__ import annotations

import argparse
import json
import re
from collections import Counter, defaultdict
from pathlib import Path


def compact(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.lower())


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dump", type=Path, required=True)
    ap.add_argument("--gt-dir", type=Path, required=True)
    a = ap.parse_args()
    docs: dict[str, list[dict]] = defaultdict(list)
    for line in a.dump.open(encoding="utf-8"):
        if line.strip():
            r = json.loads(line)
            docs[r["doc"]].append(r)
    tot = Counter()
    by_kind: dict[str, Counter] = defaultdict(Counter)
    for doc, rows in docs.items():
        gt_path = a.gt_dir / "gt" / f"{doc}.json"
        if not gt_path.exists():
            continue
        gt = json.loads(gt_path.read_text(encoding="utf-8"))
        lines = [(compact(r["text"]), r["label"]) for r in rows]
        for t in gt["tables"]:
            kind = t.get("style", "grid")
            cells = [compact(c["text"]) for c in t["cells"]]
            rowtxt: dict[int, str] = defaultdict(str)
            for c in t["cells"]:
                rowtxt[c["row"]] += compact(c["text"])
            words = [c for c in cells if len(c) >= 4 and not c.isdigit()]
            surviving = any(c in ln for c in words for ln, _ in lines if len(ln) >= len(c))
            exactish = [(ln, lab) for ln, lab in lines if ln and (ln in cells or any(ln in rt for rt in rowtxt.values() if len(ln) >= 4))]
            labeled = sum(1 for _, lab in exactish if lab == "table_cell")
            mislabeled = len(exactish) - labeled
            for c in (tot, by_kind[kind]):
                c["tables"] += 1
                c["surviving tables"] += int(bool(exactish) and surviving)
                c["table_cell lines"] += labeled
                c["mislabeled"] += mislabeled
    print("| style | tables | surviving tables | table_cell lines | mislabeled cell-like lines |")
    print("|---|---|---|---|---|")
    for k in sorted(by_kind):
        v = by_kind[k]
        print(f"| {k} | {v['tables']} | {v['surviving tables']} | {v['table_cell lines']} | {v['mislabeled']} |")
    print(f"| **all** | {tot['tables']} | {tot['surviving tables']} | {tot['table_cell lines']} | {tot['mislabeled']} |")
    labels = Counter(r["label"] for rows in docs.values() for r in rows)
    print(f"line labels: table_cell={labels['table_cell']} code={labels['code']} of {sum(labels.values())} lines in {len(docs)} docs")


if __name__ == "__main__":
    main()
