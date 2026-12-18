#!/usr/bin/env python3
"""Final, ONE-SHOT evaluation. Train on TRAIN (label_audit), early-stop on VAL, 3 seeds each for
  NEW    = the frozen sweep config, exported + parity-checked (< 1 MB), and
  B-aud  = recipe B retrained on the same audited labels (fair like-for-like baseline),
score TEST once against BOTH label sets (frozen label_v3 first, then label_audit), and compare by paired document bootstrap
(seed-averaged per resample). Also scores the shipped recipe-B models trained on v3 labels (runs3/B3_s*) as a reference.

  final_eval.py --cfg ~/odv-ml-work/sweep4/best_cfg.json --out ~/odv-ml-work/sweep4/final --cache ~/odv-ml-work/sweep4/cache \
      --v3-baseline B42=~/odv-ml-work/ablate/runs3/B3_s42 --v3-baseline B1=... --v3-baseline B2=...

TEST is read here only; run it once, after the config is frozen.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import lightgbm as lgb
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import lib  # noqa: E402
from classes import CLASSES  # noqa: E402
from odv_gbdt import export_from_booster, save_model  # noqa: E402
from train import check_parity, round_metrics  # noqa: E402

MAX_EXPORT = 1_000_000
RECIPE_B = {**lib.DEFAULT_CFG, "patience": 12, "max_rounds": 48}


def rows_for(X: np.ndarray, names: list[str], idx: np.ndarray) -> list[dict]:
    return [{"features": {n: (None if np.isnan(v) else float(v)) for n, v in zip(names, X[i])}} for i in idx]


def train_side(label: str, cfg: dict, seeds: list[int], tv: lib.Data, te: lib.Data, cache: lib.DatasetCache, tr_rows, va_rows,
               out: Path, rng: np.random.Generator, export: bool) -> tuple[list[np.ndarray], list[dict]]:
    _, cols = cache.get(cfg["feature_set"], cfg["max_bin"])
    fnames = [tv.feature_names[i] for i in cols]
    Xte = te.X[:, cols]
    preds, info = [], []
    for seed in seeds:
        b = lib.fit(cache, cfg, tr_rows, va_rows, seed)
        n_iter = b.best_iteration or b.current_iteration()
        p = np.asarray(b.predict(Xte, num_iteration=n_iter))
        preds.append(p.argmax(1))
        rec = {"seed": seed, "iters": n_iter}
        if export:
            exported, nbytes, used = export_from_booster(b, feature_names=fnames, num_iteration=n_iter, metrics={}, max_bytes=MAX_EXPORT)
            picks = [(Xte, rng.choice(len(Xte), 6000, replace=False)), (tv.X[:, cols], rng.choice(va_rows, 3000, replace=False)),
                     (tv.X[:, cols], rng.choice(tr_rows, 3000, replace=False))]
            prow, px = [], []
            for X, idx in picks:
                prow += rows_for(X, fnames, idx)
                px.append(X[idx])
            parity = check_parity(b, exported, prow, np.vstack(px))
            exported["meta"]["schemaVersion"] = 3 if any(n.startswith(("ctx_", "dh_")) for n in fnames) else 2  # as train.py does
            if used != n_iter:
                preds[-1] = np.asarray(b.predict(Xte, num_iteration=used)).argmax(1)
            exported["meta"]["splitVersion"] = 3
            d = out / label / f"seed{seed}"
            d.mkdir(parents=True, exist_ok=True)
            save_model(exported, d / "odv-gbdt-v1.json")
            b.save_model(str(d / "model.txt"))
            rec.update({"bytes": nbytes, "numTrees": exported["meta"]["numTrees"], "parity": parity, "exportIters": used})
            print(f"{label} seed {seed}: {used} rounds, {nbytes} bytes, parity {'PASS' if parity['ok'] else 'FAIL'} (max diff {parity['maxAbsDiff']:.2e})", flush=True)
            if not parity["ok"] or nbytes > MAX_EXPORT:
                print("!! parity / size check FAILED", file=sys.stderr)
        info.append(rec)
    return preds, info


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cfg", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--cache", type=Path, default=Path.home() / "odv-ml-work/sweep4/cache")
    ap.add_argument("--seeds", default="42,1,2")
    ap.add_argument("--v3-baseline", action="append", default=[], help="label=run dir of recipe B trained on v3 labels (model.txt + metrics.json)")
    ap.add_argument("--v2-splits", type=Path, default=Path(__file__).resolve().parent.parent / "splits/splits-v2.json")
    ap.add_argument("--boot", type=int, default=1000)
    ap.add_argument("--threads", type=int, default=8)
    a = ap.parse_args()
    cfg = {**lib.DEFAULT_CFG, **json.loads(a.cfg.read_text())}
    a.out.mkdir(parents=True, exist_ok=True)
    tv, te = lib.load_trainval(a.cache), lib.load_npz(a.cache / "test.npz")
    y_aud, y_v3 = te.y.copy(), np.load(a.cache / "test.npz")["y_v3"].astype(np.int64)
    split = np.array([str(s) for s in np.load(a.cache / "trainval.npz")["doc_split"]])
    cache = lib.DatasetCache(tv, a.threads)
    tr_rows, va_rows = tv.rows_of(np.nonzero(split == "train")[0]), tv.rows_of(np.nonzero(split == "val")[0])
    print(f"TRAIN {len(tr_rows)} / VAL {len(va_rows)} / TEST {len(y_aud)} rows; TEST label differences v3 vs audit: {(y_aud != y_v3).sum()}")
    seeds = [int(s) for s in a.seeds.split(",")]
    rng = np.random.default_rng(0)
    new_preds, new_info = train_side("new", cfg, seeds, tv, te, cache, tr_rows, va_rows, a.out, rng, export=True)
    b_preds, b_info = train_side("B_audit", RECIPE_B, seeds, tv, te, cache, tr_rows, va_rows, a.out, rng, export=False)
    v3_preds = []
    for spec in a.v3_baseline:
        label, d = spec.split("=", 1)
        d = Path(d).expanduser()
        m = json.loads((d / "metrics.json").read_text())
        idx = [te.feature_names.index(n) for n in m["featureNames"]]
        v3_preds.append(np.asarray(lgb.Booster(model_file=str(d / "model.txt")).predict(te.X[:, idx], num_iteration=m["params"]["best_iteration"])).argmax(1))
    v2 = {d for d, s in json.loads(a.v2_splits.read_text())["docs"].items() if s == "test"}
    mask91 = np.array([str(n) in v2 for n in te.doc_names])
    subsets = (("full169", None), ("orig91", mask91), ("batch2_78", te.doc_corpus == 2))
    report = {"cfg": cfg, "new": new_info, "B_audit": b_info}

    def cms(preds, y):
        return [lib.doc_cms(y, p, te.doc, te.n_docs) for p in preds]

    for lab_name, y in (("label_v3 (frozen, lead)", y_v3), ("label_audit", y_aud)):
        key = lab_name.split()[0]
        report[key] = {}
        cn, cb = cms(new_preds, y), cms(b_preds, y)
        ch = lib.doc_cms(y, te.h, te.doc, te.n_docs)
        for sub, mask in subsets:
            r = lib.paired_bootstrap(cb, cn, a.boot, doc_mask=mask)
            hs = lib.scores((ch if mask is None else ch[mask]).sum(0))
            entry = {"docs": int(te.n_docs if mask is None else mask.sum()), "heuristic": hs, "new_vs_B_audit": r}
            if v3_preds and key == "label_v3":
                entry["new_vs_B_v3trained"] = lib.paired_bootstrap(cms(v3_preds, y), cn, a.boot, doc_mask=mask)
            report[key][sub] = entry
            print(f"\n== TEST {sub} ({entry['docs']} docs) vs {lab_name}: NEW (3 seeds) vs B retrained on audited labels (3 seeds); heuristic macro {hs['macro']:.3f} head {hs['head']:.3f}")
            for k, v in r.items():
                print(f"  {k:13s} B {v['before']:.4f} -> new {v['after']:.4f}  delta {v['delta']:+.4f} [{v['lo']:+.4f}, {v['hi']:+.4f}] {'SIG' if v['significant'] else 'ns'}")
            if "new_vs_B_v3trained" in entry:
                for k in ("macro", "head", "hlevel", "composite"):
                    v = entry["new_vs_B_v3trained"][k]
                    print(f"  (vs shipped B, v3-trained) {k:10s} {v['before']:.4f} -> {v['after']:.4f} delta {v['delta']:+.4f} [{v['lo']:+.4f}, {v['hi']:+.4f}] {'SIG' if v['significant'] else 'ns'}")
        fn = np.mean([lib.class_f1(c.sum(0)) for c in cn], axis=0)
        fb = np.mean([lib.class_f1(c.sum(0)) for c in cb], axis=0)
        report[key]["per_class_full169"] = {c: {"B_audit": float(o), "new": float(n)} for c, o, n in zip(CLASSES, fb, fn)}
        report[key]["seed_sd_full169"] = {"new": {k: float(np.std([lib.scores(c.sum(0))[k] for c in cn])) for k in ("macro", "head", "hlevel", "composite")},
                                          "B_audit": {k: float(np.std([lib.scores(c.sum(0))[k] for c in cb])) for k in ("macro", "head", "hlevel", "composite")}}
    (a.out / "final_report.json").write_text(json.dumps(round_metrics(report), indent=2))
    print(f"\nreport -> {a.out / 'final_report.json'}")


if __name__ == "__main__":
    main()
