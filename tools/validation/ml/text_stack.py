"""Stacked text model: hashed char 2-4-gram multinomial logistic regression over the line TEXT, trained out-of-fold,
whose class probabilities become extra GBDT features (`txt_p_<class>`, feature schema v5).

  uv run python text_stack.py --data combined3-lex-v4.jsonl --out combined3-textfeat-v1.jsonl --model-out odv-textlr-v1.json

* Real TRAIN rows (`--train-sources`, default roundtrip,latex) fit the model; TRAIN rows get grouped-by-document 5-fold
  OOF probabilities, val/test (and synthetic) rows get the all-TRAIN model's probabilities. No row's feature was
  produced by a model that saw its document.
* Exportable: weights are int8-quantised per class (`odv-textlr-v1` companion JSON, base64); the features written to
  the dump are computed *from the dequantised weights*, i.e. exactly what a runtime scorer would compute.
* Text normalisation / hashing are trivial to port (FNV-1a over code points, see `ngram_buckets`).
"""

from __future__ import annotations

import argparse
import base64
import json
import sys
import unicodedata
from pathlib import Path
from typing import Any

import numpy as np
import scipy.sparse as sp
from joblib import Parallel, delayed
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import GroupKFold

from classes import CLASS_TO_INDEX, CLASSES, NUM_CLASS
from dataset import balanced_sample_weights

NB = 1 << 13  # hash buckets
MAX_HEAD = 64  # first 64 code points only: the dumps keep just the first 80 chars of a line, so head-only keeps dump == runtime
START, END = 2, 3
NGRAMS = (2, 3, 4)
FNV_OFFSET, FNV_PRIME = 2166136261, 16777619
_WS = set("\t\n\v\f\r       　﻿") | {chr(c) for c in range(0x2000, 0x200B)}
_catcache: dict[str, int] = {}


def normalize(text: str) -> list[int]:
    """Code points of the normalised text: trimmed, whitespace -> ' ', decimal digits -> '0', first 64 code points."""
    out: list[int] = []
    for c in text.strip("".join(_WS)):
        if c in _WS:
            out.append(32)
        else:
            cc = _catcache.get(c)
            if cc is None:
                cc = 48 if unicodedata.category(c) == "Nd" else ord(c)
                _catcache[c] = cc
            out.append(cc)
    return [START] + out[:MAX_HEAD] + [END]


def _ngram_chunk(texts: list[str], nb: int = NB) -> sp.csr_matrix:
    seqs = [normalize(t) for t in texts]
    n = len(seqs)
    width = MAX_HEAD + 3
    cp = np.zeros((n, width), dtype=np.uint32)
    ln = np.zeros(n, dtype=np.int32)
    for i, s in enumerate(seqs):
        cp[i, : len(s)] = s
        ln[i] = len(s)
    rows_l, cols_l = [], []
    for k in NGRAMS:
        for i in range(0, width - k + 1):
            valid = ln >= i + k
            if not valid.any():
                break
            h = np.full(n, FNV_OFFSET, dtype=np.uint32)
            for j in range(k):
                h = (h ^ cp[:, i + j]) * np.uint32(FNV_PRIME)
            idx = np.nonzero(valid)[0]
            rows_l.append(idx.astype(np.int32))
            cols_l.append((h[idx] & np.uint32(nb - 1)).astype(np.int32))
    rows = np.concatenate(rows_l)
    cols = np.concatenate(cols_l)
    m = sp.csr_matrix((np.ones(len(rows), dtype=np.float32), (rows, cols)), shape=(n, nb))
    m.data[:] = 1.0  # duplicates were summed into counts; use presence
    nnz = np.diff(m.indptr).astype(np.float32)
    return sp.diags(1.0 / np.sqrt(np.maximum(nnz, 1))).dot(m).tocsr().astype(np.float32)


def ngram_buckets(texts: list[str], chunk: int = 60_000, nb: int = NB) -> sp.csr_matrix:
    """Binary hashed n-gram matrix (N x nb), rows scaled by 1/sqrt(nnz)."""
    return sp.vstack([_ngram_chunk(texts[i : i + chunk], nb) for i in range(0, len(texts), chunk)]).tocsr()


