"""Paired document bootstrap on the splits-v4 TEST (and its v3 / orig-91 / batch-3 subsets) with NUMBERED / UNNUMBERED heading metrics.

  eval_seq3.py --data data_v4s.npz --sys name=runs/dir [--sys ...] [--gbdt name=B4_s42/model.txt,B4_s1/model.txt,...] --ref NAME
               --subset v4|v3|orig91|b3 [--label-key y] [--md out.md] [--json-out out.json]

A system = a dir of seed*.npz (`test_rows`, `test_lp`) or LightGBM model files. Every metric is the mean over the system's seeds
inside each bootstrap resample (1,000 document resamples, same resample for all systems); deltas are paired vs `--ref`.
Heading metrics are level-agnostic (any h1-h6 vs any h1-h6). "unnumbered" = true heading line whose text has no leading section
number (`numlen == 0` and `startsWithNumbering == 0`); its precision counts predicted-heading lines among unnumbered lines.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import CLASSES, NUM_CLASS  # noqa: E402

CI = {c: i for i, c in enumerate(CLASSES)}
HERE = Path(__file__).resolve().parent
SPLITS = HERE.parent / "splits"
EXTRA = [f"{a}_{b}_{c}" for a in ("raw", "pol") for b in ("u", "n") for c in ("tp", "fn", "fp")]


def doc_stats(y, p, unnum, di, nd, h, g=None, pheadv=None, tau=None):
    """per-document confusion [nd,K,K] and numbered/unnumbered heading counts [nd,6]."""
    cm = np.zeros((nd, NUM_CLASS, NUM_CLASS))
    np.add.at(cm, (di, y, p), 1)
    gh, ph = (y >= 1) & (y <= 6), (p >= 1) & (p <= 6)
    hh = (h >= 1) & (h <= 6)
    gg = np.zeros(len(y), bool) if g is None else g
    ex = np.zeros((nd, len(EXTRA)))
    k = 0
    for pp in (ph, hh & ((ph if tau is None else pheadv >= tau) | gg)):  # raw model prediction | viewer policy: the model may only DEMOTE a heuristic heading (promotion is off)
        for un in (unnum, ~unnum):
            for m in (gh & pp & un, gh & ~pp & un, ~gh & pp & un):
                ex[:, k] = np.bincount(di, weights=m.astype(float), minlength=nd)
                k += 1
    return cm, ex


def metrics(cm, ex):
    tp = np.diagonal(cm, axis1=-2, axis2=-1).astype(float)
    sup, pr = cm.sum(-1), cm.sum(-2)
    f1 = 2 * tp / np.maximum(sup + pr, 1)
    o = {"macro": (f1 * (sup > 0)).sum(-1) / np.maximum((sup > 0).sum(-1), 1)}
    H = slice(1, 7)
    o["head"] = 2 * cm[..., H, H].sum((-1, -2)) / np.maximum(sup[..., H].sum(-1) + pr[..., H].sum(-1), 1)
    o["hlevel"] = f1[..., 1:4].mean(-1)
    for c in CLASSES:
        o["f1_" + c] = f1[..., CI[c]]
    for v, pre in (("raw", ""), ("pol", "pol_")):
        tot = {c: 0 for c in ("tp", "fn", "fp")}
        for t, nm in (("u", "unnum"), ("n", "num")):
            tpv, fn, fp = (ex[..., EXTRA.index(f"{v}_{t}_{c}")] for c in ("tp", "fn", "fp"))
            for c, x in zip(("tp", "fn", "fp"), (tpv, fn, fp)):
                tot[c] = tot[c] + x
            o[pre + nm + "_rec"] = tpv / np.maximum(tpv + fn, 1)
            o[pre + nm + "_prec"] = tpv / np.maximum(tpv + fp, 1)
            o[pre + nm + "_f1"] = 2 * tpv / np.maximum(2 * tpv + fn + fp, 1)
        o[pre + "anyhead_f1"] = 2 * tot["tp"] / np.maximum(2 * tot["tp"] + tot["fn"] + tot["fp"], 1)
    return o


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--sys", action="append", default=[])
    ap.add_argument("--gbdt", action="append", default=[], help="name=model1.txt,model2.txt (LightGBM recipe B, argmax)")
    ap.add_argument("--heuristic", action="store_true")
    ap.add_argument("--guard", help="RATIO[,bold]: typographic demote guard for the `pol_*` (viewer policy) metrics: a heuristic heading is never demoted when its "
                                    "fontSizeRatioToBody >= RATIO, <= 12 words and no sentence punctuation (and bold if `bold` is given)")
    ap.add_argument("--tau", type=float, help="policy metrics (`pol_*`): a heuristic heading is demoted only when the model's P(h1..h6) < TAU "
                                              "(default: demoted when the argmax class is not a heading)")
    ap.add_argument("--ref")
    ap.add_argument("--subset", default="v4", choices=["v4", "v3", "orig91", "b3", "all-test"])
    ap.add_argument("--label-key", default="y")
    ap.add_argument("--split", type=int, default=2)
    ap.add_argument("--boot", type=int, default=1000)
    ap.add_argument("--cols", default="macro,head,hlevel,f1_h2,f1_h3,unnum_rec,unnum_prec,unnum_f1,num_rec,num_f1,pol_anyhead_f1,pol_unnum_rec")
    ap.add_argument("--md", type=Path)
    ap.add_argument("--json-out", type=Path)
    a = ap.parse_args()
    d = np.load(a.data)
    names = [str(n) for n in d["docnames"]]
    rows = np.flatnonzero(d["split"] == a.split)
    sel = rows
    if a.subset != "all-test":
        if a.subset == "v4":
            keep = None
        else:
            f = {"v3": "splits-v3.json", "orig91": "splits-v2.json"}.get(a.subset)
            if f:
                keep = {k for k, sp in json.loads((SPLITS / f).read_text())["docs"].items() if sp == "test"}
            else:
                keep = {nm for nm, g in zip(names, [d["group"][np.flatnonzero(d["doc"] == i)[0]] for i in range(len(names))]) if g == 3}
        if keep is not None:
            sel = rows[np.array([names[i] in keep for i in d["doc"][rows]])]
    fn = [str(n) for n in d["names"]]
    unnum_all = (d["numlen"] == 0) & (d["x"][:, fn.index("startsWithNumbering")] < 0.5) if "numlen" in d.files else np.ones(len(d["doc"]), bool)
    guard = None
    if a.guard:
        gr = a.guard.split(",")
        xs = d["x"][rows]
        guard = (xs[:, fn.index("fontSizeRatioToBody")] >= float(gr[0])) & (xs[:, fn.index("wordCount")] <= 12) & (xs[:, fn.index("endsWithPunct")] < 0.5)
        if "bold" in gr[1:]:
            guard &= xs[:, fn.index("isBold")] > 0.5
        guard = guard[np.searchsorted(rows, sel)]
    systems: dict[str, list[np.ndarray]] = {}
    pheads: dict[str, list[np.ndarray]] = {}
    if a.heuristic:
        systems["heuristic"] = [d["h"][rows].astype(int)]
        pheads["heuristic"] = [((d["h"][rows] >= 1) & (d["h"][rows] <= 6)).astype(float)]
    for spec in a.gbdt:
        import lightgbm as lgb
        nm, ms = spec.split("=", 1)
        pr = [lgb.Booster(model_file=m).predict(d["x"][rows]) for m in ms.split(",")]
        systems[nm] = [q.argmax(1) for q in pr]
        pheads[nm] = [q[:, 1:7].sum(1) for q in pr]
    for spec in a.sys:
        nm, path = spec.split("=", 1)
        ps, qs = [], []
        for f in sorted(Path(path).glob("seed*.npz")):
            z = np.load(f)
            kk = {1: "val", 2: "test"}[a.split]
            assert (z[kk + "_rows"] == rows).all(), f
            lpz = z[kk + "_lp"].astype(np.float32)
            ps.append(lpz.argmax(1))
            qs.append(np.exp(lpz[:, 1:7]).sum(1))
        systems[nm] = ps
        pheads[nm] = qs
    pos = np.searchsorted(rows, sel)
    udoc, di = np.unique(d["doc"][sel], return_inverse=True)
    y = d[a.label_key][sel].astype(int)
    stats = {}
    for k, pl in systems.items():
        cms, exs = zip(*[doc_stats(y, p[pos], unnum_all[sel], di, len(udoc), d["h"][sel].astype(int), guard, q[pos], a.tau) for p, q in zip(pl, pheads[k])])
        stats[k] = (np.stack(cms), np.stack(exs))
    rng = np.random.default_rng(0)
    W = rng.multinomial(len(udoc), np.ones(len(udoc)) / len(udoc), size=a.boot).astype(float)
    res, point = {}, {}
    for k, (cm, ex) in stats.items():
        m = metrics(np.einsum("bd,sdij->bsij", W, cm), np.einsum("bd,sdj->bsj", W, ex))
        res[k] = {c: m[c].mean(1) for c in m}
        pm = metrics(cm.sum(1), ex.sum(1))
        point[k] = {c: (pm[c].mean(), pm[c].std() if len(pm[c]) > 1 else 0.0) for c in pm}
    gh = (y >= 1) & (y <= 6)
    cols = a.cols.split(",")
    head = (f"subset={a.subset} split={a.split} docs={len(udoc)} lines={len(sel)} GT-headings={int(gh.sum())} "
            f"(unnumbered {int((gh & unnum_all[sel]).sum())} = {100 * (gh & unnum_all[sel]).sum() / max(gh.sum(), 1):.1f}%) labels={a.label_key} boot={a.boot}; "
            "seeds: " + ", ".join(f"{k}={len(v)}" for k, v in systems.items()))
    out = [head, "| system | " + " | ".join(cols) + " |", "|---|" + "---|" * len(cols)]
    for k in res:
        cells = []
        for c in cols:
            cell = f"{point[k][c][0]:.3f}" + (f" ±{point[k][c][1]:.3f}" if len(systems[k]) > 1 else "")
            if a.ref and a.ref in res and k not in (a.ref, "heuristic"):
                dd = res[k][c] - res[a.ref][c]
                lo, hi = np.percentile(dd, [2.5, 97.5])
                cell += f"<br>Δ{point[k][c][0] - point[a.ref][c][0]:+.3f} [{lo:+.3f},{hi:+.3f}]" + (" **sig**" if lo > 0 or hi < 0 else " ns")
            cells.append(cell)
        out.append(f"| {k} | " + " | ".join(cells) + " |")
    txt = "\n".join(out)
    print(txt)
    if a.md:
        a.md.write_text(txt + "\n")
    if a.json_out:
        js = {"head": head}
        for k in res:
            js[k] = {c: {"point": float(point[k][c][0]), "sd": float(point[k][c][1]),
                         **({"delta": float(point[k][c][0] - point[a.ref][c][0]), "lo": float(np.percentile(res[k][c] - res[a.ref][c], 2.5)),
                             "hi": float(np.percentile(res[k][c] - res[a.ref][c], 97.5))} if a.ref in res and k != a.ref else {})} for c in point[k]}
        a.json_out.write_text(json.dumps(js, indent=1))


if __name__ == "__main__":
    main()
