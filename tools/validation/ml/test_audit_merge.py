"""audit_merge: only latex labels change; features, rows and doc -> split stay identical."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from audit_merge import merge


def _row(doc, line, text, label, source="latex", split="train"):
    return {"doc": doc, "split": split, "page": 1, "line": line, "text": text, "label": label, "heuristic": "body",
            "matched": 0 if label == "other" else 1, "source": source, "features": {"a": 1.0}}


def _write(p: Path, rows):
    p.write_text("".join(json.dumps(r) + "\n" for r in rows))


class AuditMergeTests(unittest.TestCase):
    def test_merge_replaces_only_latex_labels_and_keeps_old(self):
        with tempfile.TemporaryDirectory() as td:
            d = Path(td)
            _write(d / "base.jsonl", [_row("latex/1", 0, "References", "other"), _row("latex/1", 1, "x", "body"),
                                     _row("roundtrip/a", 0, "Hello", "h1", source="roundtrip")])
            _write(d / "new.jsonl", [_row("latex/1", 0, "References", "h2"), _row("latex/1", 1, "x", "body")])
            rep = merge(d / "base.jsonl", [d / "new.jsonl"], d / "out.jsonl")
            out = [json.loads(line) for line in (d / "out.jsonl").read_text().splitlines()]
            self.assertTrue([r["label"] for r in out] == ["h2", "body", "h1"])
            self.assertTrue(out[0]["label_v3"] == "other" and out[0]["matched_v3"] == 0 and out[0]["matched"] == 1)
            self.assertTrue(out[0]["label_audit"] == "h2")
            self.assertTrue(all(r["features"] == {"a": 1.0} for r in out))
            self.assertTrue("label_v3" not in out[2])
            self.assertTrue(rep["stats"]["latex_rows_changed"] == 1)

    def test_test_split_stays_frozen_and_audited_test_labels_go_to_a_separate_file(self):
        with tempfile.TemporaryDirectory() as td:
            d = Path(td)
            _write(d / "base.jsonl", [_row("latex/t", 0, "References", "other", split="test"),
                                     _row("roundtrip/t", 0, "Hi", "h1", source="roundtrip", split="test"),
                                     _row("latex/v", 0, "References", "other", split="val")])
            _write(d / "new.jsonl", [_row("latex/t", 0, "References", "h2", split="test"),
                                    _row("latex/v", 0, "References", "h2", split="val")])
            merge(d / "base.jsonl", [d / "new.jsonl"], d / "out.jsonl", d / "ta.jsonl")
            out = [json.loads(line) for line in (d / "out.jsonl").read_text().splitlines()]
            ta = [json.loads(line) for line in (d / "ta.jsonl").read_text().splitlines()]
            self.assertEqual([r["label"] for r in out], ["other", "h1", "h2"])  # TEST frozen, VAL audited
            self.assertEqual(out[0]["label_audit"], "h2")
            self.assertEqual([(r["doc"], r["label"]) for r in ta], [("latex/t", "h2"), ("roundtrip/t", "h1")])

    def test_merge_rejects_line_set_or_text_drift(self):
        with tempfile.TemporaryDirectory() as td:
            d = Path(td)
            _write(d / "base.jsonl", [_row("latex/1", 0, "a", "body")])
            _write(d / "new.jsonl", [_row("latex/1", 0, "b", "body")])
            with self.assertRaises(SystemExit):
                merge(d / "base.jsonl", [d / "new.jsonl"], d / "out.jsonl")
            _write(d / "new.jsonl", [_row("latex/1", 0, "a", "body"), _row("latex/1", 1, "extra", "body")])
            with self.assertRaises(SystemExit):
                merge(d / "base.jsonl", [d / "new.jsonl"], d / "out.jsonl")


if __name__ == "__main__":
    unittest.main()
