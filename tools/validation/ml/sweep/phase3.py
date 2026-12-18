#!/usr/bin/env python3
"""Phase 3: is a seed ensemble or a thesis/paper split worth it? Same grouped CV (fresh fold seeds) for a frozen config.

  phase3.py --cfg best_cfg.json [--fold-seeds 201,202,203,204] [--out phase3.json]

Variants (all scored on identical folds; paired document bootstrap vs `single`):
  single   one model, 1 seed (the config as searched)
  ens3     mean probability of 3 seeds (different bagging/feature-fraction draws)
  split    two models: long docs (doc_pageCount >= 60, 'thesis') and short docs ('paper'), routed by page count
  split+g  `split` for long docs only if they have enough training docs, short docs use the single global model
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lib  # noqa: E402
from classes import NUM_CLASS  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--cfg", type=Path, required=True)
    ap.add_argument("--fold-seeds", default="201,202,203,204")
    ap.add_argument("--cache", type=Path, default=Path.home() / "odv-ml-work/sweep3/cache")
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--out", type=Path, default=Path.home() / "odv-ml-work/sweep3/phase3.json")
    ap.add_argument("--boot", type=int, default=1000)
    a = ap.parse_args()
    cfg = {**lib.DEFAULT_CFG, **json.loads(a.cfg.read_text())}
    d = lib.load_trainval(a.cache)
    cache = lib.DatasetCache(d, a.threads)
    long_doc = d.doc_pages >= lib.LONG_DOC_PAGES
    print(f"long docs (>= {lib.LONG_DOC_PAGES} pages): {int(long_doc.sum())} of {d.n_docs}; rows {int(d.doc_n[long_doc].sum())} of {len(d.y)}")
    variants = ["single", "ens3", "split", "split+g"]
    cms = {v: [] for v in variants}
    for rep, fs in enumerate([int(s) for s in a.fold_seeds.split(",")]):
        folds = lib.make_folds(d, fs)
        cm = {v: np.zeros((d.n_docs, NUM_CLASS, NUM_CLASS)) for v in variants}
        for f in range(5):
            te_docs, va_docs = np.nonzero(folds == f)[0], np.nonzero(folds == (f + 1) % 5)[0]
            tr_docs = np.nonzero((folds != f) & (folds != (f + 1) % 5))[0]
            tr, va, te = d.rows_of(tr_docs), d.rows_of(va_docs), d.rows_of(te_docs)
            ms = 7 + 31 * rep + f
            p1 = lib.predict(lib.fit(cache, cfg, tr, va, ms), cache, cfg, te)
            p3 = (p1 + sum(lib.predict(lib.fit(cache, cfg, tr, va, ms + 1000 * s), cache, cfg, te) for s in (1, 2))) / 3
            ps = p1.copy()
            te_long = long_doc[d.doc[te]]
            for is_long in (True, False):
                trd, vad = tr_docs[long_doc[tr_docs] == is_long], va_docs[long_doc[va_docs] == is_long]
                sel = te_long == is_long
                if len(trd) < 8 or len(vad) < 2 or not sel.any():
                    continue
                pt = lib.predict(lib.fit(cache, cfg, d.rows_of(trd), d.rows_of(vad), ms), cache, cfg, te[sel])
                ps[sel] = pt
            pg = p1.copy()
            pg[te_long] = ps[te_long]
            for v, p in (("single", p1), ("ens3", p3), ("split", ps), ("split+g", pg)):
                np.add.at(cm[v], (d.doc[te], d.y[te], p.argmax(1)), 1)
            print(f"rep {rep} fold {f} done", flush=True)
        for v in variants:
            cms[v].append(cm[v])
            print(f"rep {rep} {v:8s} {lib.scores(cm[v].sum(0))}")
    out = {"cfg": cfg, "fold_seeds": a.fold_seeds}
    for v in variants:
        sc = [lib.scores(c.sum(0)) for c in cms[v]]
        out[v] = {k: {"mean": float(np.mean([s[k] for s in sc])), "sd": float(np.std([s[k] for s in sc]))} for k in sc[0]}
    for v in variants[1:]:
        out[v]["vs_single"] = lib.paired_bootstrap(cms["single"], cms[v], a.boot)
    # per-doc-type view of single vs split
    for name, mask in (("long", long_doc), ("short", ~long_doc)):
        out[f"by_type_{name}"] = {"docs": int(mask.sum()), **{v: lib.scores(np.mean([c[mask].sum(0) for c in cms[v]], axis=0)) for v in variants}}
    a.out.write_text(json.dumps(out, indent=2))
    print(json.dumps({v: {k: round(out[v][k]["mean"], 4) for k in ("macro", "head", "hlevel", "composite")} for v in variants}, indent=1))
    for v in variants[1:]:
        dd = out[v]["vs_single"]["composite"]
        print(f"{v} - single composite: {dd['delta']:+.4f} [{dd['lo']:+.4f}, {dd['hi']:+.4f}] {'SIG' if dd['significant'] else 'ns'}")


if __name__ == "__main__":
    main()
