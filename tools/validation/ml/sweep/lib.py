"""Shared pieces of the line-role sweep: cached data, grouped CV folds, sample weights, fitting, metrics.

Nothing here touches TEST: `load_trainval` reads only trainval.npz. final_eval.py is the only TEST reader.
"""
from __future__ import annotations

import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import warnings

import lightgbm as lgb
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import CLASSES, NUM_CLASS  # noqa: E402

warnings.filterwarnings("ignore", message="Overriding the parameters from Reference Dataset")
HEAD = np.arange(1, 7)
H123 = (1, 2, 3)
CODE = CLASSES.index("code")
LEAF_BUDGET = 1350  # num_leaves * rounds; B (15 leaves x 48 rounds = 720) exports 465 KB, so 1 MB is ~1550. Verified at export.
FEATURE_SETS = {
    "base": (False, False),
    "ctx": (True, False),
    "dh": (False, True),
    "ctx+dh": (True, True),
}
LONG_DOC_PAGES = 60  # "thesis" vs "paper" split by doc_pageCount


# ----------------------------------------------------------------------------- data
@dataclass
class Data:
    X: np.ndarray
    y: np.ndarray
    h: np.ndarray
    doc: np.ndarray  # row -> doc index (rows of a doc are contiguous)
    feature_names: list[str]
    doc_names: np.ndarray
    doc_corpus: np.ndarray
    doc_pages: np.ndarray
    doc_n: np.ndarray
    doc_start: np.ndarray

    @property
    def n_docs(self) -> int:
        return len(self.doc_names)

    def rows_of(self, docs: np.ndarray) -> np.ndarray:
        mask = np.zeros(self.n_docs, dtype=bool)
        mask[docs] = True
        return np.nonzero(mask[self.doc])[0]


def load_npz(path: Path, f32: bool = False) -> Data:
    z = np.load(path, allow_pickle=False)
    # memory-mapped copy shared by all worker processes (page cache); the sweep reads the float32 copy (half the RAM per fit)
    xnpy = path.with_name(path.stem + (".X32.npy" if f32 else ".X.npy"))
    X = np.load(xnpy, mmap_mode="r") if xnpy.exists() else z["X"]
    doc = z["doc"]
    n_docs = len(z["doc_names"])
    doc_n = np.bincount(doc, minlength=n_docs)
    start = np.concatenate([[0], np.cumsum(doc_n)[:-1]])
    assert (np.diff(doc) >= 0).all(), "rows must be grouped by doc"
    return Data(X, z["y"].astype(np.int64), z["h"].astype(np.int64), doc, [str(s) for s in z["feature_names"]],
                z["doc_names"], z["doc_corpus"], z["doc_pages"], doc_n, start)


def load_trainval(cache: Path, f32: bool = False) -> Data:
    return load_npz(cache / "trainval.npz", f32)


def feature_cols(names: list[str], fset: str) -> np.ndarray:
    ctx, dh = FEATURE_SETS[fset]
    keep = [i for i, n in enumerate(names) if not (n.startswith("ctx_") and not ctx) and not (n.startswith("dh_") and not dh)]
    return np.array(keep)


# ----------------------------------------------------------------------------- folds
def make_folds(data: Data, seed: int, k: int = 5) -> np.ndarray:
    """doc -> fold id. Size-stratified (docs sorted by length, each block of k gets one doc per fold)."""
    rng = np.random.default_rng(seed)
    order = np.argsort(data.doc_n + rng.random(data.n_docs) * 0.5)  # random tie-break
    fold = np.empty(data.n_docs, dtype=np.int32)
    for i in range(0, len(order), k):
        blk = order[i:i + k]
        fold[blk] = rng.permutation(k)[:len(blk)]
    return fold


