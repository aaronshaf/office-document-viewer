"""odv-gbdt-v1 export and scoring.

Compact GBDT dump consumed by the TypeScript scorer.

Decision: go left if value <= threshold. Null/NaN goes left iff defaultLeft=1.
Raw score[k] = initScore[k] + sum of leafValue over class k's trees.
Probability = softmax(raw scores).
"""

from __future__ import annotations

import json
import math
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np

from classes import CLASSES, NUM_CLASS

FORMAT = "odv-gbdt-v1"
# Leaf values may be rounded (error is additive and tiny); split thresholds must NOT be: LightGBM thresholds
# are midpoints between adjacent distinct training values, so rounding them to a few significant digits can
# move real feature values to the other side of a split and flip whole trees (parity maxAbsDiff ~0.15 on the
# first real run). Thresholds are exported at full float64 precision (shortest round-trip repr).
LEAF_SIG_DIGITS = 9


def round_sig(value: float, sig: int = LEAF_SIG_DIGITS) -> float:
    if value == 0 or not math.isfinite(value):
        return 0.0 if value == 0 else float(value)
    return float(f"{value:.{sig}g}")


def softmax(logits: np.ndarray) -> np.ndarray:
    shifted = logits - np.max(logits, axis=-1, keepdims=True)
    exp = np.exp(shifted)
    return exp / np.sum(exp, axis=-1, keepdims=True)


def _child_code(node: dict[str, Any]) -> int:
    if "split_index" in node:
        return int(node["split_index"])
    leaf_index = int(node["leaf_index"])
    return ~leaf_index


def _is_leaf(node: dict[str, Any]) -> bool:
    return "split_index" not in node


def _as_default_left(node: dict[str, Any]) -> int:
    """Map LightGBM missing handling onto the single `defaultLeft` bit used for null/NaN.

    * missing_type "NaN": NaN follows `default_left`.
    * missing_type "None" (the feature had no NaN when the tree was grown): LightGBM converts NaN to 0.0 and
      then applies the ordinary `value <= threshold` test, so NaN goes left iff 0.0 <= threshold.
    * missing_type "Zero" only occurs with zero_as_missing=true, which this exporter does not support.
    """
    missing = str(node.get("missing_type", "NaN"))
    if missing == "None":
        return 1 if 0.0 <= float(node["threshold"]) else 0
    if missing == "Zero":
        raise ValueError("missing_type=Zero (zero_as_missing) cannot be exported as odv-gbdt-v1")
    raw = node.get("default_left", True)
    if isinstance(raw, str):
        return 1 if raw.lower() == "true" else 0
    return 1 if raw else 0


def flatten_tree_structure(tree_structure: dict[str, Any]) -> dict[str, Any]:
    if _is_leaf(tree_structure):
        leaf_value = round_sig(float(tree_structure["leaf_value"]))
        return {
            "split": [],
            "threshold": [],
            "defaultLeft": [],
            "left": [],
            "right": [],
            "leafValue": [leaf_value],
        }

    internals: dict[int, dict[str, Any]] = {}
    leaves: dict[int, float] = {}

    def walk(node: dict[str, Any]) -> None:
        if _is_leaf(node):
            leaves[int(node["leaf_index"])] = float(node["leaf_value"])
            return
        internals[int(node["split_index"])] = node
        walk(node["left_child"])
        walk(node["right_child"])

    walk(tree_structure)
    n_internal = max(internals) + 1 if internals else 0
    split = [0] * n_internal
    threshold = [0.0] * n_internal
    default_left = [0] * n_internal
    left = [0] * n_internal
    right = [0] * n_internal
    for idx, node in internals.items():
        split[idx] = int(node["split_feature"])
        threshold[idx] = float(node["threshold"])
        default_left[idx] = _as_default_left(node)
        left[idx] = _child_code(node["left_child"])
        right[idx] = _child_code(node["right_child"])

    n_leaves = max(leaves) + 1 if leaves else 0
    leaf_value = [0.0] * n_leaves
    for i, value in leaves.items():
        leaf_value[i] = round_sig(value)

    return {
        "split": split,
        "threshold": threshold,
        "defaultLeft": default_left,
        "left": left,
        "right": right,
        "leafValue": leaf_value,
    }


