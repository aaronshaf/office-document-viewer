#!/bin/sh
# Regenerates every table of the round-3 README section into results/seq3/ from ~/odv-ml-work/seq3 (runs, npz, ckpts: never committed).
PY=~/odv-ml-work/seq/.venv/bin/python
W=~/odv-ml-work/seq3; O=$W/runs; D=$W/data_v4s.npz
cd "$(dirname "$0")"; mkdir -p results/seq3
B3=$(ls ~/odv-ml-work/ablate/runs3/B3_s*/model.txt | paste -sd,)
GB="--gbdt B3_shipped_recipe_v3train=$B3 --gbdt B_v4_train=$(ls $O/lgb_B_v4s/seed*.txt | paste -sd,)"
SHIP="--sys shipped_d128=$O/ship_r2_text_d128_v4s --sys shipped_l1d96=$O/ship_r2_text_l1d96_v4s"
V3="$SHIP --sys d128_base=$O/s3_d128_base --sys d128_strip50=$O/s3_d128_strip50 --sys d128_strip50_up3=$O/s3_d128_strip50_up3 --sys d128_numdrop30=$O/s3_d128_numdrop30 \
 --sys d128_rel=$O/s3_d128_rel --sys d128_strip50_up3_rel=$O/s3_d128_strip50_up3_rel --sys d128_hard3=$O/s3_d128_hard3 --sys d128_hard3_strip50=$O/s3_d128_hard3_strip50 \
 --sys l1d96_base=$O/s3_l1d96_base --sys l1d96_strip50=$O/s3_l1d96_strip50 --sys l1d96_strip50_up3=$O/s3_l1d96_strip50_up3 --sys l1d96_numdrop30=$O/s3_l1d96_numdrop30 \
 --sys l1d96_strip50_up3_rel=$O/s3_l1d96_strip50_up3_rel --sys l1d96_hard3=$O/s3_l1d96_hard3"
AUD="--sys a_d128_base=$O/s3a_d128_base --sys a_d128_numdrop30=$O/s3a_d128_numdrop30 --sys a_d128_strip50=$O/s3a_d128_strip50 \
 --sys a_l1d96_base=$O/s3a_l1d96_base --sys a_l1d96_numdrop30=$O/s3a_l1d96_numdrop30 --sys a_l1d96_strip50=$O/s3a_l1d96_strip50"
C=macro,head,hlevel,f1_h1,f1_h2,f1_h3,unnum_rec,unnum_prec,unnum_f1,num_rec,num_f1,pol_anyhead_f1,pol_unnum_rec
# keep only runs that exist
only() { for a in "$@"; do case "$a" in --sys) ;; *) d=${a#*=}; [ -d "$d" ] && printf '%s %s ' --sys "$a";; esac; done; }
for sub in v4 v3 orig91 b3; do
  for lk in y; do
    $PY eval_seq3.py --data $D --subset $sub --label-key $lk --heuristic $GB $(only $SHIP) $(only ${V3#*$SHIP}) $(only $AUD) --boot 1000 --ref shipped_d128 --cols $C \
      --md results/seq3/test_${sub}_vs_shipped.md --json-out results/seq3/test_${sub}_vs_shipped.json > /dev/null
    $PY eval_seq3.py --data $D --subset $sub --label-key $lk $GB $(only $SHIP) $(only ${V3#*$SHIP}) $(only $AUD) --boot 1000 --ref B_v4_train --cols $C \
      --md results/seq3/test_${sub}_vs_gbdt.md > /dev/null
  done
done
$PY eval_seq3.py --data $D --subset v4 --label-key y_audit $GB $(only $SHIP) $(only ${V3#*$SHIP}) $(only $AUD) --boot 1000 --ref shipped_d128 --cols $C --md results/seq3/test_v4_auditlabels_vs_shipped.md > /dev/null
$PY eval_seq3.py --data $D --split 1 --heuristic $(only $SHIP) $(only ${V3#*$SHIP}) --boot 200 --cols macro,head,unnum_rec,unnum_prec,unnum_f1,pol_anyhead_f1,pol_unnum_f1 --md results/seq3/val_v4.md > /dev/null
echo regenerated
