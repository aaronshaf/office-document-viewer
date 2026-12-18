"""Compact table from evaluate.py --json-out files: rows = systems, columns = metrics, delta vs the file's reference in ().

  views_table.py --ref "LightGBM B" --cols macro,head,... --sys a,b,c  file.json [file2.json ...]   (one table per file)
"""
import argparse
import json

ap = argparse.ArgumentParser()
ap.add_argument("files", nargs="+")
ap.add_argument("--ref", default="LightGBM B")
ap.add_argument("--sys", required=True)
ap.add_argument("--cols", default="macro,head,hlevel,f1_list_item,f1_caption,f1_footnote")
a = ap.parse_args()
names = {"macro": "macro-F1", "head": "heading F1", "hlevel": "h1-h3", "f1_list_item": "list_item", "f1_caption": "caption",
         "f1_footnote": "footnote", "f1_table_cell": "table_cell", "f1_h1": "h1", "f1_h2": "h2", "f1_h3": "h3"}
cols = a.cols.split(",")
for f in a.files:
    J = json.load(open(f))
    print(f"\n`{f.split('/')[-1]}`\n")
    print("| system | " + " | ".join(names.get(c, c) for c in cols) + " |")
    print("|---|" + "---|" * len(cols))
    for s in a.sys.split(","):
        row = []
        for c in cols:
            e = J[s][c]
            if s == a.ref or "delta_vs_ref" not in e:
                row.append(f"{e['point']:.3f}")
            else:
                sig = "*" if e["delta_lo"] > 0 or e["delta_hi"] < 0 else ""
                row.append(f"{e['point']:.3f} ({e['delta_vs_ref']:+.3f}{sig})")
        print(f"| {s} | " + " | ".join(row) + " |")