# ----------------------------------------------------------------------------- weights
DEFAULT_CFG: dict[str, Any] = {
    # model
    "num_leaves": 15, "learning_rate": 0.08, "min_data_in_leaf": 8, "feature_fraction": 0.85,
    "bagging_fraction": 1.0, "bagging_freq": 0, "lambda_l1": 0.0, "lambda_l2": 1.0, "min_gain_to_split": 0.0,
    "max_bin": 255, "patience": 12, "max_rounds": 48,
    # data / weights
    "feature_set": "base", "weight_power": 0.5, "heading_boost": 1.0, "disagree_boost": 1.0,
    "w_roundtrip": 1.0, "w_arxiv_b1": 1.0, "w_arxiv_b2": 1.0, "doc_norm_alpha": 0.0, "long_doc_w": 1.0, "long_pages": 60,
}


def row_weights(data: Data, rows: np.ndarray, cfg: dict[str, Any]) -> np.ndarray:
    """Sample weights for `rows`. doc weight = corpus weight * long-doc weight * (n/median n)^-alpha;
    class factor from the doc-weighted class mass ** weight_power; heading and heuristic-disagreement boosts."""
    d = data.doc[rows]
    y = data.y[rows]
    corpus_w = np.array([cfg["w_roundtrip"], cfg["w_arxiv_b1"], cfg["w_arxiv_b2"]])
    dw = corpus_w[data.doc_corpus[d]]
    dw = dw * np.where(data.doc_pages[d] >= cfg.get("long_pages", LONG_DOC_PAGES), cfg["long_doc_w"], 1.0)
    alpha = cfg["doc_norm_alpha"]
    if alpha:
        dw = dw * (data.doc_n[d] / 1000.0) ** (-alpha)
    dw = dw / dw.mean()  # row-equivalents: with all knobs at default the weights are exactly train.py's balanced_sample_weights
    mass = np.bincount(y, weights=dw, minlength=NUM_CLASS)
    present = mass > 0
    fac = np.ones(NUM_CLASS)
    fac[present] = (len(y) / (NUM_CLASS * mass[present])) ** cfg["weight_power"]
    fac[1:7] *= cfg["heading_boost"]
    w = dw * fac[y]
    if cfg["disagree_boost"] != 1.0:
        w = w * np.where(data.h[rows] != y, cfg["disagree_boost"], 1.0)
    return w  # NOT renormalised: scale matches recipe B so lambda / min_hessian mean the same thing


# ----------------------------------------------------------------------------- fitting
def lgb_params(cfg: dict[str, Any], seed: int, threads: int) -> dict[str, Any]:
    return {
        "objective": "multiclass", "num_class": NUM_CLASS, "metric": "multi_logloss", "verbosity": -1,
        "boosting_type": "gbdt", "num_leaves": int(cfg["num_leaves"]), "learning_rate": float(cfg["learning_rate"]),
        "min_data_in_leaf": int(cfg["min_data_in_leaf"]), "feature_fraction": float(cfg["feature_fraction"]),
        "bagging_fraction": float(cfg["bagging_fraction"]), "bagging_freq": int(cfg["bagging_freq"]),
        "lambda_l1": float(cfg["lambda_l1"]), "lambda_l2": float(cfg["lambda_l2"]),
        "min_gain_to_split": float(cfg["min_gain_to_split"]), "max_bin": int(cfg["max_bin"]),
        "zero_as_missing": False, "force_col_wise": True, "deterministic": True, "feature_pre_filter": False,
        "num_threads": threads, "seed": seed,
    }


