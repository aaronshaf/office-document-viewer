#!/bin/sh
# Capacity / regularisation / distillation, after sweep.sh. Selection of the final config is by mean VAL macro-F1 only.
PY=~/odv-ml-work/seq/.venv/bin/python
cd "$(dirname "$0")"
R=~/odv-ml-work/seq/runs
L=~/odv-ml-work/seq/sweep3.log
S=~/odv-ml-work/seq/lgb_s42.npz
while ! grep -q finished ~/odv-ml-work/seq/sweep.log; do sleep 10; done
while read -r name args; do
  [ -f $R/$name/summary.json ] && continue
  systemd-run --user --scope -q -p MemoryMax=5G $PY run.py --name $name $args >> $L 2>&1
done <<EOF
gru_text_d64 --arch gru --text --d 64
gru_text_d128 --arch gru --text --d 128
gru_text_1layer --arch gru --text --layers 1
gru_text_drop35 --arch gru --text --drop 0.35
gru_text_kd05 --arch gru --text --stack $S --distill 0.5
gru_feat_kd05 --arch gru --stack $S --distill 0.5
EOF
echo finished >> $L
