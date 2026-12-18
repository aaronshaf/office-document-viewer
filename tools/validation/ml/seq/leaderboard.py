"""Append evaluated sequence-model runs (one line per seed) to ~/odv-ml-work/leaderboard.jsonl (ML-R's format).

  leaderboard.py --data data.npz --dataset corpus-v3 --run runs/NAME [--run ...] [--label-key y] [--note TEXT]
Per-seed TEST metrics use the argmax of the saved log-probs; for v4 data both label columns are reported
(`test` = label_key, `testFrozenV3` when y_v3 exists). Idempotent per (name, seed, datasetVersion).
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from classes import CLASSES, NUM_CLASS  # noqa: E402


def f1s(y, p):
    cm = np.bincount(y * NUM_CLASS + p, minlength=NUM_CLASS**2).reshape(NUM_CLASS, NUM_CLASS)
    sup, pr, tp = cm.sum(1), cm.sum(0), np.diag(cm)
    f = 2 * tp / np.maximum(sup + pr, 1)
    h = slice(1, 7)
    head = 2 * cm[h, h].sum() / max(sup[h].sum() + pr[h].sum(), 1)
    return {"macroF1": float(f[sup > 0].mean()), "headingF1": float(head), "perClassF1": {c: float(f[i]) for i, c in enumerate(CLASSES)}}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", type=Path, required=True)
    ap.add_argument("--dataset", required=True)
    ap.add_argument("--run", type=Path, action="append", required=True)
    ap.add_argument("--label-key", default="y")
    ap.add_argument("--note", default="")
    ap.add_argument("--board", type=Path, default=Path.home() / "odv-ml-work/leaderboard.jsonl")
    a = ap.parse_args()
    d = np.load(a.data)
    sp = d["split"]
    have = set()
    if a.board.exists():
        for l in a.board.read_text().splitlines():
            r = json.loads(l)
            have.add((r["name"], r.get("seed"), r.get("datasetVersion")))
    out = []
    for run in a.run:
        cfg = json.loads((run / "summary.json").read_text()).get("cfg", {}) if (run / "summary.json").exists() else {}
        for f in sorted(run.glob("seed*.npz")):
            seed = int(f.stem[4:])
            if (run.name, seed, a.dataset) in have:
                continue
            z = np.load(f)
            vr, tr = z["val_rows"], z["test_rows"]
            yv = d[a.label_key][vr].astype(int)
            e = {
                "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "name": run.name, "runDir": str(run), "datasetVersion": a.dataset,
                "splitVersion": 3, "recipe": "seq-" + ("bigru" if cfg.get("arch", "gru") == "gru" else cfg.get("arch", "lgb")), "trainSources": "roundtrip,latex",
                "seed": seed, "params": {k: cfg[k] for k in ("arch", "d", "layers", "window", "use_text", "sched", "patience", "doctype") if k in cfg},
                "nTrain": int((sp == 0).sum()), "nVal": int((sp == 1).sum()), "nTest": int((sp == 2).sum()),
                "splitDocs": {s: int(len(np.unique(d["doc"][sp == i]))) for i, s in enumerate(("train", "val", "test"))},
                "val": {"macroF1": f1s(yv, z["val_lp"].astype(np.float32).argmax(1))["macroF1"]},
                "test": f1s(d[a.label_key][tr].astype(int), z["test_lp"].astype(np.float32).argmax(1)), "parityOk": None, "note": a.note,
            }
            if "y_v3" in d.files and a.label_key != "y_v3":
                e["testFrozenV3"] = f1s(d["y_v3"][tr].astype(int), z["test_lp"].astype(np.float32).argmax(1))
            out.append(e)
    with a.board.open("a") as fh:
        for e in out:
            fh.write(json.dumps(e) + "\n")
    print("appended", len(out))


if __name__ == "__main__":
    main()
