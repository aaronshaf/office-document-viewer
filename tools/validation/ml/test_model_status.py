#!/usr/bin/env python3
"""Unit tests for model-status.json builder."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from model_status import (
    build_model_status,
    history_entry_from_status,
    merge_history,
    model_version_from,
    write_model_status_file,
)


class ModelStatusTests(unittest.TestCase):
    def test_model_version_stable_for_same_export(self) -> None:
        export = Path(tempfile.mkdtemp()) / "m.json"
        export.write_text('{"trees":[]}', encoding="utf-8")
        v1 = model_version_from("2026-12-17T12:00:00Z", export, None)
        v2 = model_version_from("2026-12-17T12:00:00Z", export, None)
        self.assertEqual(v1, v2)
        self.assertTrue(v1.startswith("2026-12-17-"))

    def test_build_and_history_merge(self) -> None:
        metrics = {
            "trainedAt": "2026-12-17T23:00:45Z",
            "nTrain": 10,
            "nVal": 4,
            "nTest": 6,
            "splitDocs": {"train": 2, "val": 1, "test": 1},
            "labelCounts": {
                "test": {"body": 5, "h1": 1},
            },
            "model": {
                "macroF1": 0.55,
                "perClass": {
                    "body": {"precision": 0.9, "recall": 0.8, "f1": 0.85, "support": 5},
                    "h1": {"precision": 0.2, "recall": 0.1, "f1": 0.13, "support": 1},
                },
            },
            "heuristic": {
                "macroF1": 0.44,
                "perClass": {
                    "body": {"precision": 0.8, "recall": 0.9, "f1": 0.85, "support": 5},
                    "h1": {"precision": 0.1, "recall": 0.2, "f1": 0.13, "support": 1},
                },
            },
            "headingAnyLevel": {
                "model": {"f1": 0.4},
                "heuristic": {"f1": 0.5},
            },
            "export": {"bytes": 1000, "numTrees": 14},
            "parity": {"ok": True, "maxAbsDiff": 0.0, "nRows": 100, "numIteration": 7},
        }
        with tempfile.TemporaryDirectory() as tmp:
            export = Path(tmp) / "odv-gbdt-v1.json"
            export.write_text("x" * 50, encoding="utf-8")
            status = build_model_status(metrics, export_path=export, source_commit="abc123")
            self.assertEqual(status["metrics"]["macroF1"]["model"], 0.55)
            self.assertFalse(status["flags"]["runtimeActive"])
            self.assertTrue(status["parity"]["passed"])
            self.assertEqual(status["data"]["test"]["lines"], 6)

            out = Path(tmp) / "status.json"
            prior = Path(tmp) / "prior.json"
            prior.write_text(
                json.dumps(
                    {
                        "history": [
                            {
                                "modelVersion": "old-run",
                                "trainedAt": "2025-01-01T00:00:00Z",
                                "macroF1Model": 0.1,
                                "macroF1Heuristic": 0.1,
                                "headingF1Model": 0.1,
                                "headingF1Heuristic": 0.1,
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            write_model_status_file(out, status, history_path=prior)
            loaded = json.loads(out.read_text(encoding="utf-8"))
            self.assertEqual(len(loaded["history"]), 2)
            self.assertEqual(loaded["history"][0]["modelVersion"], status["modelVersion"])
            self.assertEqual(loaded["history"][1]["modelVersion"], "old-run")

            entry = history_entry_from_status(status)
            self.assertEqual(entry["macroF1Model"], 0.55)
            self.assertEqual(entry["headingF1Heuristic"], 0.5)

            dup = merge_history(out, status)
            self.assertEqual(len(dup), 2)

    def test_hybrid_fields_flow_into_status_and_history(self) -> None:
        pc = {"body": {"precision": 0.9, "recall": 0.8, "f1": 0.85, "support": 5}}
        metrics = {
            "trainedAt": "2026-12-18T10:00:00Z",
            "model": {"macroF1": 0.6, "perClass": pc},
            "heuristic": {"macroF1": 0.5, "perClass": pc},
            "headingAnyLevel": {"model": {"f1": 0.4}, "heuristic": {"f1": 0.5}, "hybrid": {"f1": 0.55}},
            "hybrid": {
                "test": {
                    "macroF1": 0.62,
                    "perClass": {"body": {"f1": 0.87}},
                    "headingAnyLevel": {"f1": 0.55},
                }
            },
            "export": {"bytes": 10, "numTrees": 3},
            "parity": {"ok": True, "maxAbsDiff": 0.0, "nRows": 1, "numIteration": 1},
        }
        status = build_model_status(metrics, export_path=None)
        self.assertEqual(status["metrics"]["macroF1"]["hybrid"], 0.62)
        self.assertEqual(status["levelAgnosticHeadingF1"]["hybrid"], 0.55)
        self.assertEqual(status["metrics"]["perClass"][0]["f1Hybrid"], 0.87)
        entry = history_entry_from_status(status)
        self.assertEqual(entry["macroF1Hybrid"], 0.62)
        self.assertEqual(entry["headingF1Hybrid"], 0.55)


if __name__ == "__main__":
    unittest.main()