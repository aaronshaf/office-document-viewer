"""Hard-example mining: which GROUND-TRUTH headings does a sequence model demote / miss, split by numbered vs unnumbered,
font-size, document type and corpus.  Only documents the scored models never trained on are used (VAL + TEST of splits-v4 for
a v3-trained model; the PMC set is outside every split).

  mine.py --data data_v4s.npz --sys shipped=runs/ship_r2_text_d128_v4s --gbdt B3=...,... --extra pmc=data_pmc.npz:runs/ship_r2_text_d128_pmc \
          --splits 1 2 --md results/seq3_mining.md --json-out results/seq3_mining.json
A GT heading is "recovered" when the model predicts ANY h1-h6 on it (level-agnostic); "demoted" = predicted a non-heading class.
Numbered = text starts with a section number (`numlen > 0` or `startsWithNumbering`); `--sys` = seed dirs (seed-mean of the per-seed rates).
"""
from __future__ import annotations

import argparse
import collections
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import CLASSES  # noqa: E402

GROUPS = {0: "round-trip (DOCX/ODT->PDF)", 1: "arXiv batch 1", 2: "arXiv batch 2", 3: "arXiv batch 3", 4: "PMC JATS (tagged, unseen)"}
RATIO_BINS = [(0, 0.995, "<1.0 (smaller than body)"), (0.995, 1.05, "1.0-1.05 (body size)"), (1.05, 1.15, "1.05-1.15"), (1.15, 1.35, "1.15-1.35"), (1.35, 99, ">1.35")]


def decode(t):
    return "".join(chr(c) for c in t if c > 1)


class Pool:
    """Rows of one npz + predictions of several systems (list of per-seed argmax arrays over the selected rows)."""

    def __init__(self, data: Path, splits: list[int], sysdirs: dict, gbdt: dict, heuristic=True, tag=""):
        d = np.load(data)
        self.names = [str(n) for n in d["docnames"]]
        fn = [str(n) for n in d["names"]]
        self.rows = np.flatnonzero(np.isin(d["split"], splits))
        r = self.rows
        self.y = d["y"][r].astype(int)
        self.numlen = d["numlen"][r]
        self.num = (self.numlen > 0) | (d["x"][r, fn.index("startsWithNumbering")] > 0.5)
        self.doc, self.group = d["doc"][r], d["group"][r]
        self.ratio = d["x"][r, fn.index("fontSizeRatioToBody")]
        self.bold = d["x"][r, fn.index("isBold")]
        self.tier = d["x"][r, fn.index("sizeTierRank")]
        self.pages = d["x"][r, fn.index("doc_pageCount")]
        self.txt = d["txt"][r]
        self.pred: dict[str, list[np.ndarray]] = {}
        if heuristic:
            self.pred["heuristic"] = [d["h"][r].astype(int)]
        for nm, ms in gbdt.items():
            import lightgbm as lgb
            self.pred[nm] = [lgb.Booster(model_file=m).predict(d["x"][r]).argmax(1) for m in ms]
        for nm, p in sysdirs.items():
            ps = []
            for f in sorted(Path(p).glob("seed*.npz")):
                z = np.load(f)
                lp = np.concatenate([z[k + "_lp"].astype(np.float32) for k in ("val", "test") if k + "_lp" in z.files and np.isin(z[k + "_rows"], r).all() and len(z[k + "_rows"])])
                rr = np.concatenate([z[k + "_rows"] for k in ("val", "test") if k + "_rows" in z.files and np.isin(z[k + "_rows"], r).all() and len(z[k + "_rows"])])
                full = np.full(len(d["y"]), -1, dtype=int)
                full[rr] = lp.argmax(1)
                ps.append(full[r])
            self.pred[nm] = ps


def rate(pool: Pool, mask: np.ndarray, which: str) -> dict:
    """GT heading recovery on rows in `mask`: mean over seeds of recall; plus demotion split by target class."""
    gh = (pool.y >= 1) & (pool.y <= 6) & mask
    out = {}
    for nm, ps in pool.pred.items():
        rec = [float(((p >= 1) & (p <= 6))[gh].mean()) if gh.any() else float("nan") for p in ps]
        out[nm] = {"recall": float(np.mean(rec)), "sd": float(np.std(rec))}
    out["n"] = int(gh.sum())
    return out


