"""The lean (shared float64 matrix) loader must produce exactly the same design matrix as plain dict rows."""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import numpy as np

from classes import CLASSES
from dataset import FeatRow, derive_feature_names, load_jsonl, rows_to_matrix


class LeanLoader(unittest.TestCase):
    def test_same_matrix_as_dict_rows(self) -> None:
        rng = np.random.default_rng(0)
        lines = []
        for i in range(300):
            feats = {"a": float(rng.random()), "b": None if i % 7 == 0 else int(i % 3), "c": 1}
            if i >= 150:
                feats["late"] = float(i)  # key first seen mid-file
            lines.append(
                {"doc": f"d{i // 50}", "split": "train", "page": 1, "line": i, "text": f"t{i}",
                 "label": CLASSES[i % len(CLASSES)], "heuristic": "body", "features": feats}
            )
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "x.jsonl"
            p.write_text("\n".join(json.dumps(r) for r in lines) + "\n")
            lean = load_jsonl(p, lean=True)
            plain = load_jsonl(p, lean=False)
            self.assertIsInstance(lean[0]["features"], FeatRow)
            names = derive_feature_names(plain)
            self.assertEqual(derive_feature_names(lean), names)
            xl, yl, hl = rows_to_matrix(lean, names + ["missing"])
            xp, yp, hp = rows_to_matrix(plain, names + ["missing"])
            np.testing.assert_array_equal(xl, xp)
            np.testing.assert_array_equal(yl, yp)
            self.assertEqual(lean[0]["features"].get("b"), None)
            self.assertEqual(lean[1]["features"].get("b"), 1.0)


if __name__ == "__main__":
    unittest.main()
