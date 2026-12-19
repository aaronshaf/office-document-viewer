# Document-as-sequence line-role models (ML-O)

Question: the LightGBM model B classifies every line on its own, and neighbour features (`ml/headfeat`) did not help
trees. Does a small model that reads the **whole document as a sequence of lines** do better?

Answer (splitVersion 3, same TEST as recipe B): **yes, clearly, and mostly because of context + a char-CNN over the line
text; the per-line numeric features alone with context are already significantly better than B.** A 0.3-0.5M parameter
BiGRU (0.6-1.1 MB fp16) takes macro-F1 from 0.527 to 0.63 (169 docs) and level-agnostic heading F1 from 0.666 to 0.74.
Not wired into the viewer; nothing is published. **Round 2 (plateau training, int8, lexical-GBDT comparison, `other`-free views, audited labels, input contract) is at the end of this file.**

Everything here is outside the LightGBM pipeline: scripts only, data/weights live in `~/odv-ml-work/seq/` (never committed).

## Files

| file | role |
|---|---|
| `prep.py` | streams `combined3.jsonl` once -> `data.npz` (real rows only, same filter as recipe B: `--train-sources roundtrip,latex`, `^outline_` dropped, 68 features, first 48 chars of text) |
| `seqlib.py` | data on the GPU, window sampler, `SeqNet` (BiGRU / Transformer / per-line MLP, optional char-CNN), trainer (early stop on VAL macro-F1) |
| `run.py` | train one config for N seeds, saves VAL/TEST log-probs + checkpoint |
| `lgb_scores.py` | LightGBM recipe-B scores: 5-fold document-grouped OOF on TRAIN, full-TRAIN model on VAL/TEST (for stacking / distillation) |
| `evaluate.py` | paired document-level bootstrap vs the *official* B3 LightGBM models (`runs3/B3_s{42,1,2}/model.txt`), seed-averaged, 169 and original-91 TEST |
| `decode.py`, `decode_eval.py` | Viterbi decoding with label-transition PMI (alpha picked on VAL) |
| `export.py`, `gru_infer.mjs`, `make_parity_fixture.py`, `fixtures/seq-parity.json` | fp16 blob + manifest, ONNX, numpy reference, dependency-free JS port + parity fixture |
| `sweep.sh`, `sweep3.sh`, `ablation_table.py`, `perclass.py` | the ablation queue and table builders |
| `test_seq.py` | window coverage / Viterbi / metric / numpy-vs-torch GRU tests |

```bash
cd tools/validation/ml/seq
uv venv ~/odv-ml-work/seq/.venv && uv pip install --python ~/odv-ml-work/seq/.venv/bin/python \
  torch numpy scikit-learn lightgbm onnx onnxruntime onnxscript          # torch 2.16 + CUDA 13.2 wheel from PyPI
PY=~/odv-ml-work/seq/.venv/bin/python
$PY prep.py --data $W/ablate/combined3.jsonl --feature-names $W/ablate/runs3/B3_s42/metrics.json --out $W/seq/data.npz
$PY lgb_scores.py --data $W/seq/data.npz --out $W/seq/lgb_s42.npz --seed 42        # reproduces B3_s42: VAL 0.496 / TEST 0.533
$PY run.py --name gru_text_d128 --arch gru --text --d 128                          # 3 seeds, ~1.5 min each on the 4070 Ti SUPER
$PY evaluate.py --data $W/seq/data.npz --baseline-models $W/ablate/runs3/B3_s{42,1,2}/model.txt --sys gru_text_d128=$W/seq/runs/gru_text_d128 --boot 1000
$PY test_seq.py && node gru_infer.mjs --check fixtures/seq-parity.json
```

## Model

Input per line = the dump's 68 numeric features (the *same columns* as B, standardised on TRAIN: log1p on non-negative
columns with max > 30, z-score, clip to +-6, NaN -> 0 plus a missing flag per column that has NaNs in TRAIN) **plus two
cheap structure flags** that are not in the dump columns (this line starts a page / next line starts a page; known at
inference). Optional text = char-CNN (256-char embedding, kernels 3 and 5, 48 filters each, max-pool, first 48 chars of
the line). Then `Linear -> LayerNorm -> GELU -> 2-layer BiGRU (width d) -> LayerNorm -> Linear(15)`.
Window = `L` consecutive lines of one document (pages are concatenated; the page flags mark boundaries); training windows
get a random phase every epoch, inference slides windows with stride `L/2` and blends log-probs with a triangular weight.
Loss = cross-entropy with the same class weights as B (`(n/(K*count))^0.5`). AdamW 2e-3, one-cycle, <= 40 epochs, early
stop (patience 8) on **VAL** macro-F1. The Transformer is 3 pre-norm layers (d=96, 4 heads) behind a depthwise conv for
local position. Epoch ~1-3 s (features only) / 3-5 s (+text) on the GPU; everything (features, chars, windows) lives on the
GPU, so there is no dataloader; process RSS ~1.2 GB.

Protocol: TRAIN = 421 real docs, VAL = 156 (early stopping + variant selection **only**), TEST = 169 docs / 226,511
lines (also the original 91 docs via `splits-v2.json`). 3 seeds per variant; B = the three official `B3_s*` models
(48 trees, 0.527 +- 0.018 macro-F1, reproduces the README). Bootstrap: 1,000 document resamples, same resample for every
system, metric = mean over a system's 3 seeds, delta = paired difference to B (`*`/**sig** = 95% interval excludes 0).
TEST numbers are shown for all 22 variants as an ablation; the *final* variant was fixed from VAL beforehand.

## Results

### Final variant (picked on VAL): BiGRU + char-CNN, d=128, L=128, 538k params

| TEST | metric | heuristic | LightGBM B | final | final - B [95% CI] |
|---|---|---|---|---|---|
| 169 docs | macro-F1 | 0.284 | 0.527 +- 0.018 | **0.633 +- 0.008** | +0.106 sig |
| 169 docs | heading F1 (any level) | 0.662 | 0.666 +- 0.006 | **0.739 +- 0.013** | +0.073 sig |
| 169 docs | h1-h3 mean F1 | 0.454 | 0.622 +- 0.003 | **0.695 +- 0.017** | +0.072 sig |
| orig 91 docs | macro-F1 | 0.349 | 0.537 +- 0.025 | **0.656 +- 0.010** | +0.119 sig |
| orig 91 docs | heading F1 (any level) | 0.668 | 0.627 +- 0.008 | **0.676 +- 0.026** | +0.049 **ns** |
| orig 91 docs | h1-h3 mean F1 | 0.477 | 0.557 +- 0.004 | **0.610 +- 0.022** | +0.053 sig |

