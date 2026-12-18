"""Pins lex_features.py (python mirror) to the TS `computeLexicalFeatures` via fixtures/lex-parity-fixture.json."""
from __future__ import annotations

import json
import unittest
from pathlib import Path

from lex_features import LEX_NAMES, lexical_features

FX = Path(__file__).parent / "fixtures"


class LexFeatures(unittest.TestCase):
    def test_matches_ts(self) -> None:
        fx = json.loads((FX / "lex-parity-fixture.json").read_text(encoding="utf-8"))
        self.assertEqual(fx["names"], LEX_NAMES)
        self.assertGreater(len(fx["rows"]), 100)
        for r in fx["rows"]:
            got = lexical_features(r["text"])
            for n in LEX_NAMES:
                self.assertAlmostEqual(got[n], r["expected"][n], places=12, msg=f"{r['text']!r} {n}")


if __name__ == "__main__":
    unittest.main()
