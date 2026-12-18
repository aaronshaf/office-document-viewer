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


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--run", action="append", required=True, help="label=run-dir")
    ap.add_argument("--boot", type=int, default=300)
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
    res: dict[str, dict[str, np.ndarray]] = {k: {"macro": np.empty(a.boot), "head": np.empty(a.boot)} for k in cms}
    for b, idx in enumerate(draws):
        for k, cm in cms.items():
            s = cm[idx].sum(0)
            res[k]["macro"][b], res[k]["head"][b] = macro_f1(s), head_f1(s)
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


if __name__ == "__main__":
    main()