(Exact intervals: `evaluate.py` output, e.g. 169-doc macro-F1 delta [+0.075, +0.128], heading [+0.039, +0.113], h1-h3
[+0.032, +0.115]; 91-doc macro [+0.058, +0.141], heading [-0.011, +0.104], h1-h3 [+0.004, +0.104].)
The default config without the width bump (d=96, 315k params) is 0.624 / 0.725 / 0.677 on 169 docs and 0.639 / 0.672 /
0.601 on 91; all of d=96/128 and 1 layer are inside each other's seed noise (sd 0.01-0.03).

Per class, 169 docs (F1; delta vs B with paired bootstrap):

| class | heuristic | LightGBM B | final d=128 (delta vs B) | d=96 (delta vs B) | features-only d=96 (delta vs B) |
|---|---|---|---|---|---|
| body | 0.650 | 0.800 | 0.845 (+0.045 sig) | 0.843 (+0.044 sig) | 0.819 (+0.019 sig) |
| h1 | 0.382 | 0.515 | 0.548 (+0.033 ns) | 0.561 (+0.047 ns) | 0.557 (+0.042 ns) |
| h2 | 0.527 | 0.671 | 0.774 (+0.103 sig) | 0.739 (+0.068 sig) | 0.719 (+0.048 sig) |
| h3 | 0.452 | 0.682 | 0.762 (+0.081 sig) | 0.732 (+0.051 sig) | 0.735 (+0.053 sig) |
| h4 | 0.165 | 0.457 | 0.606 (+0.149 sig) | 0.570 (+0.113 ns) | 0.580 (+0.123 sig) |
| h5 | 0.000 | 0.183 | 0.143 (-0.040 ns) | 0.176 (-0.007 ns) | 0.170 (-0.013 ns) |
| list_item | 0.530 | 0.584 | 0.615 (+0.030 ns) | 0.625 (+0.041 sig) | 0.616 (+0.031 ns) |
| caption | 0.012 | 0.385 | 0.615 (+0.230 sig) | 0.586 (+0.202 sig) | 0.506 (+0.122 sig) |
| footnote | 0.442 | 0.637 | 0.681 (+0.043 sig) | 0.679 (+0.042 sig) | 0.678 (+0.041 sig) |
| artifact | 0.180 | 0.754 | 0.808 (+0.053 sig) | 0.812 (+0.058 sig) | 0.766 (+0.012 ns) |
| table_cell | 0.000 | 0.363 | 0.540 (+0.176 sig) | 0.529 (+0.165 sig) | 0.494 (+0.131 sig) |
| formula | 0.000 | 0.258 | 0.447 (+0.189 sig) | 0.439 (+0.182 sig) | 0.274 (+0.017 ns) |
| other | 0.000 | 0.474 | 0.644 (+0.169 sig) | 0.633 (+0.159 sig) | 0.506 (+0.032 sig) |
| code | 0.633 | 0.617 | 0.835 (+0.218 ns) | 0.810 (+0.194 ns) | 0.824 (+0.207 ns) |

`code` is 1-2 TEST documents (see the main README) and `h5` is ~370 lines: ignore both. The orig-91 per-class table has the
same shape (`caption` +0.26 sig, `table_cell` +0.18 sig, `formula` +0.26 sig, `other` +0.19 sig, `h2` +0.065 sig, `h3`
+0.072 sig, `h1` +0.02 ns, `list_item` -0.008 ns).

### Ablation (3 seeds each, mean; delta vs B in parentheses, `*` = paired-bootstrap interval excludes 0)

