"""Print the ablation table (markdown) from `label=metrics.json` pairs; heuristic column comes from the first run."""

from __future__ import annotations

import json
import sys
from pathlib import Path

KEYS = ["h1", "h2", "h3", "list_item", "table_cell", "caption", "footnote", "code"]


def main() -> None:
    runs = []
    for arg in sys.argv[1:]:
        label, path = arg.split("=", 1)
        runs.append((label, json.loads(Path(path).read_text())))
    cols = ["macro-F1", "val macro-F1", *KEYS, "heading F1"]
    print("| run | " + " | ".join(cols) + " |")
    print("|" + "---|" * (len(cols) + 1))
    first = runs[0][1]
    heur = first["heuristic"]
    hh = first["headingAnyLevel"]["heuristic"]["f1"]
    print(f"| heuristic | {heur['macroF1']:.3f} | - | " + " | ".join(f"{heur['perClass'][k]['f1']:.3f}" for k in KEYS) + f" | {hh:.3f} |")
    for label, m in runs:
        pc = m["model"]["perClass"]
        print(f"| {label} model | {m['model']['macroF1']:.3f} | {m.get('valMacroF1', float('nan')):.3f} | " + " | ".join(f"{pc[k]['f1']:.3f}" for k in KEYS) + f" | {m['headingAnyLevel']['model']['f1']:.3f} |")
        h = m["hybrid"]["test"]
        print(f"| {label} hybrid | {h['macroF1']:.3f} | {m['hybrid']['val']['macroF1']:.3f} | " + " | ".join(f"{h['perClass'][k]['f1']:.3f}" for k in KEYS) + f" | {h['headingAnyLevel']['f1']:.3f} |")


if __name__ == "__main__":
    main()
