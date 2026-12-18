#!/bin/sh
# Start or RESUME the line-role sweep. Idempotent: the Optuna journal (study.journal) is the state; finished trials are kept.
#
#   sh sweep/sweep_continue.sh                      # 5 workers x 2 threads, hard-capped by systemd (MemoryMax 5G, 1000% CPU)
#   N_WORKERS=2 MAX_TRIALS=900 sh sweep/sweep_continue.sh
#   WORK_DIR=~/odv-ml-work/sweep4 STUDY_NAME=lineRole-sweep4 DATA=~/odv-ml-work/audited/combined.jsonl \
#     B2_DOCS=~/odv-ml-work/ablate/b2_docs.txt sh sweep/sweep_continue.sh        # fresh study on a re-labelled dataset
#
# MAX_TRIALS (or "max_trials" in sweep_config.json) is the global stop; raise it to extend the study.
# Progress: $WORK_DIR/status.json   Ledger: ledger.jsonl   Logs: worker-N.log   Stop: systemctl --user stop odv-sweep
cd "$(dirname "$0")/.." || exit 1
export WORK_DIR=${WORK_DIR:-$HOME/odv-ml-work/sweep3}
export N_WORKERS=${N_WORKERS:-5}
[ -n "$STUDY_NAME" ] && export STUDY_NAME && SETENV_STUDY="--setenv=STUDY_NAME=$STUDY_NAME"
mkdir -p "$WORK_DIR"
[ -f "$WORK_DIR/cache/trainval.X32.npy" ] || uv run python sweep/build_cache.py --data "${DATA:-$HOME/odv-ml-work/ablate/combined3.jsonl}" \
  --b2-docs "${B2_DOCS:-$HOME/odv-ml-work/ablate/b2_docs.txt}" --out "$WORK_DIR/cache" || exit 1
[ -n "$MAX_TRIALS" ] && sed -i "s/\"max_trials\": [0-9]*/\"max_trials\": $MAX_TRIALS/" sweep/sweep_config.json
uv run python sweep/study.py init
if systemctl --user is-active --quiet odv-sweep; then echo "odv-sweep unit already running (systemctl --user stop odv-sweep to restart)"; exit 0; fi
systemd-run --user --unit=odv-sweep --collect -p MemoryMax=${MEM_MAX:-5000M} -p MemorySwapMax=0 -p CPUQuota=$((N_WORKERS * 200))% \
  --setenv=WORK_DIR --setenv=N_WORKERS $SETENV_STUDY --setenv=PATH="$PATH" \
  sh "$PWD/sweep/sweep_run.sh" && echo "started unit odv-sweep ($N_WORKERS workers); tail $WORK_DIR/worker-1.log"