| system | params | VAL macro | TEST-169 macro | heading | h1-h3 | list_item | table_cell | TEST-91 macro | heading | h1-h3 |
|---|---|---|---|---|---|---|---|---|---|---|
| heuristic | - | - | 0.284 | 0.662 | 0.454 | 0.530 | 0.000 | 0.349 | 0.668 | 0.477 |
| LightGBM B | 720 trees, 0.48 MB | 0.496 | 0.527 +-0.018 | 0.666 +-0.006 | 0.622 +-0.003 | 0.584 +-0.004 | 0.363 +-0.012 | 0.537 +-0.025 | 0.627 +-0.008 | 0.557 +-0.004 |
| per-line MLP, features (no context) | 20k | 0.485 | 0.530 (+0.003) | 0.682 (+0.016) | 0.615 (-0.008) | 0.575 (-0.010) | 0.379 (+0.015) | 0.541 (+0.004) | 0.613 (-0.014) | 0.534 (-0.023) |
| per-line MLP, + text | 44k | 0.538 | 0.568 (+0.041*) | 0.690 (+0.024) | 0.636 (+0.014) | 0.614 (+0.030) | 0.450 (+0.087*) | 0.557 (+0.020) | 0.598 (-0.029) | 0.534 (-0.024) |
| GRU features-only, L=16 | 291k | 0.549 | 0.578 (+0.051*) | 0.708 (+0.042*) | 0.648 (+0.026) | 0.587 (+0.003) | 0.460 (+0.097*) | 0.594 (+0.058) | 0.639 (+0.012) | 0.559 (+0.002) |
| GRU features-only, L=64 | 291k | 0.554 | 0.588 (+0.061*) | 0.718 (+0.052*) | 0.676 (+0.054*) | 0.608 (+0.024) | 0.484 (+0.121*) | 0.611 (+0.074*) | 0.657 (+0.030) | 0.590 (+0.033*) |
| GRU features-only, L=128 | 291k | 0.562 | 0.589 (+0.062*) | 0.711 (+0.045*) | 0.670 (+0.048*) | 0.616 (+0.031) | 0.494 (+0.131*) | 0.617 (+0.080*) | 0.646 (+0.019) | 0.588 (+0.030) |
| GRU features-only, L=256 | 291k | 0.555 | 0.571 (+0.044*) | 0.701 (+0.035*) | 0.662 (+0.040*) | 0.637 (+0.052*) | 0.486 (+0.123*) | 0.585 (+0.048) | 0.635 (+0.008) | 0.581 (+0.024) |
| GRU + text, L=64 | 315k | 0.620 | 0.626 (+0.099*) | 0.703 (+0.037) | 0.659 (+0.037*) | 0.662 (+0.078) | 0.530 (+0.167*) | 0.631 (+0.094*) | 0.614 (-0.013) | 0.580 (+0.022) |
| GRU + text, L=128 (d=96) | 315k | 0.617 | 0.624 (+0.097*) | 0.725 (+0.059*) | 0.677 (+0.055*) | 0.625 (+0.041*) | 0.529 (+0.165*) | 0.639 (+0.102*) | 0.672 (+0.045*) | 0.601 (+0.044*) |
| GRU + text, L=256 | 315k | 0.620 | 0.623 (+0.096*) | 0.733 (+0.067*) | 0.678 (+0.055*) | 0.629 (+0.045) | 0.528 (+0.165*) | 0.628 (+0.091*) | 0.671 (+0.044) | 0.598 (+0.040) |
| Transformer features-only, L=128 | 160k | 0.539 | 0.560 (+0.033*) | 0.681 (+0.015) | 0.645 (+0.023) | 0.609 (+0.025) | 0.491 (+0.128*) | 0.579 (+0.042) | 0.617 (-0.011) | 0.591 (+0.034) |
| Transformer + text, L=128 | 185k | 0.593 | 0.604 (+0.077*) | 0.728 (+0.062*) | 0.682 (+0.060*) | 0.623 (+0.039) | 0.523 (+0.160*) | 0.614 (+0.077*) | 0.677 (+0.050*) | 0.614 (+0.056*) |
| GRU + text, d=64 | 154k | 0.604 | 0.618 (+0.091*) | 0.715 (+0.049*) | 0.657 (+0.035) | 0.634 (+0.050*) | 0.536 (+0.172*) | 0.626 (+0.089*) | 0.635 (+0.008) | 0.571 (+0.014) |
| **GRU + text, d=128 (final)** | 538k | **0.624** | 0.633 (+0.106*) | 0.739 (+0.073*) | 0.695 (+0.072*) | 0.615 (+0.030) | 0.540 (+0.176*) | 0.656 (+0.119*) | 0.676 (+0.049) | 0.610 (+0.053*) |
| GRU + text, 1 layer | 148k | 0.610 | 0.634 (+0.107*) | 0.750 (+0.084*) | 0.703 (+0.080*) | 0.644 (+0.060*) | 0.525 (+0.162*) | 0.642 (+0.105*) | 0.692 (+0.065*) | 0.620 (+0.063*) |
| GRU + text, dropout 0.35 | 315k | 0.608 | 0.619 (+0.092*) | 0.698 (+0.032) | 0.641 (+0.019) | 0.630 (+0.046*) | 0.548 (+0.185*) | 0.626 (+0.089) | 0.599 (-0.028) | 0.564 (+0.007) |
| stacking: GRU features + LGB OOF scores | 292k | 0.564 | 0.592 (+0.065*) | 0.701 (+0.035*) | 0.650 (+0.028) | 0.619 (+0.034) | 0.493 (+0.129*) | 0.616 (+0.079*) | 0.628 (+0.001) | 0.575 (+0.018) |
| stacking: GRU + text + LGB OOF scores | 317k | 0.623 | 0.638 (+0.111*) | 0.740 (+0.074*) | 0.687 (+0.065*) | 0.681 (+0.096*) | 0.512 (+0.149*) | 0.644 (+0.107*) | 0.672 (+0.045) | 0.609 (+0.052*) |
| stacking: per-line MLP + LGB scores | 21k | 0.497 | 0.533 (+0.006) | 0.679 (+0.013) | 0.620 (-0.003) | 0.582 (-0.002) | 0.385 (+0.022) | 0.545 (+0.008) | 0.603 (-0.024) | 0.550 (-0.007) |
| distil. from LGB (soft-target weight 0.5), GRU features | 291k | 0.564 | 0.596 (+0.069*) | 0.726 (+0.060*) | 0.688 (+0.065*) | 0.626 (+0.041*) | 0.477 (+0.114*) | 0.618 (+0.081*) | 0.672 (+0.045*) | 0.597 (+0.040*) |
| distil. from LGB (0.5), GRU + text | 315k | 0.599 | 0.619 (+0.092*) | 0.713 (+0.047*) | 0.658 (+0.036*) | 0.617 (+0.033*) | 0.502 (+0.139*) | 0.633 (+0.096*) | 0.636 (+0.009) | 0.563 (+0.005) |

(`Transformer` L=64/256 variants are in the JSON logs, 0.563 / 0.564 macro; same picture.)

What the ablation says (honest reading):

1. **Context is the main effect, not the network family.** The per-line MLP (no context) is exactly B (0.530 vs 0.527):
   a neural net per se buys nothing. Direct paired bootstrap (169 docs, `results/direct_pairs.txt`): adding sequence context
   with the same features, MLP -> GRU, is **+0.059 macro [+0.030, +0.081]**, heading +0.029 [+0.007, +0.054],
   h1-h3 +0.055 [+0.027, +0.088], `table_cell` +0.116; with text, MLP -> GRU is +0.056 macro [+0.033, +0.070], heading
   +0.035 [+0.005, +0.074]. The neighbour features that did not help trees (prev/next size, gaps) are probably too local; the
   GRU sees the heading structure of the whole window.
2. **Text is the second effect.** Direct paired: +0.039 macro for the MLP [+0.029, +0.051], +0.035 for the GRU [+0.023,
   +0.048], +0.044 for the Transformer; the effect on level-agnostic heading F1 is small and not significant for MLP/GRU
   (+0.008 / +0.014). It is where `formula`, `other`, `caption`, `artifact` and `list_item` come from. **Caveat: B has no text
   features**, so "text vs B" is not a like-for-like comparison. The fair LightGBM comparator is a lexical-feature model,
   which is a different thread (`ml/textfeat`); the MLP+text row is the closest apples-to-apples ablation we have for text alone.
3. **GRU >= Transformer** at this size and data volume (0.624 vs 0.604 with text, paired -0.020 [-0.034, -0.008]; 0.589 vs 0.560 without, paired -0.029 [-0.048, -0.016]); both beat B.
4. **Window length barely matters** between 64 and 256 lines (within seed noise); 16 lines is slightly worse (0.578 vs 0.589
   features-only); with text 64/128/256 are indistinguishable. One page of context already carries most of the gain.
5. **Stacking LightGBM scores adds at most a marginal gain.** GRU+text with LGB OOF scores as extra inputs vs the same
   GRU without: +0.014 macro [+0.001, +0.023] and +0.014 heading [+0.002, +0.026] (borderline significant, on 169 docs; the
   orig-91 heading delta straddles 0), `table_cell` -0.017; features-only GRU: +0.003 macro, ns. For +0.014 the model would have
   to run the 720 trees as well, so we do not recommend it. **Distilling LightGBM into the GRU** (soft-target weight 0.5; teacher
   = OOF scores, not an input) does not help the text model (-0.005 macro, ns) and is noise for the feature-only one (+0.007 ns).
   B is a weaker teacher than the student.
