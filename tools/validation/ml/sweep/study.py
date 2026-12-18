#!/usr/bin/env python3
"""Optuna (TPE + median pruning) search over LightGBM params and training choices, scored by grouped CV on TRAIN+VAL.

  study.py init                    create the study (journal file) and enqueue recipe B as trial 0
  study.py worker [--trials N]     run trials (start several processes; they share the journal)
  study.py status                  print / refresh status.json
  study.py confirm [--top K]       re-score the top-K search configs + recipe B with FRESH fold seeds (winner's-curse guard)

Everything is resumable: the journal file is the study; rerun `worker` with the same config. See sweep_continue.sh.
TEST is never loaded here.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
import optuna
from optuna.storages import JournalStorage
from optuna.storages.journal import JournalFileBackend

sys.path.insert(0, str(Path(__file__).resolve().parent))
import lib  # noqa: E402

HERE = Path(__file__).resolve().parent
CFG = json.loads(Path(os.path.expanduser(os.environ.get("SWEEP_CONFIG") or str(HERE / "sweep_config.json"))).read_text())
CFG["study_name"] = os.environ.get("STUDY_NAME") or CFG["study_name"]  # e.g. lineRole-sweep3-audited for a re-run on new labels
WORK = Path(os.path.expanduser(os.environ.get("WORK_DIR", CFG["work_dir"])))
CACHE = Path(os.path.expanduser(os.environ.get("CACHE_DIR", str(WORK / "cache") if "WORK_DIR" in os.environ else CFG["cache_dir"])))
lib.LEAF_BUDGET = int(CFG["leaf_budget"])
# recipe B expressed in sweep space (B: 15 leaves, lr .08, min_data 8, ff .85, l2 1, 48 rounds, class power .5, base features)
RECIPE_B = {**lib.DEFAULT_CFG, "patience": 12, "max_rounds": 48}


def storage() -> JournalStorage:
    return JournalStorage(JournalFileBackend(str(WORK / "study.journal")))


def suggest(trial: optuna.Trial) -> dict:
    cfg = {**lib.DEFAULT_CFG, **CFG["fixed"]}
    for name, spec in CFG["space"].items():
        kind = spec[0]
        if kind == "int":
            cfg[name] = trial.suggest_int(name, spec[1], spec[2])
        elif kind == "int_log":
            cfg[name] = trial.suggest_int(name, spec[1], spec[2], log=True)
        elif kind == "float":
            cfg[name] = trial.suggest_float(name, spec[1], spec[2])
        elif kind == "float_log":
            cfg[name] = trial.suggest_float(name, spec[1], spec[2], log=True)
        else:
            cfg[name] = trial.suggest_categorical(name, spec[1])
    return cfg


def clip(p: dict) -> dict:
    """Clip numeric params to the search bounds (Optuna rejects out-of-range enqueued values)."""
    p = dict(p)
    for k, spec in CFG["space"].items():
        if k in p and spec[0] in ("int", "int_log", "float", "float_log"):
            p[k] = type(p[k])(min(max(p[k], spec[1]), spec[2]))
    return p


def b_params() -> dict:
    """Recipe B inside the search space (enqueued as trial 0 so the study always has the incumbent)."""
    keys = CFG["space"].keys()
    p = {k: RECIPE_B[k] for k in keys if k in RECIPE_B}
    p["min_data_in_leaf"] = 8
    p["max_rounds"] = 48
    for k, spec in CFG["space"].items():  # clip to the search bounds (B has lambda_l1 = 0, outside a log range)
        if spec[0] in ("int", "int_log", "float", "float_log"):
            p[k] = min(max(p[k], spec[1]), spec[2])
    return p


def is_recipe_b(params: dict) -> bool:
    return all(abs(params.get(k, 1e9) - v) < 1e-9 for k, v in b_params().items() if isinstance(v, (int, float)))


def ledger_append(rec: dict) -> None:
    line = json.dumps(rec, separators=(",", ":")) + "\n"
    fd = os.open(WORK / "ledger.jsonl", os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
    try:
        os.write(fd, line.encode())
    finally:
        os.close(fd)


def write_status(study: optuna.Study) -> None:
    ts = study.get_trials(deepcopy=False)
    done = [t for t in ts if t.state == optuna.trial.TrialState.COMPLETE]
    pruned = [t for t in ts if t.state == optuna.trial.TrialState.PRUNED]
    run = [t for t in ts if t.state == optuna.trial.TrialState.RUNNING]
    best = max(done, key=lambda t: t.value, default=None)
    t0 = min((t.datetime_start for t in ts if t.datetime_start), default=None)
    st = {"updated": time.strftime("%Y-%m-%dT%H:%M:%S"), "study": study.study_name, "complete": len(done),
          "pruned": len(pruned), "running": len(run), "total_finished": len(done) + len(pruned),
          "best_value": best.value if best else None, "best_trial": best.number if best else None,
          "best_params": best.params if best else None,
          "best_metrics": best.user_attrs.get("mean") if best else None,
          "recipe_B_value": next((t.value for t in done if is_recipe_b(t.params)), None),
          "elapsed_h": round((time.time() - t0.timestamp()) / 3600, 2) if t0 else None}
    tmp = WORK / "status.json.tmp"
    tmp.write_text(json.dumps(st, indent=2))
    tmp.replace(WORK / "status.json")


def make_objective(cache: lib.DatasetCache, worker: str):
    def objective(trial: optuna.Trial) -> float:
        t0 = time.time()
        cfg = suggest(trial)
        if is_recipe_b(trial.params):
            trial.set_user_attr("is_recipe_B", True)

        def report(step: int, v: float) -> None:
            trial.report(v, step)
            if trial.should_prune():
                raise optuna.TrialPruned()

        res = lib.cv_eval(cache, cfg, CFG["search_fold_seeds"], CFG["folds"], report=report)
        for k in ("mean", "sd", "per_class", "rep_composite", "mean_best_iter", "leaf_units"):
            trial.set_user_attr(k, res[k])
        trial.set_user_attr("secs", round(time.time() - t0, 1))
        trial.set_user_attr("worker", worker)
        return res["mean"]["composite"]
    return objective


def cmd_init(_: argparse.Namespace) -> None:
    WORK.mkdir(parents=True, exist_ok=True)
    study = optuna.create_study(study_name=CFG["study_name"], storage=storage(), direction="maximize", load_if_exists=True)
    if not study.trials:
        study.enqueue_trial(b_params(), skip_if_exists=True)
        n = 1
        ws = CFG.get("warm_start")
        if ws:  # phase-1 best regions (complete trials, best first) + recipe B / best with a short-paper page threshold
            led = [json.loads(l) for l in Path(os.path.expanduser(ws["ledger"])).read_text().splitlines() if l.strip()]
            led = sorted((r for r in led if r["state"] == "COMPLETE"), key=lambda r: -r["value"])[: ws["top"]]
            for r in led:
                if is_recipe_b(r["params"]):
                    continue
                study.enqueue_trial(clip({**b_params(), **{k: v for k, v in r["params"].items() if k in CFG["space"]}}))
                n += 1
            for pages, w in ws.get("long_variants", []):
                for base in (b_params(), clip({**b_params(), **{k: v for k, v in led[0]["params"].items() if k in CFG["space"]}})):
                    study.enqueue_trial(clip({**base, "long_pages": pages, "long_doc_w": w}))
                    n += 1
        print(f"created study, enqueued {n} warm-start trials (recipe B first)")
    else:
        print(f"study exists with {len(study.trials)} trials")


def cmd_cleanup(_: argparse.Namespace) -> None:
    """Mark trials left RUNNING by killed workers as FAIL (only call when no worker is alive; sweep_continue.sh does)."""
    study = optuna.load_study(study_name=CFG["study_name"], storage=storage())
    n = 0
    for t in study.get_trials(deepcopy=False):
        if t.state == optuna.trial.TrialState.RUNNING:
            study._storage.set_trial_state_values(t._trial_id, optuna.trial.TrialState.FAIL)
            n += 1
    print(f"marked {n} orphaned RUNNING trials as FAIL")


def cmd_worker(a: argparse.Namespace) -> None:
    optuna.logging.set_verbosity(optuna.logging.WARNING)
    wid = a.worker_id
    sampler = optuna.samplers.TPESampler(multivariate=True, group=False, constant_liar=True,
                                         n_startup_trials=CFG["tpe_startup_trials"], seed=1000 + wid + int(time.time()) % 997)
    pr = CFG["pruner"]
    pruner = optuna.pruners.MedianPruner(n_startup_trials=pr["n_startup_trials"], n_warmup_steps=pr["n_warmup_steps"])
    study = optuna.load_study(study_name=CFG["study_name"], storage=storage(), sampler=sampler, pruner=pruner)
    data = lib.load_trainval(CACHE, f32=True)
    cache = lib.DatasetCache(data, CFG["threads_per_worker"])
    worker = f"w{wid}@{os.uname().nodename}:{os.getpid()}"

    def cb(study: optuna.Study, tr: optuna.trial.FrozenTrial) -> None:
        ledger_append({"trial": tr.number, "state": tr.state.name, "value": tr.value, "params": tr.params,
                       "attrs": {k: v for k, v in tr.user_attrs.items()},
                       "intermediate": tr.intermediate_values, "t_end": time.strftime("%Y-%m-%dT%H:%M:%S")})
        write_status(study)
        n = sum(1 for t in study.get_trials(deepcopy=False) if t.state.is_finished())
        if n >= CFG["max_trials"]:
            study.stop()

    study.optimize(make_objective(cache, worker), n_trials=a.trials, timeout=a.timeout, callbacks=[cb],
                   gc_after_trial=True)


def cmd_status(_: argparse.Namespace) -> None:
    study = optuna.load_study(study_name=CFG["study_name"], storage=storage())
    write_status(study)
    print((WORK / "status.json").read_text())


def _confirm_one(args: tuple[int, dict]) -> dict:
    tid, cfg = args
    data = lib.load_trainval(CACHE, f32=True)
    cache = lib.DatasetCache(data, CFG["threads_per_worker"])
    res = lib.cv_eval(cache, cfg, CFG["confirm_fold_seeds"], CFG["folds"])
    return {"trial": tid, "cfg": cfg, **{k: res[k] for k in ("mean", "sd", "per_class", "rep_composite", "mean_best_iter", "leaf_units")}}


def cmd_confirm(a: argparse.Namespace) -> None:
    from multiprocessing import Pool
    study = optuna.load_study(study_name=CFG["study_name"], storage=storage())
    done = sorted([t for t in study.trials if t.state == optuna.trial.TrialState.COMPLETE], key=lambda t: -t.value)
    jobs = [(-1, {**RECIPE_B})]
    for t in done[: a.top]:
        jobs.append((t.number, {**lib.DEFAULT_CFG, **CFG["fixed"], **t.params}))
    out = WORK / "confirm.jsonl"
    seen = {json.loads(l)["trial"] for l in out.read_text().splitlines()} if out.exists() else set()
    jobs = [j for j in jobs if j[0] not in seen]
    print(f"confirming {len(jobs)} configs with fold seeds {CFG['confirm_fold_seeds']}")
    with Pool(CFG["n_workers"]) as pool:
        for r in pool.imap_unordered(_confirm_one, jobs):
            ledger = {"phase": "confirm", **r}
            with out.open("a") as fh:
                fh.write(json.dumps(ledger) + "\n")
            print(f"trial {r['trial']:>4}: composite {r['mean']['composite']:.4f} ± {r['sd']['composite']:.4f}  "
                  f"macro {r['mean']['macro']:.4f} head {r['mean']['head']:.4f} hlevel {r['mean']['hlevel']:.4f}", flush=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("init").set_defaults(fn=cmd_init)
    w = sub.add_parser("worker")
    w.add_argument("--trials", type=int, default=None)
    w.add_argument("--timeout", type=float, default=None, help="seconds")
    w.add_argument("--worker-id", type=int, default=0)
    w.set_defaults(fn=cmd_worker)
    sub.add_parser("cleanup").set_defaults(fn=cmd_cleanup)
    sub.add_parser("status").set_defaults(fn=cmd_status)
    c = sub.add_parser("confirm")
    c.add_argument("--top", type=int, default=12)
    c.set_defaults(fn=cmd_confirm)
    args = ap.parse_args()
    args.fn(args)
