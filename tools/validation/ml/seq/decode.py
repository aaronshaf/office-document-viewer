"""Viterbi decoding over label transitions on top of a model's per-line log-probs.

score(y_1..y_n) = sum_t lp_t[y_t] + alpha * sum_t PMI(y_{t-1}, y_t),   PMI = log P(y_t|y_{t-1}) - log P(y_t)
with the bigram statistics counted on TRAIN labels (contiguous lines of one document). alpha is picked on VAL.
alpha=0 is plain argmax. This is a cheap stand-in for a CRF layer (no learned emission/transition co-training).
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import NUM_CLASS  # noqa: E402


def pmi_matrix(y: np.ndarray, doc: np.ndarray, train: np.ndarray, smooth: float = 1.0) -> np.ndarray:
    idx = np.flatnonzero(train[1:] & train[:-1] & (doc[1:] == doc[:-1]))
    big = np.zeros((NUM_CLASS, NUM_CLASS)) + smooth
    np.add.at(big, (y[idx], y[idx + 1]), 1)
    cond = big / big.sum(1, keepdims=True)
    prior = np.bincount(y[train], minlength=NUM_CLASS) + smooth
    prior = prior / prior.sum()
    return np.log(cond) - np.log(prior)[None]


def viterbi_docs(lp: np.ndarray, doc: np.ndarray, pmi: np.ndarray, alpha: float) -> np.ndarray:
    """lp [n, K] rows in dump order (docs contiguous); returns argmax path per document."""
    if alpha == 0:
        return lp.argmax(1)
    out = np.empty(len(lp), dtype=np.int64)
    A = alpha * pmi
    starts = np.r_[0, np.flatnonzero(np.diff(doc) != 0) + 1, len(doc)]
    for s, e in zip(starts[:-1], starts[1:]):
        n = e - s
        sc = lp[s]
        bp = np.empty((n, NUM_CLASS), dtype=np.int16)
        for t in range(1, n):
            m = sc[:, None] + A
            bp[t] = m.argmax(0)
            sc = m.max(0) + lp[s + t]
        k = int(sc.argmax())
        for t in range(n - 1, -1, -1):
            out[s + t] = k
            if t:
                k = int(bp[t, k])
    return out
