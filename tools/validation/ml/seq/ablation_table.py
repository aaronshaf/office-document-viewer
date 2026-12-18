"""Ablation markdown table from evaluate.py JSONs (169 and orig-91 TEST) + runs/*/summary.json (VAL, params)."""
import json
import statistics as st
import sys
from pathlib import Path

runs, j169, j91 = Path(sys.argv[1]), json.load(open(sys.argv[2])), json.load(open(sys.argv[3]))
order = sys.argv[4:]


def cell(J, k, m):
    e = J[k][m]
    if k == "LightGBM B":
        return f"{e['point']:.3f} ±{e['sd']:.3f}"
    sig = "*" if e["delta_lo"] > 0 or e["delta_hi"] < 0 else ""
    return f"{e['point']:.3f} ({e['delta_vs_ref']:+.3f}{sig})"


print("| system | params | VAL macro | TEST-169 macro | heading | h1-h3 | list_item | table_cell | TEST-91 macro | heading | h1-h3 |")
print("|---|---|---|---|---|---|---|---|---|---|---|")
for k in ["heuristic", "LightGBM B"] + order:
    if k == "heuristic":
        print(f"| heuristic | - | - | {j169[k]['macro']['point']:.3f} | {j169[k]['head']['point']:.3f} | {j169[k]['hlevel']['point']:.3f} | {j169[k]['f1_list_item']['point']:.3f} | {j169[k]['f1_table_cell']['point']:.3f} | {j91[k]['macro']['point']:.3f} | {j91[k]['head']['point']:.3f} | {j91[k]['hlevel']['point']:.3f} |")
        continue
    if k == "LightGBM B":
        p, v = "~0.48 MB (720 trees)", "0.496"
    else:
        s = json.load(open(runs / k / "summary.json"))["runs"]
        p, v = f"{s[0]['params'] / 1000:.0f}k", f"{st.mean(x['val_macroF1'] for x in s):.3f}"
    print(f"| {k} | {p} | {v} | " + " | ".join(cell(j169, k, m) for m in ("macro", "head", "hlevel", "f1_list_item", "f1_table_cell")) + " | " + " | ".join(cell(j91, k, m) for m in ("macro", "head", "hlevel")) + " |")
