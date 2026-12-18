"""Pins ctx_features.py (python mirror) to the TS lineFeatures.ts: derives the ctx_/dh_ columns of a small document that
was dumped by the TS function and compares. Regenerate the fixture whenever the TS feature definitions change."""
from __future__ import annotations

import json
import unittest
from pathlib import Path

import numpy as np

from ctx_features import DERIVED_NAMES, derive_doc, round_size
from hybrid import harmonize_levels
from classes import CLASS_TO_INDEX, CLASSES

FX = Path(__file__).parent / "fixtures"


def _h(*levels: int) -> list[int]:
    return [CLASS_TO_INDEX[f"h{l}"] if l else 0 for l in levels]


class CtxFeatures(unittest.TestCase):
    def test_derived_matches_ts_dump(self) -> None:
        fx = json.loads((FX / "ctx-parity-fixture.json").read_text())
        rows = [
            {"doc": fx["doc"], "page": r["page"], "line": r["line"], "text": r["text"], "features": dict(r["base"])}
            for r in fx["rows"]
        ]
        derive_doc(rows)
        self.assertGreaterEqual(len(rows), 60)
        for r, src in zip(rows, fx["rows"]):
            for k in DERIVED_NAMES:
                a, b = r["features"][k], src["expected"][k]
                self.assertEqual(a is None, b is None, (r["page"], r["line"], k, a, b))
                if a is not None:
                    self.assertLessEqual(abs(a - b), 1e-9 * max(1.0, abs(b)), (r["page"], r["line"], k, a, b))

    def test_round_size_matches_js_math_round(self) -> None:
        self.assertEqual([round_size(x) for x in (10.25, 10.75, 11.0, 11.24, 11.26)], [10.5, 11.0, 11.0, 11.0, 11.5])


class Harmonize(unittest.TestCase):
    def test_cluster_majority_and_compress(self) -> None:
        roles = np.array(_h(1, 0, 2, 2, 3, 2, 0, 3))
        keys = ["a", "x", "b", "b", "b", "b", "x", "c"]
        out = harmonize_levels(roles, keys, clusters=True, compress=False)
        self.assertEqual(out.tolist(), _h(1, 0, 2, 2, 2, 2, 0, 3))
        self.assertEqual(harmonize_levels(roles, keys, True, True).tolist(), out.tolist())
        gap = np.array(_h(2, 0, 4, 4))
        self.assertEqual(harmonize_levels(gap, ["a", "z", "b", "b"], False, True).tolist(), _h(2, 0, 3, 3))
        tie = np.array(_h(3, 2))
        self.assertEqual(harmonize_levels(tie, ["k", "k"], True, False).tolist(), _h(2, 2))

    def test_never_changes_heading_membership(self) -> None:
        rng = np.random.default_rng(0)
        roles = rng.integers(0, 8, size=500)
        keys = [str(k) for k in rng.integers(0, 6, size=500)]
        out = harmonize_levels(roles, keys, True, True)
        self.assertTrue(((roles >= 1) & (roles <= 6) == ((out >= 1) & (out <= 6))).all())
        self.assertTrue((out[(roles == 0) | (roles > 6)] == roles[(roles == 0) | (roles > 6)]).all())

    def test_consistency_fixture(self) -> None:
        fx = json.loads((FX / "consistency-fixture.json").read_text())
        for c in fx["cases"]:
            roles = np.array([CLASS_TO_INDEX[r] for r in c["roles"]])
            got = harmonize_levels(roles, c["keys"], c["clusters"], c["compress"])
            self.assertEqual([CLASSES[i] for i in got], c["expected"])


if __name__ == "__main__":
    if "--write-consistency-fixture" in __import__("sys").argv:
        rng = np.random.default_rng(7)
        labels = ["body", "h1", "h2", "h3", "h4", "h5", "h6", "list_item", "caption"]
        cases = []
        for i in range(60):
            n = int(rng.integers(3, 25))
            roles = [labels[j] for j in rng.integers(0, len(labels), size=n)]
            keys = [f"{k}|{b}|f" for k, b in zip(rng.integers(10, 16, size=n) / 2, rng.integers(0, 2, size=n))]
            cl, cp = bool(i % 2), bool((i // 2) % 2)
            got = harmonize_levels(np.array([CLASS_TO_INDEX[r] for r in roles]), keys, cl, cp)
            cases.append({"roles": roles, "keys": keys, "clusters": cl, "compress": cp, "expected": [CLASSES[k] for k in got]})
        (FX / "consistency-fixture.json").write_text(json.dumps({"cases": cases}, separators=(",", ":")))
    else:
        unittest.main()