def score_texts(model: dict[str, Any], texts: list[str]) -> np.ndarray:
    """Reference scorer for an exported `odv-textlr-v1` payload (what the TS runtime must reproduce)."""
    wt = model["weights"]
    q = np.frombuffer(base64.b64decode(wt["b64"]), dtype=np.int8).reshape(wt["shape"])
    x = ngram_buckets(texts, nb=int(model["buckets"]))
    return dequant_proba(x, q, np.array(wt["scale"], dtype=np.float32), np.array(model["bias"], dtype=np.float32))


def quantize(w: np.ndarray, b: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    scale = np.maximum(np.abs(w).max(axis=1), 1e-9) / 127.0
    q = np.clip(np.rint(w / scale[:, None]), -127, 127).astype(np.int8)
    return q, scale.astype(np.float32), b.astype(np.float32)


def dequant_proba(x: sp.csr_matrix, q: np.ndarray, scale: np.ndarray, b: np.ndarray) -> np.ndarray:
    w = q.astype(np.float32) * scale[:, None]
    z = x.dot(w.T) + b
    z -= z.max(axis=1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(axis=1, keepdims=True)


def fit_rows(xu: sp.csr_matrix, tid: np.ndarray, y: np.ndarray, ii: np.ndarray, power: float, C: float, max_iter: int):
    """Fit on rows `ii`, collapsing identical (text, label) pairs into one weighted sample (same loss, ~3x fewer rows)."""
    sw = balanced_sample_weights(y[ii], power=power)
    key = tid[ii] * NUM_CLASS + y[ii]
    uk, inv = np.unique(key, return_inverse=True)
    wsum = np.bincount(inv, weights=sw)
    return fit(xu[uk // NUM_CLASS], (uk % NUM_CLASS).astype(np.int64), wsum, C, max_iter)


def fit(x: sp.csr_matrix, y: np.ndarray, sw: np.ndarray, C: float, max_iter: int) -> tuple[np.ndarray, np.ndarray]:
    present = np.unique(y)
    clf = LogisticRegression(C=C, max_iter=max_iter, solver="lbfgs")
    clf.fit(x, y, sample_weight=sw)
    w = np.zeros((NUM_CLASS, NB), dtype=np.float32)
    b = np.full(NUM_CLASS, -30.0, dtype=np.float32)  # classes absent from training never win
    cw = clf.coef_
    bw = clf.intercept_
    if len(present) == 2:  # binary case stores a single row
        w[present[1]], w[present[0]] = cw[0], -cw[0]
        b[present[1]], b[present[0]] = bw[0], -bw[0]
    else:
        w[present] = cw
        b[present] = bw
    return w, b


def macro_f1(y: np.ndarray, p: np.ndarray) -> float:
    f = []
    for k in range(NUM_CLASS):
        tp = int(((y == k) & (p == k)).sum())
        d = int((y == k).sum() + (p == k).sum())
        if (y == k).sum() > 0:
            f.append(2 * tp / d if d else 0.0)
    return float(np.mean(f))


def load_min(path: Path) -> list[dict[str, Any]]:
    keep = ("doc", "split", "source", "text", "label")
    out = []
    with path.open(encoding="utf-8") as fh:
        for line in fh:
            if line.strip():
                r = json.loads(line)
                out.append({k: r.get(k) for k in keep})
    return out


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--out", type=Path, help="write the data file with txt_p_* columns added")
    ap.add_argument("--model-out", type=Path, required=True)
    ap.add_argument("--train-sources", default="roundtrip,latex")
    ap.add_argument("--C", type=float, default=4.0)
    ap.add_argument("--max-iter", type=int, default=150)
    ap.add_argument("--weight-power", type=float, default=0.5)
    ap.add_argument("--jobs", type=int, default=5)
    ap.add_argument("--folds", type=int, default=5)
    ap.add_argument("--eval-only", action="store_true", help="fit on TRAIN, report VAL/TEST macro-F1 of the text model alone")
    a = ap.parse_args()

    rows = load_min(a.data)
    srcs = set(a.train_sources.split(","))
    texts = [r["text"] for r in rows]
    uniq: dict[str, int] = {}
    tid = np.empty(len(rows), dtype=np.int64)
    for i, t in enumerate(texts):
        tid[i] = uniq.setdefault(t, len(uniq))
    ut = list(uniq)
    print(f"{len(rows)} rows, {len(ut)} unique texts", file=sys.stderr)
    xu = ngram_buckets(ut)
    y = np.array([CLASS_TO_INDEX[r["label"]] for r in rows])
    split = np.array([r["split"] for r in rows])
    is_tr = np.array([r["split"] == "train" and (r["source"] or "real") in srcs for r in rows])
    doc = np.array([r["doc"] for r in rows])
    tr = np.nonzero(is_tr)[0]
    print(f"text-model TRAIN rows {len(tr)}", file=sys.stderr)

    w, b = fit_rows(xu, tid, y, tr, a.weight_power, a.C, a.max_iter)
    q, sc, bb = quantize(w, b)
    for name in ("val", "test"):
        idx = np.nonzero(split == name)[0]
        p = dequant_proba(xu[tid[idx]], q, sc, bb)
        wf = xu[tid[idx]].dot(w.T) + b
        print(f"text-only {name}: macro-F1 {macro_f1(y[idx], p.argmax(1)):.4f} (float weights {macro_f1(y[idx], wf.argmax(1)):.4f}) n={len(idx)}", file=sys.stderr)
    if a.eval_only:
        return

    # grouped OOF over TRAIN, all-TRAIN model elsewhere
    probs = np.zeros((len(rows), NUM_CLASS), dtype=np.float32)
    rest = np.setdiff1d(np.arange(len(rows)), tr)
    for i in range(0, len(rest), 100_000):
        r = rest[i : i + 100_000]
        probs[r] = dequant_proba(xu[tid[r]], q, sc, bb)
    gkf = GroupKFold(n_splits=a.folds)
    folds = list(gkf.split(tr, groups=doc[tr]))

    def one(trn: np.ndarray, tst: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        wf, bf = fit_rows(xu, tid, y, tr[trn], a.weight_power, a.C, a.max_iter)
        qf, sf, bf2 = quantize(wf, bf)
        return tst, dequant_proba(xu[tid[tr[tst]]], qf, sf, bf2)

    for tst, p in Parallel(n_jobs=a.jobs)(delayed(one)(trn, tst) for trn, tst in folds):
        probs[tr[tst]] = p
    oof = probs[tr]
    print(f"OOF macro-F1 on TRAIN: {macro_f1(y[tr], oof.argmax(1)):.4f}", file=sys.stderr)

    payload = {
        "format": "odv-textlr-v1",
        "classes": CLASSES,
        "buckets": NB,
        "ngrams": list(NGRAMS),
        "normalize": {"head": MAX_HEAD, "markers": [START, END], "digits": "0", "whitespace": "space"},
        "hash": "fnv1a32-codepoints",
        "rowScale": "1/sqrt(distinct buckets)",
        "weights": {"dtype": "int8", "shape": [NUM_CLASS, NB], "scale": [float(s) for s in sc], "b64": base64.b64encode(q.tobytes()).decode()},
        "bias": [float(v) for v in bb],
        "outputs": [f"txt_p_{c}" for c in CLASSES],
    }
    a.model_out.write_text(json.dumps(payload, separators=(",", ":")))
    print(f"model {a.model_out} {a.model_out.stat().st_size} bytes", file=sys.stderr)

    if a.out is not None:
        names = [f"txt_p_{c}" for c in CLASSES]
        with a.data.open(encoding="utf-8") as fh, a.out.open("w", encoding="utf-8") as out:
            i = 0
            for line in fh:
                if not line.strip():
                    continue
                r = json.loads(line)
                r["features"].update({n: round(float(v), 5) for n, v in zip(names, probs[i])})
                out.write(json.dumps(r, separators=(",", ":")) + "\n")
                i += 1
        print(f"wrote {i} rows -> {a.out}", file=sys.stderr)


if __name__ == "__main__":
    main()
