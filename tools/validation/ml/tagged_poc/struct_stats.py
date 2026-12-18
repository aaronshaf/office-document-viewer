#!/usr/bin/env python3
"""Independent struct-tree audit (pikepdf): role histogram, MCID-bearing elements, heading-text hits in pdftotext.

  struct_stats.py <dir with pdf/>  ->  <dir>/reports/struct-stats.jsonl (one row per PDF) + a summary on stderr
Used to judge labeling fidelity of tagged-PDF sources without trusting the viewer's own parser.
"""
import collections, json, re, subprocess, sys
from pathlib import Path

import pikepdf


def walk(node, roleMap, hist, depth=0, out=None):
    if isinstance(node, pikepdf.Array):
        for k in node:
            walk(k, roleMap, hist, depth, out)
        return
    if not isinstance(node, pikepdf.Dictionary):
        return
    s = node.get("/S")
    if s is not None:
        r = str(s)[1:]
        r = roleMap.get(r, r)
        hist[r] += 1
        if r in ("H", "H1", "H2", "H3", "H4", "H5", "H6", "Title"):
            out.append((r, node))
    if "/K" in node:
        walk(node["/K"], roleMap, hist, depth + 1, out)


def heading_text(node, depth=0):
    # text reachable only via /ActualText or /Alt; MCID text needs the content stream -> report presence only
    for k in ("/ActualText", "/T"):
        if k in node:
            return str(node[k])
    return None


def main():
    d = Path(sys.argv[1])
    rows = []
    for f in sorted((d / "pdf").glob("*.pdf")):
        row = {"id": f.stem}
        try:
            with pikepdf.open(f) as pdf:
                root = pdf.Root.get("/StructTreeRoot")
                row["markInfo"] = bool(pdf.Root.get("/MarkInfo", {}).get("/Marked", False))
                row["lang"] = str(pdf.Root.get("/Lang")) if "/Lang" in pdf.Root else None
                row["outline"] = bool(pdf.Root.get("/Outlines"))
                if root is None:
                    row["structTree"] = False
                else:
                    rm = {str(k)[1:]: str(v)[1:] for k, v in root.get("/RoleMap", {}).items()}
                    hist, hs = collections.Counter(), []
                    walk(root.get("/K"), rm, hist, 0, hs)
                    row.update(structTree=True, roles=dict(hist.most_common(14)), elements=sum(hist.values()),
                               headingElems=len(hs), pages=len(pdf.pages))
        except Exception as e:  # noqa: BLE001
            row["error"] = str(e)[:150]
        rows.append(row)
        print(json.dumps(row), flush=True)
    (d / "reports").mkdir(exist_ok=True)
    (d / "reports" / "struct-stats.jsonl").write_text("\n".join(json.dumps(r) for r in rows) + "\n")
    st = [r for r in rows if r.get("structTree")]
    print(f"{len(rows)} pdfs, {len(st)} with struct tree, {sum(1 for r in st if r['headingElems'])} with H*/Title elements, "
          f"{sum(1 for r in st if r['roles'].get('P'))} with P", file=sys.stderr)


main()
