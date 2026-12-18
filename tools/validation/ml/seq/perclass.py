"""Per-class F1 table (system vs reference, paired-bootstrap delta + significance) from evaluate.py --json-out."""
import json
import sys

J = json.load(open(sys.argv[1]))
systems = sys.argv[2:]
ref = "LightGBM B"
classes = ["body", "h1", "h2", "h3", "h4", "h5", "list_item", "caption", "footnote", "artifact", "table_cell", "formula", "other", "code"]
print("| class | heuristic | " + ref + " | " + " | ".join(f"{s} (Δ vs B)" for s in systems) + " |")
print("|---|---|---|" + "---|" * len(systems))
for c in classes + ["macro", "head", "hlevel"]:
    k = "f1_" + c if c in classes else c
    row = [f"{J['heuristic'][k]['point']:.3f}", f"{J[ref][k]['point']:.3f}"]
    for s in systems:
        e = J[s][k]
        sig = " **sig**" if e["delta_lo"] > 0 or e["delta_hi"] < 0 else " ns"
        row.append(f"{e['point']:.3f} ({e['delta_vs_ref']:+.3f}{sig})")
    name = {"macro": "**macro-F1**", "head": "**heading F1 (any level)**", "hlevel": "**h1-h3 mean**"}.get(c, c)
    print(f"| {name} | " + " | ".join(row) + " |")
