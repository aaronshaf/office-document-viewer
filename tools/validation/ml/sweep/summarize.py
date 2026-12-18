#!/usr/bin/env python3
"""Summarise the sweep ledger (+ confirm.jsonl) into a small markdown report and best_cfg.json.

  summarize.py [--work ~/odv-ml-work/sweep3] [--out sweep/RESULTS_search.md]
Choice rule for the winner: highest CONFIRM composite (fresh fold seeds) among the top search configs; recipe B is
confirmed in the same run so the comparison is like for like.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np


def read(p: Path) -> list[dict]:
    return [json.loads(l) for l in p.read_text().splitlines() if l.strip()] if p.exists() else []


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--work", type=Path, default=Path.home() / "odv-ml-work/sweep3")
    ap.add_argument("--out", type=Path, default=Path(__file__).resolve().parent / "RESULTS_search.md")
    a = ap.parse_args()
    led = read(a.work / "ledger.jsonl")
    conf = read(a.work / "confirm.jsonl")
    comp = [r for r in led if r["state"] == "COMPLETE"]
    pr = [r for r in led if r["state"] == "PRUNED"]
    L = [f"# Sweep search summary\n", f"{len(led)} finished trials: {len(comp)} complete, {len(pr)} pruned "
         f"(search CV = 5-fold grouped by doc x 2 fold seeds on TRAIN+VAL; objective = mean(macro-F1, h1-h3 F1)).\n"]
    vals = np.array([r["value"] for r in comp])
    bval = next((r["value"] for r in comp if r["attrs"].get("is_recipe_B") or (r["params"]["num_leaves"] == 15 and r["params"]["max_rounds"] == 48 and r["params"]["feature_set"] == "base" and abs(r["params"]["learning_rate"] - 0.08) < 1e-9)), float("nan"))
    L.append(f"Search composite: recipe B {bval:.4f}; median {np.median(vals):.4f}; best {vals.max():.4f}; "
             f"spread between fold-seed repeats of one config is typically ±{np.mean([abs(r['attrs']['rep_composite'][0]-r['attrs']['rep_composite'][1]) for r in comp])/2:.3f} "
             f"(this is the noise floor for single-repeat comparisons).\n")
    L.append("## Marginals of categorical choices (mean search composite of complete trials)\n\n| choice | value | n | mean | best |\n|---|---|---|---|---|")
    for k in ("feature_set", "max_bin", "bagging_freq"):
        for v in sorted({r["params"][k] for r in comp}, key=str):
            xs = [r["value"] for r in comp if r["params"][k] == v]
            L.append(f"| {k} | {v} | {len(xs)} | {np.mean(xs):.4f} | {np.max(xs):.4f} |")
    L.append("\n## Spearman correlation of each numeric param with the composite (complete trials)\n\n| param | rho |\n|---|---|")
    from scipy.stats import spearmanr  # sklearn dependency
    nums = [k for k, v in comp[0]["params"].items() if isinstance(v, (int, float)) and k != "bagging_freq"]
    rho = sorted(((spearmanr([r["params"][k] for r in comp], vals)[0], k) for k in nums), key=lambda t: -abs(t[0]))
    L += [f"| {k} | {r:+.2f} |" for r, k in rho]
    top = sorted(comp, key=lambda r: -r["value"])[:10]
    L.append("\n## Top 10 by search composite\n\n| trial | composite | macro | head | hlevel | feature_set | leaves | lr | rounds | leaf units |\n|---|---|---|---|---|---|---|---|---|---|")
    for r in top:
        m, p = r["attrs"]["mean"], r["params"]
        L.append(f"| {r['trial']} | {r['value']:.4f} | {m['macro']:.3f} | {m['head']:.3f} | {m['hlevel']:.3f} | {p['feature_set']} | {p['num_leaves']} | {p['learning_rate']:.3f} | {r['attrs']['mean_best_iter']:.0f} | {r['attrs']['leaf_units']} |")
    if conf:
        L.append("\n## Confirmation with fresh fold seeds (winner's-curse guard)\n\n| trial | confirm composite ± sd(reps) | macro | head | hlevel | macro w/o code |\n|---|---|---|---|---|---|")
        conf = sorted(conf, key=lambda r: -r["mean"]["composite"])
        for r in conf:
            m, s = r["mean"], r["sd"]
            tag = "recipe B" if r["trial"] == -1 else str(r["trial"])
            L.append(f"| {tag} | {m['composite']:.4f} ± {s['composite']:.4f} | {m['macro']:.3f} | {m['head']:.3f} | {m['hlevel']:.3f} | {m['macro_nocode']:.3f} |")
        win = next(r for r in conf if r["trial"] != -1)
        (a.work / "best_cfg.json").write_text(json.dumps({k: v for k, v in win["cfg"].items()}, indent=2))
        L.append(f"\nWinner = trial {win['trial']} (best confirm composite among searched configs) -> `best_cfg.json`.")
    a.out.write_text("\n".join(L) + "\n")
    print("\n".join(L))


if __name__ == "__main__":
    main()
