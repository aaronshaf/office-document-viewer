#!/bin/sh
# Foreground supervisor used by sweep_continue.sh (runs inside the systemd unit): N workers share one Optuna journal.
cd "$(dirname "$0")/.." || exit 1
W=${WORK_DIR:-$HOME/odv-ml-work/sweep3}
export WORK_DIR="$W" OMP_NUM_THREADS=2
mkdir -p "$W"
pgrep -f "[s]weep/study.py worker" >/dev/null || uv run python sweep/study.py cleanup   # orphaned RUNNING trials -> FAIL
for i in $(seq 1 "${N_WORKERS:-5}"); do
  uv run python sweep/study.py worker --worker-id "$i" >> "$W/worker-$i.log" 2>&1 < /dev/null &
done
wait
