"""Build and write `model-status.json` for the /status dashboard."""

from __future__ import annotations

import hashlib
import json
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from classes import CLASSES

HISTORY_LIMIT = 50
STATUS_SIZE_WARN_BYTES = 20_000


def short_export_hash(export_path: Path | None, export_bytes: int | None) -> str:
    if export_path is not None and export_path.is_file():
        digest = hashlib.sha256(export_path.read_bytes()).hexdigest()
        return digest[:8]
    if export_bytes is not None:
        return hashlib.sha256(str(export_bytes).encode()).hexdigest()[:8]
    return "00000000"


def model_version_from(trained_at: str, export_path: Path | None, export_bytes: int | None) -> str:
    day = trained_at[:10] if len(trained_at) >= 10 else datetime.now(timezone.utc).strftime("%Y-%m-%d")
    return f"{day}-{short_export_hash(export_path, export_bytes)}"


def git_rev(cwd: Path | None = None) -> str | None:
    try:
        out = subprocess.check_output(
            ["git", "rev-parse", "HEAD"],
            cwd=cwd or Path.cwd(),
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
        return out or None
    except (subprocess.CalledProcessError, FileNotFoundError):
        return None


def split_docs_from_jsonl(data_path: Path) -> dict[str, dict[str, int]] | None:
    if not data_path.is_file():
        return None
    docs: dict[str, set[str]] = {s: set() for s in ("train", "val", "test")}
    lines: dict[str, int] = {s: 0 for s in ("train", "val", "test")}
    with data_path.open(encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            split = row.get("split")
            if split not in docs:
                continue
            docs[split].add(str(row["doc"]))
            lines[split] += 1
    return {s: {"docs": len(docs[s]), "lines": lines[s]} for s in docs}


def history_entry_from_status(status: dict[str, Any]) -> dict[str, Any]:
    heading = status.get("levelAgnosticHeadingF1") or {}
    metrics = status.get("metrics") or {}
    macro = metrics.get("macroF1") or {}
    return {
        "modelVersion": status["modelVersion"],
        "trainedAt": status["trainedAt"],
        # splitVersion 1 = original single-corpus 70/15/15 split; 2 = fixed group-hash split over
        # round-trip + arXiv + synthetic (see make_split.py); 3 = same hash rule, arXiv batch 2 appended (TEST grew
        # from 91 to 169 docs, no old doc moved). Scores across versions are NOT comparable; `testDocs` makes the
        # size of the TEST set each score was measured on explicit.
        "splitVersion": status.get("splitVersion", 1),
        **({"testDocs": status["data"]["test"]["docs"]} if (status.get("data") or {}).get("test") else {}),
        "macroF1Model": macro.get("model"),
        "macroF1Heuristic": macro.get("heuristic"),
        "headingF1Model": heading.get("model"),
        "headingF1Heuristic": heading.get("heuristic"),
        "macroF1Hybrid": macro.get("hybrid"),
        "headingF1Hybrid": heading.get("hybrid"),
    }


def merge_history(
    existing_path: Path | None,
    current: dict[str, Any],
    *,
    limit: int = HISTORY_LIMIT,
) -> list[dict[str, Any]]:
    prior: list[dict[str, Any]] = []
    if existing_path is not None and existing_path.is_file():
        try:
            raw = json.loads(existing_path.read_text(encoding="utf-8"))
            hist = raw.get("history")
            if isinstance(hist, list):
                prior = [{**h, "splitVersion": h.get("splitVersion", 1)} for h in hist if isinstance(h, dict)]
        except (json.JSONDecodeError, OSError):
            prior = []
    entry = history_entry_from_status(current)
    merged = [entry]
    for h in prior:
        if h.get("modelVersion") == entry.get("modelVersion"):
            continue
        merged.append(h)
        if len(merged) >= limit:
            break
    return merged[:limit]


def per_class_rows(
    model_m: dict[str, Any],
    heur_m: dict[str, Any],
    hybrid_m: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    model_pc = model_m.get("perClass") or {}
    heur_pc = heur_m.get("perClass") or {}
    hybrid_pc = (hybrid_m or {}).get("perClass") or {}
    for label in CLASSES:
        m = model_pc.get(label) or {}
        h = heur_pc.get(label) or {}
        n = int(m.get("support") or h.get("support") or 0)
        row = {
            "label": label,
            "n": n,
            "f1Model": float(m.get("f1") or 0.0),
            "f1Heuristic": float(h.get("f1") or 0.0),
            "precision": float(m.get("precision") or 0.0),
            "recall": float(m.get("recall") or 0.0),
        }
        if hybrid_m is not None:
            row["f1Hybrid"] = float((hybrid_pc.get(label) or {}).get("f1") or 0.0)
        rows.append(row)
    return rows


def build_model_status(
    metrics: dict[str, Any],
    *,
    export_path: Path | None = None,
    source_commit: str | None = None,
    split_docs: dict[str, dict[str, int]] | None = None,
    runtime_active: bool = False,
    used_for: list[str] | None = None,
) -> dict[str, Any]:
    trained_at = str(metrics.get("trainedAt") or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))
    export_block = metrics.get("export") or {}
    export_bytes = int(export_block.get("bytes") or 0)
    if export_path is None and export_block.get("path"):
        export_path = Path(str(export_block["path"]))
    num_trees = int(export_block.get("numTrees") or 0)
    parity_raw = metrics.get("parity") or {}
    n_iter = int(parity_raw.get("numIteration") or (metrics.get("params") or {}).get("best_iteration") or 0)

    model_m = metrics.get("model") or {}
    heur_m = metrics.get("heuristic") or {}
    label_counts = metrics.get("labelCounts") or {}

    data_splits: dict[str, Any] = {}
    for split in ("train", "val", "test"):
        lc = label_counts.get(split) if isinstance(label_counts, dict) else None
        lc_compact = {k: int(v) for k, v in (lc or {}).items() if v} if isinstance(lc, dict) else {}
        line_key = f"n{split.capitalize()}"
        lines = int(metrics.get(line_key) or metrics.get(f"n_{split}") or 0)
        if split_docs and split in split_docs:
            docs = int(split_docs[split].get("docs") or 0)
            lines = int(split_docs[split].get("lines") or lines)
        else:
            docs = int((metrics.get("splitDocs") or {}).get(split) or 0)
        data_splits[split] = {
            "docs": docs,
            "lines": lines,
            "labelCounts": lc_compact,
        }

    heading_any = metrics.get("headingAnyLevel") or {}
    heading_model = (heading_any.get("model") or {}).get("f1")
    heading_heur = (heading_any.get("heuristic") or {}).get("f1")
    hybrid_test = (metrics.get("hybrid") or {}).get("test")
    heading_hybrid = ((hybrid_test or {}).get("headingAnyLevel") or {}).get("f1")

    status: dict[str, Any] = {
        "modelVersion": model_version_from(trained_at, export_path, export_bytes),
        "trainedAt": trained_at,
        "sourceCommit": source_commit,
        "splitVersion": int(metrics.get("splitVersion") or 1),
        "training": {
            "sources": str(metrics.get("trainSources") or "all"),
            "realWeight": float(metrics.get("realWeight") or 1.0),
        },
        "data": data_splits,
        "metrics": {
            "macroF1": {
                "model": float(model_m.get("macroF1") or 0.0),
                "heuristic": float(heur_m.get("macroF1") or 0.0),
                **({"hybrid": float(hybrid_test.get("macroF1") or 0.0)} if hybrid_test else {}),
            },
            "perClass": per_class_rows(model_m, heur_m, hybrid_test),
        },
        "levelAgnosticHeadingF1": {
            "model": float(heading_model) if heading_model is not None else None,
            "heuristic": float(heading_heur) if heading_heur is not None else None,
            **({"hybrid": float(heading_hybrid)} if heading_hybrid is not None else {}),
        },
        "export": {
            "bytes": export_bytes,
            "trees": num_trees,
            "iterations": n_iter,
        },
        "parity": {
            "passed": bool(parity_raw.get("ok")),
            "maxAbsDiff": float(parity_raw.get("maxAbsDiff") or 0.0),
            "rows": int(parity_raw.get("nRows") or 0),
        },
        "flags": {
            "runtimeActive": runtime_active,
            "usedFor": list(used_for or []),
        },
    }
    return status


def write_model_status_file(
    path: Path,
    status: dict[str, Any],
    *,
    history_path: Path | None = None,
) -> int:
    status = dict(status)
    status["history"] = merge_history(history_path or path, status)
    text = json.dumps(status, indent=2, sort_keys=False) + "\n"
    size = len(text.encode("utf-8"))
    if size > STATUS_SIZE_WARN_BYTES:
        print(
            f"warning: model-status.json is {size} bytes (target < {STATUS_SIZE_WARN_BYTES})",
            file=__import__("sys").stderr,
        )
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return size


def build_status_from_metrics_file(
    metrics_path: Path,
    *,
    export_path: Path | None = None,
    data_path: Path | None = None,
    source_commit: str | None = None,
    repo_root: Path | None = None,
    runtime_active: bool = False,
    used_for: list[str] | None = None,
) -> dict[str, Any]:
    metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
    if export_path is None:
        export_path = metrics_path.parent / "odv-gbdt-v1.json"
    if source_commit is None:
        source_commit = git_rev(repo_root) or git_rev(metrics_path.parent)
    split_docs = split_docs_from_jsonl(data_path) if data_path else None
    return build_model_status(
        metrics,
        export_path=export_path,
        source_commit=source_commit,
        split_docs=split_docs,
        runtime_active=runtime_active,
        used_for=used_for,
    )