def round_cap(cfg: dict[str, Any]) -> int:
    return max(4, min(int(cfg["max_rounds"]), LEAF_BUDGET // int(cfg["num_leaves"])))


class DatasetCache:
    """Reference lgb.Dataset per (feature set, max_bin): fold datasets reuse its bin edges (they use no labels, so no leak).
    NB: `Dataset.subset` is NOT used - it trained a measurably different (worse, 0.468 vs 0.533 TEST macro-F1 for recipe B)
    model than a dataset built from the same rows with the same bin edges."""

    def __init__(self, data: Data, threads: int):
        self.data, self.threads, self._ds = data, threads, {}

    def get(self, fset: str, max_bin: int) -> tuple[lgb.Dataset, np.ndarray]:
        key = (fset, int(max_bin))
        if key not in self._ds:
            cols = feature_cols(self.data.feature_names, fset)
            ds = lgb.Dataset(self.data.X[:, cols], label=self.data.y, free_raw_data=True,
                             feature_name=[self.data.feature_names[i] for i in cols],
                             params={"max_bin": int(max_bin), "feature_pre_filter": False, "verbosity": -1,
                                     "num_threads": self.threads, "force_col_wise": True})
            ds.construct()
            self._ds[key] = (ds, cols)
        return self._ds[key]


def fit(cache: DatasetCache, cfg: dict[str, Any], train_rows: np.ndarray, val_rows: np.ndarray, seed: int) -> lgb.Booster:
    data = cache.data
    ds, cols = cache.get(cfg["feature_set"], cfg["max_bin"])
    params = lgb_params(cfg, seed, cache.threads)
    sub_params = {"max_bin": int(cfg["max_bin"]), "feature_pre_filter": False, "verbosity": -1}
    tr = lgb.Dataset(data.X[np.ix_(train_rows, cols)], label=data.y[train_rows], weight=row_weights(data, train_rows, cfg),
                     reference=ds, params=sub_params, feature_name=[data.feature_names[i] for i in cols])
    va = lgb.Dataset(data.X[np.ix_(val_rows, cols)], label=data.y[val_rows], weight=row_weights(data, val_rows, cfg),
                     reference=ds, params=sub_params, feature_name=[data.feature_names[i] for i in cols])
    return lgb.train(params, tr, num_boost_round=round_cap(cfg), valid_sets=[va], valid_names=["val"],
                     callbacks=[lgb.early_stopping(int(cfg["patience"]), verbose=False)])


def predict(booster: lgb.Booster, cache: DatasetCache, cfg: dict[str, Any], rows: np.ndarray) -> np.ndarray:
    _, cols = cache.get(cfg["feature_set"], cfg["max_bin"])
    return np.asarray(booster.predict(cache.data.X[rows][:, cols], num_iteration=booster.best_iteration or None))


# ----------------------------------------------------------------------------- metrics
def confusion(y: np.ndarray, pred: np.ndarray) -> np.ndarray:
    cm = np.zeros((NUM_CLASS, NUM_CLASS))
    np.add.at(cm, (y, pred), 1)
    return cm


def class_f1(cm: np.ndarray) -> np.ndarray:
    tp = np.diag(cm)
    sup, pred = cm.sum(1), cm.sum(0)
    return np.where(sup + pred > 0, 2 * tp / np.maximum(sup + pred, 1), 0.0)


def scores(cm: np.ndarray) -> dict[str, float]:
    f1 = class_f1(cm)
    present = cm.sum(1) > 0
    macro = float(f1[present].mean())
    nocode = present.copy()
    nocode[CODE] = False
    tp = cm[np.ix_(HEAD, HEAD)].sum()
    sup, pr = cm[HEAD].sum(), cm[:, HEAD].sum()
    head = float(2 * tp / (sup + pr)) if sup + pr else 0.0
    hlevel = float(np.mean([f1[k] for k in H123]))
    return {"macro": macro, "macro_nocode": float(f1[nocode].mean()), "head": head, "hlevel": hlevel,
            "composite": 0.5 * (macro + hlevel)}


# ----------------------------------------------------------------------------- CV
def cv_eval(cache: DatasetCache, cfg: dict[str, Any], fold_seeds: list[int], k: int = 5, report=None,
            model_seed: int = 7, keep_oof: bool = False) -> dict[str, Any]:
    """Grouped (by document) k-fold CV on TRAIN+VAL, repeated once per fold seed.

    Per outer fold f: held-out = fold f; early-stopping split = fold (f+1)%k; training = the other three folds
    (the 60/20/20 shape of the real recipe). Scores are pooled over the k folds of a repeat, then averaged over repeats.
    `report(step, value)` is called after every fold with the running pooled composite of the current repeat.
    """
    data = cache.data
    cms, rep_scores, best_its, oof_all = [], [], [], []
    step = 0
    for rep, fs in enumerate(fold_seeds):
        folds = make_folds(data, fs, k)
        cm = np.zeros((NUM_CLASS, NUM_CLASS))
        oof = np.zeros((len(data.y), NUM_CLASS), dtype=np.float32) if keep_oof else None
        for f in range(k):
            te_docs = np.nonzero(folds == f)[0]
            va_docs = np.nonzero(folds == (f + 1) % k)[0]
            tr_docs = np.nonzero((folds != f) & (folds != (f + 1) % k))[0]
            tr, va, te = data.rows_of(tr_docs), data.rows_of(va_docs), data.rows_of(te_docs)
            b = fit(cache, cfg, tr, va, model_seed + 31 * rep + f)
            p = predict(b, cache, cfg, te)
            if oof is not None:
                oof[te] = p
            cm += confusion(data.y[te], p.argmax(1))
            best_its.append(b.best_iteration or b.current_iteration())
            if report is not None:
                report(step, scores(cm)["composite"])
            step += 1
        cms.append(cm)
        rep_scores.append(scores(cm))
        if keep_oof:
            oof_all.append(oof)
    keys = rep_scores[0].keys()
    mean = {kk: float(np.mean([s[kk] for s in rep_scores])) for kk in keys}
    sd = {kk: float(np.std([s[kk] for s in rep_scores])) for kk in keys}
    pc = np.mean([class_f1(c) for c in cms], axis=0)
    out = {"mean": mean, "sd": sd, "per_class": {c: float(v) for c, v in zip(CLASSES, pc)},
           "rep_composite": [s["composite"] for s in rep_scores], "best_iters": best_its,
           "mean_best_iter": float(np.mean(best_its)), "leaf_units": int(np.mean(best_its) * cfg["num_leaves"])}
    if keep_oof:
        out["oof"] = oof_all
    return out


# ----------------------------------------------------------------------------- paired document bootstrap
def doc_cms(y: np.ndarray, pred: np.ndarray, doc: np.ndarray, n_docs: int) -> np.ndarray:
    """(n_docs, K, K) per-document confusion matrices; resampling documents = summing resampled slices."""
    cm = np.zeros((n_docs, NUM_CLASS, NUM_CLASS))
    np.add.at(cm, (doc, y, pred), 1)
    return cm


def paired_bootstrap(cms_before: list[np.ndarray], cms_after: list[np.ndarray], n_boot: int = 1000, seed: int = 0,
                     doc_mask: np.ndarray | None = None) -> dict[str, dict[str, float]]:
    """Each side = list of per-run (docs,K,K) confusion stacks (e.g. seeds); per resample the side's metric is the
    mean over its runs. Returns point/CI for before, after and after-before on every headline metric."""
    if doc_mask is not None:
        cms_before = [c[doc_mask] for c in cms_before]
        cms_after = [c[doc_mask] for c in cms_after]
    nd = cms_before[0].shape[0]
    rng = np.random.default_rng(seed)
    draws = rng.integers(0, nd, size=(n_boot, nd))
    keys = ["macro", "macro_nocode", "head", "hlevel", "composite"]

    def side(cms: list[np.ndarray]) -> tuple[np.ndarray, np.ndarray]:
        pt = np.mean([[scores(c.sum(0))[k] for k in keys] for c in cms], axis=0)
        bs = np.array([np.mean([[scores(c[idx].sum(0))[k] for k in keys] for c in cms], axis=0) for idx in draws])
        return pt, bs

    pb, bb = side(cms_before)
    pa, ba = side(cms_after)
    out: dict[str, dict[str, float]] = {}
    for j, k in enumerate(keys):
        d = ba[:, j] - bb[:, j]
        lo, hi = np.percentile(d, [2.5, 97.5])
        out[k] = {"before": float(pb[j]), "after": float(pa[j]), "delta": float(pa[j] - pb[j]), "lo": float(lo), "hi": float(hi),
                  "significant": bool(lo > 0 or hi < 0)}
    return out
