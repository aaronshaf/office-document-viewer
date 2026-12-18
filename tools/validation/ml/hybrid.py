"""Hybrid heuristic + model role policy (python mirror of packages/pdf-a11y/src/model/hybrid.ts).

Policy (keep byte-for-byte equivalent to `combineRoles` in hybrid.ts):

  m = argmax(probs), p = probs[m]
  * m == heuristic                         -> m
  * m is a heading class (h1..h6):
      - heuristic is also a heading (levels disagree): model wins iff p >= minProb[m]
      - heuristic is not a heading:                    model wins iff p >= headingOverride
  * m is a non-heading class and the heuristic IS a heading (demotion):  model wins iff p >= headingDemote
  * m is any other class:                  model wins iff p >= minProb[m]
  * otherwise the heuristic role stands.

Thresholds are tuned on held-out data (grouped out-of-fold predictions over train+val, or the val split; never
test) by coordinate ascent on macro-F1 with a penalty whenever the hybrid's level-agnostic heading F1 falls
below the heuristic's in ANY fold/group.
"""

from __future__ import annotations

from typing import Any

import numpy as np

from classes import CLASSES, CLASS_TO_INDEX, NUM_CLASS

HEADING_IDX = np.arange(1, 7)
GRID = [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 1.01]  # 1.01 == never override
DISABLED = 1.01
# Introducing or removing a heading (changing heading-vs-not) requires high confidence; level changes between
# two headings use the ordinary per-class grid because they cannot move the level-agnostic heading F1.
HEADING_TOGGLE_GRID = [0.8, 0.9, 0.95, 0.99, 1.01]


def default_thresholds() -> dict[str, Any]:
    return {"minProb": {c: DISABLED for c in CLASSES}, "headingOverride": DISABLED, "headingDemote": DISABLED}


def combine(heur: np.ndarray, proba: np.ndarray, thr: dict[str, Any]) -> np.ndarray:
    m = proba.argmax(axis=1)
    p = proba[np.arange(len(m)), m]
    min_prob = np.array([thr["minProb"][c] for c in CLASSES], dtype=np.float64)
    m_head = np.isin(m, HEADING_IDX)
    h_head = np.isin(heur, HEADING_IDX)
    need = np.where(m_head & ~h_head, float(thr["headingOverride"]), min_prob[m])
    need = np.where(~m_head & h_head, float(thr.get("headingDemote", DISABLED)), need)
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


def tune_thresholds(
    y_val: np.ndarray,
    heur_val: np.ndarray,
    proba_val: np.ndarray,
    groups: np.ndarray | None = None,
    sweeps: int = 3,
) -> dict[str, Any]:
    """Coordinate ascent on macro-F1; penalty = summed per-group shortfall of heading F1 vs the heuristic."""
    if groups is None:
        groups = np.zeros(len(y_val), dtype=np.int32)
    gids = np.unique(groups)
    masks = [groups == g for g in gids]
    floors = [_f1_stats(y_val[m], heur_val[m])[1] for m in masks]
    thr = default_thresholds()

    def score(t: dict[str, Any]) -> float:
        pred = combine(heur_val, proba_val, t)
        macro, _ = _f1_stats(y_val, pred)
        shortfall = sum(max(0.0, fl - _f1_stats(y_val[m], pred[m])[1]) for m, fl in zip(masks, floors))
        return macro - 5.0 * shortfall

    best = score(thr)
    for _ in range(sweeps):
        changed = False
        for key in [*CLASSES, "headingOverride", "headingDemote"]:
            for g in HEADING_TOGGLE_GRID if key in ("headingOverride", "headingDemote") else GRID:
                cand = {"minProb": dict(thr["minProb"]), "headingOverride": thr["headingOverride"]}
                cand["headingDemote"] = thr["headingDemote"]
                if key in ("headingOverride", "headingDemote"):
                    cand[key] = g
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
        "headingDemote": round(float(thr["headingDemote"]), 4),
    }


def harmonize_levels(
    roles: np.ndarray, keys: list[str], clusters: bool = True, compress: bool = True
) -> np.ndarray:
    """Document-level heading consistency (python mirror of `harmonizeHeadingRoles` in hybrid.ts).

    `roles` are class indices for ALL lines of ONE document in reading order, `keys` the style-cluster key of each
    line (TS: `size|bold|family`).  Only lines that already carry a heading role are touched, and they stay
    headings, so level-agnostic heading F1 cannot change.
      clusters: every cluster maps to its most frequent level (ties -> the higher outline level, i.e. smaller n).
      compress: distinct levels present are renumbered consecutively starting at the document's top level.
    """
    levels = np.where(np.isin(roles, HEADING_IDX), roles, 0).astype(np.int64)
    if clusters:
        counts: dict[str, dict[int, int]] = {}
        for lv, k in zip(levels.tolist(), keys):
            if lv:
                d = counts.setdefault(k, {})
                d[lv] = d.get(lv, 0) + 1
        win = {k: min(d.items(), key=lambda kv: (-kv[1], kv[0]))[0] for k, d in counts.items()}
        levels = np.array([win[k] if lv else 0 for lv, k in zip(levels.tolist(), keys)], dtype=np.int64)
    if compress:
        present = sorted({int(v) for v in levels if v})
        if present:
            top = present[0]
            remap = {lv: min(6, top + j) for j, lv in enumerate(present)}
            levels = np.array([remap[int(v)] if v else 0 for v in levels], dtype=np.int64)
    return np.where(levels > 0, levels, roles)
