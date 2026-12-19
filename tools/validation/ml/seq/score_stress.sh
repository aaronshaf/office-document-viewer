#!/bin/sh
# Score trained runs on the diagnostic sets (PMC stress, numbering-stripped TEST) with the checkpoint's own normalisation. CPU by default
# (the GPU belongs to the training queue): usage score_stress.sh RUN_NAME...   (runs under ~/odv-ml-work/seq3/runs)
PY=~/odv-ml-work/seq/.venv/bin/python
W=~/odv-ml-work/seq3; R=$W/runs
cd "$(dirname "$0")"
for v in "$@"; do
  [ -d $R/${v}_pmc ] || CUDA_VISIBLE_DEVICES= nice -n 19 $PY score_ckpt.py --run $R/$v --data $W/data_pmc.npz --out $R/${v}_pmc --splits 2 > /dev/null
  [ -f $R/${v}_strip/seed1.npz ] && $PY -c "import sys,numpy as np; sys.exit(0 if 'val_lp' in np.load('$R/${v}_strip/seed1.npz').files else 1)" || rm -rf $R/${v}_strip
  [ -d $R/${v}_strip ] || CUDA_VISIBLE_DEVICES= nice -n 19 $PY score_ckpt.py --run $R/$v --data $W/data_v4s_strip.npz --out $R/${v}_strip --splits 1 2 > /dev/null
done
echo scored "$@"
