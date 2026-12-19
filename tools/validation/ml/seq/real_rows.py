"""Retention of the heuristic's headings on REAL PDFs without ground truth (python-side twin of `real_pdf_check.py`; works for any
model incl. the ones whose input contract the TS runtime does not know yet).  Rows come from `tools/validation/src/a11y/dumpPdfLines.ts`
-> `prep_v4s.py --force-split test --group 5`.

  real_rows.py --data data_real.npz --sys name=runs/dir [--sys ...] [--docs pdfjs-canvas-vectors rfc9457-problem-details ...]
Per document: heuristic headings, headings kept by the model (any h1-h6 predicted on the same line), mean over seeds [min-max], and the
lines the model PROMOTES (predicts a heading where the heuristic has none).
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np

import seqlib as S
import torch

DOCS = ["pdfjs-canvas-vectors", "rfc9457-problem-details", "pdfjs-tracemonkey", "arxiv-2411-12035-dns-parsing"]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--sys", action="append", required=True)
    ap.add_argument("--docs", nargs="+", default=DOCS)
    ap.add_argument("--taus", type=float, nargs="*", default=[], help="also report retention under confidence-thresholded demotion: kept when P(h1..h6) >= TAU")
    ap.add_argument("--md", type=Path)
    a = ap.parse_args()
    d = np.load(a.data)
    docn = [str(x) for x in d["docnames"]]
    h = d["h"].astype(int)
    hh = (h >= 1) & (h <= 6)
    sel = {n: np.flatnonzero((d["doc"] == docn.index("real/" + n)) & (d["split"] == 2)) for n in a.docs if "real/" + n in docn}
    L = ["| system | " + " | ".join(f"{n} (heur {int(hh[r].sum())})" for n, r in sel.items()) + " | all 13 test-documents: kept / heur |", "|---|" + "---|" * (len(sel) + 1)]
    allr = np.flatnonzero(d["split"] == 2)
    for spec in a.sys:
        tk: dict = {}
        nm, p = spec.split("=", 1)
        kept = {n: [] for n in sel}
        prom = {n: [] for n in sel}
        tot = []
        for f in sorted(Path(p).glob("seed*.pt")):
            ck = torch.load(f, map_location=S.DEV, weights_only=False)
            D = S.load_data(a.data, norm=ck["norm"], relsize=bool(ck["norm"].get("relsize")), doctype=bool(ck["norm"].get("doctype")))
            net = S.SeqNet(ck["n_feat"], ck["vocab"], S.Cfg(**ck["cfg"])).to(S.DEV)
            net.load_state_dict(ck["state"])
            rows, lp = S.predict_logits(net, D, 2, 128)
            pred = np.full(len(h), -1)
            pred[rows] = lp.argmax(1)
            ph = (pred >= 1) & (pred <= 6)
            phd = np.zeros(len(h)); phd[rows] = np.exp(lp[:, 1:7]).sum(1)
            for t in a.taus:
                for n, r in sel.items():
                    tk.setdefault((t, n), []).append(int((hh[r] & (phd[r] >= t)).sum()))
                tk.setdefault((t, "_all"), []).append(int((hh[allr] & (phd[allr] >= t)).sum()))
            for n, r in sel.items():
                kept[n].append(int((hh[r] & ph[r]).sum()))
                prom[n].append(int((~hh[r] & ph[r]).sum()))
            tot.append(int((hh[allr] & ph[allr]).sum()))
        L.append(f"| {nm} ({len(tot)}) | " + " | ".join(f"{np.mean(kept[n]):.1f} [{min(kept[n])}-{max(kept[n])}] (+{np.mean(prom[n]):.1f})" for n in sel) + f" | {np.mean(tot):.1f} / {int(hh[allr].sum())} |")
        for t in a.taus:
            L.append(f"| &nbsp;&nbsp;{nm}, tau={t} | " + " | ".join(f"{np.mean(tk[(t, n)]):.1f}" for n in sel) + f" | {np.mean(tk[(t, '_all')]):.1f} / {int(hh[allr].sum())} |")
    txt = "\n".join(L)
    print(txt)
    if a.md:
        a.md.write_text(txt + "\n")


if __name__ == "__main__":
    main()
