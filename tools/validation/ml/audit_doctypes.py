"""Per-document-type label report (paper / long paper / thesis-book, by page count, \\documentclass and heading commands).

Compares the v3 labels with the audited ones: unmatched-line rate (the `other` fallback), heading-level convention
(lowest `h` level present; chapter == section collisions) and the fallback-title flag. Reads the TS dump reports
(`*.jsonl.report.json`) of both label generations and the old / new gt JSON directories.

  audit_doctypes.py --old-gt latex/gt --new-gt audit/gt --old-reports latex.jsonl.report.json latex-b2.jsonl.report.json \
      --new-reports dump-out/s_aa.jsonl.report.json ... --out doctypes.json --md doctypes.md
"""
from __future__ import annotations

import argparse
import collections
import json
import re
from pathlib import Path

from label_audit import doc_kind


def heading_info(g: dict) -> dict:
    roles = [b["role"] for b in g["blocks"] if b.get("kind") == "heading"]
    by_cmd: dict[str, set] = collections.defaultdict(set)
    for b in g["blocks"]:
        if b.get("kind") == "heading":
            by_cmd[b.get("source")].add(b["role"])
    lowest = min((int(r[1:]) for r in roles), default=None)
    collide = "chapter" in by_cmd and "section" in by_cmd and bool(by_cmd["chapter"] & by_cmd["section"])
    return {"lowest": lowest, "collision": collide, "nHeadings": len(roles)}


def load_reports(paths: list[Path]) -> dict[str, dict]:
    out = {}
    for p in paths:
        for r in json.loads(p.read_text())["docs"]:
            out[r["doc"].replace("latex/", "")] = r
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--old-gt", type=Path, required=True)
    ap.add_argument("--new-gt", type=Path, required=True)
    ap.add_argument("--old-reports", type=Path, nargs="+", required=True)
    ap.add_argument("--new-reports", type=Path, nargs="+", required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--md", type=Path)
    a = ap.parse_args()
    old_r, new_r = load_reports(a.old_reports), load_reports(a.new_reports)
    agg: dict[str, collections.Counter] = collections.defaultdict(collections.Counter)
    for f in sorted(a.new_gt.glob("*.json")):
        gn = json.loads(f.read_text())
        go = json.loads((a.old_gt / f.name).read_text())
        cmds = collections.Counter(h["cmd"] for h in gn.get("sourceHeadings", []))
        lay = gn.get("layout", {})
        fb = "fallback_title_from_arxiv_metadata" in gn.get("parseNotes", [])
        kind = doc_kind(lay.get("documentclass"), lay.get("pages"), cmds.get("chapter", 0) > 0)
        key = kind
        c = agg[key]
        c["docs"] += 1
        c["fallbackTitle"] += fb
        c["hasChapter"] += cmds.get("chapter", 0) > 0
        c["pages"] += lay.get("pages") or 0
        ho, hn = heading_info(go), heading_info(gn)
        c["collisionOld"] += ho["collision"]
        c["collisionNew"] += hn["collision"]
        c["lowestH1"] += hn["lowest"] == 1
        c["lowestH2"] += hn["lowest"] == 2
        c["lowestOther"] += hn["lowest"] not in (1, 2)
        c["headingLevelsChanged"] += go["headings"] != gn["headings"]
        c["textChanged"] += [b["text"] for b in go["blocks"]] != [b["text"] for b in gn["blocks"]]
        c["missingInput"] += any(n.startswith("missing_input") for n in gn.get("parseNotes", []))
        stem = f.stem
        if stem in old_r and stem in new_r:
            c["lines"] += new_r[stem]["lines"]
            c["unmatchedOld"] += old_r[stem]["unmatched"]
            c["unmatchedNew"] += new_r[stem]["unmatched"]
            for r, v in new_r[stem]["reasons"].items():
                c["reason:" + r] += v
    out = {}
    for k, c in agg.items():
        n = c["docs"]
        out[k] = {
            "docs": n, "meanPages": round(c["pages"] / n, 1), "fallbackTitleDocs": c["fallbackTitle"], "chapterDocs": c["hasChapter"],
            "missingInputDocs": c["missingInput"], "chapterEqualsSectionLevelOld": c["collisionOld"], "chapterEqualsSectionLevelNew": c["collisionNew"],
            "lowestHeadingLevel": {"h1": c["lowestH1"], "h2": c["lowestH2"], "other": c["lowestOther"]},
            "gtHeadingLevelsChangedDocs": c["headingLevelsChanged"], "gtTextChangedDocs": c["textChanged"],
            "lines": c["lines"], "unmatchedRateOld": round(c["unmatchedOld"] / max(1, c["lines"]), 4),
            "unmatchedRateNew": round(c["unmatchedNew"] / max(1, c["lines"]), 4),
            "newReasons": {r[7:]: round(v / max(1, c["lines"]), 4) for r, v in c.items() if r.startswith("reason:")},
        }
    a.out.write_text(json.dumps(out, indent=1) + "\n")
    if a.md:
        rows = ["| doc type | docs | mean pages | fallback title | chapter docs | chapter==section (old->new) | lowest level h1 / h2 / other | unmatched old -> new |",
                "|---|---|---|---|---|---|---|---|"]
        for k, v in sorted(out.items()):
            lh = v["lowestHeadingLevel"]
            rows.append(f"| {k} | {v['docs']} | {v['meanPages']} | {v['fallbackTitleDocs']} | {v['chapterDocs']} | {v['chapterEqualsSectionLevelOld']} -> {v['chapterEqualsSectionLevelNew']} | "
                        f"{lh['h1']} / {lh['h2']} / {lh['other']} | {v['unmatchedRateOld']:.1%} -> {v['unmatchedRateNew']:.1%} |")
        a.md.write_text("\n".join(rows) + "\n")
    print(json.dumps({k: {kk: vv for kk, vv in v.items() if kk in ("docs", "unmatchedRateOld", "unmatchedRateNew")} for k, v in out.items()}, indent=1))


if __name__ == "__main__":
    main()
