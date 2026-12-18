# Sweep search summary

184 finished trials: 110 complete, 74 pruned (search CV = 5-fold grouped by doc x 2 fold seeds on TRAIN+VAL; objective = mean(macro-F1, h1-h3 F1)).

Search composite: recipe B 0.5956; median 0.6108; best 0.6257; spread between fold-seed repeats of one config is typically ±0.010 (this is the noise floor for single-repeat comparisons).

## Marginals of categorical choices (mean search composite of complete trials)

| choice | value | n | mean | best |
|---|---|---|---|---|
| feature_set | base | 15 | 0.5642 | 0.6014 |
| feature_set | ctx | 8 | 0.5684 | 0.6039 |
| feature_set | ctx+dh | 83 | 0.6098 | 0.6257 |
| feature_set | dh | 4 | 0.5673 | 0.5862 |
| max_bin | 127 | 6 | 0.5261 | 0.5993 |
| max_bin | 255 | 93 | 0.6079 | 0.6257 |
| max_bin | 63 | 11 | 0.5643 | 0.6049 |
| bagging_freq | 0 | 100 | 0.6051 | 0.6257 |
| bagging_freq | 1 | 10 | 0.5384 | 0.6049 |

## Spearman correlation of each numeric param with the composite (complete trials)

| param | rho |
|---|---|
| feature_fraction | +0.51 |
| max_bin | +0.50 |
| long_doc_w | +0.47 |
| lambda_l2 | +0.46 |
| disagree_boost | -0.34 |
| learning_rate | -0.26 |
| heading_boost | -0.26 |
| w_roundtrip | -0.26 |
| lambda_l1 | +0.23 |
| min_data_in_leaf | -0.21 |
| max_rounds | +0.17 |
| weight_power | -0.17 |
| w_arxiv_b2 | +0.11 |
| min_gain_to_split | -0.10 |
| num_leaves | -0.10 |
| bagging_fraction | +0.07 |
| doc_norm_alpha | -0.06 |
| long_pages | +0.02 |

## Top 10 by search composite

| trial | composite | macro | head | hlevel | feature_set | leaves | lr | rounds | leaf units |
|---|---|---|---|---|---|---|---|---|---|
| 169 | 0.6257 | 0.546 | 0.790 | 0.705 | ctx+dh | 16 | 0.063 | 81 | 1300 |
| 162 | 0.6238 | 0.546 | 0.786 | 0.701 | ctx+dh | 17 | 0.084 | 69 | 1167 |
| 178 | 0.6237 | 0.544 | 0.786 | 0.703 | ctx+dh | 18 | 0.081 | 65 | 1175 |
| 159 | 0.6222 | 0.544 | 0.778 | 0.700 | ctx+dh | 17 | 0.061 | 75 | 1278 |
| 176 | 0.6218 | 0.543 | 0.785 | 0.701 | ctx+dh | 17 | 0.062 | 76 | 1285 |
| 155 | 0.6214 | 0.542 | 0.784 | 0.701 | ctx+dh | 16 | 0.075 | 72 | 1147 |
| 149 | 0.6214 | 0.544 | 0.785 | 0.699 | ctx+dh | 16 | 0.058 | 79 | 1265 |
| 138 | 0.6213 | 0.543 | 0.786 | 0.700 | ctx+dh | 15 | 0.065 | 77 | 1153 |
| 163 | 0.6211 | 0.542 | 0.785 | 0.701 | ctx+dh | 16 | 0.065 | 78 | 1244 |
| 180 | 0.6209 | 0.542 | 0.785 | 0.700 | ctx+dh | 16 | 0.062 | 69 | 1104 |

## Confirmation with fresh fold seeds (winner's-curse guard)

| trial | confirm composite ± sd(reps) | macro | head | hlevel | macro w/o code |
|---|---|---|---|---|---|
| 169 | 0.6309 ± 0.0182 | 0.546 | 0.797 | 0.716 | 0.550 |
| 162 | 0.6277 ± 0.0177 | 0.543 | 0.788 | 0.713 | 0.546 |
| 176 | 0.6267 ± 0.0138 | 0.545 | 0.787 | 0.708 | 0.543 |
| 155 | 0.6265 ± 0.0169 | 0.542 | 0.785 | 0.711 | 0.542 |
| 159 | 0.6260 ± 0.0186 | 0.543 | 0.783 | 0.709 | 0.542 |
| 149 | 0.6259 ± 0.0144 | 0.546 | 0.789 | 0.706 | 0.545 |
| 178 | 0.6253 ± 0.0165 | 0.541 | 0.784 | 0.710 | 0.544 |
| 163 | 0.6245 ± 0.0175 | 0.542 | 0.789 | 0.707 | 0.545 |
| 138 | 0.6233 ± 0.0168 | 0.543 | 0.783 | 0.703 | 0.544 |
| 180 | 0.6222 ± 0.0105 | 0.542 | 0.783 | 0.702 | 0.541 |
| 115 | 0.6195 ± 0.0172 | 0.537 | 0.767 | 0.702 | 0.536 |
| 168 | 0.6164 ± 0.0123 | 0.534 | 0.779 | 0.699 | 0.536 |
| recipe B | 0.6007 ± 0.0098 | 0.521 | 0.764 | 0.680 | 0.519 |

Winner = trial 169 (best confirm composite among searched configs) -> `best_cfg.json`.
