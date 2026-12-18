# Line-role LightGBM sweep (ML-P): noise-aware tuning, phase 1 + 2

Code: `sweep/` (this directory). Data/ledgers/models stay in `~/odv-ml-work/sweep3` (phase 1, v3 labels) and
`~/odv-ml-work/sweep4` (phase 2, audited labels): `ledger.jsonl` (one line per finished trial, with params, per-class F1,
intermediate CV values), `confirm.jsonl`, `status.json`, `study.journal` (the Optuna study), `final/` (3 exported models,
never committed). Small result files committed here: `RESULTS_phase{1,2}_search.md`, `best_cfg.json`, `final_report.json`,
`phase3_report.json`.

## Method

* **Evaluation (selection never sees TEST).** Grouped-by-document 5-fold CV over the splitVersion-3 TRAIN+VAL real docs
  (577 docs: 146 round-trip, 137 arXiv batch 1, 294 arXiv batch 2; synthetic rows are not used by recipe B). Per outer fold:
  held-out fold = score, the next fold = early stopping, the other three = training (60/20/20, the shape of the real
  recipe). Folds are size-stratified; search used fold seeds {11, 12}, **confirmation used fresh seeds {101..104}**.
  Scores are pooled over the 5 folds of a repeat, then averaged over repeats. Reported: macro-F1, level-agnostic heading F1,
  h1-h3 level F1 (mean of the three), macro-F1 without `code`; objective = **composite = mean(macro-F1, h1-h3 F1)**.
* **Search.** Optuna TPE (multivariate, constant-liar for 5 parallel workers sharing a journal) + median pruner (prunes after
  the first full repeat). 19 dimensions: LightGBM (leaves 7-31, min_data_in_leaf, feature_fraction, bagging, L1/L2, lr, rounds
  with early stopping, min_gain, max_bin) and training choices: ctx_/dh_ feature groups on/off (4 sets), class-weight power,
  heading boost, heuristic-disagreement boost ("focal-ish"), corpus weights (round-trip / arXiv b1 / arXiv b2),
  document-length normalisation `(n_lines/1000)^-alpha`, long-document weight with a searchable page threshold (15-80 pages).
  Export size is constrained by construction: `num_leaves * rounds <= 1350` (recipe B = 720 units = 465 KB; 1 MB ~ 1550).
* Recipe B inside the harness is trial 0 (it reproduces `train.py`: TEST macro 0.5351 vs 0.5327 for seed 42; the only
  difference is bin edges computed on TRAIN+VAL). **Pitfall found on the way:** `lgb.Dataset.subset` trained a measurably worse
  model than the same rows with the same bin edges (0.468 vs 0.535 TEST macro-F1 for recipe B); folds are therefore built
  from the raw rows with a shared reference dataset (`lib.DatasetCache`).
* `ctx_*`/`dh_*` are not in the splitVersion-3 dump (batch 2 predates them): `build_cache*.py` derives them for every doc with
  `ctx_features.derive_doc` (family flags are TS-only and absent).
* **Phase 1** (v3 labels, 75 finished trials) was stopped when the audited dataset arrived (ML-N, `v4-audit-2026-12-18`);
  **phase 2** re-ran on `label_audit` (TRAIN+VAL only), warm-started with recipe B, the 14 best phase-1 configs and
  page-threshold variants (19 enqueued trials), 184 finished trials (110 complete, 74 pruned). 259 trials in total.

## Search results (CV, TRAIN+VAL)

* Noise floor: the same config scored on two fold seeds differs by about +-0.010..0.013 composite (confirm sd over repeats
  0.010-0.018). Differences below ~0.02 between single trials are not meaningful, which is why the top configs were
  re-scored with fresh seeds.
* Phase 1 (v3 labels): recipe B 0.568, best 0.579 (+0.011 = within the noise floor). `ctx_`/`dh_` did not help
  (marginal means base 0.555 vs ctx 0.519 / dh 0.531 / both 0.519); class tilting hurt (Spearman heading_boost -0.51,
  disagree_boost -0.46). Consistent with the README's earlier ablations: nothing robust to gain on v3 labels.