6. **Constrained decoding does not help.** Viterbi with train-label transition PMI (`decode.py`, alpha chosen per seed on
   VAL): VAL picks alpha 0 / 0.1 / 0.1 and TEST moves by -0.003 .. 0.000 for the final model (alpha 0 for `d=96`); larger alpha hurts
   monotonically. The BiGRU has already learned the transitions. A hard "no skipped heading level" constraint was not tried
   (the heading-cluster post-processing of `headfeat` was significantly harmful, which argues against it).
7. **Heading F1 (level-agnostic)** goes up +0.05 to +0.08 on the 169-doc TEST (sig for most GRU variants) but is
   only +0.045 on the 91 originals with intervals that straddle 0 for several variants (final: [-0.011, +0.104]); the
   level-aware h1-h3 F1 improves significantly on both (+0.05..+0.07). `h1` itself stays noisy (sd up to 0.15 across seeds).
8. **Seed noise on text models is larger than on B** (heading F1 sd 0.01-0.05); do not read differences below ~0.02 between
   text variants. 1-layer d=96 (148k params, 0.634 / 0.750) is not worse than the final one on TEST, but VAL put it lower
   (0.610 vs 0.624), so by the protocol it is not "the winner"; as a deployable candidate it is the smallest one and equally good.
9. Several runs hit the 40-epoch cap while VAL was still creeping up (e.g. d=128 seeds 2 and 3), so absolute numbers are
   slightly pessimistic.
10. Possible dataset artefact worth knowing: 22.5% of lines are `other` because the dump labeler could not match them to
    the ground truth, and those lines come in contiguous runs (figures, math, tables). A sequence model can learn those
    runs, which inflates `other`/`formula`/`table_cell` relative to what a perfectly labelled corpus would show. The heading
    classes are not affected by that mechanism, and they also improve.

## Exportability (no viewer wiring)

Final model, seed 1 (`export.py`): **538,223 parameters = 1.08 MB fp16 (2.15 MB fp32, ~0.54 MB if int8-quantised)**; the
d=96 model is 315k params = 0.63 MB fp16; the 1-layer d=96 variant is 148k = 0.30 MB fp16. All under the 1 MB class of the
GBDT export (0.48 MB). Features (87 inputs after missing flags and page flags) + char vocabulary (254 chars) + normalisation
constants go in `manifest.json` (written by `export.py`).

- **ONNX**: `export.py` writes `model.onnx` (opset 17, dynamic batch and length; 2.16 MB). onnxruntime reproduces torch to
  4.8e-6 (max abs log-prob). Browser runtime options: `onnxruntime-web` (WASM backend; the runtime itself is several MB, so
  it is heavier than the model).
- **Hand-written JS path (recommended)**: the network is only matmul + GRU gates + a 2-kernel char-CNN; `gru_infer.mjs` is a
  dependency-free port (fp16 -> fp32 decode, GELU via an erf approximation). Parity: JS vs the numpy reference 8e-7 on the
  committed random-weight fixture `fixtures/seq-parity.json` (15 KB, `node gru_infer.mjs --check ...`); numpy reference
  with the fp16 weights vs torch fp32 on real TEST lines: argmax agreement 563/563, max |log-prob diff| 4e-3.
  The unoptimised JS (Node, single thread, Float32Array) takes **1.2 ms/line** for the final model, ~2.4 ms/line with the
  50%-overlap windows, i.e. ~2.4 s per 1,000 lines (a 20-page document) and ~12 s for 5,000 lines; run in a Worker, chunk
  per document, stride 128 (no overlap) halves it, and the char-CNN (~40% of the FLOPs) could be dropped for the
  features-only model (0.59 macro, 0.29M params) or cached per distinct line text. WASM-SIMD / WebGPU would be the next step
  and are not needed to be usable.
- Features the model needs at inference that the viewer already has: the 68 `lineFeatures.ts` columns (outline_* excluded)
  and the page boundary of each line; chars are the first 48 code points of the line text. No external vocabularies.
- Not done: int8 quantisation experiments, TS inference module, hybrid-policy interaction, model-status entry, release publish.

## Recommendation

A sequence model is worth pursuing as the next line-role model: +0.10 macro-F1 and +0.07 heading F1 (169 docs) and +0.12
macro-F1 / +0.05 heading F1 (91 docs) over the retrained B, significant in the paired document bootstrap for macro and for
level-aware h1-h3 F1, with 0.3-1.1 MB of weights and a feasible hand-written JS inference path. Before adopting it:
(a) compare against a LightGBM model with lexical features (the text confound), (b) decide the text contract (first 48 chars)
and add the page flag to `lineFeatures.ts`/inference, (c) re-check the label-noise/`other` mechanism above on a freshly
labelled TEST, (d) pick between d=96 1-layer (0.3 MB) and d=128 2-layer (1.1 MB) with more seeds. Hybrid heuristic thresholds
were not re-tuned for the sequence model.


---

# Round 2 (ML-O2): plateau training, int8, lexical GBDT, `other`-free views, audited labels, deployment spec

All numbers: 5 seeds per sequence variant, TRAIN until VAL plateaus (`--sched plateau`: lr halves when VAL macro-F1 stalls for 4
epochs, stop after 12 epochs without improvement, <= 150 epochs, <= 25 min; typical 30-50 epochs, none hit a cap), selection on
VAL only, TEST scored once per variant, paired document bootstrap (1,000 resamples, same resample for every system, seed-mean
per resample). Tables: `results/*.md`. Appended to `~/odv-ml-work/leaderboard.jsonl` (66 per-seed lines: datasets `corpus-v3`
and `v4-audit-2026-12-18`).

## 1. Plateau training, 5 seeds, size/quality trade-off (VAL picks)

| variant | params | VAL macro (5 seeds) | TEST-169 macro / heading / h1-h3 | TEST-91 macro / heading | v4-audit VAL |
|---|---|---|---|---|---|
| features-only GRU d=96 | 291k | 0.564 +- 0.007 | 0.596 / 0.724 / 0.693 | 0.620 / 0.674 | 0.547 |
| +text, 1 layer, d=96 | 148k | 0.617 +- 0.003 | 0.630 / 0.744 / 0.695 | 0.637 / 0.690 | 0.603 |
| +text, 2 layers, d=96 | 315k | 0.627 +- 0.003 | 0.636 / 0.752 / 0.700 | 0.645 / 0.701 | 0.604 |
| **+text, 2 layers, d=128 (VAL pick)** | 538k | **0.633 +- 0.004** | **0.638 / 0.762 / 0.715** | **0.649 / 0.708** | **0.606** |
| LightGBM B (3 seeds) | 0.48 MB | 0.496 | 0.527 / 0.666 / 0.622 | 0.537 / 0.627 | - |

