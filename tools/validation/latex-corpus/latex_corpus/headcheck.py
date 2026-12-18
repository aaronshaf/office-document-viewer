"""Independent heading spot-check of N accepted papers (needs the feature dump, i.e. the PDF side).

  python -m latex_corpus.headcheck --ids a,b,c --dump line-features.jsonl --work-dir D [--n 5]

Per paper: (a) `\\section`-family commands counted with a plain regex over every .tex file of the unpacked source (does not
use the project's parser), (b) GT headings from gt/<id>.json, (c) GT headings for which a PDF line labeled h2..h6 / h1 exists
in the dump (compact-text containment either way). Prints a markdown table; the table is only as independent as (a).
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

from .tex_parse import compact_text

SEC = re.compile(r"\\(?:chapter|section|subsection|subsubsection|paragraph|subparagraph)\*?\s*(?:\[[^\]]*\])?\s*\{")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ids", required=True)
    ap.add_argument("--dump", type=Path, required=True)
    ap.add_argument("--work-dir", type=Path, required=True)
    a = ap.parse_args()
    ids = a.ids.split(",")
    lines: dict[str, list[tuple[str, str]]] = {i: [] for i in ids}
    with a.dump.open() as fh:
        for ln in fh:
            for i in ids:
                if ln.startswith(f'{{"doc":"{i}"'):
                    r = json.loads(ln)
                    if r["label"] in ("h1", "h2", "h3", "h4", "h5", "h6"):
                        lines[i].append((r["label"], compact_text(r["text"])))
    print("| paper | source sectioning cmds | GT headings | GT headings with a labeled h* PDF line | example unmatched |")
    print("|---|---|---|---|---|")
    tot = [0, 0, 0]
    for i in ids:
        src = a.work_dir / "unpacked" / i.replace("/", "_")
        n_src = sum(len(SEC.findall(p.read_text(errors="ignore"))) for p in src.rglob("*.tex"))
        gt = json.loads((a.work_dir / "gt" / f"{i.replace('/', '_')}.json").read_text())
        heads = [h["text"] for h in gt["headings"]]
        hit, miss = 0, []
        for h in heads:
            c = compact_text(h)
            if c and any(c in t or (len(t) >= 6 and t in c) for _, t in lines[i]):
                hit += 1
            else:
                miss.append(h)
        tot = [tot[0] + n_src, tot[1] + len(heads), tot[2] + hit]
        print(f"| {i} | {n_src} | {len(heads)} | {hit} | {(miss[0][:40] if miss else '-')} |")
    print(f"| **total** | {tot[0]} | {tot[1]} | {tot[2]} ({tot[2] / max(1, tot[1]):.0%}) | |")


if __name__ == "__main__":
    main()