def fmt(o: dict, systems: list[str]) -> str:
    return " | ".join(f"{o[s]['recall']:.3f}" for s in systems)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--sys", action="append", default=[])
    ap.add_argument("--gbdt", action="append", default=[])
    ap.add_argument("--extra", action="append", default=[], help="name=data.npz:sysname=dir[,sysname=dir] (a second dataset, e.g. the PMC set)")
    ap.add_argument("--splits", type=int, nargs="+", default=[1, 2])
    ap.add_argument("--md", type=Path)
    ap.add_argument("--json-out", type=Path)
    ap.add_argument("--ref-sys")
    a = ap.parse_args()
    sysd = dict(s.split("=", 1) for s in a.sys)
    gb = {s.split("=", 1)[0]: s.split("=", 1)[1].split(",") for s in a.gbdt}
    pools = [Pool(a.data, a.splits, sysd, gb)]
    for e in a.extra:
        nm, rest = e.split("=", 1)
        dp, sp = rest.split(":", 1)
        pools.append(Pool(Path(dp), [2], dict(x.split("=", 1) for x in sp.split(",")), gb))
    systems = list(pools[0].pred)
    ref = a.ref_sys or [s for s in systems if s not in ("heuristic",) and s not in gb][0]
    L: list[str] = []
    J: dict = {}

    def table(title, rows_def, pool_list):
        L.append(f"\n### {title}\n")
        L.append("| subset | GT headings | % unnumbered | " + " | ".join(f"{s} recall" for s in systems) + " |")
        L.append("|---|---|---|" + "---|" * len(systems))
        for lab, sel in rows_def:
            tot = unn = 0
            acc = {s: [] for s in systems}
            for pl in pool_list:
                m = sel(pl)
                o = rate(pl, m, "")
                n = o["n"]
                if n == 0:
                    continue
                tot += n
                unn += int(((pl.y >= 1) & (pl.y <= 6) & m & ~pl.num).sum())
                for s in systems:
                    if s in o:
                        acc[s].append((n, o[s]["recall"]))
            if tot == 0:
                continue
            cells = [f"{sum(n * r for n, r in v) / sum(n for n, _ in v):.3f}" if v else "-" for v in (acc[s] for s in systems)]
            L.append(f"| {lab} | {tot} | {100 * unn / tot:.1f}% | " + " | ".join(cells) + " |")
            J.setdefault(title, {})[lab] = {"n": tot, "unnumbered": unn, **{s: (sum(n * r for n, r in acc[s]) / sum(n for n, _ in acc[s])) if acc[s] else None for s in systems}}

    allm = lambda pl: np.ones(len(pl.y), bool)
    L.append(f"# Hard-example mining: GT headings recovered (any h1-h6 predicted), systems = {systems}\n")
    L.append("Documents the models never trained on: " + ", ".join(f"pool{i}: {len(set(p.doc))} docs / {int(((p.y >= 1) & (p.y <= 6)).sum())} GT heading lines" for i, p in enumerate(pools)) + ".")
    table("1. numbered vs unnumbered GT headings", [("all GT headings", allm), ("numbered", lambda pl: pl.num), ("**unnumbered**", lambda pl: ~pl.num)], pools)
    rows = []
    for g, nm in GROUPS.items():
        for tag, f in (("all", lambda pl, g=g: pl.group == g), ("unnumbered", lambda pl, g=g: (pl.group == g) & ~pl.num)):
            rows.append((f"{nm} / {tag}", f))
    table("2. by corpus (document type)", rows, pools)
    rows = []
    for lo, hi, nm in RATIO_BINS:
        rows.append((f"font ratio {nm} / unnumbered", lambda pl, lo=lo, hi=hi: ~pl.num & (pl.ratio >= lo) & (pl.ratio < hi)))
        rows.append((f"font ratio {nm} / numbered", lambda pl, lo=lo, hi=hi: pl.num & (pl.ratio >= lo) & (pl.ratio < hi)))
    table("3. by font size relative to body (fontSizeRatioToBody)", rows, pools)
    rows = []
    for t in (1, 2, 3, 4):
        lab = f"size-tier rank {t}" + (" (largest)" if t == 1 else " (body)" if t == 3 else "+" if t == 4 else "")
        f = (lambda pl, t=t: (pl.tier >= 4) if t == 4 else (pl.tier == t))
        rows += [(f"{lab} / unnumbered", lambda pl, f=f: f(pl) & ~pl.num), (f"{lab} / numbered", lambda pl, f=f: f(pl) & pl.num)]
    table("3b. by size-tier rank within the document (`sizeTierRank`: 1 = largest font tier)", rows, pools)
    rows = []
    for nm, f in (("<25 pages", lambda pl: pl.pages < 25), ("25-100 pages", lambda pl: (pl.pages >= 25) & (pl.pages <= 100)), (">100 pages", lambda pl: pl.pages > 100)):
        rows.append((f"{nm} / unnumbered", lambda pl, f=f: f(pl) & ~pl.num))
        rows.append((f"{nm} / numbered", lambda pl, f=f: f(pl) & pl.num))
    rows += [("bold / unnumbered", lambda pl: (pl.bold > 0.5) & ~pl.num), ("not bold / unnumbered", lambda pl: (pl.bold <= 0.5) & ~pl.num)]
    table("4. by document length and boldness", rows, pools)
    hh = lambda pl: (pl.pred["heuristic"][0] >= 1) & (pl.pred["heuristic"][0] <= 6)
    rows = [("heuristic-found / numbered", lambda pl: pl.num & hh(pl)), ("heuristic-found / **unnumbered**", lambda pl: ~pl.num & hh(pl))]
    for g, nm in GROUPS.items():
        rows.append((f"{nm} / heuristic-found unnumbered", lambda pl, g=g: (pl.group == g) & ~pl.num & hh(pl)))
    table("5a. RETENTION: GT headings the shipped HEURISTIC already finds, kept by each system (the viewer only lets the model demote, so this is what users see)", rows, pools)
    # what does the reference system turn the missed unnumbered headings into
    L.append(f"\n### 5b. where the missed GT headings go (`{ref}`, all pools, seed 1 prediction)\n")
    L.append("| GT heading type | -> body | -> other | -> list_item | -> caption | -> table_cell | -> other classes | n |")
    L.append("|---|---|---|---|---|---|---|---|")
    for lab, sel in (("numbered", lambda pl: pl.num), ("unnumbered", lambda pl: ~pl.num)):
        cnt = collections.Counter()
        n = 0
        for pl in pools:
            m = (pl.y >= 1) & (pl.y <= 6) & sel(pl)
            p = pl.pred[ref][0][m]
            miss = p[(p < 1) | (p > 6)]
            n += int(m.sum())
            cnt.update(CLASSES[i] for i in miss)
        tot = max(n, 1)
        main_ = ["body", "other", "list_item", "caption", "table_cell"]
        rest = sum(v for k, v in cnt.items() if k not in main_)
        L.append(f"| {lab} | " + " | ".join(f"{100 * cnt[k] / tot:.1f}%" for k in main_) + f" | {100 * rest / tot:.1f}% | {n} |")
    # most frequently missed unnumbered heading strings
    L.append(f"\n### 6. most frequently demoted unnumbered GT headings (`{ref}`, normalised first-48-char text, missed by >= 3 of 5 seeds if 5 seeds)\n")
    cm, ct = collections.Counter(), collections.Counter()
    for pl in pools:
        m = np.flatnonzero((pl.y >= 1) & (pl.y <= 6) & ~pl.num)
        miss = np.mean([((p[m] < 1) | (p[m] > 6)) for p in pl.pred[ref]], 0) >= 0.5
        for i, ms in zip(m, miss):
            t = " ".join(decode(pl.txt[i]).lower().split()).rstrip(".:")
            ct[t] += 1
            cm[t] += int(ms)
    L.append("| heading text | missed / seen |")
    L.append("|---|---|")
    for t, k in cm.most_common(40):
        L.append(f"| {t} | {k} / {ct[t]} |")
    md = "\n".join(L)
    print(md)
    if a.md:
        a.md.write_text(md + "\n")
    if a.json_out:
        a.json_out.write_text(json.dumps(J, indent=1))


if __name__ == "__main__":
    main()