Vs the old 40-epoch cap (round 1): d=96 text 0.624 -> 0.636, d=128 0.633 -> 0.638 macro on 169 docs (the "pessimism" was
about +0.005..0.012). VAL ranks d=128 > d=96 > 1-layer on the v3 labels (gaps 0.006 / 0.010 vs a seed sd of 0.003-0.004) and on the audited
labels (0.606 / 0.604 / 0.603: indistinguishable). On TEST the audited-label gap d=128 vs 1-layer is +0.007 [-0.003, +0.013] ns
(`results/v4_pairs.txt`); on v3 labels it is +0.008 macro and +0.018 heading. **Trade-off: take d=128 (int8 0.55 MB) because
VAL says so and it meets the 0.6 MB budget; the 1-layer d=96 (int8 0.15 MB, 0.25 ms/line) is the "free" fallback losing
~0.01 macro on v3 labels and ~0 on audited labels.**

## 2. Quantisation (weight-only, TEST scored with the quantised weights)

`quant.py` (int8: symmetric, per-output-row fp16 scale for every >= 2-D tensor, biases/LayerNorm fp16; fp16: all tensors),
`run_quant.py` (scores the dequantised model with the same sliding-window inference). 5 seeds, mean:

| variant | fp32 TEST macro | fp16 | int8 | file (fp16 / int8) | argmax agreement with fp32 (fp16 / int8) |
|---|---|---|---|---|---|
| +text d=128 2-layer | 0.6383 | 0.6382 | 0.6383 | 1.08 MB / **0.55 MB** | 99.99% / 99.71% |
| +text d=96 2-layer | 0.6356 | 0.6356 | 0.6357 | 0.63 MB / 0.32 MB | 99.99% / 99.69% |
| +text d=96 1-layer | 0.6296 | 0.6296 | 0.6296 | 0.30 MB / 0.15 MB | 99.99% / 99.66% |
| features-only d=96 | 0.5961 | 0.5961 | 0.5960 | 0.58 MB / 0.30 MB | - |

Degradation is |delta macro-F1| <= 0.0002, heading/h1-h3/per-class identical to 3 decimals in the paired tables
(`seq_text_d128_int8` vs `_fp16` rows in `results/r2_tables.md`): target (<= 0.6 MB, <= 0.01 loss) met with room to spare; the
0.3% of lines that flip are near-ties. `gru_infer.mjs` decodes `f16` / `f32` / `i8` tensors (`manifest.tensors[k].dtype`, scales
at `scaleOffset`); parity vs the quantised torch model: **1.2e-5 max abs log-prob, 128/128 argmax on a real TEST window of the
d=128 int8 model** (`window_parity.py` + `node gru_infer.mjs --check-window <dir> <window.json>`; the window file holds corpus
text so it stays in `~/odv-ml-work/seq/`), and committed random-weight fixtures for both formats (`fixtures/seq-parity.json`,
`seq-parity-int8.json`, 9e-7). The char-CNN is evaluated as a precomputed embedding x conv lookup table (exact), which cut
the JS cost from 1.15 to 0.54 ms/line (d=128).

## 3. The fair text comparison: lexical-feature LightGBM

ML-Q's `ml/textfeat` runs were not finished when this was run (only the lex-free `base_s*` retrains exist), so I trained a
**minimal lexical LightGBM myself**: recipe B (same params, class weights, early stop on VAL macro-F1) on the 68 B features +
the 31 `lex_*` columns of ML-Q's `combined3-lex-v4.jsonl` (`lgb_lex.py`, seeds 42/1/2, best iteration 68-72; VAL 0.55, TEST
0.585-0.592). Rows/splits are identical (`y`, `doc`, `split` arrays equal to `data.npz`). Paired vs this lexical GBDT
(`results/lexref_tables.md`; * = 95% interval excludes 0):

| TEST | system | macro-F1 | heading F1 | h1-h3 | list_item | caption | footnote |
|---|---|---|---|---|---|---|---|
| 169 docs | lexical LightGBM | 0.587 | 0.683 | 0.671 | 0.623 | 0.393 | 0.661 |
| 169 docs | **features-only GRU (d=96)** | 0.596 (+0.009) | 0.724 (+0.041) | 0.693 (+0.022) | 0.628 (+0.005) | 0.527 (+0.134*) | 0.684 (+0.024) |
| 169 docs | +text GRU d=128 | 0.638 (+0.051*) | 0.762 (+0.078*) | 0.715 (+0.044*) | 0.650 (+0.027) | 0.613 (+0.220*) | 0.678 (+0.017) |
| 91 orig | lexical LightGBM | 0.585 | 0.658 | 0.599 | 0.782 | 0.387 | 0.815 |
| 91 orig | features-only GRU | 0.620 (+0.036*) | 0.674 (+0.017) | 0.616 (+0.016) | 0.767 (-0.015) | 0.583 (+0.196*) | 0.858 (+0.043) |
| 91 orig | +text GRU d=128 | 0.649 (+0.064*) | 0.708 (+0.051*) | 0.633 (+0.033) | 0.766 (-0.016) | 0.654 (+0.267*) | 0.764 (-0.051) |

Reading: **lexical text features explain about half of the round-1 gain** (B 0.527 -> lexical GBDT 0.587 macro, +0.060 sig;
heading +0.017 ns; h1-h3 +0.049 sig; list_item +0.039 sig). With the same *non-text* features the sequence context then adds
only +0.009 macro on the 169-doc TEST (ns) / +0.036 (sig) on the 91 originals, +0.041 heading (ns); in the `clean`/`core` views (section 4)
+0.022 / +0.015 macro, both sig. So **context alone, beyond a lexical GBDT, is a modest/borderline effect on macro-F1 and heading F1
(the point estimates are positive everywhere but mostly inside the interval), but a large, significant one on `caption`
(+0.13..+0.20)**. The full model (context + char-CNN text) is significantly better than the lexical GBDT: +0.05 macro, +0.078
heading F1 (169 docs; +0.064 / +0.051 on the 91, all sig). The char-CNN sees much more of the line (first 48 chars) than 31 hand
features, and the GRU lets neighbouring lines vote on it; those two cannot be separated with the data here (no lexical-GBDT +
neighbour-lexical features run). A neighbour-feature + lexical GBDT would be the logical last row.

## 4. Results without `other` / unmatched lines (`--view clean`, `--view core`)

`clean` drops lines whose ground-truth label is `other` and lines the dump labeler could not match (matched = 0); `core`
additionally drops true `table_cell` and `formula` lines (the macro-F1 is then over body, h1-h6, list_item, caption, footnote,
artifact, code only). Predictions of `other`/`table_cell`/`formula` on kept lines still count as errors.
TEST-169 (full tables in `results/r2_tables.md`, also 91 docs):

