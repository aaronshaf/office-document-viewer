#!/usr/bin/env python3
"""Train a compact multiclass LightGBM line-role model and export odv-gbdt-v1."""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from pathlib import Path
from typing import Any

import lightgbm as lgb
import numpy as np
import optuna
from sklearn.metrics import (
    confusion_matrix,
    precision_recall_fscore_support,
)

from classes import CLASSES, NUM_CLASS
from dataset import (
    balanced_sample_weights,
    load_dataset,
    rows_to_matrix,
)
from hybrid import combine, default_thresholds, tune_thresholds
from model_status import build_model_status, git_rev, write_model_status_file
from odv_gbdt import (
    export_from_booster,
    predict_proba_rows,
    save_model,
)

# Keep the exported JSON small: shallow trees, modest boosting rounds.
MAX_NUM_LEAVES = 31
DEFAULT_NUM_LEAVES = 15
DEFAULT_NUM_BOOST_ROUND = 48
MAX_EXPORT_BYTES = 1_000_000
PARITY_MODEL_MAX_BYTES = 200_000
PARITY_FIXTURE_MAX_ROWS = 50
EARLY_STOPPING_ROUNDS = 12
DEFAULT_WEIGHT_POWER = 0.5
# Set from --weight-power in main(); train_booster reads it so tuning/pruning/fixture retrains stay consistent.
ACTIVE_WEIGHT_POWER = DEFAULT_WEIGHT_POWER
SEED = 42
DEFAULT_EXCLUDE_FEATURES = r"^outline_"
SCHEMA_VERSION = 2  # label-set v2 (adds `code`), doc-level features, meta.hybrid thresholds
CTX_SCHEMA_VERSION = 3  # + ctx_* neighbour and dh_* document size-histogram features (lineFeatures.ts)
LEX_SCHEMA_VERSION = 4  # + lex_* lexical (line-text) features (lineFeatures.ts `computeLexicalFeatures`)
TXT_SCHEMA_VERSION = 5  # + txt_p_* stacked char-n-gram text-model probabilities (needs the odv-textlr-v1 companion; not releasable yet)

DEFAULT_PARAMS: dict[str, Any] = {
    "objective": "multiclass",
    "num_class": NUM_CLASS,
    "metric": "multi_logloss",
    "boosting_type": "gbdt",
    "num_leaves": DEFAULT_NUM_LEAVES,
    "learning_rate": 0.08,
    "min_data_in_leaf": 8,
    "feature_fraction": 0.85,
    "lambda_l2": 1.0,
    "verbosity": -1,
    "zero_as_missing": False,
    "force_col_wise": True,
    "deterministic": True,
    "seed": SEED,
    "feature_pre_filter": False,
}


def _reshape_multiclass_preds(preds: np.ndarray, n_samples: int, n_class: int) -> np.ndarray:
    arr = np.asarray(preds, dtype=np.float64)
    if arr.ndim == 2:
        return arr
    if arr.size == n_samples * n_class:
        # LightGBM native feval: class-major then row.
        return arr.reshape(n_class, n_samples).T
    raise ValueError(f"unexpected prediction shape {arr.shape}")


def macro_f1_feval(preds: np.ndarray, dataset: lgb.Dataset):  # type: ignore[no-untyped-def]
    y_true = np.asarray(dataset.get_label(), dtype=np.int32)
    proba = _reshape_multiclass_preds(preds, len(y_true), NUM_CLASS)
    y_pred = proba.argmax(axis=1)
    f1 = per_class_metrics(y_true, y_pred)["macroF1"]
    return "macro_f1", f1, True


def per_class_metrics(y_true: np.ndarray, y_pred: np.ndarray) -> dict[str, Any]:
    labels = list(range(NUM_CLASS))
    p, r, f1, support = precision_recall_fscore_support(
        y_true, y_pred, labels=labels, average=None, zero_division=0
    )
    per_class = {}
    for i, name in enumerate(CLASSES):
        per_class[name] = {
            "precision": float(p[i]),
            "recall": float(r[i]),
            "f1": float(f1[i]),
            "support": int(support[i]),
        }
    present = [i for i, s in enumerate(support) if s > 0]
    macro = float(np.mean([f1[i] for i in present])) if present else 0.0
    return {"macroF1": macro, "perClass": per_class}


def heading_any_f1(y_true: np.ndarray, y_pred: np.ndarray) -> dict[str, float]:
    """Level-agnostic heading quality (h1..h6 merged): isolates heading detection from heading level."""
    heading = np.arange(1, 7)
    t = np.isin(y_true, heading)
    p = np.isin(y_pred, heading)
    tp = float(np.sum(t & p))
    prec = tp / p.sum() if p.sum() else 0.0
    rec = tp / t.sum() if t.sum() else 0.0
    f1 = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
    return {"precision": prec, "recall": rec, "f1": f1, "support": int(t.sum())}


def merge_code_into_other(rows: list[dict[str, Any]]) -> int:
    """Ablation: reproduce the iteration-1 label set (`code` lines were `other`)."""
    n = 0
    for row in rows:
        feats = row["features"]
        if row["label"] == "code":
            row["label"] = "other"
            n += 1
        if row["heuristic"] == "code":
            row["heuristic"] = "other"
        if feats.get("heur_code") == 1:
            feats["heur_other"] = 1
            feats["heur_code"] = 0
    return n


