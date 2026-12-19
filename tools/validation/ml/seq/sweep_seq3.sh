#!/bin/sh
# seq3: numbering-robust sequence models on splits-v4 (real TRAIN only). One GPU process at a time; 5 seeds; plateau schedule.
#   usage: sweep_seq3.sh PHASE        (phase1: d128 on frozen v3 labels; phase2: 1-layer d96; phase3: audited labels)
PY=~/odv-ml-work/seq/.venv/bin/python
cd "$(dirname "$0")"
W=~/odv-ml-work/seq3; R=$W/runs; L=$W/sweep_$1.log
COMMON="--data $W/data_v4s.npz --out $R --sched plateau --patience 12 --epochs 150 --max-minutes 25 --seeds 1 2 3 4 5 --arch gru --text"
run() { name=$1; shift; [ -f $R/$name/summary.json ] && return; systemd-run --user --scope -q -p MemoryMax=5G $PY run.py --name $name $COMMON "$@" >> $L 2>&1; }
case $1 in
phase1)
  run s3_d128_base --d 128
  run s3_d128_strip50 --d 128 --strip 0.5
  run s3_d128_strip50_up3 --d 128 --strip 0.5 --up-unnum 3
  run s3_d128_numdrop30 --d 128 --numdrop 0.3
  run s3_d128_rel --d 128 --relsize
  run s3_d128_strip50_up3_rel --d 128 --strip 0.5 --up-unnum 3 --relsize ;;
phase2)
  run s3_l1d96_base --d 96 --layers 1
  run s3_l1d96_strip50 --d 96 --layers 1 --strip 0.5
  run s3_l1d96_strip50_up3 --d 96 --layers 1 --strip 0.5 --up-unnum 3
  run s3_l1d96_strip50_up3_rel --d 96 --layers 1 --strip 0.5 --up-unnum 3 --relsize ;;
phase2b)
  run s3_l1d96_numdrop30 --d 96 --layers 1 --numdrop 0.3 ;;
phase3)
  run s3a_d128_base --d 128 --y-key y_audit
  run s3a_d128_numdrop30 --d 128 --y-key y_audit --numdrop 0.3
  run s3a_d128_strip50 --d 128 --y-key y_audit --strip 0.5
  run s3a_l1d96_base --d 96 --layers 1 --y-key y_audit
  run s3a_l1d96_numdrop30 --d 96 --layers 1 --y-key y_audit --numdrop 0.3
  run s3a_l1d96_strip50 --d 96 --layers 1 --y-key y_audit --strip 0.5 ;;
phase4)
  [ -f $R/oof_hard.npz ] || systemd-run --user --scope -q -p MemoryMax=5G $PY oof_hard.py --data $W/data_v4s.npz --out $R/oof_hard.npz >> $L 2>&1
  run s3_d128_hard3 --d 128 --hard $R/oof_hard.npz --hard-w 3
  run s3_d128_hard3_strip50 --d 128 --hard $R/oof_hard.npz --hard-w 3 --strip 0.5
  run s3_l1d96_hard3 --d 96 --layers 1 --hard $R/oof_hard.npz --hard-w 3 ;;
esac
echo "$1 finished" >> $L