| view (lines) | system | macro-F1 | heading F1 | h1-h3 | list_item | caption | footnote |
|---|---|---|---|---|---|---|---|
| all (226,511) | LightGBM B | 0.527 | 0.666 | 0.622 | 0.584 | 0.385 | 0.637 |
| all | lexical LightGBM | 0.587 (+0.060*) | 0.683 (+0.017) | 0.671 (+0.049*) | 0.623 (+0.039*) | 0.393 (+0.008) | 0.661 (+0.023*) |
| all | GRU+text d=128 | 0.638 (+0.111*) | 0.762 (+0.096*) | 0.715 (+0.092*) | 0.650 (+0.066*) | 0.613 (+0.229*) | 0.678 (+0.040*) |
| clean (175,899) | LightGBM B | 0.587 | 0.716 | 0.661 | 0.670 | 0.429 | 0.747 |
| clean | lexical LightGBM | 0.630 (+0.043) | 0.719 (+0.003) | 0.701 (+0.040*) | 0.715 (+0.045*) | 0.433 (+0.004) | 0.758 (+0.011) |
| clean | GRU+text d=128 | 0.672 (+0.085*) | 0.782 (+0.066*) | 0.733 (+0.071*) | 0.729 (+0.059*) | 0.656 (+0.227*) | 0.753 (+0.006) |
| core (161,568) | LightGBM B | 0.637 | 0.732 | 0.675 | 0.672 | 0.435 | 0.750 |
| core | lexical LightGBM | 0.681 (+0.045) | 0.746 (+0.014) | 0.720 (+0.046*) | 0.717 (+0.045*) | 0.450 (+0.014) | 0.762 (+0.012) |
| core | GRU+text d=128 | 0.705 (+0.069*) | 0.789 (+0.057*) | 0.744 (+0.069*) | 0.735 (+0.063*) | 0.670 (+0.234*) | 0.754 (+0.004) |

Reading: removing the unmatched-`other` effect shrinks the macro gain vs B from +0.111 to +0.069 (core) but it stays significant,
and the heading gain barely moves (+0.096 -> +0.057 level-agnostic, +0.092 -> +0.069 h1-h3, still sig): **the heading and
list_item/caption improvements are not an `other`-run artefact**. `footnote` gains vanish in the clean views (0.006/0.004, ns);
the all-view footnote gain was partly label structure. On the 91 originals the same picture (see `results/r2_tables.md`).

## 5. Audited labels (v4-audit-2026-12-18) and a document-type variant

`prep_v4.py` builds the npz from `lines.parquet` (identical rows/order/features/splits as `data.npz`: `y_v3 == y`, features equal
to 4e-6); `y` = `label_audit`. Training and early stopping on audited labels (VAL), 5 seeds; TEST scored against audited and
against **frozen v3** labels (lead with the frozen ones for fairness; ML-N: audited labels only differ on arXiv, 9.4% of lines).
The LightGBM reference is recipe B retrained on the audited labels (`runs/v4_lgb_B`, 3 seeds; B3 v3-trained models are in the table
for the frozen-label view). Paired vs `v4_lgb_B` (`results/v4_tables.md`):

| TEST labels | system | macro-F1 | heading F1 | h1-h3 | list_item | caption | footnote |
|---|---|---|---|---|---|---|---|
| frozen v3 | B (trained on v3) | 0.526 | 0.666 | 0.622 | 0.584 | 0.385 | 0.637 |
| frozen v3 | B (trained on audit) | 0.521 | 0.684 | 0.616 | 0.611 | 0.320 | 0.643 |
| frozen v3 | GRU features-only d=96 | 0.572 (+0.051*) | 0.706 (+0.022*) | 0.645 (+0.029*) | 0.684 (+0.073*) | 0.477 (+0.158*) | 0.690 (+0.047*) |
| frozen v3 | GRU+text d=128 (VAL pick) | 0.608 (+0.087*) | 0.722 (+0.038*) | 0.657 (+0.041*) | 0.677 (+0.066) | 0.500 (+0.181*) | 0.678 (+0.035*) |
| frozen v3, clean view | B (audit) | 0.585 | 0.732 | 0.655 | 0.744 | 0.375 | 0.747 |
| frozen v3, clean view | GRU+text d=128 | 0.663 (+0.079*) | 0.768 (+0.035*) | 0.692 (+0.037) | 0.813 (+0.069) | 0.570 (+0.195*) | 0.762 (+0.015) |
| audited | B (trained on audit) | 0.512 | 0.750 | 0.645 | 0.683 | 0.497 | 0.634 |
| audited | GRU features-only d=96 | 0.560 (+0.048*) | 0.775 (+0.025*) | 0.676 (+0.031*) | 0.767 (+0.084*) | 0.716 (+0.219*) | 0.681 (+0.046*) |
| audited | GRU+text d=128 (VAL pick) | 0.600 (+0.088*) | 0.798 (+0.048*) | 0.705 (+0.061*) | 0.765 (+0.082*) | 0.747 (+0.250*) | 0.669 (+0.034*) |

* The sequence advantage over LightGBM **replicates on audited training labels** (macro +0.087 on frozen v3, +0.088 on audited; heading
  +0.038 / +0.048, all sig). It is a bit smaller on headings than with v3 training (+0.096) because the audited model is trained
  for another label convention.
* Training on audited labels does **not** improve the frozen-v3 score of the sequence model: d=128 gets 0.608 macro / 0.722 heading
  on frozen labels vs 0.638 / 0.762 when trained on v3 labels (the change is the label convention in arXiv headings; the audited TEST
  numbers are not comparable to the v3 ones, partly circular as ML-N warned).
* **Document-type variant** (`--doctype`: paper < 25 pages / report 25-100 / thesis-book > 100 flags from `doc_pageCount`, which is
  already a standardised feature): no benefit. d=96 text: 0.599 vs 0.590 macro (+0.008 [-0.003, +0.014] ns), heading +0.001, VAL
  0.6045 vs 0.6035; features-only d=96: **-0.008** [-0.015, -0.001] sig, VAL 0.541 vs 0.547. A flag the model can already infer from
  `doc_pageCount`/`doc_columnCount` carries no new information; not adopted.

## 6. Input contract (what a runtime must produce per line)

Inference unit = one document, lines in the order of `analysis.pageLines` flattened page-major, i.e. the dump order
(`doc, page, line`). Per line `i`:

1. **Numeric features, 68 columns** = the `features` of the dump (`lineFeatures.ts` schema v3 columns, `outline_*` excluded),
   ordered by name (`manifest.norm.featureNames`). `null` -> NaN. Preprocessing, all parameters in `manifest.norm`
   (fitted on TRAIN lines only):
   * columns in `logCols` (non-negative with TRAIN max > 30, e.g. `charCount`, `wordCount`, `doc_pageCount`): `x = log1p(x)`;
   * `z = clip((x - mean[c]) / std[c], -6, 6)`; NaN -> 0 (the standardised mean);
   * `miss`: one 0/1 flag per column in `missCols` (columns with any NaN in TRAIN), 1 when the raw value was null.
2. **Page flags** (2): `newPage[i]` = 1 if line `i` is the first line of the document or its page differs from line `i-1`;
   `nextNewPage[i]` = `newPage[i+1]` (1 for the last line).
3. (Only for `--doctype` models) 3 flags from the raw `doc_pageCount`: `< 25`, `25..100`, `> 100`. Not used by the final model.
4. Network input vector = `[z (68), miss (len(missCols)), newPage, nextNewPage]`; for d=128 this is 87 numbers.
5. **Text ids** (48): the dump's `text` field, first 48 Unicode **code points** (not UTF-16 units; code points >= 65536 map to
   unk), no case folding, no normalisation beyond what the dump wrote; `id = manifest.norm.chars.indexOf(ch) + 2`, unknown = 1,
   padding (lines shorter than 48) = 0. The vocabulary is the 254 most frequent TRAIN characters with count >= 5.
6. **Windows**: length 128, stride 64, the first window starts 64 lines before the document so every line is covered twice
   (`predict_logits`); windows never cross documents (hang-over is masked); per-line log-probs are blended with weight
   `max(0.05, 1 - |j - 63.5| / 65)` for position `j` in the window and renormalised by the weight sum.
7. Output: 15 log-probs in `classes.py` order; role = argmax. No hybrid thresholds, no Viterbi (does not help).

Anything else that changes the lines (hyphen joins, header/footer removal, table lines consumed by the table detector) changes
the sequence the model sees; the training sequences are the dump's lines after the pipeline's table detector (`consumedSpanIds`),
so the runtime must feed the same post-detector lines (that is what `hybridLineRoles` already does for the GBDT).

## 7. Deployment design note

