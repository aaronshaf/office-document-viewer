#!/bin/sh
# Start or RESUME a line-role sweep. Idempotent: the Optuna journal (study.journal) is the state; finished trials are kept.
#
#   Phase 1 (v3 labels, jsonl dump):  sh sweep/sweep_continue.sh
#   Phase 2 (audited v4 parquet; warm-started from the phase-1 ledger; this is the default config now):
#       sh sweep/sweep_continue.sh            # == WORK_DIR=~/odv-ml-work/sweep4 SWEEP_CONFIG=sweep/sweep_config_v4.json ...
#   Phase 1 resume: WORK_DIR=~/odv-ml-work/sweep3 SWEEP_CONFIG=sweep/sweep_config.json DATA=~/odv-ml-work/ablate/combined3.jsonl sh sweep/sweep_continue.sh
#
# Knobs: N_WORKERS (5), MEM_MAX (5000M, hard cgroup cap), MAX_TRIALS (global stop; raise it to extend the study),
#        PARQUET / DATA (+ B2_DOCS) only used to build the cache on first run.
# Progress: $WORK_DIR/status.json   Ledger: ledger.jsonl   Logs: worker-N.log   Stop: systemctl --user stop odv-sweep
# After a study: `uv run python sweep/study.py confirm` (fresh fold seeds), `sweep/summarize.py`, `sweep/phase3.py`, `sweep/final_eval.py`.
cd "$(dirname "$0")/.." || exit 1
export WORK_DIR=${WORK_DIR:-$HOME/odv-ml-work/sweep4}
export SWEEP_CONFIG=${SWEEP_CONFIG:-$PWD/sweep/sweep_config_v4.json}
case "$SWEEP_CONFIG" in /*) ;; *) SWEEP_CONFIG=$PWD/$SWEEP_CONFIG; export SWEEP_CONFIG;; esac
export N_WORKERS=${N_WORKERS:-5}
mkdir -p "$WORK_DIR"
if [ ! -f "$WORK_DIR/cache/trainval.X32.npy" ]; then
  if [ -n "$DATA" ]; then
    uv run python sweep/build_cache.py --data "$DATA" --b2-docs "${B2_DOCS:-$HOME/odv-ml-work/ablate/b2_docs.txt}" --out "$WORK_DIR/cache" || exit 1
  else
    uv run --with pyarrow python sweep/build_cache_v4.py --parquet "${PARQUET:-$HOME/odv-ml-work/datasets/v4-audit-2026-12-18/lines.parquet}" \
      --b2-docs "${B2_DOCS:-$HOME/odv-ml-work/ablate/b2_docs.txt}" --out "$WORK_DIR/cache" || exit 1
  fi
fi
[ -n "$MAX_TRIALS" ] && sed -i "s/\"max_trials\": [0-9]*/\"max_trials\": $MAX_TRIALS/" "$SWEEP_CONFIG"
uv run python sweep/study.py init
if systemctl --user is-active --quiet odv-sweep; then echo "odv-sweep unit already running (systemctl --user stop odv-sweep to restart)"; exit 0; fi
systemd-run --user --unit=odv-sweep --collect -p MemoryMax=${MEM_MAX:-5000M} -p MemorySwapMax=0 -p CPUQuota=$((N_WORKERS * 200))% \
  --setenv=WORK_DIR --setenv=SWEEP_CONFIG --setenv=N_WORKERS --setenv=PATH="$PATH" \
  sh "$PWD/sweep/sweep_run.sh" && echo "started unit odv-sweep ($N_WORKERS workers); tail $WORK_DIR/worker-1.log"
