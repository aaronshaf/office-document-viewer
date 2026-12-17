"""JSONL loader for the line-role training contract."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np

from classes import CLASS_TO_INDEX, NUM_CLASS

SPLITS = ("train", "val", "test")


class DatasetError(ValueError):
    pass


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8") as fh:
        for lineno, line in enumerate(fh, start=1):
            text = line.strip()
            if not text:
                continue
            try:
                obj = json.loads(text)
            except json.JSONDecodeError as exc:
                raise DatasetError(f"{path}:{lineno}: invalid JSON ({exc})") from exc
            rows.append(obj)
    if not rows:
        raise DatasetError(f"{path}: empty JSONL")
    return rows


def load_schema_feature_names(data_path: Path) -> list[str] | None:
    """Optional sidecar `<file>.schema.json` listing feature names."""
    sidecar = data_path.with_name(data_path.name + ".schema.json")
    if not sidecar.exists():
        alt = data_path.with_suffix(data_path.suffix + ".schema.json")
        sidecar = alt if alt.exists() else sidecar
    if not sidecar.exists():
        return None
    payload = json.loads(sidecar.read_text(encoding="utf-8"))
    if isinstance(payload, list):
        names = payload
    elif isinstance(payload, dict):
        names = payload.get("featureNames") or payload.get("features") or payload.get("names")
    else:
        names = None
    if not isinstance(names, list) or not all(isinstance(n, str) for n in names):
        raise DatasetError(f"{sidecar}: expected a list of feature name strings")
    return list(names)


def derive_feature_names(rows: list[dict[str, Any]]) -> list[str]:
    names: set[str] = set()
    for row in rows:
        feats = row.get("features")
        if not isinstance(feats, dict):
            raise DatasetError("each row must have a features object")
        names.update(str(k) for k in feats.keys())
    return sorted(names)


def _as_float_or_nan(value: Any) -> float:
    if value is None:
        return float("nan")
    if isinstance(value, bool):
        return float(int(value))
    if isinstance(value, (int, float)):
        return float(value)
    raise DatasetError(f"feature values must be number or null, got {type(value).__name__}")


def validate_and_index(rows: list[dict[str, Any]]) -> None:
    doc_split: dict[str, str] = {}
    for i, row in enumerate(rows):
        for key in ("doc", "split", "page", "line", "text", "label", "heuristic", "features"):
            if key not in row:
                raise DatasetError(f"row {i}: missing field {key!r}")
        split = row["split"]
        if split not in SPLITS:
            raise DatasetError(f"row {i}: split must be train|val|test, got {split!r}")
        doc = str(row["doc"])
        prev = doc_split.get(doc)
        if prev is None:
            doc_split[doc] = split
        elif prev != split:
            raise DatasetError(
                f"document {doc!r} appears in both {prev!r} and {split!r}; "
                "docs must not mix across splits"
            )
        label = row["label"]
        heuristic = row["heuristic"]
        if label not in CLASS_TO_INDEX:
            raise DatasetError(f"row {i}: unknown label {label!r}")
        if heuristic not in CLASS_TO_INDEX:
            raise DatasetError(f"row {i}: unknown heuristic {heuristic!r}")
        if not isinstance(row["features"], dict):
            raise DatasetError(f"row {i}: features must be an object")


def rows_to_matrix(
    rows: list[dict[str, Any]],
    feature_names: list[str],
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    n = len(rows)
    k = len(feature_names)
    x = np.empty((n, k), dtype=np.float64)
    y = np.empty(n, dtype=np.int32)
    h = np.empty(n, dtype=np.int32)
    for i, row in enumerate(rows):
        feats = row["features"]
        for j, name in enumerate(feature_names):
            x[i, j] = _as_float_or_nan(feats.get(name))
        y[i] = CLASS_TO_INDEX[row["label"]]
        h[i] = CLASS_TO_INDEX[row["heuristic"]]
    return x, y, h


def split_rows(
    rows: list[dict[str, Any]],
) -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = {s: [] for s in SPLITS}
    for row in rows:
        out[row["split"]].append(row)
    return out


def balanced_sample_weights(y: np.ndarray, n_classes: int = NUM_CLASS, power: float = 1.0) -> np.ndarray:
    """Per-row weights (n / (K * count_class)) ** power; power=1 is fully balanced, 0 is unweighted.

    Fully balanced weights make a 40k-line `body` class ~50x cheaper to misclassify than a 700-line `h1`
    class, which on real data floods the rare classes with body lines; ~0.5 is a usual compromise.
    """
    counts = np.bincount(y, minlength=n_classes).astype(np.float64)
    n = float(len(y))
    per_class = np.ones(n_classes, dtype=np.float64)
    present = counts > 0
    per_class[present] = (n / (n_classes * counts[present])) ** power
    return per_class[y]


def load_dataset(
    data_path: Path,
    feature_names: list[str] | None = None,
) -> tuple[list[dict[str, Any]], dict[str, list[dict[str, Any]]], list[str]]:
    rows = load_jsonl(data_path)
    validate_and_index(rows)
    derived = derive_feature_names(rows)
    load_schema_feature_names(data_path)  # validate sidecar if present
    if feature_names is None:
        feature_names = derived
    splits = split_rows(rows)
    for name in ("train", "val"):
        if not splits[name]:
            raise DatasetError(f"split {name!r} is empty")
    return rows, splits, feature_names
