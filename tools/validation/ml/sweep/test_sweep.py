"""Unit tests for the sweep library (no real data): weights == recipe B at defaults, folds, bootstrap, round cap."""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import lib  # noqa: E402
from classes import NUM_CLASS  # noqa: E402
from dataset import balanced_sample_weights  # noqa: E402


def fake_data(n_docs: int = 40, seed: int = 0) -> lib.Data:
    rng = np.random.default_rng(seed)
    sizes = rng.integers(20, 200, n_docs)
    doc = np.repeat(np.arange(n_docs), sizes)
    n = len(doc)
    y = rng.choice(NUM_CLASS, n, p=np.r_[0.5, np.full(NUM_CLASS - 1, 0.5 / (NUM_CLASS - 1))]).astype(np.int64)
    X = rng.normal(size=(n, 6))
    X[:, 0] += y  # learnable signal
    names = ["a", "b", "c", "ctx_x", "dh_y", "d"]
    return lib.Data(X, y, rng.integers(0, NUM_CLASS, n), doc, names, np.array([f"d{i}" for i in range(n_docs)]),
                    rng.integers(0, 3, n_docs).astype(np.int8), rng.choice([10.0, 100.0], n_docs), sizes,
                    np.concatenate([[0], np.cumsum(sizes)[:-1]]))


def test_default_weights_equal_recipe_b() -> None:
    d = fake_data()
    rows = np.arange(len(d.y))
    w = lib.row_weights(d, rows, lib.DEFAULT_CFG)
    np.testing.assert_allclose(w, balanced_sample_weights(d.y.astype(np.int32), power=0.5))


def test_weight_knobs_move_the_right_rows() -> None:
    d = fake_data()
    rows = np.arange(len(d.y))
    base = lib.row_weights(d, rows, lib.DEFAULT_CFG)
    boosted = lib.row_weights(d, rows, {**lib.DEFAULT_CFG, "heading_boost": 3.0})
    head = np.isin(d.y, np.arange(1, 7))
    np.testing.assert_allclose(boosted[head] / base[head], 3.0 * (base[head] / base[head]), rtol=0.5)  # boosted (class mass unchanged)
    assert (boosted[head] > base[head]).all() and np.allclose(boosted[~head], base[~head])
    norm = lib.row_weights(d, rows, {**lib.DEFAULT_CFG, "doc_norm_alpha": 1.0})
    big, small = d.doc == int(np.argmax(d.doc_n)), d.doc == int(np.argmin(d.doc_n))
    assert norm[big].mean() < norm[small].mean()


def test_folds_partition_docs_and_differ_by_seed() -> None:
    d = fake_data()
    f1, f2 = lib.make_folds(d, 1), lib.make_folds(d, 2)
    assert set(f1) == set(range(5)) and not (f1 == f2).all()
    assert np.bincount(f1).min() >= d.n_docs // 5 - 1


def test_cv_runs_and_round_cap() -> None:
    d = fake_data()
    cache = lib.DatasetCache(d, 1)
    cfg = {**lib.DEFAULT_CFG, "num_leaves": 7, "max_rounds": 6, "feature_set": "ctx+dh", "max_bin": 63}
    assert lib.round_cap({**cfg, "num_leaves": 31, "max_rounds": 160}) == lib.LEAF_BUDGET // 31
    res = lib.cv_eval(cache, cfg, [1, 2], k=5)
    assert 0 < res["mean"]["composite"] <= 1 and len(res["rep_composite"]) == 2
    assert res["mean_best_iter"] <= 6


def test_paired_bootstrap_detects_a_real_gain() -> None:
    rng = np.random.default_rng(0)
    nd = 60
    y = rng.integers(0, NUM_CLASS, 6000)
    doc = np.repeat(np.arange(nd), 100)
    good = np.where(rng.random(6000) < 0.8, y, rng.integers(0, NUM_CLASS, 6000))
    bad = np.where(rng.random(6000) < 0.4, y, rng.integers(0, NUM_CLASS, 6000))
    r = lib.paired_bootstrap([lib.doc_cms(y, bad, doc, nd)], [lib.doc_cms(y, good, doc, nd)], 200)
    assert r["macro"]["delta"] > 0.2 and r["macro"]["significant"]
    same = lib.paired_bootstrap([lib.doc_cms(y, good, doc, nd)], [lib.doc_cms(y, good, doc, nd)], 50)
    assert same["macro"]["delta"] == 0 and not same["macro"]["significant"]


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print(f"ok {name}")
