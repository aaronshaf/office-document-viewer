"""Numbering-stripped stress: recall on the GT headings that were NUMBERED in the original document, before vs after the numbers are removed.

  stress_report.py --orig data_v4s.npz --strip data_v4s_strip.npz --sys name=orig_dir:strip_dir [--sys ...] [--boot 1000]
`orig_dir`/`strip_dir` hold seed*.npz scored on the original / the stripped npz (same rows, `score_ckpt.py` or `run.py`).
Reported per system (mean over seeds, 95% document-bootstrap interval of the seed mean): recall original, recall stripped, drop;
level-agnostic heading F1 original -> stripped on the whole TEST (stripped docs: all numbered headings lose their number).
"""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--orig", type=Path, required=True)
    ap.add_argument("--strip", type=Path, required=True)
    ap.add_argument("--sys", action="append", required=True)
    ap.add_argument("--boot", type=int, default=1000)
    ap.add_argument("--md", type=Path)
    a = ap.parse_args()
    d = np.load(a.orig)
    rows = np.flatnonzero(d["split"] == 2)
    y, nl, doc = d["y"][rows].astype(int), d["numlen"][rows], d["doc"][rows]
    gh = (y >= 1) & (y <= 6)
    tgt = gh & (nl > 0)  # headings that lose their number in the stripped set
    udoc, di = np.unique(doc, return_inverse=True)
    rng = np.random.default_rng(0)
    W = rng.multinomial(len(udoc), np.ones(len(udoc)) / len(udoc), size=a.boot).astype(float)

    def stats(p):
        ph = (p >= 1) & (p <= 6)
        f = lambda m: np.bincount(di, weights=m.astype(float), minlength=len(udoc))
        return np.stack([f(tgt & ph), f(tgt), f(gh & ph), f(gh), f(ph), ], 0)  # tp_t, n_t, tp_all, n_all, n_pred

    out = ["| system | numbered-heading recall (orig) | recall after stripping | drop [95% CI] | heading F1 orig | heading F1 stripped | drop [95% CI] |", "|---|---|---|---|---|---|---|"]
    for s in a.sys:
        nm, dirs = s.split("=", 1)
        do, ds = (Path(x) for x in dirs.split(":"))
        res = []
        for f in sorted(do.glob("seed*.npz")):
            fs = ds / f.name
            po, ps = (np.load(q)["test_lp"].astype(np.float32).argmax(1) for q in (f, fs))
            res.append((stats(po), stats(ps)))
        so = np.stack([r[0] for r in res]); ss = np.stack([r[1] for r in res])  # [S, 5, D]
        def rec(st):  # [S,5,D] -> [B]
            t = np.einsum("bd,sjd->bsj", W, st)
            return (t[..., 0] / np.maximum(t[..., 1], 1)).mean(1)
        def f1(st):
            t = np.einsum("bd,sjd->bsj", W, st)
            return (2 * t[..., 2] / np.maximum(t[..., 3] + t[..., 4], 1)).mean(1)
        ro, rs, fo, fs_ = rec(so), rec(ss), f1(so), f1(ss)
        ci = lambda v: np.percentile(v, [2.5, 97.5])
        pt = lambda v: v.mean()
        pr = lambda st, k: (st.sum(2)[:, 0] / np.maximum(st.sum(2)[:, 1], 1)).mean()
        r_o, r_s = pr(so, 0), pr(ss, 0)
        h_o = (2 * so.sum(2)[:, 2] / np.maximum(so.sum(2)[:, 3] + so.sum(2)[:, 4], 1)).mean()
        h_s = (2 * ss.sum(2)[:, 2] / np.maximum(ss.sum(2)[:, 3] + ss.sum(2)[:, 4], 1)).mean()
        a1, b1 = ci(rs - ro); a2, b2 = ci(fs_ - fo)
        out.append(f"| {nm} | {r_o:.3f} | {r_s:.3f} | {r_s - r_o:+.3f} [{a1:+.3f}, {b1:+.3f}] | {h_o:.3f} | {h_s:.3f} | {h_s - h_o:+.3f} [{a2:+.3f}, {b2:+.3f}] |")
    out.insert(0, f"stripped-heading lines: {int(tgt.sum())} of {int(gh.sum())} TEST GT headings, {len(udoc)} docs\n")
    txt = "\n".join(out)
    print(txt)
    if a.md:
        a.md.write_text(txt + "\n")


if __name__ == "__main__":
    main()
