#!/bin/sh
# Round 2 on the audited dataset (v4-audit): train/early-stop on label_audit; TEST scored against label_audit AND frozen label_v3.
PY=~/odv-ml-work/seq/.venv/bin/python
cd "$(dirname "$0")"
R=~/odv-ml-work/seq/runs
L=~/odv-ml-work/seq/sweep_v4.log
while ! grep -q finished ~/odv-ml-work/seq/sweep_r2.log; do sleep 15; done
# weight-quantised scoring of the plateau-trained v3 runs first (cheap, inference only; keeps one GPU process at a time)
for v in r2_text_d96 r2_text_l1d96 r2_text_d128 r2_feat_d96; do
  [ -f $R/${v}_int8/summary.json ] || systemd-run --user --scope -q -p MemoryMax=5G $PY run_quant.py --run $R/$v --modes fp16 int8 >> $L 2>&1
done
COMMON="--data $HOME/odv-ml-work/seq/data_v4.npz --sched plateau --patience 12 --epochs 150 --max-minutes 25 --seeds 1 2 3 4 5"
while read -r name args; do
  [ -f $R/$name/summary.json ] && continue
  systemd-run --user --scope -q -p MemoryMax=5G $PY run.py --name $name $COMMON $args >> $L 2>&1
done <<EOF
v4_text_d96 --arch gru --text --d 96
v4_text_l1d96 --arch gru --text --d 96 --layers 1
v4_text_d128 --arch gru --text --d 128
v4_feat_d96 --arch gru --d 96
v4_text_d96_doctype --arch gru --text --d 96 --doctype
v4_feat_d96_doctype --arch gru --d 96 --doctype
EOF
echo finished >> $L
