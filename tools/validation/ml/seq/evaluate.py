"""Paired document-level bootstrap of sequence-model systems vs the LightGBM recipe-B baseline on TEST.

  evaluate.py --data data.npz --baseline-models B3_s42/model.txt B3_s1/model.txt B3_s2/model.txt \
      --sys name=runs/name [--sys ...] --only-docs-from splits/splits-v2.json --boot 1000 [--md out.md]

A "system" is a directory with seed*.npz (log-probs per seed). Per bootstrap resample every metric is the mean over
the system's seeds (the README convention: seed-averaged); differences are paired (same document resample).
Metrics: macro-F1, level-agnostic heading F1 (h1..h6), mean F1 h1..h3, h1/h2/h3, list_item, table_cell.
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


def metrics(cm: np.ndarray) -> dict[str, np.ndarray]:
    """cm [..., K, K] -> dict of [...] arrays."""
    tp = np.diagonal(cm, axis1=-2, axis2=-1).astype(float)
    sup, pr = cm.sum(-1), cm.sum(-2)
    f1 = 2 * tp / np.maximum(sup + pr, 1)
    out = {"macro": (f1 * (sup > 0)).sum(-1) / np.maximum((sup > 0).sum(-1), 1)}
    H = slice(1, 7)
    htp = cm[..., H, H].sum((-1, -2))
    out["head"] = 2 * htp / np.maximum(sup[..., H].sum(-1) + pr[..., H].sum(-1), 1)
    for c in CLASSES:
        out["f1_" + c] = f1[..., CI[c]]
    out["hlevel"] = f1[..., 1:4].mean(-1)
    return out


def load_systems(a, rows_test: np.ndarray) -> dict[str, list[np.ndarray]]:
    systems: dict[str, list[np.ndarray]] = {}
    d = np.load(a.data)
    if a.baseline_models:
        import lightgbm as lgb
        preds = []
        for m in a.baseline_models:
            b = lgb.Booster(model_file=m)
            preds.append(b.predict(d["x"][rows_test]).argmax(1))
        systems["LightGBM B"] = preds
    systems["heuristic"] = [d["h"][rows_test].astype(int)]
    for spec in a.sys:
        name, path = spec.split("=", 1)
        ps = []
        for f in sorted(Path(path).glob("seed*.npz")):
            z = np.load(f)
            assert (z["test_rows"] == rows_test).all()
            ps.append(z["test_lp"].astype(np.float32).argmax(1))
        systems[name] = ps
    return systems


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--baseline-models", nargs="*")
    ap.add_argument("--sys", action="append", default=[])
    ap.add_argument("--only-docs-from", type=Path)
    ap.add_argument("--boot", type=int, default=1000)
    ap.add_argument("--ref", default="LightGBM B")
    ap.add_argument("--label-key", default="y", help="y (default; v3 labels for data.npz, audit labels for data_v4.npz) | y_v3")
    ap.add_argument("--view", default="all", choices=["all", "clean", "core"],
                    help="clean: drop lines whose TRUE label is `other` and lines the dump labeler could not match (matched=0); "
                         "core: also drop TRUE table_cell/formula lines (macro-F1 is then over the remaining classes only)")
    ap.add_argument("--md", type=Path)
    ap.add_argument("--json-out", type=Path)
    ap.add_argument("--cols", default="macro,head,hlevel,f1_h1,f1_h2,f1_h3,f1_list_item,f1_table_cell")
    a = ap.parse_args()
    d = np.load(a.data)
    names = d["docnames"]
    rows = np.flatnonzero(d["split"] == 2)
    if a.only_docs_from:
        keep = {k for k, sp in json.loads(a.only_docs_from.read_text())["docs"].items() if sp == "test"}
        ok = np.array([names[i] in keep for i in d["doc"][rows]])
        sel = rows[ok]
    else:
        sel = rows
    if a.view != "all":
        drop = (d["matched_v3" if a.label_key == "y_v3" else "matched"][sel] == 0) | (d[a.label_key][sel] == CI["other"])
        if a.view == "core":
            drop |= np.isin(d[a.label_key][sel], [CI["table_cell"], CI["formula"]])
        sel = sel[~drop]
    systems = load_systems(a, rows)  # predictions for all test rows
    pos = np.searchsorted(rows, sel)
    udoc, di = np.unique(d["doc"][sel], return_inverse=True)
    y = d[a.label_key][sel].astype(int)
    cms = {}
    for k, plist in systems.items():
        cm = np.zeros((len(plist), len(udoc), NUM_CLASS, NUM_CLASS))
        for s, p in enumerate(plist):
            np.add.at(cm[s], (di, y, p[pos]), 1)
        cms[k] = cm
    rng = np.random.default_rng(0)
    W = rng.multinomial(len(udoc), np.ones(len(udoc)) / len(udoc), size=a.boot).astype(float)  # [B, D]
    cols = a.cols.split(",")
    res, point = {}, {}
    for k, cm in cms.items():
        tot = np.einsum("bd,sdij->bsij", W, cm)  # per resample & seed
        m = metrics(tot)
        res[k] = {c: m[c].mean(1) for c in m}          # seed-mean per resample
        pm = metrics(cm.sum(1))
        point[k] = {c: pm[c].mean() for c in pm}
        point[k]["sd"] = {c: (pm[c].std() if len(pm[c]) > 1 else 0.0) for c in pm}
    ref = a.ref if a.ref in res else None
    lines = [f"view={a.view} TEST docs={len(udoc)} lines={len(sel)} boot={a.boot}; seeds per system: " + ", ".join(f"{k}={len(v)}" for k, v in systems.items())]
    lines.append("| system | " + " | ".join(cols) + " |")
    lines.append("|---|" + "---|" * len(cols))
    for k in res:
        cells = []
        for c in cols:
            cell = f"{point[k][c]:.3f}"
            if len(systems[k]) > 1:
                cell += f" ±{point[k]['sd'][c]:.3f}"
            if ref and k != ref and k != "heuristic":
                dd = res[k][c] - res[ref][c]
                lo, hi = np.percentile(dd, [2.5, 97.5])
                cell += f"<br>Δ{point[k][c] - point[ref][c]:+.3f} [{lo:+.3f},{hi:+.3f}]" + (" **sig**" if lo > 0 or hi < 0 else " ns")
            cells.append(cell)
        lines.append(f"| {k} | " + " | ".join(cells) + " |")
    txt = "\n".join(lines)
    print(txt)
    if a.md:
        a.md.write_text(txt + "\n")
    if a.json_out:
        out = {}
        for k in res:
            out[k] = {}
            for c in point[k]:
                if c == "sd":
                    continue
                e = {"point": float(point[k][c]), "sd": float(point[k]["sd"][c])}
                if ref and k != ref:
                    dd = res[k][c] - res[ref][c]
                    e["delta_vs_ref"] = float(point[k][c] - point[ref][c])
                    e["delta_lo"], e["delta_hi"] = (float(v) for v in np.percentile(dd, [2.5, 97.5]))
                out[k][c] = e
        a.json_out.write_text(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
