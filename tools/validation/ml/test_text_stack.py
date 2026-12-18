"""Pins the odv-textlr-v1 reference scorer (text_stack.py) to the TS scorer (`textModel.ts`) via fixtures/textlr-fixture.json
(a tiny random model + texts + expected probabilities; regenerate with `python test_text_stack.py --regen` after changing
the hashing/normalisation, then update textModel.ts)."""
from __future__ import annotations

import base64
import json
import sys
import unittest
from pathlib import Path

import numpy as np

from classes import CLASSES, NUM_CLASS
from text_stack import ngram_buckets, normalize, score_texts

FX = Path(__file__).parent / "fixtures" / "textlr-fixture.json"
TEXTS = [
    "1. Introduction", "Figure 3: Overview of the system.", "def foo(self, x):", "[12] A. Smith. Nature, 2015.",
    "The quick brown fox jumps over the lazy dog and keeps running far away.", "表 3 实验结果", "Привет, мир! 2024",
    "", "   ", "x" * 200, "𝐱 = 𝐲 + 𝐳  ", "a b\tc",
]


def make_model(nb: int = 64) -> dict:
    rng = np.random.default_rng(7)
    q = rng.integers(-127, 128, size=(NUM_CLASS, nb), dtype=np.int8)
    return {
        "format": "odv-textlr-v1", "classes": CLASSES, "buckets": nb,
        "weights": {"dtype": "int8", "shape": [NUM_CLASS, nb], "scale": [float(x) for x in rng.random(NUM_CLASS).astype(np.float32) * 0.05 + 0.01],
                    "b64": base64.b64encode(q.tobytes()).decode()},
        "bias": [float(x) for x in rng.normal(size=NUM_CLASS).astype(np.float32)],
    }


class TextStack(unittest.TestCase):
    def test_normalize(self) -> None:
        self.assertEqual(normalize(" a1 b ")[1:-1], [97, 48, 32, 98])
        self.assertEqual(len(normalize("x" * 200)), 64 + 2)

    def test_fixture(self) -> None:
        fx = json.loads(FX.read_text(encoding="utf-8"))
        got = score_texts(fx["model"], fx["texts"])
        np.testing.assert_allclose(got, np.array(fx["expected"]), atol=1e-6)
        self.assertEqual(got.shape, (len(fx["texts"]), NUM_CLASS))
        self.assertTrue(np.allclose(got.sum(1), 1.0, atol=1e-5))
        self.assertEqual(ngram_buckets(["ab"], nb=64).shape, (1, 64))


if __name__ == "__main__":
    if "--regen" in sys.argv:
        m = make_model()
        FX.write_text(json.dumps({"model": m, "texts": TEXTS, "expected": [[round(float(v), 9) for v in r] for r in score_texts(m, TEXTS)]}), encoding="utf-8")
        print("wrote", FX)
    else:
        unittest.main()
