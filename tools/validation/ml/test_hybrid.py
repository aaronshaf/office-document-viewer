#!/usr/bin/env python3
"""Unit tests for the hybrid policy and its threshold tuner (mirrors packages/pdf-a11y/tests/hybrid.test.ts)."""

from __future__ import annotations

import unittest

import numpy as np

from classes import CLASS_TO_INDEX, NUM_CLASS
from hybrid import DISABLED, combine, default_thresholds, tune_thresholds


def probs(top: str, p: float) -> np.ndarray:
    v = np.full(NUM_CLASS, (1 - p) / (NUM_CLASS - 1))
    v[CLASS_TO_INDEX[top]] = p
    return v


class HybridTests(unittest.TestCase):
    def thr(self) -> dict:
        t = default_thresholds()
        t["minProb"].update({"body": 0.9, "h2": 0.6, "h3": 0.6, "list_item": 0.5})
        t["headingOverride"] = 0.95
        t["headingDemote"] = 0.9
        return t

    def run_one(self, heur: str, top: str, p: float) -> str:
        out = combine(np.array([CLASS_TO_INDEX[heur]]), probs(top, p)[None, :], self.thr())
        return list(CLASS_TO_INDEX)[int(out[0])]

    def test_rules(self) -> None:
        self.assertEqual(self.run_one("body", "list_item", 0.6), "list_item")
        self.assertEqual(self.run_one("body", "list_item", 0.4), "body")
        self.assertEqual(self.run_one("body", "h2", 0.8), "body")
        self.assertEqual(self.run_one("body", "h2", 0.97), "h2")
        self.assertEqual(self.run_one("h3", "h2", 0.7), "h2")
        self.assertEqual(self.run_one("h3", "h2", 0.5), "h3")
        self.assertEqual(self.run_one("h2", "body", 0.8), "h2")
        self.assertEqual(self.run_one("h2", "body", 0.95), "body")
        self.assertEqual(self.run_one("body", "formula", 0.99), "body")

    def test_tuner_never_loses_to_heuristic_on_val_headings(self) -> None:
        rng = np.random.default_rng(0)
        n = 600
        y = rng.integers(0, NUM_CLASS, n)
        heur = np.where(rng.random(n) < 0.6, y, rng.integers(0, NUM_CLASS, n))
        proba = rng.dirichlet(np.ones(NUM_CLASS) * 0.3, n)
        proba[np.arange(n), y] += rng.random(n) * 0.6
        proba /= proba.sum(axis=1, keepdims=True)
        thr = tune_thresholds(y, heur, proba)
        self.assertTrue(all(v <= DISABLED + 1e-9 for v in thr["minProb"].values()))
        heading = np.arange(1, 7)

        def head_f1(pred: np.ndarray) -> float:
            t, p = np.isin(y, heading), np.isin(pred, heading)
            tp = float((t & p).sum())
            pr, rc = tp / max(1, p.sum()), tp / max(1, t.sum())
            return 2 * pr * rc / (pr + rc) if pr + rc else 0.0

        self.assertGreaterEqual(head_f1(combine(heur, proba, thr)) + 1e-9, head_f1(heur))


if __name__ == "__main__":
    unittest.main()
