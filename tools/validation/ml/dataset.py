"""JSONL loader for the line-role training contract."""

from __future__ import annotations

import json
import os
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import numpy as np

from classes import CLASS_TO_INDEX, NUM_CLASS

SPLITS = ("train", "val", "test")


class DatasetError(ValueError):
    pass


class FeatureStore:
    """All feature values of a loaded file in one float64 matrix (NaN = null): ~1.2 GB for 1M rows x 150 features,
    instead of ~12 GB of per-row Python dicts. `FeatRow` is a read-mostly Mapping view of one row."""

    def __init__(self, names: list[str], matrix: np.ndarray) -> None:
        self.names = names
        self.index = {n: i for i, n in enumerate(names)}
        self.matrix = matrix


class FeatRow(Mapping):  # type: ignore[type-arg]
    __slots__ = ("store", "i")

    def __init__(self, store: FeatureStore, i: int) -> None:
        self.store = store
        self.i = i

    def __getitem__(self, key: str) -> float | None:
        j = self.store.index[key]  # KeyError like a dict
        v = self.store.matrix[self.i, j]
        return None if v != v else float(v)

    def __iter__(self):  # type: ignore[no-untyped-def]
        return iter(self.store.names)

    def __len__(self) -> int:
        return len(self.store.names)

    def __setitem__(self, key: str, value: float | None) -> None:
        self.store.matrix[self.i, self.store.index[key]] = float("nan") if value is None else float(value)


def _to_floats(feats: dict[str, Any], names: list[str]) -> list[float]:
    return [_as_float_or_nan(feats.get(n)) for n in names]


def load_jsonl(path: Path, only_split: str | None = None, lean: bool = True) -> list[dict[str, Any]]:
    """Parses a line-role JSONL. `lean` (default) stores each row's `features` as a `FeatRow` view into one shared matrix
    (memory ~10x lower); rows of other splits than `only_split` are dropped while streaming.

    The matrix is float64 (NaN = missing) unless `ODV_FEATURE_DTYPE=float32`: that halves it (2.2M rows x 118 features: 2.1 -> 1.0 GB)
    and is what makes the batch-4 (PMC) corpus trainable inside a 6 GB cap. The matrix is filled in place (never a second copy via
    `np.vstack`); values differ from float64 only by float32 rounding (relative 6e-8). Default behaviour is unchanged."""
    dtype = np.float32 if os.environ.get("ODV_FEATURE_DTYPE", "").lower() == "float32" else np.float64
    rows: list[dict[str, Any]] = []
    names: list[str] = []
    name_set: set[str] = set()
    chunks: list[np.ndarray] = []
    buf: list[list[float]] = []

    def flush() -> None:
        nonlocal buf
        if buf:
            chunks.append(np.array(buf, dtype=dtype))
            buf = []

    with path.open("r", encoding="utf-8") as fh:
        for lineno, line in enumerate(fh, start=1):
            text = line.strip()
            if not text:
                continue
            try:
                obj = json.loads(text)
            except json.JSONDecodeError as exc:
                raise DatasetError(f"{path}:{lineno}: invalid JSON ({exc})") from exc
            if only_split is not None and obj.get("split") != only_split:
                continue
            if lean:
                feats = obj.get("features")
                if not isinstance(feats, dict):
                    raise DatasetError(f"{path}:{lineno}: each row must have a features object")
                if not names or not name_set.issuperset(feats):
                    flush()  # chunks keep the width they were created with; padded at the end
                    new = [k for k in feats if k not in name_set]
                    names.extend(new)
                    name_set.update(new)
                row_vals = _to_floats(feats, names)
                buf.append(row_vals)
                if len(buf) >= 50_000:
                    flush()
                obj["features"] = len(rows)  # placeholder, replaced below
            rows.append(obj)
    if not rows:
        raise DatasetError(f"{path}: empty JSONL")
    if lean:
        flush()
        width = len(names)
        # fill one preallocated matrix chunk by chunk, freeing each chunk as it is copied (peak = matrix + one chunk)
        mat = np.full((len(rows), width), np.nan, dtype=dtype)
        at = 0
        while chunks:
            c = chunks.pop(0)
            mat[at:at + len(c), : c.shape[1]] = c
            at += len(c)
            del c
        store = FeatureStore(names, mat)
        for i, r in enumerate(rows):
            r["features"] = FeatRow(store, i)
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
        if isinstance(feats, FeatRow):
            names.update(feats.store.names)
            break  # one store per file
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
        if not isinstance(row["features"], Mapping):
            raise DatasetError(f"row {i}: features must be an object")


def rows_to_matrix(
    rows: list[dict[str, Any]],
    feature_names: list[str],
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    n = len(rows)
    k = len(feature_names)
    y = np.empty(n, dtype=np.int32)
    h = np.empty(n, dtype=np.int32)
    if n > 0 and all(isinstance(r["features"], FeatRow) for r in rows[:1]):
        store = rows[0]["features"].store
        if all(r["features"].store is store for r in rows):
            ridx = np.fromiter((r["features"].i for r in rows), dtype=np.int64, count=n)
            cols = np.array([store.index.get(nm, -1) for nm in feature_names])
            x = store.matrix[ridx][:, np.maximum(cols, 0)]
            x[:, cols < 0] = np.nan
            for i, row in enumerate(rows):
                y[i] = CLASS_TO_INDEX[row["label"]]
                h[i] = CLASS_TO_INDEX[row["heuristic"]]
            return x, y, h
    x = np.empty((n, k), dtype=np.float64)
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
