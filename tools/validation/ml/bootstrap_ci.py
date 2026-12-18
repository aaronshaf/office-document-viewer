"""Document-level paired bootstrap on the TEST split: is system X better than the heuristic (or than Y)?

  bootstrap_ci.py --data combined.jsonl --run A=dir --run B=dir ... [--boot 300]

For every run the exported model (`odv-gbdt-v1.json`, with `meta.hybrid`) is scored on TEST once; per-document
confusion matrices are resampled with replacement (same resample for all systems => paired differences).
Prints mean and 95% interval for macro-F1 and level-agnostic heading F1 of: heuristic, each model, each hybrid,
and the differences vs the heuristic.
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np

from classes import CLASS_TO_INDEX, NUM_CLASS
from dataset import load_jsonl
from hybrid import combine
from odv_gbdt import load_model, predict_proba_rows

HEAD = np.arange(1, 7)


def macro_f1(cm: np.ndarray) -> float:
    tp = np.diag(cm).astype(float)
    sup = cm.sum(1)
    pred = cm.sum(0)
    f1 = np.where(sup + pred > 0, 2 * tp / np.maximum(sup + pred, 1), 0.0)
    present = sup > 0
    return float(f1[present].mean())


def head_f1(cm: np.ndarray) -> float:
    tp = cm[np.ix_(HEAD, HEAD)].sum()
    sup = cm[HEAD].sum()
    pred = cm[:, HEAD].sum()
    return float(2 * tp / (sup + pred)) if sup + pred else 0.0


def class_f1(cm: np.ndarray, k: int) -> float:
    tp = cm[k, k]
    den = cm[k].sum() + cm[:, k].sum()
    return float(2 * tp / den) if den else float("nan")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--run", action="append", required=True, help="label=run-dir")
    ap.add_argument("--boot", type=int, default=300)
    ap.add_argument(
        "--baseline",
        help="label of a --run to compare against (paired): adds a table of per-class F1 and headline deltas vs it",
    )
    ap.add_argument("--classes", default="code,table_cell,h1,h2,h3,list_item", help="classes for the per-class table")
    ap.add_argument("--json-out", type=Path, help="write {system: {metric: {mean, lo, hi}}} as JSON")
    a = ap.parse_args()
    rows = [r for r in load_jsonl(a.data) if r["split"] == "test"]
    docs = sorted({r["doc"] for r in rows})
    didx = {d: i for i, d in enumerate(docs)}
    y = np.array([CLASS_TO_INDEX[r["label"]] for r in rows])
    h = np.array([CLASS_TO_INDEX[r["heuristic"]] for r in rows])
    di = np.array([didx[r["doc"]] for r in rows])
    systems: dict[str, np.ndarray] = {"heuristic": h}
    for spec in a.run:
        label, d = spec.split("=", 1)
        model = load_model(Path(d) / "odv-gbdt-v1.json")
        proba = predict_proba_rows(model, rows)
        systems[f"{label} model"] = proba.argmax(1)
        systems[f"{label} hybrid"] = combine(h, proba, model["meta"]["hybrid"])
    cms = {}
    for k, pred in systems.items():
        cm = np.zeros((len(docs), NUM_CLASS, NUM_CLASS))
        np.add.at(cm, (di, y, pred), 1)
        cms[k] = cm
    rng = np.random.default_rng(0)
    draws = rng.integers(0, len(docs), size=(a.boot, len(docs)))
    cls = [c for c in a.classes.split(",") if c]
    cidx = [CLASS_TO_INDEX[c] for c in cls]
    res: dict[str, dict[str, np.ndarray]] = {
        k: {m: np.empty(a.boot) for m in ["macro", "head", *cls]} for k in cms
    }
    for b, idx in enumerate(draws):
        for k, cm in cms.items():
            s = cm[idx].sum(0)
            res[k]["macro"][b], res[k]["head"][b] = macro_f1(s), head_f1(s)
            for c, ci in zip(cls, cidx):
                res[k][c][b] = class_f1(s, ci)
    print(f"TEST docs={len(docs)} lines={len(rows)} bootstrap={a.boot}")
    print("| system | macro-F1 [95% CI] | Δ vs heuristic | heading F1 [95% CI] | Δ vs heuristic |")
    print("|---|---|---|---|---|")
    for k in cms:
        cells = []
        for m in ("macro", "head"):
            v = res[k][m]
            d = v - res["heuristic"][m]
            lo, hi = np.percentile(v, [2.5, 97.5])
            dl, dh = np.percentile(d, [2.5, 97.5])
            sig = "" if k == "heuristic" else (" **sig**" if dl > 0 or dh < 0 else " ns")
            cells.append(f"{v.mean():.3f} [{lo:.3f}, {hi:.3f}]")
            cells.append("-" if k == "heuristic" else f"{d.mean():+.3f} [{dl:+.3f}, {dh:+.3f}]{sig}")
        print(f"| {k} | {cells[0]} | {cells[1]} | {cells[2]} | {cells[3]} |")

    if a.baseline:
        base = f"{a.baseline} model"
        if base not in res:
            raise SystemExit(f"--baseline {a.baseline!r} is not one of the --run labels")
        print()
        print(f"Paired differences vs {base} (positive = better than baseline; sig = 95% interval excludes 0)")
        print("| system | " + " | ".join(["macro-F1", "heading F1", *cls]) + " |")
        print("|---|" + "---|" * (2 + len(cls)))
        for k in cms:
            if k == "heuristic" or k == base:
                continue
            cells = []
            for m in ["macro", "head", *cls]:
                d = res[k][m] - res[base][m]
                d = d[~np.isnan(d)]
                lo, hi = np.percentile(d, [2.5, 97.5]) if len(d) else (float("nan"),) * 2
                sig = " **sig**" if (lo > 0 or hi < 0) else ""
                cells.append(f"{d.mean():+.3f} [{lo:+.3f}, {hi:+.3f}]{sig}")
            print(f"| {k} | " + " | ".join(cells) + " |")
    print()
    print("Per-class F1 on TEST (mean [95% CI] over document resamples; point estimate in the README tables)")
    print("| system | " + " | ".join(cls) + " |")
    print("|---|" + "---|" * len(cls))
    for k in cms:
        cells = []
        for c in cls:
            v = res[k][c]
            v = v[~np.isnan(v)]
            lo, hi = np.percentile(v, [2.5, 97.5]) if len(v) else (float("nan"),) * 2
            cells.append(f"{v.mean():.3f} [{lo:.3f}, {hi:.3f}]")
        print(f"| {k} | " + " | ".join(cells) + " |")
    if a.json_out:
        import json

        out = {
            k: {
                m: {
                    "mean": float(np.nanmean(v)),
                    "lo": float(np.nanpercentile(v, 2.5)),
                    "hi": float(np.nanpercentile(v, 97.5)),
                }
                for m, v in ms.items()
            }
            for k, ms in res.items()
        }
        a.json_out.write_text(json.dumps(out, indent=1) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
