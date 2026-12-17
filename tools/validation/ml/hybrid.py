"""Hybrid heuristic + model role policy (python mirror of packages/pdf-a11y/src/model/hybrid.ts).

Policy (keep byte-for-byte equivalent to `combineRoles` in hybrid.ts):

  m = argmax(probs), p = probs[m]
  * m == heuristic                         -> m
  * m is a heading class (h1..h6):
      - heuristic is also a heading (levels disagree): model wins iff p >= minProb[m]
      - heuristic is not a heading:                    model wins iff p >= headingOverride
  * m is any other class:                  model wins iff p >= minProb[m]
  * otherwise the heuristic role stands.

Thresholds are tuned on the VAL split (never test) by coordinate ascent on val macro-F1, subject to the
level-agnostic heading F1 of the hybrid not falling below the heuristic's val heading F1.
"""

from __future__ import annotations

from typing import Any

import numpy as np

from classes import CLASSES, CLASS_TO_INDEX, NUM_CLASS

HEADING_IDX = np.arange(1, 7)
GRID = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 1.01]  # 1.01 == never override
DISABLED = 1.01


def default_thresholds() -> dict[str, Any]:
    return {"minProb": {c: DISABLED for c in CLASSES}, "headingOverride": DISABLED}


def combine(heur: np.ndarray, proba: np.ndarray, thr: dict[str, Any]) -> np.ndarray:
    m = proba.argmax(axis=1)
    p = proba[np.arange(len(m)), m]
    min_prob = np.array([thr["minProb"][c] for c in CLASSES], dtype=np.float64)
    m_head = np.isin(m, HEADING_IDX)
    h_head = np.isin(heur, HEADING_IDX)
    need = np.where(m_head & ~h_head, float(thr["headingOverride"]), min_prob[m])
    use_model = (m != heur) & (p >= need)
    return np.where(use_model, m, heur)


def _f1_stats(y: np.ndarray, pred: np.ndarray) -> tuple[float, float]:
    """(macro-F1 over classes with support, level-agnostic heading F1)."""
    f1s = []
    for k in range(NUM_CLASS):
        t = y == k
        if not t.any():
            continue
        pr = pred == k
        tp = float((t & pr).sum())
        prec = tp / pr.sum() if pr.sum() else 0.0
        rec = tp / t.sum()
        f1s.append(2 * prec * rec / (prec + rec) if prec + rec else 0.0)
    t = np.isin(y, HEADING_IDX)
    pr = np.isin(pred, HEADING_IDX)
    tp = float((t & pr).sum())
    prec = tp / pr.sum() if pr.sum() else 0.0
    rec = tp / t.sum() if t.sum() else 0.0
    hf = 2 * prec * rec / (prec + rec) if prec + rec else 0.0
    return float(np.mean(f1s)) if f1s else 0.0, hf


def tune_thresholds(y_val: np.ndarray, heur_val: np.ndarray, proba_val: np.ndarray, sweeps: int = 3) -> dict[str, Any]:
    """Coordinate ascent on val macro-F1 with a heading-F1 floor equal to the heuristic's val heading F1."""
    _, floor = _f1_stats(y_val, heur_val)
    thr = default_thresholds()

    def score(t: dict[str, Any]) -> float:
        macro, head = _f1_stats(y_val, combine(heur_val, proba_val, t))
        penalty = max(0.0, floor - head) * 5.0
        return macro - penalty

    best = score(thr)
    for _ in range(sweeps):
        changed = False
        for key in [*CLASSES, "headingOverride"]:
            for g in GRID:
                cand = {"minProb": dict(thr["minProb"]), "headingOverride": thr["headingOverride"]}
                if key == "headingOverride":
                    cand["headingOverride"] = g
                else:
                    cand["minProb"][key] = g
                s = score(cand)
                if s > best + 1e-9:
                    best, thr, changed = s, cand, True
        if not changed:
            break
    return {
        "minProb": {c: round(float(v), 4) for c, v in thr["minProb"].items()},
        "headingOverride": round(float(thr["headingOverride"]), 4),
    }
