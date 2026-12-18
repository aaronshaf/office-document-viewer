#!/usr/bin/env python3
"""Build model-status.json from an existing training run (metrics.json + export)."""

from __future__ import annotations

import argparse
from pathlib import Path

from model_status import build_status_from_metrics_file, write_model_status_file


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--metrics", type=Path, required=True, help="path to metrics.json")
    p.add_argument("--export", type=Path, help="path to odv-gbdt-v1.json (default: beside metrics)")
    p.add_argument("--data", type=Path, help="line-features JSONL for per-split doc counts")
    p.add_argument("--source-commit", type=str, help="git SHA of training repo")
    p.add_argument("--repo-root", type=Path, help="git root for rev-parse")
    p.add_argument("--write-status", type=Path, required=True, help="output model-status.json")
    p.add_argument(
        "--status-history",
        type=Path,
        help="existing status file whose history entries are preserved",
    )
    p.add_argument("--runtime-active", action="store_true", help="mark the model as used by the viewer at runtime")
    p.add_argument("--used-for", type=str, default="", help="comma-separated runtime uses, e.g. 'pdf-headings'")
    return p.parse_args()


def main() -> None:
    args = parse_args()
    status = build_status_from_metrics_file(
        args.metrics,
        export_path=args.export,
        data_path=args.data,
        source_commit=args.source_commit,
        repo_root=args.repo_root,
        runtime_active=args.runtime_active,
        used_for=[u for u in args.used_for.split(",") if u],
    )
    size = write_model_status_file(
        args.write_status,
        status,
        history_path=args.status_history,
    )
    print(f"wrote {args.write_status} ({size} bytes) modelVersion={status['modelVersion']}")


if __name__ == "__main__":
    main()