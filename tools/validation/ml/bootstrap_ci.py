"""Document-level paired bootstrap on the TEST split: is system X better than the heuristic (or than Y)?

  bootstrap_ci.py --data combined.jsonl --run A=dir --run B=dir ... [--boot 300] [--baseline B] [--harmonize]
                  [--only-docs-from splits-v2.json]

`--baseline LABEL` adds paired differences of every system against `LABEL model` (instead of only the heuristic);
`--harmonize` adds, for the heuristic and every model/hybrid, the post-hoc heading-consistency variants
(`+clu` = one level per style cluster, `+cmp` = no skipped levels only, `+clu+cmp` = both; hybrid.py `harmonize_levels`).
Metrics: macro-F1, level-agnostic heading F1, heading-level F1 (mean of h1..h3 F1), list_item F1, table_cell F1.

For every run the exported model (`odv-gbdt-v1.json`, with `meta.hybrid`) is scored on TEST once; per-document
confusion matrices are resampled with replacement (same resample for all systems => paired differences).
Prints mean and 95% interval for macro-F1 and level-agnostic heading F1 of: heuristic, each model, each hybrid,
and the differences vs the heuristic.
"""

from __future__ import annotations

import argparse
import json
import math
from pathlib import Path

import numpy as np

from classes import CLASS_TO_INDEX, NUM_CLASS
from dataset import load_jsonl
from hybrid import combine, harmonize_levels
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


METRICS: tuple[str, ...] = ("macro", "head", "hlevel", "list", "table")
EXTRA: list[str] = []  # extra per-class F1 columns requested with --classes
LI, TC = CLASS_TO_INDEX["list_item"], CLASS_TO_INDEX["table_cell"]


def cls_f1(cm: np.ndarray, k: int) -> float:
    d = cm[k].sum() + cm[:, k].sum()
    return float(2 * cm[k, k] / d) if d else 0.0


def all_metrics(cm: np.ndarray) -> dict[str, float]:
    extra = {c: cls_f1(cm, CLASS_TO_INDEX[c]) for c in EXTRA}
    return {**extra, **{
        "macro": macro_f1(cm),
        "head": head_f1(cm),
        "hlevel": float(np.mean([cls_f1(cm, k) for k in (1, 2, 3)])),
        "list": cls_f1(cm, LI),
        "table": cls_f1(cm, TC),
    }}


def harmonize_doc_wise(pred: np.ndarray, rows: list, di: np.ndarray, clusters: bool, compress: bool) -> np.ndarray:
    """Applies `harmonize_levels` per document (rows are in dump order within a doc)."""
    out = pred.copy()
    keys = [f"{math.floor(r['features']['fontSizePt'] * 2 + 0.5) / 2}|{int(r['features']['isBold'])}" for r in rows]
    start = 0
    n = len(rows)
    for i in range(1, n + 1):
        if i == n or di[i] != di[start]:
            out[start:i] = harmonize_levels(pred[start:i], keys[start:i], clusters, compress)
            start = i
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--run", action="append", required=True, help="label=run-dir")
    ap.add_argument("--boot", type=int, default=300)
    ap.add_argument("--baseline", help="label of the run to difference every system against (in addition to the heuristic)")
    ap.add_argument("--classes", default="", help="comma list of extra classes to report per-class F1 for (e.g. code,h1)")
    ap.add_argument(
        "--only-docs-from",
        type=Path,
        help="splits manifest: keep only TEST docs that are `test` in it (e.g. splits-v2.json = the original 91-doc TEST)",
    )
    ap.add_argument("--json-out", type=Path, help="write {system: {metric: {mean, lo, hi}}} as JSON")
    ap.add_argument("--harmonize", action="store_true", help="add post-hoc heading-consistency variants")
    a = ap.parse_args()
    EXTRA.extend(c for c in a.classes.split(",") if c)
    metrics = (*METRICS, *EXTRA)
    rows = [r for r in load_jsonl(a.data) if r["split"] == "test"]
    if a.only_docs_from:
        keep = {d for d, sp in json.loads(a.only_docs_from.read_text())["docs"].items() if sp == "test"}
        rows = [r for r in rows if r["doc"] in keep]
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
    if a.harmonize:
        for k, pred in list(systems.items()):
            systems[f"{k} +clu"] = harmonize_doc_wise(pred, rows, di, True, False)
            systems[f"{k} +cmp"] = harmonize_doc_wise(pred, rows, di, False, True)
            systems[f"{k} +clu+cmp"] = harmonize_doc_wise(pred, rows, di, True, True)
    cms = {}
    for k, pred in systems.items():
        cm = np.zeros((len(docs), NUM_CLASS, NUM_CLASS))
        np.add.at(cm, (di, y, pred), 1)
        cms[k] = cm
    rng = np.random.default_rng(0)
    draws = rng.integers(0, len(docs), size=(a.boot, len(docs)))
    res: dict[str, dict[str, np.ndarray]] = {k: {m: np.empty(a.boot) for m in metrics} for k in cms}
    for b, idx in enumerate(draws):
        for k, cm in cms.items():
            for m, v in all_metrics(cm[idx].sum(0)).items():
                res[k][m][b] = v
    point = {k: all_metrics(cm.sum(0)) for k, cm in cms.items()}
    print(f"TEST docs={len(docs)} lines={len(rows)} bootstrap={a.boot}")
    refs = [("heuristic", "heuristic")]
    if a.baseline:
        refs.append((f"{a.baseline} model", a.baseline))
    for ref, rname in refs:
        print(f"\nΔ vs {rname} (mean over resamples, 95% interval; sig = interval excludes 0)")
        print("| system | " + " | ".join(f"{m} [CI] | Δ" for m in metrics) + " |")
        print("|---|" + "---|---|" * len(metrics))
        for k in cms:
            cells = []
            for m in metrics:
                v = res[k][m]
                lo, hi = np.percentile(v, [2.5, 97.5])
                cells.append(f"{point[k][m]:.3f} [{lo:.3f}, {hi:.3f}]")
                if k == ref:
                    cells.append("-")
                else:
                    d = v - res[ref][m]
                    dl, dh = np.percentile(d, [2.5, 97.5])
                    sig = " **sig**" if dl > 0 or dh < 0 else " ns"
                    cells.append(f"{point[k][m] - point[ref][m]:+.3f} [{dl:+.3f}, {dh:+.3f}]{sig}")
            print(f"| {k} | " + " | ".join(cells) + " |")
    if a.json_out is not None:
        out = {
            k: {
                m: {"point": point[k][m], **dict(zip(("lo", "hi"), (float(x) for x in np.percentile(res[k][m], [2.5, 97.5]))))}
                for m in metrics
            }
            for k in cms
        }
        a.json_out.write_text(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()

