"""Score TEST predictions of the v3-label recipe ("before") and the audited-label recipe ("after") against BOTH TEST
label sets (frozen v3 / audited) with a document-level paired bootstrap (metrics and resampling as `bootstrap_ci.py` /
`before_after.py`: macro-F1, level-agnostic heading F1, heading-level F1 = mean F1 of h1..h3, per class).

  audit_eval.py --cache real-audit.npz --before runs/v3_s42 runs/v3_s1 runs/v3_s2 --after runs/audit_s42 ... \
      --splits-v2 splits/splits-v2.json --out report.json
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from bootstrap_ci import cls_f1, head_f1, macro_f1
from classes import CLASSES, NUM_CLASS


def metric_vector(cm: np.ndarray) -> np.ndarray:
    f = np.array([cls_f1(cm, k) for k in range(NUM_CLASS)])
    return np.concatenate([[macro_f1(cm), head_f1(cm), f[1:4].mean()], f])


NAMES = ["macro-F1", "heading F1 (any level)", "heading-level F1 (mean h1-h3)"] + CLASSES


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", type=Path, required=True)
    ap.add_argument("--before", type=Path, nargs="+", required=True)
    ap.add_argument("--after", type=Path, nargs="+", required=True)
    ap.add_argument("--splits-v2", type=Path)
    ap.add_argument("--boot", type=int, default=1000)
    ap.add_argument("--matched-only", action="store_true", help="score only TEST lines that some GT block explains (matched == 1 under the respective label set)")
    ap.add_argument("--out", type=Path, required=True)
    a = ap.parse_args()
    d = np.load(a.cache, allow_pickle=True)
    idx = np.load(a.before[0] / "test-proba.npz")["idx"]
    docs_all = d["doc"][idx]
    heur = d["h"][idx]
    labels = {"v3": d["y"][idx], "audit": d["y_audit"][idx]}
    matched = {"v3": d["matched"][idx], "audit": d["matched_audit"][idx]}
    orig = None
    if a.splits_v2:
        keep = {k for k, v in json.loads(a.splits_v2.read_text())["docs"].items() if v == "test"}
        orig = np.array([x in keep for x in docs_all])
    subsets = {"all TEST (169 docs)": np.ones(len(idx), bool)}
    if orig is not None:
        subsets["original 91 TEST docs"] = orig
        subsets["78 batch-2 TEST docs"] = ~orig
    preds = {side: [np.load(p / "test-proba.npz")["proba"].argmax(1) for p in runs]
             for side, runs in (("before", a.before), ("after", a.after))}
    rng = np.random.default_rng(0)
    report: dict = {}
    for sub, mask in subsets.items():
        docs = sorted(set(docs_all[mask]))
        di = {k: i for i, k in enumerate(docs)}
        dix = np.array([di[x] for x in docs_all[mask]])
        draws = rng.integers(0, len(docs), size=(a.boot, len(docs)))
        for lab_name, y_full in labels.items():
            keep = mask
            if a.matched_only:
                keep = mask & (matched[lab_name] == 1)
            y = y_full[keep]

            def cms(pred: np.ndarray) -> np.ndarray:
                cm = np.zeros((len(docs), NUM_CLASS, NUM_CLASS))
                np.add.at(cm, (dix[keep[mask]], y, pred[keep]), 1)
                return cm

            side_cms = {"heuristic": [cms(heur)], "before": [cms(p) for p in preds["before"]], "after": [cms(p) for p in preds["after"]]}
            point = {k: np.array([metric_vector(c.sum(0)) for c in v]) for k, v in side_cms.items()}
            boots = {k: np.array([np.mean([metric_vector(c[i].sum(0)) for c in v], axis=0) for i in draws]) for k, v in side_cms.items()}
            sup = np.bincount(y, minlength=NUM_CLASS)
            rows = []
            for j, name in enumerate(NAMES):
                if j >= 3 and sup[j - 3] == 0:
                    continue
                diff = boots["after"][:, j] - boots["before"][:, j]
                lo, hi = np.nanpercentile(diff, [2.5, 97.5])
                rows.append({
                    "metric": name, "support": int(sup[j - 3]) if j >= 3 else None,
                    "heuristic": round(float(point["heuristic"][0, j]), 4),
                    "before": round(float(np.nanmean(point["before"][:, j])), 4), "beforeSd": round(float(np.nanstd(point["before"][:, j])), 4),
                    "after": round(float(np.nanmean(point["after"][:, j])), 4), "afterSd": round(float(np.nanstd(point["after"][:, j])), 4),
                    "delta": round(float(np.nanmean(diff)), 4), "ciLo": round(float(lo), 4), "ciHi": round(float(hi), 4),
                    "significant": bool(lo > 0 or hi < 0),
                })
            report[f"{sub} | TEST labels: {lab_name}" + (" (matched lines only)" if a.matched_only else "")] = {
                "docs": len(docs), "lines": int(keep.sum()), "rows": rows}
    a.out.write_text(json.dumps(report, indent=1) + "\n")
    for k, v in report.items():
        print(f"\n### {k}  ({v['docs']} docs, {v['lines']} lines)")
        print("| metric | n | heuristic | before | after | after-before [95% CI] |\n|---|---|---|---|---|---|")
        for r in v["rows"]:
            sig = "**sig**" if r["significant"] else "ns"
            print(f"| {r['metric']} | {r['support'] or ''} | {r['heuristic']:.3f} | {r['before']:.3f} ± {r['beforeSd']:.3f} | {r['after']:.3f} ± {r['afterSd']:.3f} | {r['delta']:+.3f} [{r['ciLo']:+.3f}, {r['ciHi']:+.3f}] {sig} |")


if __name__ == "__main__":
    main()
