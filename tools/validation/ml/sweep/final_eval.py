#!/usr/bin/env python3
"""Final, ONE-SHOT evaluation: train the chosen config on TRAIN (early stop on VAL) with 3 seeds, export + parity-check
each model, score TEST once and compare with recipe B (its committed-recipe runs3/B3_s{42,1,2}) by paired document bootstrap.

  final_eval.py --cfg ~/odv-ml-work/sweep3/best_cfg.json --out ~/odv-ml-work/sweep3/final \
      --baseline B42=~/odv-ml-work/ablate/runs3/B3_s42 --baseline B1=... --baseline B2=...

TEST is read here only. Run it once, after the config is frozen.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import lightgbm as lgb
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import lib  # noqa: E402
from classes import CLASSES, NUM_CLASS  # noqa: E402
from odv_gbdt import export_from_booster, predict_proba_rows, save_model  # noqa: E402
from train import check_parity, round_metrics  # noqa: E402

MAX_EXPORT = 1_000_000


def rows_for(X: np.ndarray, names: list[str], idx: np.ndarray) -> list[dict]:
    return [{"features": {n: (None if np.isnan(v) else float(v)) for n, v in zip(names, X[i])}} for i in idx]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cfg", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--cache", type=Path, default=Path.home() / "odv-ml-work/sweep3/cache")
    ap.add_argument("--seeds", default="42,1,2")
    ap.add_argument("--baseline", action="append", required=True, help="label=run dir of recipe B (model.txt + metrics.json)")
    ap.add_argument("--v2-splits", type=Path, default=Path(__file__).resolve().parent.parent / "splits/splits-v2.json")
    ap.add_argument("--boot", type=int, default=1000)
    ap.add_argument("--threads", type=int, default=8)
    a = ap.parse_args()
    cfg = {**lib.DEFAULT_CFG, **json.loads(a.cfg.read_text())}
    a.out.mkdir(parents=True, exist_ok=True)
    tv = lib.load_trainval(a.cache)
    te = lib.load_npz(a.cache / "test.npz")
    split = np.array([str(s) for s in np.load(a.cache / "trainval.npz")["doc_split"]])
    cache = lib.DatasetCache(tv, a.threads)
    tr_rows = tv.rows_of(np.nonzero(split == "train")[0])
    va_rows = tv.rows_of(np.nonzero(split == "val")[0])
    _, cols = cache.get(cfg["feature_set"], cfg["max_bin"])
    fnames = [tv.feature_names[i] for i in cols]
    print(f"TRAIN {len(tr_rows)} rows / VAL {len(va_rows)} rows / TEST {len(te.y)} rows; features {len(fnames)} ({cfg['feature_set']})")

    after_cms, report = [], {"cfg": cfg, "runs": []}
    Xte = te.X[:, cols]
    rng = np.random.default_rng(0)
    for seed in [int(s) for s in a.seeds.split(",")]:
        b = lib.fit(cache, cfg, tr_rows, va_rows, seed)
        n_iter = b.best_iteration or b.current_iteration()
        exported, nbytes, used = export_from_booster(b, feature_names=fnames, num_iteration=n_iter, metrics={}, max_bytes=MAX_EXPORT)
        # parity: exported JSON scorer vs LightGBM on a seeded sample of TEST + VAL + TRAIN rows (python scorer is slow)
        picks = [(Xte, rng.choice(len(Xte), 6000, replace=False)),
                 (tv.X[:, cols], rng.choice(va_rows, 3000, replace=False)), (tv.X[:, cols], rng.choice(tr_rows, 3000, replace=False))]
        prow, px = [], []
        for X, idx in picks:
            prow += rows_for(X, fnames, idx)
            px.append(X[idx])
        parity = check_parity(b, exported, prow, np.vstack(px))
        p = np.asarray(b.predict(Xte, num_iteration=used))
        pred = p.argmax(1)
        d = lib.doc_cms(te.y, pred, te.doc, te.n_docs)
        after_cms.append(d)
        exp_dir = a.out / f"seed{seed}"
        exp_dir.mkdir(exist_ok=True)
        save_model(exported, exp_dir / "odv-gbdt-v1.json")
        b.save_model(str(exp_dir / "model.txt"))
        sc = lib.scores(d.sum(0))
        print(f"seed {seed}: iters {used} bytes {nbytes} parity {'PASS' if parity['ok'] else 'FAIL'} (maxdiff {parity['maxAbsDiff']:.2e}) "
              f"TEST macro {sc['macro']:.4f} head {sc['head']:.4f} hlevel {sc['hlevel']:.4f}", flush=True)
        report["runs"].append({"seed": seed, "iters": used, "bytes": nbytes, "numTrees": exported["meta"]["numTrees"],
                               "parity": parity, "test": sc, "val_best_iter": n_iter})
        if not parity["ok"] or nbytes > MAX_EXPORT:
            print("!! parity/size check failed for this seed", file=sys.stderr)

    before_cms = []
    for spec in a.baseline:
        label, d = spec.split("=", 1)
        d = Path(d).expanduser()
        names = json.loads((d / "metrics.json").read_text())["featureNames"]
        idx = [te.feature_names.index(n) for n in names]
        bb = lgb.Booster(model_file=str(d / "model.txt"))
        n_it = json.loads((d / "metrics.json").read_text())["params"]["best_iteration"]
        pb = np.asarray(bb.predict(te.X[:, idx], num_iteration=n_it)).argmax(1)
        before_cms.append(lib.doc_cms(te.y, pb, te.doc, te.n_docs))
        print(f"baseline {label}: TEST macro {lib.scores(before_cms[-1].sum(0))['macro']:.4f} head {lib.scores(before_cms[-1].sum(0))['head']:.4f}")
    heur = lib.doc_cms(te.y, te.h, te.doc, te.n_docs)
    v2 = {d for d, s in json.loads(a.v2_splits.read_text())["docs"].items() if s == "test"}
    mask91 = np.array([str(n) in v2 for n in te.doc_names])
    report["heuristic"] = lib.scores(heur.sum(0))
    for name, mask in (("full169", None), ("orig91", mask91), ("new78_batch2", te.doc_corpus == 2)):
        r = lib.paired_bootstrap(before_cms, after_cms, a.boot, doc_mask=mask)
        hs = lib.scores((heur if mask is None else heur[mask]).sum(0))
        report[name] = {"docs": int(te.n_docs if mask is None else mask.sum()), "heuristic": hs, "delta": r}
        print(f"\n== TEST {name} ({report[name]['docs']} docs), after = new config (3 seeds), before = recipe B (3 seeds); heuristic macro {hs['macro']:.3f} head {hs['head']:.3f}")
        for k, v in r.items():
            print(f"  {k:13s} B {v['before']:.4f} -> new {v['after']:.4f}  delta {v['delta']:+.4f} [{v['lo']:+.4f}, {v['hi']:+.4f}] {'SIG' if v['significant'] else 'ns'}")
    # per-class (seed-averaged) on full test
    f_new = np.mean([lib.class_f1(c.sum(0)) for c in after_cms], axis=0)
    f_old = np.mean([lib.class_f1(c.sum(0)) for c in before_cms], axis=0)
    report["per_class_full169"] = {c: {"B": float(o), "new": float(n)} for c, o, n in zip(CLASSES, f_old, f_new)}
    (a.out / "final_report.json").write_text(json.dumps(round_metrics(report), indent=2))
    print(f"\nreport -> {a.out / 'final_report.json'}")


if __name__ == "__main__":
    main()