def convert_dump(
    dump: dict[str, Any],
    *,
    classes: list[str] = CLASSES,
    feature_names: list[str],
    init_score: list[float] | None = None,
    trained_at: str | None = None,
    metrics: dict[str, Any] | None = None,
) -> dict[str, Any]:
    num_class = int(dump.get("num_class", len(classes)))
    per_iter = int(dump.get("num_tree_per_iteration", num_class))
    trees_out: list[dict[str, Any]] = []
    for info in dump.get("tree_info", []):
        tree_index = int(info["tree_index"])
        class_index = tree_index % per_iter
        flat = flatten_tree_structure(info["tree_structure"])
        trees_out.append({"classIndex": class_index, **flat})

    k = len(classes)
    if init_score is None:
        init_score = [0.0] * k
    if len(init_score) != k:
        raise ValueError("initScore length must equal numClass")

    return {
        "format": FORMAT,
        "objective": "multiclass",
        "numClass": k,
        "classes": list(classes),
        "featureNames": list(feature_names),
        "trees": trees_out,
        "meta": {
            "trainedAt": trained_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "numTrees": len(trees_out),
            "initScore": [round_sig(float(s)) for s in init_score],
            "metrics": metrics or {},
        },
    }


def export_from_booster(
    booster: Any,
    *,
    feature_names: list[str],
    classes: list[str] = CLASSES,
    num_iteration: int | None = None,
    init_score: list[float] | None = None,
    metrics: dict[str, Any] | None = None,
    max_bytes: int = 1_000_000,
) -> tuple[dict[str, Any], int, int]:
    """Convert a LightGBM booster, shrinking iterations until JSON is under max_bytes."""
    best = num_iteration
    if best is None:
        best = getattr(booster, "best_iteration", None) or booster.current_iteration()
    n_iter = int(best)
    if n_iter < 1:
        n_iter = 1

    last: dict[str, Any] | None = None
    last_bytes = 0
    used_iter = n_iter
    while n_iter >= 1:
        dump = booster.dump_model(num_iteration=n_iter)
        exported = convert_dump(
            dump,
            classes=classes,
            feature_names=feature_names,
            init_score=init_score,
            metrics=metrics,
        )
        blob = json.dumps(exported, separators=(",", ":")).encode("utf-8")
        last, last_bytes, used_iter = exported, len(blob), n_iter
        if last_bytes <= max_bytes:
            exported["meta"]["numTrees"] = len(exported["trees"])
            return exported, last_bytes, used_iter
        n_iter -= 1

    assert last is not None
    return last, last_bytes, used_iter


def _walk_tree(tree: dict[str, Any], values: list[float | None]) -> float:
    splits: list[int] = tree["split"]
    if not splits:
        return float(tree["leafValue"][0])
    node = 0
    while True:
        feat_idx = splits[node]
        val = values[feat_idx] if feat_idx < len(values) else None
        go_left: bool
        if val is None or (isinstance(val, float) and math.isnan(val)):
            go_left = tree["defaultLeft"][node] == 1
        else:
            go_left = val <= tree["threshold"][node]
        child = tree["left"][node] if go_left else tree["right"][node]
        if child < 0:
            leaf_index = ~child
            return float(tree["leafValue"][leaf_index])
        node = child


def features_to_values(features: dict[str, Any], feature_names: list[str]) -> list[float | None]:
    out: list[float | None] = []
    for name in feature_names:
        raw = features.get(name)
        if raw is None:
            out.append(None)
        else:
            v = float(raw)
            out.append(None if math.isnan(v) else v)
    return out


def predict_raw(model: dict[str, Any], features: dict[str, Any]) -> np.ndarray:
    if model.get("format") != FORMAT:
        raise ValueError(f"unsupported format {model.get('format')!r}")
    names = model["featureNames"]
    values = features_to_values(features, names)
    k = int(model["numClass"])
    scores = np.array(model["meta"].get("initScore") or [0.0] * k, dtype=np.float64)
    if scores.shape != (k,):
        scores = np.zeros(k, dtype=np.float64)
    for tree in model["trees"]:
        scores[int(tree["classIndex"])] += _walk_tree(tree, values)
    return scores


def predict_proba_one(model: dict[str, Any], features: dict[str, Any]) -> np.ndarray:
    return softmax(predict_raw(model, features))


def predict_proba_rows(model: dict[str, Any], rows: list[dict[str, Any]]) -> np.ndarray:
    k = int(model["numClass"])
    out = np.empty((len(rows), k), dtype=np.float64)
    for i, row in enumerate(rows):
        feats = row["features"] if "features" in row else row
        out[i] = predict_proba_one(model, feats)
    return out


def load_model(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def save_model(model: dict[str, Any], path: Path, *, indent: int | None = None) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(model, indent=indent, separators=(",", ":") if indent is None else None)
    encoded = text.encode("utf-8")
    path.write_bytes(encoded)
    return len(encoded)