* Phase 2 (audited labels): recipe B 0.596, best 0.626. **Confirmation with fresh fold seeds** (top 12 vs B, 4 repeats):

| config | confirm composite | macro | heading | h1-h3 | macro w/o code |
|---|---|---|---|---|---|
| recipe B | 0.601 +- 0.010 | 0.521 | 0.764 | 0.680 | 0.519 |
| 12 best searched configs | 0.616 - 0.631 (all > B) | 0.534-0.546 | 0.767-0.797 | 0.699-0.716 | 0.536-0.550 |
| **winner = trial 169** | **0.631 +- 0.018** | 0.546 | 0.797 | 0.716 | 0.550 |

  The whole top cluster is flat, which is the "robust region" the coordinator asked for: `ctx+dh` features in 12 of 12;
  num_leaves 15-18, lr 0.058-0.084, 70-99 rounds (~80 used), min_data_in_leaf 6-13, feature_fraction 0.84-0.94,
  bagging_fraction ~0.85-0.95 with bagging_freq 0, lambda_l2 0.2-5.8, lambda_l1 0.01-0.8, min_gain 0.01-0.09, max_bin 255,
  class-weight power 0.39-0.60 (B: 0.5), heading_boost 1.0-1.2 and disagree_boost 1.0-1.25 (i.e. ~no tilt), corpus weights
  round-trip 0.8-1.0 / arXiv-b2 0.9-1.4, doc-length alpha 0.12-0.33, long_doc_w 1.2-1.8 above 52-68 pages.
  Adaptive sampling biases the per-value marginals in `RESULTS_phase2_search.md` (TPE concentrates on good regions); read
  them as a sanity check, not as effect sizes. Unlike phase 1, `ctx+dh` helps on the audited labels (all top configs;
  `base` best 0.601): a hypothesis, not tested, is that the audit's chapter-level / colour-leak fixes made the neighbour and
  document-histogram signals learnable.