`packages/pdf-a11y/SEQUENCE_MODEL.md` (design only, nothing wired): the model is a second role provider next to
`hybridLineRoles` (same `roles[page][line]` shape, so `applyLineRoleModel`'s demote / re-level / guarded-promote step is reused),
loaded like `remoteModel.ts` from a manifest + `weights.int8.bin` asset with sha256/size checks, run in a Worker with an abort
budget, falling back to the heuristic on any error. Measured (Node, single thread, `Float32Array`, int8 weights decoded to fp32 at
load, chars via lookup table): **0.54 ms/line (d=128), 0.48 (d=96), 0.25 (1-layer d=96)** -> 0.54 s per 1,000 lines without window
overlap, ~1.1 s with the shipped stride-64 blend; WASM-SIMD would plausibly give 3-4x (estimate, not measured).

## Reproduction (round 2)

```bash
$PY prep.py --data $W/textfeat/combined3-lex-v4.jsonl --out $W/seq/data_lex.npz              # lexical dump -> npz
$PY lgb_lex.py --data $W/seq/data_lex.npz --out $W/seq/runs/lgb_lex                          # lexical LightGBM, 3 seeds
$PY prep_v4.py --out $W/seq/data_v4.npz                                                      # audited dataset
./sweep_r2.sh && ./sweep_v4.sh                                                               # plateau runs; v3 then v4 (+ run_quant.py)
$PY evaluate.py --data $W/seq/data.npz --view {all,clean,core} --label-key {y,y_v3} ...      # paired bootstraps
$PY leaderboard.py --data ... --dataset ... --run runs/NAME                                  # append to leaderboard.jsonl
$PY window_parity.py --ckpt runs/NAME/seed1.pt --mode int8 --data $W/seq/data.npz --out DIR && node gru_infer.mjs --check-window DIR DIR/window.json
```

## Round 3 (ML-O3): numbering-robust sequence models on splitVersion 4

**Why.** The shipped opt-in BiGRU+text model (round 2, d=128) demotes real UNNUMBERED headings in real PDFs (`pdfjs-canvas-vectors` 9 -> 2 headings:
`Attributes`, `Methods`; `rfc9457`: `Table of Contents`). The frozen-TEST metrics did not predict it: arXiv headings are mostly numbered.

### Files (round 3)

| file | role |
|---|---|
| `numbering.py` | `numbering_len(text)`: leading section-number token (`1.2 `, `A.3 `, `IV. `, `3) `); shared by prep, mining, augmentation |
| `prep_v4s.py` | `combined4.jsonl` -> `data_v4s.npz` (splits-v4, real TRAIN only): frozen v3 labels `y`, `y_audit` (audited where the v4-audit dataset has the row, else = `y`: batch 3 was never re-audited), `group`, `numlen` |
| `seqlib.py` (extended) | `numbering strip` (`--strip`, doc-level, headings only) / `numbering dropout` (`--numdrop`, label-blind) augmentation on the text channel AND the feature channel, `--up-unnum` loss weight, `--relsize` large-relative-to-body features, `--hard` per-row hard-example weights, `norm=` re-use of a checkpoint's standardisation |
| `oof_hard.py` | K-fold OOF predictions on TRAIN -> hard examples (GT headings the OOF model demotes) |
| `mine.py` | hard-example mining tables (`results/seq3_mining.md`) |
| `eval_seq3.py` | paired document bootstrap on TEST subsets with numbered / unnumbered heading recall, precision, F1 and the viewer-policy (`pol_*`) metrics |
| `make_stress.py`, `stress_report.py` | numbering-stripped stress copy of VAL/TEST and its before/after report |
| `score_ckpt.py`, `score_stress.sh` | score checkpoints on another npz with the checkpoint's own normalisation |
| `select_val.py` | variant selection on VAL only |
| `real_rows.py`, `real_pdf_check.py`, `tools/validation/src/a11y/dumpPdfLines.ts` | retention of the heuristic's headings on real PDFs (python / in-product TS path) |
| `pack_container.py` | `odv-seq-v1` int8 container writer (python twin of `packContainer`), not published |
| `sweep_seq3.sh`, `test_seq3.py` | the queue of runs, unit tests |

### Results (round 3)

All numbers: 5 seeds, frozen v3 labels `y`, TEST of splitVersion 4, paired document bootstrap (1000 resamples, 95% CI of the difference vs the shipped d=128 model). Full tables: `results/seq3/*.md`; mining: `results/seq3_mining.md`.
Selection on VAL only (`select_val.py`; score = mean of VAL macro-F1 on original and numbering-stripped VAL; this rule was fixed after seeing phase-1 results). Selected: **d128 `numdrop30`**, **l1d96 `strip50`**, audited-label family `s3a_d128_strip50` / `s3a_l1d96_numdrop30`. The hard-example-weighted (`hard3*`) variants lost on VAL.

| TEST subset | system | macro-F1 | heading F1 | unnumbered-heading recall | unnumbered F1 |
|---|---|---|---|---|---|
| v4 (265 docs) | heuristic | 0.287 | 0.669 | 0.502 | 0.529 |
| | GBDT recipe B (v4 train) | 0.528 | 0.713 | 0.728 | 0.588 |
| | **shipped seq d128 (before)** | 0.644 | 0.782 | 0.708 | 0.648 |
| | d128 numdrop30 (after) | 0.655 (Δ+0.011 sig) | 0.790 (Δ+0.008 ns) | 0.731 (Δ+0.023 ns) | 0.667 (Δ+0.019 sig) |
| | d128 strip50 | 0.660 (Δ+0.016 sig) | 0.793 (Δ+0.012 sig) | 0.754 (Δ+0.046 sig) | 0.669 (Δ+0.021 sig) |
| | l1d96 strip50 vs shipped l1d96 | 0.646 vs 0.634 | 0.773 vs 0.765 | 0.758 vs 0.700 | 0.640 vs 0.628 |
| v3 (169) | shipped d128 -> numdrop30 | 0.638 -> 0.643 ns | 0.762 -> 0.769 ns | 0.669 -> 0.694 ns | 0.628 -> 0.648 sig |
| original 91 | shipped d128 -> numdrop30 | 0.649 -> 0.652 ns | 0.708 -> 0.723 ns | 0.618 -> 0.617 | 0.551 -> 0.584 ns |
| batch 3 (96) | shipped d128 -> numdrop30 | 0.633 -> 0.657 sig | 0.820 -> 0.829 ns | 0.805 -> 0.824 sig | 0.695 -> 0.709 ns |

Audited-label (`s3a_*`) models score lower on the frozen-label TEST (macro 0.632-0.634 vs 0.644 shipped; heading -0.03 sig), as expected since TEST is scored on frozen labels, but are the best on the PMC stress set (heading 0.798-0.808). Use them only if the audited label definition is wanted.

**Numbering dependence (stress, diagnostic).** Recall on originally-numbered GT headings of TEST after stripping the number token (3,708 of 7,003 GT headings): shipped 0.949 -> 0.880 (-0.069); d128 base 0.965 -> 0.910 (-0.054); numdrop30 -0.011; strip50 +0.013. So the training fixes remove the numbering dependence, at no significant in-distribution cost. Caveat: heuristic-derived features cannot be recomputed on the stripped copy.

**PMC-JATS stress (39 real tagged docs, 815 GT headings, 63.7% unnumbered; diagnostic only).** Heading F1: heuristic 0.567, shipped 0.750, GBDT B3 0.689, d128 numdrop30 0.779 (Δ+0.029 sig), strip50 0.773 (Δ+0.023 sig); unnumbered recall 0.693 -> 0.751 (numdrop30) / 0.759 (strip50).

**Negative / null results.** `up3` (loss weight 3 on unnumbered headings) raises unnumbered recall but costs precision: heading F1 -0.021 to -0.044 sig on TEST. `relsize` (9 "large relative to body" features) gives no benefit in distribution (heading -0.012 sig with strip50+up3) and needs TS runtime support, so it is NOT adopted and no TypeScript changed. Hard-example weights (K-fold OOF, `hard3`) did not help on VAL or TEST. The typographic guard lowers viewer-policy heading F1 (0.725 -> 0.704-0.715) for a small retention gain; confidence-thresholded demotion (tau=0.2) costs only 0.003-0.005 policy F1 and keeps ~1.3 points more unnumbered headings.

**Real PDFs (in-product TS path, 5 seeds, kept headings, mean [min-max]).** `pdfjs-canvas-vectors` (heuristic 9): shipped d128 1.6 [1-2]; shipped l1d96 4.4; d128 numdrop30 2.4 [1-4]; l1d96 strip50 4.2; d128 strip50 3.2 [1-6]. `rfc9457` (33): shipped 29.0, numdrop30 29.6, l1d96 strip50 30.6 (the author names it still demotes are correctly not headings). The shipped GBDT keeps 9/9 and 33/33.

### Is the demotion regression fixed? Honest answer: NO (partially)

* What is fixed: the model no longer *relies on* the number token (numbering-stripped recall drop -0.069 -> ~-0.01), unnumbered-heading recall and PMC heading F1 improve significantly, and TEST macro-F1 improves by ~+0.01.
* What is not: on `pdfjs-canvas-vectors` the seq model still demotes `Methods`, `Attributes`, `TextMetrics interface` (body probability 0.6-0.8 in most seeds; 2.4 of 9 kept vs 1.6 before; seed range 1-8). Neither a typographic guard nor tau-thresholding recovers them. The viewer's keyword/number demote guard therefore stays necessary, and the seq model should remain opt-in. Seed variance on single real PDFs is large, so the real-PDF counts are indicative, not a measurement.
* Likely cause: in training data the unnumbered, body-sized, non-bold "heading-like" lines (API-reference style) are mostly labelled body (the OOF mining shows 32.6% of unnumbered vs 6.2% of numbered GT headings are demoted), i.e. label noise / ambiguity, not just numbering.

### int8 export (not published)

`s3_d128_numdrop30` seed 4 (best VAL, 0.6730): weights.int8.bin 549,436 bytes (< 0.6 MB), container 558,569 bytes; JS-vs-quantised-torch parity max |dlogp| 8.6e-6, argmax 128/128. `s3_l1d96_strip50` seed 5: 153,500 bytes, parity 6.3e-6, 128/128. Both containers load in the TS runtime (`seqModelSanity.ts`). Weights and data are never committed.

### Caveats

The mining pool uses VAL+TEST (VAL was used for early stopping of the retrained models); batch 3 was never audited (`y_audit` = `y`); the stress sets are diagnostic only and were not used for selection; the selection rule was fixed after seeing phase-1 results.

### Reproduction (round 3)

```bash
$PY prep_v4s.py && $PY make_stress.py && ./sweep_seq3.sh      # data, stress copy, all runs (queue)
$PY mine.py && $PY select_val.py ... && ./report_seq3.sh       # mining, VAL selection, results/seq3/*
$PY window_parity.py --ckpt runs/s3_d128_numdrop30/seed4.pt --mode int8 --data $W/seq3/data_v4s.npz --out DIR && node gru_infer.mjs --check-window DIR DIR/window.json
```
