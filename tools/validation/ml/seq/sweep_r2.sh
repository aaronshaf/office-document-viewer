#!/bin/sh
# Round 2: train until VAL plateaus (ReduceLROnPlateau + patience 12, <=150 epochs), 5 seeds, one GPU process at a time.
PY=~/odv-ml-work/seq/.venv/bin/python
cd "$(dirname "$0")"
R=~/odv-ml-work/seq/runs
L=~/odv-ml-work/seq/sweep_r2.log
COMMON="--sched plateau --patience 12 --epochs 150 --max-minutes 25 --seeds 1 2 3 4 5"
while read -r name args; do
  [ -f $R/$name/summary.json ] && continue
  systemd-run --user --scope -q -p MemoryMax=5G $PY run.py --name $name $COMMON $args >> $L 2>&1
done <<EOF
r2_text_d96 --arch gru --text --d 96
r2_text_l1d96 --arch gru --text --d 96 --layers 1
r2_text_d128 --arch gru --text --d 128
r2_feat_d96 --arch gru --d 96
EOF
echo finished >> $L
