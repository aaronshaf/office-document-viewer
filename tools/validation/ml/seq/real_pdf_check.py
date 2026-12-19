"""In-product check of candidate sequence models on REAL PDFs (the viewer's own parse path, `seqModelSanity.ts`): how many of the
heuristic's headings survive, per document and seed (the demotion regression shows up as pdfjs-canvas-vectors 9 -> 2).

  real_pdf_check.py --run NAME=runs/dir [--run ...] [--seeds 1 2 3 4 5] [--repo ~/odv-corpus3] [--md out.md]
Packs `seed{k}.pt` of each run into an `odv-seq-v1` int8 container (ml-work cache, never committed) and runs
`bun tools/validation/src/a11y/seqModelSanity.ts` on the PDFs of --pdfs (default: 4 documents of apps/viewer/public/test-documents).
`--repo` must be a checkout with node_modules (the PDF runtime needs the workspace packages); the TS under test is that checkout's.
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
PDFS = ["pdfjs-canvas-vectors.pdf", "rfc9457-problem-details.pdf", "pdfjs-tracemonkey.pdf", "arxiv-2411-12035-dns-parsing.pdf"]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", action="append", required=True)
    ap.add_argument("--seeds", type=int, nargs="+", default=[1, 2, 3, 4, 5])
    ap.add_argument("--repo", type=Path, default=Path.home() / "odv-seq3")
    ap.add_argument("--pdf-dir", type=Path, default=Path.home() / "odv-scorer/apps/viewer/public/test-documents")
    ap.add_argument("--pdfs", nargs="+", default=PDFS)
    ap.add_argument("--gbdt", type=Path, default=Path.home() / "odv-ml-work/final/odv-gbdt-v1.json")
    ap.add_argument("--cache", type=Path, default=Path.home() / "odv-ml-work/seq3/models/cache")
    ap.add_argument("--md", type=Path)
    a = ap.parse_args()
    a.cache.mkdir(parents=True, exist_ok=True)
    pdfs = [str(a.pdf_dir / p) for p in a.pdfs]
    res: dict[str, dict[str, list[int]]] = {}
    lost: dict[str, dict[str, list[str]]] = {}
    heur: dict[str, int] = {}
    for spec in a.run:
        nm, d = spec.split("=", 1)
        for s in a.seeds:
            ck = Path(d) / f"seed{s}.pt"
            if not ck.exists():
                continue
            binf = a.cache / f"{nm}_s{s}.bin"
            subprocess.run([sys.executable, str(HERE / "pack_container.py"), "--ckpt", str(ck), "--out", str(binf)], check=True, capture_output=True, env={"CUDA_VISIBLE_DEVICES": "", **__import__("os").environ})
            out = subprocess.run(["bun", "tools/validation/src/a11y/seqModelSanity.ts", *pdfs], cwd=a.repo, capture_output=True, text=True,
                                 env={**__import__("os").environ, "ODV_SEQ_MODEL": str(binf), "ODV_LINE_ROLE_MODEL": str(a.gbdt)}).stdout
            js = json.loads(re.search(r"ODV_SEQ_SANITY_JSON=(.*)", out).group(1))
            cur = None
            for line in out.splitlines():
                m = re.match(r"== (\S+):", line)
                if m:
                    cur = m.group(1)
                if cur and "demoted by seq" in line:
                    lost.setdefault(nm, {}).setdefault(cur, []).extend(re.findall(r'h\d "([^"]*)"', line))
            for r in js:
                res.setdefault(nm, {}).setdefault(r["name"], []).append(r["seq"])
                heur[r["name"]] = r["heuristic"]
            print(nm, s, [(r["name"][:12], r["heuristic"], r["seq"]) for r in js], flush=True)
    names = list(heur)
    L = ["| system (seeds) | " + " | ".join(f"{n.replace('.pdf', '')} (heur {heur[n]})" for n in names) + " |", "|---|" + "---|" * len(names)]
    for nm, d in res.items():
        L.append(f"| {nm} ({len(next(iter(d.values())))}) | " + " | ".join(f"{sum(d[n]) / len(d[n]):.1f} [{min(d[n])}-{max(d[n])}]" for n in names) + " |")
    L.append("\nMost often demoted headings of pdfjs-canvas-vectors / rfc9457 (count over seeds):")
    import collections
    for nm, d in lost.items():
        for doc in ("pdfjs-canvas-vectors.pdf", "rfc9457-problem-details.pdf"):
            c = collections.Counter(d.get(doc, []))
            L.append(f"- {nm} / {doc.split('.')[0]}: " + (", ".join(f"{t} x{n}" for t, n in c.most_common(8)) or "none"))
    txt = "\n".join(L)
    print(txt)
    if a.md:
        a.md.write_text(txt + "\n")


if __name__ == "__main__":
    main()
