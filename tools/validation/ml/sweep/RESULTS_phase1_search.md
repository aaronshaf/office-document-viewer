# Sweep search summary

75 finished trials: 57 complete, 18 pruned (search CV = 5-fold grouped by doc x 2 fold seeds on TRAIN+VAL; objective = mean(macro-F1, h1-h3 F1)).

Search composite: recipe B 0.5678; median 0.5489; best 0.5791; spread between fold-seed repeats of one config is typically ±0.013 (this is the noise floor for single-repeat comparisons).

## Marginals of categorical choices (mean search composite of complete trials)

| choice | value | n | mean | best |
|---|---|---|---|---|
| feature_set | base | 22 | 0.5553 | 0.5774 |
| feature_set | ctx | 10 | 0.5186 | 0.5791 |
| feature_set | ctx+dh | 14 | 0.5192 | 0.5770 |
| feature_set | dh | 11 | 0.5314 | 0.5684 |
| max_bin | 127 | 12 | 0.5214 | 0.5684 |
| max_bin | 255 | 31 | 0.5424 | 0.5774 |
| max_bin | 63 | 14 | 0.5318 | 0.5791 |
| bagging_freq | 0 | 37 | 0.5431 | 0.5791 |
| bagging_freq | 1 | 20 | 0.5211 | 0.5770 |

## Spearman correlation of each numeric param with the composite (complete trials)

| param | rho |
|---|---|
| heading_boost | -0.51 |
| disagree_boost | -0.46 |
| min_gain_to_split | -0.37 |
| doc_norm_alpha | -0.34 |
| bagging_fraction | +0.32 |
| long_doc_w | +0.23 |
| weight_power | -0.21 |
| learning_rate | -0.17 |
| num_leaves | -0.15 |
| max_bin | +0.14 |
| max_rounds | -0.10 |
| lambda_l1 | -0.10 |
| min_data_in_leaf | -0.09 |
| w_arxiv_b2 | -0.08 |
| w_roundtrip | -0.08 |
| lambda_l2 | -0.07 |
| feature_fraction | +0.05 |

## Top 10 by search composite

| trial | composite | macro | head | hlevel | feature_set | leaves | lr | rounds | leaf units |
|---|---|---|---|---|---|---|---|---|---|
| 66 | 0.5791 | 0.474 | 0.693 | 0.684 | ctx | 30 | 0.092 | 41 | 1227 |
| 75 | 0.5774 | 0.480 | 0.706 | 0.674 | base | 14 | 0.068 | 77 | 1076 |
| 69 | 0.5771 | 0.482 | 0.704 | 0.672 | base | 17 | 0.087 | 51 | 861 |
| 44 | 0.5770 | 0.485 | 0.700 | 0.669 | ctx+dh | 24 | 0.108 | 43 | 1027 |
| 78 | 0.5760 | 0.487 | 0.698 | 0.665 | ctx+dh | 14 | 0.083 | 60 | 835 |
| 71 | 0.5731 | 0.469 | 0.697 | 0.677 | base | 14 | 0.107 | 51 | 712 |
| 81 | 0.5710 | 0.474 | 0.712 | 0.668 | base | 16 | 0.079 | 53 | 848 |
| 60 | 0.5687 | 0.471 | 0.702 | 0.666 | base | 21 | 0.064 | 63 | 1325 |
| 88 | 0.5685 | 0.471 | 0.693 | 0.666 | base | 14 | 0.115 | 42 | 590 |
| 80 | 0.5684 | 0.472 | 0.710 | 0.665 | base | 24 | 0.053 | 56 | 1344 |
