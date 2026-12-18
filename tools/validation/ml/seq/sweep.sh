#!/bin/sh
# Sequential ablation queue (one GPU process at a time, RAM-capped; each run is 3 seeds; finished runs are skipped).
PY=~/odv-ml-work/seq/.venv/bin/python
cd "$(dirname "$0")"
R=~/odv-ml-work/seq/runs
L=~/odv-ml-work/seq/sweep.log
S=~/odv-ml-work/seq/lgb_s42.npz
while read -r name args; do
  [ -f $R/$name/summary.json ] && continue
  systemd-run --user --scope -q -p MemoryMax=5G $PY run.py --name $name $args >> $L 2>&1
done <<EOF
gru_feat_L128 --arch gru
gru_text_L128 --arch gru --text
tf_feat_L128 --arch tf
tf_text_L128 --arch tf --text
mlp_feat --arch mlp
mlp_text --arch mlp --text
gru_feat_stack --arch gru --stack $S
gru_text_stack --arch gru --text --stack $S
mlp_feat_stack --arch mlp --stack $S
gru_feat_L64 --arch gru --window 64
gru_feat_L256 --arch gru --window 256
gru_text_L64 --arch gru --text --window 64
gru_text_L256 --arch gru --text --window 256
tf_feat_L64 --arch tf --window 64
tf_feat_L256 --arch tf --window 256
gru_feat_L16 --arch gru --window 16
EOF
echo finished >> $L
