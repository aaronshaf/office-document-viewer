"""Stream a combined JSONL into a lean copy for memory-capped training: drops synthetic rows (the real-only recipe never trains on
them and they are always TRAIN), `outline_*` features (the recipe excludes them) and the line text. Row order and every other value
are untouched, so a model trained on the lean file is the same model.

  python lean_combined.py combined5.jsonl combined5-lean.jsonl
"""
from __future__ import annotations

import json
import sys

src, dst = sys.argv[1], sys.argv[2]
kept = dropped = 0
with open(src, encoding="utf-8") as fi, open(dst, "w", encoding="utf-8") as fo:
    for line in fi:
        r = json.loads(line)
        if str(r.get("source", "")).startswith("synth"):
            dropped += 1
            continue
        r["features"] = {k: v for k, v in r["features"].items() if not k.startswith("outline_")}
        r["text"] = ""
        fo.write(json.dumps(r, separators=(",", ":")) + "\n")
        kept += 1
print(f"kept {kept} rows, dropped {dropped} synthetic rows", file=sys.stderr)
