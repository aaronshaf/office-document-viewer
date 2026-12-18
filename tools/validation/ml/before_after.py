"""Seed-averaged before/after comparison with document-level paired bootstrap on TEST.

  before_after.py --data combined3.jsonl --before B=dir [--before ...] --after B3=dir [--after ...]
                  [--only-docs-from splits-v2.json] [--boot 1000]

Each side is a set of runs (e.g. several training seeds of one recipe). For each bootstrap resample of TEST documents the
metrics of every run are computed and averaged over the side; reported: side means with 95% intervals, the paired
(after - before) difference with its interval, and the spread of the point estimates across seeds, so a gain can be
judged against training noise as well as document sampling noise. Per-class F1, macro-F1 and level-agnostic heading F1.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from bootstrap_ci import head_f1, macro_f1
from classes import CLASS_TO_INDEX, CLASSES, NUM_CLASS
from dataset import load_jsonl
from odv_gbdt import load_model, predict_proba_rows


def class_f1(cm: np.ndarray) -> np.ndarray:
    tp = np.diag(cm).astype(float)
    sup, pred = cm.sum(1), cm.sum(0)
    return np.where(sup + pred > 0, 2 * tp / np.maximum(sup + pred, 1), np.nan)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--before", action="append", required=True, help="label=run-dir (repeat for seeds)")
    ap.add_argument("--after", action="append", required=True)
    ap.add_argument("--only-docs-from", type=Path)
    ap.add_argument("--boot", type=int, default=1000)
    a = ap.parse_args()
    rows = [r for r in load_jsonl(a.data) if r["split"] == "test"]
    if a.only_docs_from:
        keep = {d for d, sp in json.loads(a.only_docs_from.read_text())["docs"].items() if sp == "test"}
        rows = [r for r in rows if r["doc"] in keep]
    docs = sorted({r["doc"] for r in rows})
    didx = {d: i for i, d in enumerate(docs)}
    y = np.array([CLASS_TO_INDEX[r["label"]] for r in rows])
    di = np.array([didx[r["doc"]] for r in rows])
    h = np.array([CLASS_TO_INDEX[r["heuristic"]] for r in rows])

    def cms_of(pred: np.ndarray) -> np.ndarray:
        cm = np.zeros((len(docs), NUM_CLASS, NUM_CLASS))
        np.add.at(cm, (di, y, pred), 1)
        return cm

    sides: dict[str, list[np.ndarray]] = {"heuristic": [cms_of(h)], "before": [], "after": []}
    for side, specs in (("before", a.before), ("after", a.after)):
        for spec in specs:
            _, d = spec.split("=", 1)
            model = load_model(Path(d) / "odv-gbdt-v1.json")
            sides[side].append(cms_of(predict_proba_rows(model, rows).argmax(1)))
    rng = np.random.default_rng(0)
    draws = rng.integers(0, len(docs), size=(a.boot, len(docs)))
    sup = np.zeros(NUM_CLASS)
    np.add.at(sup, y, 1)

    def metrics(cm_list: list[np.ndarray], idx: np.ndarray | None) -> np.ndarray:
        out = []
        for cm in cm_list:
            s = cm.sum(0) if idx is None else cm[idx].sum(0)
            cf = class_f1(s)
            out.append(np.concatenate([[macro_f1(s), head_f1(s), np.nanmean(cf[1:4])], cf]))
        return np.array(out)  # runs x (2 + classes)

    point = {k: metrics(v, None) for k, v in sides.items()}
    boots = {k: np.array([metrics(v, idx).mean(0) for idx in draws]) for k, v in sides.items()}
    names = ["macro-F1", "heading F1 (any level)", "heading-level F1 (mean h1-h3)"] + CLASSES
    print(f"TEST docs={len(docs)} lines={len(rows)} bootstrap={a.boot}; before={len(a.before)} run(s), after={len(a.after)} run(s)")
    print("| metric | n | heuristic | before (mean ± sd over seeds) | after (mean ± sd over seeds) | Δ after-before [95% CI] |")
    print("|---|---|---|---|---|---|")
    for j, name in enumerate(names):
        if j >= 3 and sup[j - 3] == 0:
            continue
        n = "" if j < 3 else int(sup[j - 3])
        d = boots["after"][:, j] - boots["before"][:, j]
        lo, hi = np.nanpercentile(d, [2.5, 97.5])
        sig = "**sig**" if lo > 0 or hi < 0 else "ns"

        def cell(k: str) -> str:
            v = point[k][:, j]
            return f"{np.nanmean(v):.3f} ± {np.nanstd(v):.3f}" if len(v) > 1 else f"{v[0]:.3f}"

        print(f"| {name} | {n} | {point['heuristic'][0, j]:.3f} | {cell('before')} | {cell('after')} | {np.nanmean(d):+.3f} [{lo:+.3f}, {hi:+.3f}] {sig} |")


if __name__ == "__main__":
    main()