def oof_probas(
    rows: list[dict[str, Any]],
    x: np.ndarray,
    y: np.ndarray,
    params: dict[str, Any],
    n_iter: int,
    folds: int,
    w_mult: np.ndarray | None = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Out-of-fold class probabilities (grouped by document) with the final params and iteration count."""
    from sklearn.model_selection import GroupKFold

    docs = np.array([r["doc"] for r in rows])
    out = np.zeros((len(rows), NUM_CLASS), dtype=np.float64)
    fold_ids = np.zeros(len(rows), dtype=np.int32)
    booster_params = dict(params)
    booster_params["num_leaves"] = min(int(booster_params.get("num_leaves", DEFAULT_NUM_LEAVES)), MAX_NUM_LEAVES)
    booster_params["num_class"] = NUM_CLASS
    booster_params["objective"] = "multiclass"
    booster_params["zero_as_missing"] = False
    w = balanced_sample_weights(y, power=ACTIVE_WEIGHT_POWER)
    if w_mult is not None:
        w = w * w_mult
    for fi, (tr, te) in enumerate(GroupKFold(n_splits=folds).split(x, y, groups=docs)):
        ds = lgb.Dataset(x[tr], label=y[tr], weight=w[tr], free_raw_data=False)
        b = lgb.train(booster_params, ds, num_boost_round=int(n_iter))
        out[te] = np.asarray(b.predict(x[te]), dtype=np.float64)
        fold_ids[te] = fi
    return out, fold_ids


def hybrid_report(
    y: np.ndarray,
    heur: np.ndarray,
    proba: np.ndarray,
    thr: dict[str, Any],
) -> dict[str, Any]:
    pred = combine(heur, proba, thr)
    m = per_class_metrics(y, pred)
    m["headingAnyLevel"] = heading_any_f1(y, pred)
    m["changedVsHeuristic"] = int((pred != heur).sum())
    return m


def label_counts(rows: list[dict[str, Any]]) -> dict[str, int]:
    counts = {name: 0 for name in CLASSES}
    for row in rows:
        counts[row["label"]] += 1
    return counts


def print_table(model_m: dict[str, Any], heur_m: dict[str, Any]) -> None:
    header = (
        f"{'class':<12} {'P':>7} {'R':>7} {'F1':>7} {'n':>6}  |"
        f" {'hP':>7} {'hR':>7} {'hF1':>7}"
    )
    print(header)
    print("-" * len(header))
    for name in CLASSES:
        m = model_m["perClass"][name]
        h = heur_m["perClass"][name]
        print(
            f"{name:<12} {m['precision']:7.3f} {m['recall']:7.3f} {m['f1']:7.3f} {m['support']:6d}  |"
            f" {h['precision']:7.3f} {h['recall']:7.3f} {h['f1']:7.3f}"
        )
    print("-" * len(header))
    print(
        f"{'macro-F1':<12} {'':>7} {'':>7} {model_m['macroF1']:7.3f} {'':>6}  |"
        f" {'':>7} {'':>7} {heur_m['macroF1']:7.3f}"
    )


def print_confusion(cm: np.ndarray) -> None:
    print("\nConfusion matrix (rows = true, cols = pred):")
    names = [c[:6] for c in CLASSES]
    print("         " + " ".join(f"{n:>6}" for n in names))
    for i, name in enumerate(names):
        print(f"{name:>8} " + " ".join(f"{int(v):6d}" for v in cm[i]))


def make_datasets(
    splits: dict[str, list[dict[str, Any]]],
    feature_names: list[str],
) -> tuple[dict[str, np.ndarray], dict[str, np.ndarray], dict[str, np.ndarray]]:
    xs: dict[str, np.ndarray] = {}
    ys: dict[str, np.ndarray] = {}
    hs: dict[str, np.ndarray] = {}
    for split, rows in splits.items():
        if not rows:
            xs[split] = np.empty((0, len(feature_names)))
            ys[split] = np.empty((0,), dtype=np.int32)
            hs[split] = np.empty((0,), dtype=np.int32)
            continue
        x, y, h = rows_to_matrix(rows, feature_names)
        xs[split], ys[split], hs[split] = x, y, h
    return xs, ys, hs


def train_booster(
    x_train: np.ndarray,
    y_train: np.ndarray,
    x_val: np.ndarray,
    y_val: np.ndarray,
    feature_names: list[str],
    params: dict[str, Any],
    num_boost_round: int,
    early_stopping_rounds: int = EARLY_STOPPING_ROUNDS,
    weight_power: float | None = None,
    w_mult: np.ndarray | None = None,
) -> lgb.Booster:
    if weight_power is None:
        weight_power = ACTIVE_WEIGHT_POWER
    w_train = balanced_sample_weights(y_train, power=weight_power)
    if w_mult is not None:
        w_train = w_train * w_mult
    w_val = balanced_sample_weights(y_val, power=weight_power)
    train_set = lgb.Dataset(
        x_train,
        label=y_train,
        weight=w_train,
        feature_name=list(feature_names),
        free_raw_data=False,
    )
    val_set = lgb.Dataset(
        x_val,
        label=y_val,
        weight=w_val,
        feature_name=list(feature_names),
        reference=train_set,
        free_raw_data=False,
    )
    booster_params = dict(params)
    booster_params["num_leaves"] = min(int(booster_params.get("num_leaves", DEFAULT_NUM_LEAVES)), MAX_NUM_LEAVES)
    booster_params["num_class"] = NUM_CLASS
    booster_params["objective"] = "multiclass"
    booster_params["zero_as_missing"] = False
    callbacks = [
        lgb.early_stopping(early_stopping_rounds, verbose=False),
        lgb.log_evaluation(period=0),
    ]
    booster = lgb.train(
        booster_params,
        train_set,
        num_boost_round=int(num_boost_round),
        valid_sets=[val_set],
        valid_names=["val"],
        feval=macro_f1_feval,
        callbacks=callbacks,
    )
    return booster


def val_macro_f1(
    booster: lgb.Booster,
    x_val: np.ndarray,
    y_val: np.ndarray,
) -> float:
    proba = booster.predict(x_val, num_iteration=booster.best_iteration)
    y_pred = np.asarray(proba).argmax(axis=1)
    return float(per_class_metrics(y_val, y_pred)["macroF1"])


def tune_params(
    x_train: np.ndarray,
    y_train: np.ndarray,
    x_val: np.ndarray,
    y_val: np.ndarray,
    feature_names: list[str],
    n_trials: int,
    seed: int,
    base_params: dict[str, Any],
) -> tuple[dict[str, Any], int]:
    optuna.logging.set_verbosity(optuna.logging.WARNING)

    def objective(trial: optuna.Trial) -> float:
        params = dict(base_params)
        params["num_leaves"] = trial.suggest_int("num_leaves", 8, MAX_NUM_LEAVES)
        params["learning_rate"] = trial.suggest_float("learning_rate", 0.03, 0.2, log=True)
        params["min_data_in_leaf"] = trial.suggest_int("min_data_in_leaf", 4, 40)
        params["feature_fraction"] = trial.suggest_float("feature_fraction", 0.5, 1.0)
        params["lambda_l2"] = trial.suggest_float("lambda_l2", 1e-3, 10.0, log=True)
        n_rounds = trial.suggest_int("num_boost_round", 16, DEFAULT_NUM_BOOST_ROUND)
        booster = train_booster(
            x_train, y_train, x_val, y_val, feature_names, params, n_rounds
        )
        return val_macro_f1(booster, x_val, y_val)

    study = optuna.create_study(direction="maximize", sampler=optuna.samplers.TPESampler(seed=seed))
    study.optimize(objective, n_trials=n_trials, show_progress_bar=False)
    best = dict(base_params)
    bp = study.best_params
    best["num_leaves"] = int(bp["num_leaves"])
    best["learning_rate"] = float(bp["learning_rate"])
    best["min_data_in_leaf"] = int(bp["min_data_in_leaf"])
    best["feature_fraction"] = float(bp["feature_fraction"])
    best["lambda_l2"] = float(bp["lambda_l2"])
    print(f"optuna best val macro-F1={study.best_value:.4f} params={bp}")
    return best, int(bp["num_boost_round"])


def feature_importance_gain(booster: lgb.Booster, feature_names: list[str]) -> dict[str, float]:
    gains = booster.feature_importance(importance_type="gain")
    return {name: float(gains[i]) for i, name in enumerate(feature_names)}


def top_k_features(importance: dict[str, float], k: int) -> list[str]:
    ranked = sorted(importance.items(), key=lambda kv: (-kv[1], kv[0]))
    kept = [name for name, _ in ranked[:k]]
    return sorted(kept)


def evaluate_split(
    y_true: np.ndarray,
    y_pred: np.ndarray,
    y_heur: np.ndarray,
) -> tuple[dict[str, Any], dict[str, Any], list[list[int]]]:
    model_m = per_class_metrics(y_true, y_pred)
    heur_m = per_class_metrics(y_true, y_heur)
    cm = confusion_matrix(y_true, y_pred, labels=list(range(NUM_CLASS)))
    return model_m, heur_m, cm.astype(int).tolist()


def write_suspects(
    rows: list[dict[str, Any]],
    proba: np.ndarray,
    path: Path,
    threshold: float = 0.9,
    limit: int = 200,
) -> int:
    suspects: list[tuple[float, dict[str, Any]]] = []
    for row, p in zip(rows, proba):
        pred_i = int(np.argmax(p))
        pred = CLASSES[pred_i]
        conf = float(p[pred_i])
        if pred != row["label"] and conf > threshold:
            suspects.append(
                (
                    conf,
                    {
                        "doc": row["doc"],
                        "split": row["split"],
                        "page": row["page"],
                        "line": row["line"],
                        "text": row["text"],
                        "label": row["label"],
                        "predicted": pred,
                        "prob": conf,
                        "heuristic": row["heuristic"],
                    },
                )
            )
    suspects.sort(key=lambda t: t[0], reverse=True)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as fh:
        for _, rec in suspects[:limit]:
            fh.write(json.dumps(rec, separators=(",", ":")) + "\n")
    return min(len(suspects), limit)


def check_parity(
    booster: lgb.Booster,
    exported: dict[str, Any],
    rows: list[dict[str, Any]],
    x: np.ndarray,
    atol: float = 1e-5,
) -> dict[str, Any]:
    """Compare exported-JSON scoring with LightGBM `predict` over the SAME number of iterations."""
    n_iter = exported["meta"]["numTrees"] // NUM_CLASS
    lgb_proba = np.asarray(booster.predict(x, num_iteration=n_iter), dtype=np.float64)
    exp_proba = predict_proba_rows(exported, rows)
    row_diff = np.max(np.abs(lgb_proba - exp_proba), axis=1) if len(rows) else np.zeros(0)
    max_abs = float(row_diff.max()) if len(rows) else 0.0
    ok = bool(max_abs <= atol)
    return {
        "ok": ok,
        "maxAbsDiff": max_abs,
        "atol": atol,
        "nRows": len(rows),
        "nRowsOverAtol": int((row_diff > atol).sum()),
        "numIteration": n_iter,
        "argmaxAgreement": float(np.mean(lgb_proba.argmax(axis=1) == exp_proba.argmax(axis=1))) if len(rows) else 1.0,
    }


PARITY_EXTRA_SAMPLE = 3000


def check_parity_all_splits(
    booster: lgb.Booster,
    exported: dict[str, Any],
    splits: dict[str, list[dict[str, Any]]],
    xs: dict[str, np.ndarray],
    seed: int,
    test_sample: int | None = None,
) -> dict[str, Any]:
    """Full test split (or a seeded sample of `test_sample` rows: the pure-Python scorer needs ~13 min for a 460k-row TEST) plus a
    seeded sample of train/val rows (the exporter must be exact everywhere)."""
    rng = np.random.default_rng(seed)
    picked_rows: list[dict[str, Any]] = []
    picked_x: list[np.ndarray] = []
    for name in ("test", "val", "train"):
        rows = splits[name]
        if not rows:
            continue
        if name == "test" and (test_sample is None or test_sample >= len(rows)):
            idx = np.arange(len(rows))
        elif name == "test":
            idx = np.sort(rng.choice(len(rows), size=test_sample, replace=False))
        else:
            k = min(PARITY_EXTRA_SAMPLE, len(rows))
            idx = np.sort(rng.choice(len(rows), size=k, replace=False))
        picked_rows.extend(rows[i] for i in idx)
        picked_x.append(xs[name][idx])
    return check_parity(booster, exported, picked_rows, np.vstack(picked_x))


def pick_parity_rows(
    rows: list[dict[str, Any]],
    limit: int = PARITY_FIXTURE_MAX_ROWS,
) -> list[dict[str, Any]]:
    with_null: list[dict[str, Any]] = []
    without: list[dict[str, Any]] = []
    for row in rows:
        has_null = any(v is None or (isinstance(v, float) and math.isnan(v)) for v in row["features"].values())
        (with_null if has_null else without).append(row)
    picked: list[dict[str, Any]] = []
    # Prefer a mix so the TS scorer covers missing-value routing.
    n_null = min(max(8, limit // 5), len(with_null), limit)
    picked.extend(with_null[:n_null])
    remaining = limit - len(picked)
    picked.extend(without[:remaining])
    if len(picked) < limit:
        extra = [r for r in rows if r not in picked]
        picked.extend(extra[: limit - len(picked)])
    return picked[:limit]


def round_metrics(obj: Any, ndigits: int = 6) -> Any:
    if isinstance(obj, dict):
        return {k: round_metrics(v, ndigits) for k, v in obj.items()}
    if isinstance(obj, list):
        return [round_metrics(v, ndigits) for v in obj]
    if isinstance(obj, float):
        if not math.isfinite(obj):
            return obj
        return round(obj, ndigits)
    return obj


def emit_hybrid_fixture(
    exported: dict[str, Any],
    rows: list[dict[str, Any]],
    thr: dict[str, Any],
    fixtures_dir: Path,
    limit: int = 40,
) -> None:
    """Cases that pin the TS `combineRoles` to the python `combine` (probabilities rounded to 6 digits first)."""
    rng = np.random.default_rng(SEED)
    idx = np.sort(rng.choice(len(rows), size=min(len(rows), 400), replace=False))
    proba = np.round(predict_proba_rows(exported, [rows[i] for i in idx]), 6)
    heur = np.array([CLASSES.index(rows[i]["heuristic"]) for i in idx], dtype=np.int32)
    out = combine(heur, proba, thr)
    # Prefer cases where the policy actually changed the heuristic, plus some where it did not.
    changed = [k for k in range(len(idx)) if out[k] != heur[k]]
    kept = [k for k in range(len(idx)) if out[k] == heur[k]]
    pick = changed[: limit // 2] + kept[: limit - min(len(changed), limit // 2)]
    cases = [
        {
            "heuristic": CLASSES[int(heur[k])],
            "probs": [float(v) for v in proba[k]],
            "expected": CLASSES[int(out[k])],
        }
        for k in pick
    ]
    (fixtures_dir / "hybrid-fixture.json").write_text(
        json.dumps({"thresholds": thr, "cases": cases}, indent=1) + "\n", encoding="utf-8"
    )


def emit_fixtures(
    exported: dict[str, Any],
    rows: list[dict[str, Any]],
    fixtures_dir: Path,
    hybrid_thresholds: dict[str, Any] | None = None,
) -> None:
    fixtures_dir.mkdir(parents=True, exist_ok=True)
    model_path = fixtures_dir / "parity-model.json"
    size = save_model(exported, model_path)
    if size > PARITY_MODEL_MAX_BYTES:
        raise SystemExit(
            f"parity-model.json is {size} bytes (cap {PARITY_MODEL_MAX_BYTES}); "
            "reduce trees/leaves"
        )
    picked = pick_parity_rows(rows)
    fixture = []
    for row in picked:
        proba = predict_proba_rows(exported, [row])[0]
        fixture.append(
            {
                "features": dict(row["features"]),
                "expected": [float(x) for x in proba],
            }
        )
    fixture_path = fixtures_dir / "parity-fixture.json"
    fixture_path.write_text(json.dumps(fixture, indent=2) + "\n", encoding="utf-8")
    print(f"fixtures: {model_path} ({size} bytes), {fixture_path} ({len(fixture)} rows)")
    if hybrid_thresholds is not None:
        emit_hybrid_fixture(exported, rows, hybrid_thresholds, fixtures_dir)


def is_synth_source(source: str | None) -> bool:
    """`synth`, `synth2`, ... : generated corpora (always TRAIN, never evaluated on)."""
    return source is not None and source.startswith("synth")


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--data", type=Path, required=True, help="JSONL training file")
    p.add_argument("--out", type=Path, required=True, help="output dir (use ~/odv-ml-work, not the repo)")
    p.add_argument("--work-dir", type=Path, default=Path.home() / "odv-ml-work")
    p.add_argument("--tune", type=int, default=0, metavar="N", help="Optuna trials on val macro-F1")
    p.add_argument("--prune-features", type=int, default=0, metavar="K", help="retrain on top-K gain features")
    p.add_argument("--num-leaves", type=int, default=DEFAULT_NUM_LEAVES)
    p.add_argument("--num-boost-round", type=int, default=DEFAULT_NUM_BOOST_ROUND)
    p.add_argument("--learning-rate", type=float, default=DEFAULT_PARAMS["learning_rate"])
    p.add_argument("--seed", type=int, default=SEED)
    p.add_argument(
        "--weight-power",
        type=float,
        default=DEFAULT_WEIGHT_POWER,
        help="class-weight exponent: 1 = fully balanced, 0 = unweighted (default 0.5)",
    )
    p.add_argument(
        "--exclude-features",
        default=DEFAULT_EXCLUDE_FEATURES,
        help=(
            "regex of feature names to drop before training (default drops outline_*: the round-trip PDFs' "
            "bookmarks are generated from the GT heading styles, so they would leak labels). Also used for ablations."
        ),
    )
    p.add_argument(
        "--merge-code-into-other",
        action="store_true",
        help="ablation: fold the v2 `code` class back into `other` (labels, heuristic column, heur_code one-hot)",
    )
    p.add_argument(
        "--hybrid-tune",
        choices=("oof", "val"),
        default="oof",
        help=(
            "where hybrid thresholds are tuned: `oof` = grouped-by-doc out-of-fold predictions over train+val "
            "(~165 docs, less overfit), `val` = the val split only (~29 docs)"
        ),
    )
    p.add_argument("--oof-folds", type=int, default=5)
    p.add_argument("--no-suspects", action="store_true", help="skip the suspect-label report (full-corpus pure-Python scoring)")
    p.add_argument(
        "--parity-test-sample",
        type=int,
        default=None,
        help="check exporter parity on a seeded sample of this many TEST rows instead of all of them (default: all; the exporter "
        "itself is unchanged, this only shortens the check for very large TEST splits)",
    )
    p.add_argument(
        "--train-sources",
        default="",
        help="comma list of row `source` values kept in TRAIN (e.g. synth | roundtrip,latex | synth,roundtrip,latex); "
        "val/test are untouched. Empty = all (rows without a `source` count as real).",
    )
    p.add_argument(
        "--real-weight",
        type=float,
        default=1.0,
        help="extra sample-weight multiplier for real (non-synth) TRAIN rows, on top of class balancing",
    )
    p.add_argument(
        "--synth-weight",
        type=float,
        default=None,
        help="sample-weight multiplier for synthetic TRAIN rows with REAL rows fixed at 1 (overrides --real-weight). "
        "0.1 = a synthetic line counts a tenth of a real one.",
    )
    p.add_argument(
        "--drop-synth-classes",
        default="",
        help="comma list of classes whose synthetic TRAIN rows are removed (diagnostic, e.g. code,table_cell)",
    )
    p.add_argument(
        "--drop-unmatched-train-docs",
        type=Path,
        metavar="FILE",
        help="diagnostic: one doc id per line (as in the data, e.g. latex/2612.01234); drop their TRAIN lines whose "
        "ground-truth is the `matched: 0` 'other' fallback (val/test untouched)",
    )
    p.add_argument("--split-version", type=int, default=2, help="recorded in metrics/status (see make_split.py)")
    p.add_argument("--emit-fixtures", type=Path, help="write parity-model.json and parity-fixture.json here")
    p.add_argument("--max-export-bytes", type=int, default=MAX_EXPORT_BYTES)
    p.add_argument("--write-status", type=Path, help="write model-status.json for the /status dashboard")
    p.add_argument(
        "--status-history",
        type=Path,
        help="existing model-status.json whose history entries are appended (last 50)",
    )
    return p.parse_args()


def main() -> None:
    global ACTIVE_WEIGHT_POWER
    args = parse_args()
    ACTIVE_WEIGHT_POWER = float(args.weight_power)
    args.out.mkdir(parents=True, exist_ok=True)
    args.work_dir.mkdir(parents=True, exist_ok=True)

    rows, splits, feature_names = load_dataset(args.data)
    if args.merge_code_into_other:
        print(f"ablation: merged {merge_code_into_other(rows)} code lines into other")
    exclude_re = re.compile(args.exclude_features) if args.exclude_features else None
    if exclude_re is not None:
        dropped = [n for n in feature_names if exclude_re.search(n)]
        feature_names = [n for n in feature_names if not exclude_re.search(n)]
        print(f"excluded {len(dropped)} features by /{args.exclude_features}/: {dropped}")
    if args.train_sources:
        keep = set(args.train_sources.split(","))
        before = len(splits["train"])
        splits["train"] = [r for r in splits["train"] if r.get("source", "real") in keep]
        print(f"train sources {sorted(keep)}: {before} -> {len(splits['train'])} train lines")
    if args.drop_synth_classes:
        drop = set(args.drop_synth_classes.split(","))
        before = len(splits["train"])
        splits["train"] = [r for r in splits["train"] if not (is_synth_source(r.get("source")) and r["label"] in drop)]
        print(f"dropped synthetic train rows of classes {sorted(drop)}: {before} -> {len(splits['train'])} train lines")
    if args.drop_unmatched_train_docs:
        docs = {d.strip() for d in args.drop_unmatched_train_docs.read_text().splitlines() if d.strip()}
        before = len(splits["train"])
        splits["train"] = [r for r in splits["train"] if not (r["doc"] in docs and r.get("matched") == 0)]
        print(f"dropped unmatched train lines of {len(docs)} docs: {before} -> {len(splits['train'])}")
    print(f"loaded {len(rows)} rows, {len(feature_names)} features from {args.data}")
    print(f"features: {feature_names}")
    split_label_counts = {s: label_counts(splits[s]) for s in ("train", "val", "test")}
    for split in ("train", "val", "test"):
        print(f"  {split}: {len(splits[split])} lines, {len({r['doc'] for r in splits[split]})} docs")
        print(f"    labels: { {k: v for k, v in split_label_counts[split].items() if v} }")
    n_unmatched = sum(1 for r in rows if r.get("matched") == 0)
    if any("matched" in r for r in rows):
        print(f"  ground-truth unmatched lines (label 'other' fallback): {n_unmatched}/{len(rows)} ({100 * n_unmatched / len(rows):.2f}%)")

    xs, ys, hs = make_datasets(splits, feature_names)
    is_real = {s: np.array([not is_synth_source(r.get("source")) for r in splits[s]], dtype=bool) for s in ("train", "val")}
    if args.synth_weight is not None:
        wm_train = np.where(is_real["train"], 1.0, float(args.synth_weight))
    else:
        wm_train = np.where(is_real["train"], float(args.real_weight), 1.0)
    params = dict(DEFAULT_PARAMS)
    params["seed"] = args.seed
    params["num_leaves"] = min(args.num_leaves, MAX_NUM_LEAVES)
    params["learning_rate"] = args.learning_rate
    num_boost_round = args.num_boost_round

    if args.tune > 0:
        print(f"tuning for {args.tune} Optuna trials...")
        params, num_boost_round = tune_params(
            xs["train"], ys["train"], xs["val"], ys["val"], feature_names, args.tune, args.seed, params
        )

    booster = train_booster(
        xs["train"], ys["train"], xs["val"], ys["val"], feature_names, params, num_boost_round, w_mult=wm_train
    )
    importance = feature_importance_gain(booster, feature_names)
    print(f"trained best_iteration={booster.best_iteration} val_macro_f1={val_macro_f1(booster, xs['val'], ys['val']):.4f}")

    if args.prune_features and args.prune_features < len(feature_names):
        kept = top_k_features(importance, args.prune_features)
        print(f"pruning to top {len(kept)} features: {kept}")
        feature_names = kept
        xs, ys, hs = make_datasets(splits, feature_names)
        booster = train_booster(
            xs["train"], ys["train"], xs["val"], ys["val"], feature_names, params, num_boost_round, w_mult=wm_train
        )
        importance = feature_importance_gain(booster, feature_names)
        print(f"retrained best_iteration={booster.best_iteration}")

    if not splits["test"]:
        print("warning: empty test split; reporting val instead", file=sys.stderr)
        test_rows = splits["val"]
        x_test, y_test, h_test = xs["val"], ys["val"], hs["val"]
    else:
        test_rows = splits["test"]
        x_test, y_test, h_test = xs["test"], ys["test"], hs["test"]

    n_iter = booster.best_iteration or booster.current_iteration()
    test_proba = np.asarray(booster.predict(x_test, num_iteration=n_iter), dtype=np.float64)
    y_pred = test_proba.argmax(axis=1)
    model_m, heur_m, cm = evaluate_split(y_test, y_pred, h_test)
    print()
    print_table(model_m, heur_m)
    head_model = heading_any_f1(y_test, y_pred)
    head_heur = heading_any_f1(y_test, h_test)
    print(
        f"heading (any level) F1: model {head_model['f1']:.3f} (P {head_model['precision']:.3f} R {head_model['recall']:.3f})"
        f"  heuristic {head_heur['f1']:.3f} (P {head_heur['precision']:.3f} R {head_heur['recall']:.3f})  n={head_model['support']}"
    )
    print_confusion(np.array(cm))

    export_metrics = {
        "macroF1": model_m["macroF1"],
        "perClassF1": {name: model_m["perClass"][name]["f1"] for name in CLASSES},
    }
    exported, export_bytes, used_iter = export_from_booster(
        booster,
        feature_names=feature_names,
        num_iteration=n_iter,
        metrics=round_metrics(export_metrics),
        max_bytes=args.max_export_bytes,
    )
    if used_iter != n_iter:
        print(f"trimmed iterations {n_iter} -> {used_iter} to meet export size cap")
        n_iter = used_iter
        test_proba = np.asarray(booster.predict(x_test, num_iteration=n_iter), dtype=np.float64)
        y_pred = test_proba.argmax(axis=1)
        model_m, heur_m, cm = evaluate_split(y_test, y_pred, h_test)
        head_model = heading_any_f1(y_test, y_pred)
        exported["meta"]["metrics"] = round_metrics(
            {
                "macroF1": model_m["macroF1"],
                "perClassF1": {name: model_m["perClass"][name]["f1"] for name in CLASSES},
            }
        )

    # Hybrid thresholds: tuned on VAL only, evaluated on TEST.
    val_proba = np.asarray(booster.predict(xs["val"], num_iteration=n_iter), dtype=np.float64)
    if args.hybrid_tune == "oof":
        tv_rows = splits["train"] + splits["val"]
        tv_x = np.vstack([xs["train"], xs["val"]])
        tv_y = np.concatenate([ys["train"], ys["val"]])
        tv_h = np.concatenate([hs["train"], hs["val"]])
        tv_real = np.concatenate([is_real["train"], is_real["val"]])
        tv_wm = np.concatenate([wm_train, np.ones(len(ys["val"]))])
        tv_proba, tv_folds = oof_probas(tv_rows, tv_x, tv_y, params, n_iter, args.oof_folds, w_mult=tv_wm)
        # thresholds are tuned on REAL rows only: that is what the hybrid is deployed on
        tv_y, tv_h, tv_proba, tv_folds = tv_y[tv_real], tv_h[tv_real], tv_proba[tv_real], tv_folds[tv_real]
        hyb_thr = tune_thresholds(tv_y, tv_h, tv_proba, tv_folds)
        tv_oof_macro = per_class_metrics(tv_y, tv_proba.argmax(axis=1))["macroF1"]
        print(f"hybrid thresholds tuned on {args.oof_folds}-fold grouped OOF over train+val ({len(tv_rows)} lines); OOF model macro-F1 {tv_oof_macro:.3f}")
    else:
        hyb_thr = tune_thresholds(ys["val"], hs["val"], val_proba)
    hyb_val = hybrid_report(ys["val"], hs["val"], val_proba, hyb_thr)
    test_proba = np.asarray(booster.predict(x_test, num_iteration=n_iter), dtype=np.float64)
    hyb_test = hybrid_report(y_test, h_test, test_proba, hyb_thr)
    heur_val = per_class_metrics(ys["val"], hs["val"])
    print(f"hybrid thresholds (tuned on {args.hybrid_tune}): {hyb_thr}")
    print(
        f"hybrid: val macro-F1 {hyb_val['macroF1']:.3f} (heuristic {heur_val['macroF1']:.3f}), "
        f"test macro-F1 {hyb_test['macroF1']:.3f} (model {model_m['macroF1']:.3f}, heuristic {heur_m['macroF1']:.3f}); "
        f"test heading F1 hybrid {hyb_test['headingAnyLevel']['f1']:.3f} model {head_model['f1']:.3f} heuristic {head_heur['f1']:.3f}"
    )
    if any(n.startswith("txt_p_") for n in feature_names):
        exported["meta"]["schemaVersion"] = TXT_SCHEMA_VERSION
        exported["meta"]["companion"] = "odv-textlr-v1"
    elif any(n.startswith("lex_") for n in feature_names):
        exported["meta"]["schemaVersion"] = LEX_SCHEMA_VERSION
    elif any(n.startswith(("ctx_", "dh_")) for n in feature_names):
        exported["meta"]["schemaVersion"] = CTX_SCHEMA_VERSION
    else:
        exported["meta"]["schemaVersion"] = SCHEMA_VERSION
    exported["meta"]["hybrid"] = {"version": 1, **hyb_thr}
    exported["meta"]["metrics"]["hybridMacroF1"] = round(hyb_test["macroF1"], 6)

    export_path = args.out / "odv-gbdt-v1.json"
    written = save_model(exported, export_path)
    booster.save_model(str(args.out / "model.txt"))
    print(f"\nexport {export_path}  {written} bytes  trees={exported['meta']['numTrees']}")
    if written > args.max_export_bytes:
        print(f"WARNING: export exceeds {args.max_export_bytes} bytes", file=sys.stderr)

    parity = check_parity_all_splits(booster, exported, splits, xs, args.seed, args.parity_test_sample)
    status = "PASS" if parity["ok"] else "FAIL"
    print(
        f"parity vs LightGBM predict_proba ({parity['nRows']} rows, {parity['numIteration']} iterations): {status}"
        f"  maxAbsDiff={parity['maxAbsDiff']:.3e}  atol={parity['atol']}  rowsOverAtol={parity['nRowsOverAtol']}"
    )
    if not parity["ok"]:
        print("parity check failed: exported JSON does not reproduce LightGBM; not emitting fixtures", file=sys.stderr)

    suspect_path = args.work_dir / "suspect-labels.jsonl"
    if args.no_suspects:  # scoring every row with the pure-Python exporter takes about an hour for 2.2M rows
        n_suspects = 0
        print("suspect labels: skipped (--no-suspects)")
    else:
        all_proba = predict_proba_rows(exported, rows)
        n_suspects = write_suspects(rows, all_proba, suspect_path)
        print(f"suspect labels (pred≠label, p>0.9): {n_suspects} -> {suspect_path}")

    split_docs = {s: len({r["doc"] for r in splits[s]}) for s in ("train", "val", "test")}

    metrics = {
        "trainedAt": exported["meta"]["trainedAt"],
        "splitVersion": args.split_version,
        "trainSources": args.train_sources or "all",
        "realWeight": args.real_weight,
        "synthWeight": args.synth_weight,
        "dropSynthClasses": args.drop_synth_classes or None,
        "valMacroF1": round(val_macro_f1(booster, xs["val"], ys["val"]), 6),
        "splitDocs": split_docs,
        "params": {
            "num_leaves": params.get("num_leaves"),
            "learning_rate": params.get("learning_rate"),
            "min_data_in_leaf": params.get("min_data_in_leaf"),
            "feature_fraction": params.get("feature_fraction"),
            "lambda_l2": params.get("lambda_l2"),
            "num_boost_round": num_boost_round,
            "best_iteration": n_iter,
            "seed": args.seed,
        },
        "featureNames": feature_names,
        "nTrain": int(len(splits["train"])),
        "nVal": int(len(splits["val"])),
        "nTest": int(len(splits["test"])),
        "labelCounts": split_label_counts,
        "unmatchedLines": n_unmatched,
        "model": round_metrics(model_m),
        "heuristic": round_metrics(heur_m),
        "headingAnyLevel": round_metrics(
            {"model": head_model, "heuristic": head_heur, "hybrid": hyb_test["headingAnyLevel"]}
        ),
        "hybrid": round_metrics(
            {"thresholds": hyb_thr, "tunedOn": args.hybrid_tune, "val": hyb_val, "test": hyb_test, "valHeuristicMacroF1": heur_val["macroF1"]}
        ),
        "excludedFeatures": args.exclude_features,
        "mergedCodeIntoOther": bool(args.merge_code_into_other),
        "confusionMatrix": {"labels": CLASSES, "matrix": cm},
        "featureImportance": {k: round(v, 6) for k, v in importance.items()},
        "export": {
            "path": str(export_path),
            "bytes": written,
            "numTrees": exported["meta"]["numTrees"],
            "format": "odv-gbdt-v1",
        },
        "parity": parity,
        "suspectLabels": {"path": str(suspect_path), "count": n_suspects},
    }
    metrics_path = args.out / "metrics.json"
    metrics_path.write_text(json.dumps(round_metrics(metrics), indent=2) + "\n", encoding="utf-8")
    print(f"metrics -> {metrics_path}")

    if not parity["ok"]:
        # Never publish fixtures from a model whose export disagrees with LightGBM.
        raise SystemExit(1)

    if args.write_status:
        status = build_model_status(
            metrics,
            export_path=export_path,
            source_commit=git_rev(),
            split_docs={
                s: {"docs": split_docs[s], "lines": len(splits[s])} for s in ("train", "val", "test")
            },
        )
        nbytes = write_model_status_file(
            args.write_status,
            status,
            history_path=args.status_history,
        )
        print(f"model-status -> {args.write_status} ({nbytes} bytes) version={status['modelVersion']}")

    if args.emit_fixtures:
        fixture_model = exported
        fixture_bytes = written
        if fixture_bytes > PARITY_MODEL_MAX_BYTES:
            tiny_params = dict(params)
            tiny_params["num_leaves"] = min(8, int(params.get("num_leaves", 8)))
            tiny_params["min_data_in_leaf"] = min(8, int(params.get("min_data_in_leaf", 8)))
            tiny = train_booster(
                xs["train"], ys["train"], xs["val"], ys["val"], feature_names, tiny_params, 8
            )
            tiny_metrics = {
                "macroF1": model_m["macroF1"],
                "perClassF1": {name: model_m["perClass"][name]["f1"] for name in CLASSES},
            }
            fixture_model, fixture_bytes, _ = export_from_booster(
                tiny,
                feature_names=feature_names,
                num_iteration=tiny.best_iteration or tiny.current_iteration(),
                metrics=round_metrics(tiny_metrics),
                max_bytes=PARITY_MODEL_MAX_BYTES,
            )
            print(f"fixtures use compact model ({fixture_bytes} bytes, trees={fixture_model['meta']['numTrees']})")
            tiny_parity = check_parity(tiny, fixture_model, test_rows, x_test)
            print(
                f"fixture parity: {'PASS' if tiny_parity['ok'] else 'FAIL'} "
                f"maxAbsDiff={tiny_parity['maxAbsDiff']:.3e}"
            )
            if not tiny_parity["ok"]:
                raise SystemExit(1)
        emit_fixtures(fixture_model, test_rows, args.emit_fixtures, hyb_thr)


if __name__ == "__main__":
    main()