* **Document type (ML-N's hypothesis: short papers < 25 pages train better, long docs hurt h2).** Not supported here.
  Enqueued paired trials: recipe B with long_pages 25 and long-doc weight 0.3 / 0.1: 0.595 / 0.594 vs 0.596 for B itself
  (weight 1); the best phase-1 config at 60 pages / weight 0.32: 0.604, at 25 pages / weight 0.3 / 0.1: 0.600 / 0.589
  (no weight-1 twin of that config was run): no gain from down-weighting. TPE preferred *up*-weighting long docs
  (long_doc_w Spearman +0.47; of 83 `ctx+dh` trials only 7 had w < 1.1, mean 0.576 vs 0.613 for w >= 1.1). Long docs are simply
  harder (CV composite 0.59 for >= 25 pages vs 0.71 below).

## Phase 3: seed ensemble and per-type models (frozen winner config, fresh fold seeds 201-203, paired doc bootstrap vs single)

| variant | macro | heading | h1-h3 | composite | composite delta vs single [95% CI] |
|---|---|---|---|---|---|
| single model | 0.551 | 0.801 | 0.723 | 0.637 +- 0.015 | - |
| mean of 3 seeds | 0.555 | 0.800 | 0.724 | 0.640 | +0.003 [-0.003, +0.008] ns |
| two models, pages >= 25 / < 25 | 0.536 | 0.802 | 0.725 | 0.630 | -0.007 [-0.022, +0.006] ns (macro -0.015 sig) |
| two models, pages >= 54 / < 54 | 0.543 | 0.791 | 0.723 | 0.633 | -0.004 [-0.015, +0.005] ns |

A seed ensemble is a cheap +0.003 (and it would triple the export, so not useful under a 1 MB cap); separate thesis/paper
models are neutral to harmful (they cost the long-document model training data: long-doc composite 0.59 -> 0.57). Neither is worth it.

## Final: one TEST evaluation of the frozen config (splitVersion-3 TEST, 169 docs)

Both sides trained on `label_audit` TRAIN, early-stopped on VAL, 3 seeds (42, 1, 2). **NEW** = trial 169 config
(`best_cfg.json`); **B** = recipe B retrained on the same audited labels. Paired document bootstrap (1,000 resamples of the 169 TEST
docs; metric = mean over the 3 seeds per resample). Seed sd is only 0.001-0.017 (NEW 0.002-0.009), so the CIs are almost entirely
document-sampling noise. Exports: 931,795 / 954,399 / 954,485 bytes (< 1 MB), parity PASS on all three
(max |dp| 2.3e-9 over 12k sampled TEST/VAL/TRAIN rows; `meta.schemaVersion` 3 because of ctx_/dh_).

Scored against the **frozen v3 TEST labels (lead)**:

| TEST (169 docs) | B (audit-trained) | NEW | delta [95% CI] |
|---|---|---|---|
| macro-F1 | 0.518 | 0.493 | -0.025 [-0.042, +0.035] ns |
| macro-F1 w/o `code` | 0.504 | 0.527 | +0.023 [+0.011, +0.038] **sig** |
| heading F1 (any level) | 0.674 | 0.713 | +0.039 [+0.015, +0.067] **sig** |
| h1-h3 level F1 | 0.601 | 0.636 | +0.034 [+0.002, +0.067] **sig** |
| composite | 0.560 | 0.564 | +0.005 [-0.014, +0.043] ns |

Against the shipped recipe-B models (v3-trained, runs3/B3_s42,1,2) on the same labels: heading +0.047 [+0.020, +0.080] sig,
h1-h3 +0.013 ns, macro -0.034 ns, composite -0.010 ns. Against **audited TEST labels**: heading +0.042 [+0.018, +0.070] sig,
h1-h3 +0.043 [+0.011, +0.078] sig, macro w/o code +0.028 sig, composite +0.017 [-0.002, +0.050] ns, macro -0.009 ns.
Subsets (v3 labels): original 91 docs - nothing but macro w/o code (+0.024) is significant (heading +0.030 ns, composite
-0.007 ns); the 78 batch-2 docs - heading +0.045, h1-h3 +0.049, composite +0.031 (all sig). Per class (v3 labels, 169 docs,
B -> NEW): h1 .498 -> .578, h2 .664 -> .688, h4 .422 -> .513, list_item .599 -> .648, caption .314 -> .357, other .396 -> .421,
h3/table_cell/formula unchanged, h5 .169 -> .144, **code .696 -> .043**.

**Reading (honest).** (1) Heading detection and level assignment improve beyond the document-bootstrap CI on the full
TEST, on both label sets, and the same sign holds on every subset; CV predicted +0.03 composite. (2) The *composite and
macro-F1 do not clear their CIs*, because `code` collapses on TEST in all three seeds: TEST `code` is essentially one 18 pt
document (1.5k of its ~1.55k lines), the new model calls it body, recipe B gets it right; without `code`, macro-F1 is
+0.023 (sig). In CV `code` F1 is ~0.5 for B and for every searched config, so the selection objective could not see this
single-document failure - it is one document, i.e. a risk signal, not a measured effect size. (3) Not promoted: no release,
`runtimeActive` stays false. (4) CIs are +-0.03..0.06; any further claim (per-class, subsets) is exploratory.

## Resuming / phase 2b

`sweep_continue.sh` resumes the audited study (journal is the state; see the header of the script). A phase 2b was left running
after the push to grow the study from 184 towards 500 trials. It is **not** part of the numbers above (the config was frozen and
TEST was used once); if it finds a better region, re-confirm with new fold seeds and re-run `final_eval.py` only for the final
candidate. Suggested next step for the objective: add a guard on `code` (or report macro w/o `code`) because of (2).

Note: master has since gained splitVersion 4/5 (PMC batches). Everything above is splitVersion 3 / `v4-audit-2026-12-18`
(TEST comparability with the earlier README tables); to redo the sweep on a newer dataset build a cache with
`build_cache_v4.py` from the new parquet and start a new study with `WORK_DIR=... PARQUET=... sh sweep/sweep_continue.sh`
(the warm start reads the phase-1/2 ledgers named in `sweep_config_v4.json`).
