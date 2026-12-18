"""Seed-averaged paired document bootstrap, before vs after, on several TEST subsets, with the heading F1 split by
heading numbering (`startsWithNumbering` of the PDF line: "1 Introduction", "2.1.", "A.2", "IV." vs "Methods").

  pmc_eval.py --data combined5.jsonl --splits-v2 splits/splits-v2.json --splits-v4 splits/splits-v4.json \
      --splits-v5 splits/splits-v5.json --before B4=dir --before ... --after B5=dir --after ... [--boot 1000] [--json out.json]

Subsets (TEST docs of splitVersion 5): `orig91` (the splitVersion-2 TEST), `v4-test` (265 docs: the frozen splitVersion-4 TEST),
`pmc-test` (PMC docs new in v5), `v5-test` (all). Because splitVersion 5 only appends, v4-test and orig91 are the same documents
and lines as before: `before` models can be scored on all subsets (on pmc-test they are zero-shot).

Metrics per subset (all in one bootstrap draw so that the difference is paired): macro-F1 over present classes, heading F1
(level-agnostic, any h1..h6 vs any), heading F1 restricted to lines that start with a number ("numbered") and to lines that do
not ("unnumbered"; here heading precision is measured among unnumbered lines too, so a numbered line wrongly predicted as a
heading does not count against it), and the per-class F1. `numbered` is a property of the PDF line (not of the model).
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from bootstrap_ci import head_f1, macro_f1
from classes import CLASS_TO_INDEX, CLASSES, NUM_CLASS
from before_after import class_f1
from dataset import load_jsonl, rows_to_matrix
from odv_gbdt import load_model, predict_proba_rows


def run_proba(run: Path, rows: list) -> np.ndarray:
    """Class probabilities of one run on `rows`. Uses the LightGBM booster saved next to the export (`model.txt`; the exporter is
    parity-checked against it to 1e-5 by train.py) because the pure-Python JSON scorer needs ~13 min per 460k rows."""
    exported = load_model(run / "odv-gbdt-v1.json")
    mt = run / "model.txt"
    if not mt.is_file():
        return predict_proba_rows(exported, rows)
    import lightgbm as lgb

    x, _, _ = rows_to_matrix(rows, list(exported["featureNames"]))
    b = lgb.Booster(model_file=str(mt))
    return np.asarray(b.predict(x, num_iteration=int(exported["meta"]["numTrees"]) // NUM_CLASS), dtype=np.float64)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--splits-v2", type=Path, required=True)
    ap.add_argument("--splits-v4", type=Path, required=True)
    ap.add_argument("--splits-v5", type=Path, required=True)
    ap.add_argument("--before", action="append", required=True)
    ap.add_argument("--after", action="append", required=True)
    ap.add_argument("--boot", type=int, default=1000)
    ap.add_argument("--json", type=Path)
    a = ap.parse_args()

    v5 = json.loads(a.splits_v5.read_text())["docs"]
    v4 = json.loads(a.splits_v4.read_text())["docs"]
    v2 = json.loads(a.splits_v2.read_text())["docs"]
    test = {d for d, s in v5.items() if s == "test"}
    subsets = {
        "orig91": {d for d, s in v2.items() if s == "test"} & test,
        "v4-test": {d for d, s in v4.items() if s == "test"} & test,
        "pmc-test": {d for d in test if d.startswith("pmc/")},
        "v5-test": test,
    }
    rows = [r for r in load_jsonl(a.data, only_split="test") if r["doc"] in test]
    docs = sorted({r["doc"] for r in rows})
    didx = {d: i for i, d in enumerate(docs)}
    y = np.array([CLASS_TO_INDEX[r["label"]] for r in rows])
    di = np.array([didx[r["doc"]] for r in rows])
    h = np.array([CLASS_TO_INDEX[r["heuristic"]] for r in rows])
    num = np.array([1 if (r["features"].get("startsWithNumbering") or 0) >= 0.5 else 0 for r in rows])
    masks = (np.ones(len(rows), bool), num == 1, num == 0)  # all, numbered, unnumbered

    def cms_of(pred: np.ndarray) -> np.ndarray:
        cm = np.zeros((len(docs), 3, NUM_CLASS, NUM_CLASS))
        for k, m in enumerate(masks):
            np.add.at(cm[:, k], (di[m], y[m], pred[m]), 1)
        return cm

    sides: dict[str, list[np.ndarray]] = {"heuristic": [cms_of(h)], "before": [], "after": []}
    for side, specs in (("before", a.before), ("after", a.after)):
        for spec in specs:
            _, d = spec.split("=", 1)
            sides[side].append(cms_of(run_proba(Path(d), rows).argmax(1)))
    del rows

    CODE = CLASS_TO_INDEX["code"]

    def macro_no_code(cm: np.ndarray) -> float:
        """macro-F1 over present classes without `code` (one or two documents carry it; its F1 swings 0.0-0.9 with the seed)."""
        f1 = class_f1(cm)
        return float(np.mean([f1[k] for k in range(NUM_CLASS) if k != CODE and cm[k].sum() > 0]))

    names = ["macro-F1", "macro-F1 (excl. code)", "heading F1 (all lines)", "heading F1 (numbered lines)", "heading F1 (unnumbered lines)"] + CLASSES
    NM = 5

    def metrics(cm_list: list[np.ndarray], idx: np.ndarray) -> np.ndarray:
        out = []
        for cm in cm_list:
            s = cm[idx].sum(0)  # (3, K, K)
            out.append(np.concatenate([[macro_f1(s[0]), macro_no_code(s[0]), head_f1(s[0]), head_f1(s[1]), head_f1(s[2])], class_f1(s[0])]))
        return np.array(out)

    rng = np.random.default_rng(0)
    result: dict = {}
    for sname, sdocs in subsets.items():
        sidx = np.array([didx[d] for d in sorted(sdocs) if d in didx])
        if len(sidx) == 0:
            continue
        draws = rng.integers(0, len(sidx), size=(a.boot, len(sidx)))
        point = {k: metrics(v, sidx) for k, v in sides.items()}
        boots = {k: np.array([metrics(v, sidx[dr]).mean(0) for dr in draws]) for k, v in sides.items()}
        s_all = sides["before"][0][sidx].sum(0)
        nh_num = int(s_all[1][np.ix_(range(1, 7), range(NUM_CLASS))].sum())
        nh_un = int(s_all[2][np.ix_(range(1, 7), range(NUM_CLASS))].sum())
        print(f"\n### {sname}: {len(sidx)} docs; gold heading lines numbered {nh_num} / unnumbered {nh_un} "
              f"({nh_un / max(1, nh_num + nh_un):.0%} unnumbered); bootstrap={a.boot}; before={len(a.before)} after={len(a.after)} seeds")
        print("| metric | support | heuristic | before | after | after - before [95% CI] |\n|---|---|---|---|---|---|")
        result[sname] = {"docs": len(sidx), "goldHeadNumbered": nh_num, "goldHeadUnnumbered": nh_un, "metrics": {}}
        for j, name in enumerate(names):
            if j >= NM and s_all[0][CLASS_TO_INDEX[name]].sum() == 0:
                continue
            sup = "" if j < NM else int(s_all[0][CLASS_TO_INDEX[name]].sum())
            d = boots["after"][:, j] - boots["before"][:, j]
            lo, hi = np.nanpercentile(d, [2.5, 97.5])
            sig = "**sig**" if lo > 0 or hi < 0 else "ns"

            def cell(k: str) -> str:
                v = point[k][:, j]
                return f"{np.nanmean(v):.3f} ± {np.nanstd(v):.3f}" if len(v) > 1 else f"{v[0]:.3f}"

            print(f"| {name} | {sup} | {point['heuristic'][0, j]:.3f} | {cell('before')} | {cell('after')} | {np.nanmean(d):+.3f} [{lo:+.3f}, {hi:+.3f}] {sig} |")
            result[sname]["metrics"][name] = {
                "heuristic": float(point["heuristic"][0, j]), "before": float(np.nanmean(point["before"][:, j])),
                "beforeSd": float(np.nanstd(point["before"][:, j])), "after": float(np.nanmean(point["after"][:, j])),
                "afterSd": float(np.nanstd(point["after"][:, j])), "diff": float(np.nanmean(d)), "lo": float(lo), "hi": float(hi),
                "sig": bool(lo > 0 or hi < 0)}
    if a.json:
        a.json.write_text(json.dumps(result, indent=1))


if __name__ == "__main__":
    main()
