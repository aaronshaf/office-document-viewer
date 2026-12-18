# Document-as-sequence line-role models (ML-O)

Question: the LightGBM model B classifies every line on its own, and neighbour features (`ml/headfeat`) did not help
trees. Does a small model that reads the **whole document as a sequence of lines** do better?

Answer (splitVersion 3, same TEST as recipe B): **yes, clearly, and mostly because of context + a char-CNN over the line
text; the per-line numeric features alone with context are already significantly better than B.** A 0.3-0.5M parameter
BiGRU (0.6-1.1 MB fp16) takes macro-F1 from 0.527 to 0.63 (169 docs) and level-agnostic heading F1 from 0.666 to 0.74.
Not wired into the viewer; nothing is published.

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
