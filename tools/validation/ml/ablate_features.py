"""In-process feature-group ablations with the exact recipe-B booster (`train.py: train_booster`, same params, class
weights, early stopping on VAL macro-F1, real-only TRAIN), without train.py's hybrid OOF / export / parity extras. The
data file is parsed once (lean float64 matrix), each (config, seed) trains one booster, and the TEST per-document
confusion matrices are stored so `report` can do paired document bootstraps. Memory: one data copy (~4 GB).

  ablate_features.py run    --data F.jsonl --out DIR --config base='^(outline_|lex_|txt_)' --config lex='^(outline_|txt_)' --seeds 42,1,2
  ablate_features.py report --data F.jsonl --out DIR --baseline base [--boot 1000] [--splits-v2 splits/splits-v2.json]

`--config NAME=REGEX` drops features matching REGEX (exactly `train.py --exclude-features`); seed 42 of a config is the
same booster `train.py --seed 42 --exclude-features REGEX` fits (the test below in the README checks the numbers match).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

import numpy as np

import train as T
from bootstrap_ci import head_f1, macro_f1
from classes import CLASS_TO_INDEX, CLASSES, NUM_CLASS
from dataset import load_dataset, load_jsonl
from before_after import class_f1


def cmd_run(a: argparse.Namespace) -> None:
    a.out.mkdir(parents=True, exist_ok=True)
    rows, splits, names = load_dataset(a.data)
    keep = set(a.train_sources.split(","))
    splits["train"] = [r for r in splits["train"] if r.get("source", "real") in keep]
    xs, ys, hs = T.make_datasets(splits, names)
    docs = sorted({r["doc"] for r in splits["test"]})
    didx = {d: i for i, d in enumerate(docs)}
    di = np.array([didx[r["doc"]] for r in splits["test"]])
    src = {r["doc"]: r.get("source", "real") for r in splits["test"]}
    print(f"train {len(ys['train'])} val {len(ys['val'])} test {len(ys['test'])} ({len(docs)} docs), {len(names)} features", flush=True)
    for spec in a.config:
        cname, rx = spec.split("=", 1)
        sel = [i for i, n in enumerate(names) if not re.search(rx, n)] if rx else list(range(len(names)))
        fnames = [names[i] for i in sel]
        xtr, xva, xte = xs["train"][:, sel], xs["val"][:, sel], xs["test"][:, sel]
        for seed in [int(s) for s in a.seeds.split(",")]:
            f = a.out / f"{cname}_s{seed}.npz"
            if f.exists():
                continue
            params = dict(T.DEFAULT_PARAMS)
            params["seed"] = seed
            params["num_leaves"] = min(T.DEFAULT_NUM_LEAVES, T.MAX_NUM_LEAVES)
            booster = T.train_booster(xtr, ys["train"], xva, ys["val"], fnames, params, T.DEFAULT_NUM_BOOST_ROUND)
            va = T.val_macro_f1(booster, xva, ys["val"])
            pred = booster.predict(xte, num_iteration=booster.best_iteration).argmax(1)
            cm = np.zeros((len(docs), NUM_CLASS, NUM_CLASS))
            np.add.at(cm, (di, ys["test"], pred), 1)
            hcm = np.zeros((len(docs), NUM_CLASS, NUM_CLASS))
            np.add.at(hcm, (di, ys["test"], hs["test"]), 1)
            gain = booster.feature_importance("gain")
            np.savez_compressed(
                f, cm=cm, hcm=hcm, docs=np.array(docs), source=np.array([src[d] for d in docs]), val_macro=va,
                best_iter=booster.best_iteration, feats=np.array(fnames), gain=gain,
            )
            print(f"{cname} seed {seed}: iters {booster.best_iteration} val macro {va:.4f} test macro {macro_f1(cm.sum(0)):.4f} heading {head_f1(cm.sum(0)):.4f}", flush=True)


METRIC_CLASSES = ["h1", "h2", "h3", "list_item", "caption", "footnote", "code", "table_cell"]


def _metrics(cms: list[np.ndarray], idx: np.ndarray | None) -> np.ndarray:
    out = []
    for cm in cms:
        s = cm.sum(0) if idx is None else cm[idx].sum(0)
        f = class_f1(s)
        hl = float(np.nanmean([f[1], f[2], f[3]]))
        present = s.sum(1) > 0
        present[CLASS_TO_INDEX["code"]] = False
        nc = float(np.nanmean(f[present]))
        out.append(np.concatenate([[macro_f1(s), nc, head_f1(s), hl], [f[CLASS_TO_INDEX[c]] for c in METRIC_CLASSES]]))
    return np.array(out)


def cmd_report(a: argparse.Namespace) -> None:
    names: dict[str, list[np.ndarray]] = {}
    meta = None
    vals: dict[str, list[float]] = {}
    want = {int(x) for x in a.seeds.split(",")} if a.seeds else None
    for f in sorted(a.out.glob("*.npz")):
        n, sd = f.stem.rsplit("_s", 1)
        if want is not None and int(sd) not in want:
            continue
        z = np.load(f)
        names.setdefault(n, []).append(z["cm"])
        vals.setdefault(n, []).append(float(z["val_macro"]))
        if meta is None:
            meta = (list(z["docs"]), list(z["source"]), z["hcm"])
    docs, source, hcm = meta
    keep = None
    subsets = {"all test docs": np.ones(len(docs), dtype=bool)}
    if a.splits_v2:
        v2 = {d for d, sp in json.loads(a.splits_v2.read_text())["docs"].items() if sp == "test"}
        subsets = {"original 91 docs": np.array([d in v2 for d in docs]), **subsets}
    subsets["arXiv docs only (exact TS lexical)"] = np.array([s == "latex" for s in source])
    subsets["round-trip docs only (approx lexical)"] = np.array([s == "roundtrip" for s in source])
    rng = np.random.default_rng(0)
    heads = ["macro-F1", "macro-F1 w/o code", "heading F1", "h1-h3 F1", *METRIC_CLASSES]
    base = a.baseline
    for sname, mask in subsets.items():
        ids = np.nonzero(mask)[0]
        draws = rng.integers(0, len(ids), size=(a.boot, len(ids)))
        draws = ids[draws]
        print(f"\n### {sname}: {len(ids)} docs, {int(hcm[ids].sum())} lines, bootstrap {a.boot}\n")
        print("| variant | seeds | " + " | ".join(heads) + " |")
        print("|---|---|" + "---|" * len(heads))
        h = _metrics([hcm[ids]], None)[0]
        print("| heuristic | - | " + " | ".join(f"{v:.3f}" for v in h) + " |")
        pt = {n: _metrics([c[ids] for c in cms], None) for n, cms in names.items()}
        bt = {n: np.array([_metrics(cms, d).mean(0) for d in draws]) for n, cms in names.items()}
        for n in [base] + [x for x in names if x != base]:
            if n not in names:
                continue
            m = pt[n]
            row = " | ".join(f"{np.nanmean(m[:, j]):.3f}±{np.nanstd(m[:, j]):.3f}" for j in range(len(heads)))
            print(f"| {n} | {len(m)} | {row} |")
        print("\nPaired Δ vs " + base + " (seed-averaged, 95% doc-bootstrap CI; **sig** = interval excludes 0):\n")
        print("| variant | " + " | ".join(heads) + " |")
        print("|---|" + "---|" * len(heads))
        for n in names:
            if n == base:
                continue
            cells = []
            for j in range(len(heads)):
                d = bt[n][:, j] - bt[base][:, j]
                lo, hi = np.nanpercentile(d, [2.5, 97.5])
                cells.append(f"{np.nanmean(d):+.3f} [{lo:+.3f},{hi:+.3f}]{'**sig**' if lo > 0 or hi < 0 else ''}")
            print(f"| {n} | " + " | ".join(cells) + " |")
    print("\nVAL macro-F1 (selection metric): " + "; ".join(f"{n} {np.mean(v):.3f}±{np.std(v):.3f}" for n, v in vals.items()))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--data", type=Path, required=True)
    r.add_argument("--out", type=Path, required=True)
    r.add_argument("--config", action="append", required=True)
    r.add_argument("--seeds", default="42,1,2")
    r.add_argument("--train-sources", default="roundtrip,latex")
    q = sub.add_parser("report")
    q.add_argument("--data", type=Path)
    q.add_argument("--out", type=Path, required=True)
    q.add_argument("--baseline", default="base")
    q.add_argument("--boot", type=int, default=1000)
    q.add_argument("--splits-v2", type=Path)
    q.add_argument("--seeds", default="", help="comma list of seeds to include (default: all found)")
    a = ap.parse_args()
    (cmd_run if a.cmd == "run" else cmd_report)(a)


if __name__ == "__main__":
    main()
