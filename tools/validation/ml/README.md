# PDF line-role classifier (LightGBM)

Trains a compact multiclass GBDT that labels each text line in a born-digital PDF
(`body`, headings, `list_item`, `caption`, …) for accessibility tagging.

Data, checkpoints, and `suspect-labels.jsonl` live in `~/odv-ml-work/` (outside
this repo). Only scripts, lockfile, this README, and the small parity fixtures
are committed.

## Setup

```bash
cd tools/validation/ml
uv sync
```

## Producing the dataset

```bash
# from the repo root; needs LibreOffice (soffice) and the cached round-trip corpus
bun tools/validation/src/a11y/runPdfA11yBench.ts --dump-features            # full round-trip set (~195 docs)
bun tools/validation/src/a11y/runPdfA11yBench.ts --dump-features --set=core # 12 core fixtures only
# -> tools/validation/.cache/ml/line-features.jsonl (+ .schema.json, .report.json); never commit these
```

The full set is the same candidate list (`collectRoundTripCandidates`) and huge-PDF filter the main PDF a11y
benchmark uses. Labels come from the DOCX/ODT ground truth, matched **per visual line**: each line inherits
the label of the GT block (heading / list item / footnote / table cell / paragraph / caption) that contains
its text (compact NFKC, ligature-expanded, hyphenation- and whitespace-insensitive containment, ties broken by a
monotone reading-order cursor). Standalone page numbers and header/footer text in the page margin bands are
`artifact`; TOC dot-leader lines are `body`; only lines no GT block can be associated with are `other`
(`matched: 0` in the JSONL, per-doc rate in `line-features.jsonl.report.json`).

Heading levels: GT levels are `Heading N` → `hN`. The pipeline (heuristic) uses `h1` for the document-title
tier, so when a document has a `Title`-style paragraph the labeler promotes it to `h1` and shifts the real
headings down one level, putting both columns on the same base. The report also records, per doc, the
benchmark `headingF1` of the real pipeline vs the one rebuilt from the dumped `heuristic` column (they must
agree: the column *is* the pipeline's output).

## Distributing the model (GitHub Releases, not git)

The exported `odv-gbdt-v1.json` (~465 KB) is **never committed** (the staged-file guard rejects
`odv-gbdt-v1*.json` / `line-role-*.json` and `apps/viewer/public/models/**`; tiny parity fixtures stay allowlisted).
Instead:

1. **Pointer** — [`model-release.json`](model-release.json) is the only thing in git: `modelVersion`, `releaseTag`
   (`model-line-role-vN`), `assetName`, `sha256`, `sizeBytes`, `schemaVersion`, `splitVersion`, parity + metric summary.
   It does not exist until the first publish; everything below degrades gracefully without it.
2. **Publish** (explicit, never automatic; always preview first):

   ```bash
   node tools/validation/src/models/publishLineRoleModel.mjs <run>/odv-gbdt-v1.json --dry-run
   node tools/validation/src/models/publishLineRoleModel.mjs <run>/odv-gbdt-v1.json --yes [--gzip] [--tag model-line-role-vN]
   ```

   It validates (format, `meta.schemaVersion`, size < 1 MB, `numTrees`), requires the trainer's sibling
   `metrics.json` (or `--metrics`) with `parity.ok == true` and `splitVersion`, hashes the file, runs
   `gh release create <next tag> <asset>` (tags are immutable; an existing tag is refused), then rewrites the
   pointer. Review and commit the pointer in a normal commit.
3. **Deploy** — `pnpm models:fetch` (run by `.github/workflows/pages.yml` before the build) downloads the asset,
   **verifies sha256 + size against the pointer (mismatch fails the build)**, and writes
   `apps/viewer/public/models/line-role-<modelVersion>.json` + `line-role.manifest.json`, so Pages serves it
   same-origin (release-asset downloads are not CORS-friendly). No pointer, or the asset 404s => it logs a warning
   and exits 0: heuristics stay active and `runtimeActive` stays `false`. Local cache: `tools/validation/.cache/models/`
   (gitignored, like `apps/viewer/public/models/`). `ODV_MODEL_FILE=<path>` verifies a local file instead of downloading.
4. **Runtime** — `loadGbdtModelFromUrl` / `loadGbdtModelFromManifest` (`@office-document-viewer/pdf-a11y`) re-verify
   size + sha256 + schema in the browser. **Since model-line-role-v1 (Bfinal) the viewer uses it by default**:
   the parse worker loads + verifies it before opening a PDF and `applyPdfA11yInference` runs the hybrid policy
   (`packages/pdf-a11y/src/model/applyLineRoleModel.ts`). Only heading structure is touched — headings the heuristics
   found are demoted or re-levelled (outline clamped so levels never skip); the model never adds headings (every
   model-introduced heading was a false positive on the round-trip bench). Any failure (404/offline/timeout/sha/schema/
   feature mismatch) falls back to pure heuristics. Kill switch: `?lineRoleModel=0` or `VITE_LINE_ROLE_MODEL=0`.
   A model trained on an older feature schema keeps working while every feature it names still exists (matched by name).
5. **/status** — the model card shows release version, tag and sha256 prefix (with a link) once the pointer exists.

## Feature groups (iteration 2)

Computed in the shared TS fn (`lineFeatures.ts`), so dump time and inference match:

- document-level: `doc_bodySizePt`, `doc_pageCount`, `doc_minSizeRatio` / `doc_secondSizeRatio` (smallest two
  font-size tiers with >= 1% of characters), `doc_sizeTierCount`, `doc_headingTierCount` (distinct
  heading-candidate tiers: short non-sentence lines larger than body or all-bold), `doc_columnCount`,
  `doc_numberedShare`, `doc_page1AboveBodyFrac` (title-page signal), `doc_isFirstPage`.
- tier-relative: `sizeTierRank[FromBottom]`, `headingTierRank[FromBottom|Frac]`, `sizeRatioToLargestHeadingTier`.
- mono cues: `monoFraction`, `isMonoLine`, `prev_/next_isMono`.
- `outline_*` (PDF bookmarks): **not used in training.** The bench strips `/Outlines` from round-trip PDFs
  (`stripPdfAccessibilityTags`) because LibreOffice generates bookmarks from the very heading styles the GT is
  built from, so they would leak labels; the columns are constant in the dump and `train.py` drops them
  (`--exclude-features`, default `^outline_`). They are live at inference for real PDFs that carry bookmarks,
  but the model has never seen them there, so they are not in its `featureNames`.

## Hybrid policy

`packages/pdf-a11y/src/model/hybrid.ts` (`combineRoles`) mirrors `hybrid.py`: the heuristic role stands unless
the model's argmax clears a per-class probability; toggling heading-vs-not (`headingOverride`,
`headingDemote`) needs high confidence (>= 0.8). Thresholds are tuned on grouped-by-doc out-of-fold
predictions over train+val (`--hybrid-tune oof`, default; `val` = val split only; the first attempt on the 29-doc
val split overfit and lost to the heuristic on test headings), with a penalty whenever the hybrid's
level-agnostic heading F1 is below the heuristic's in any fold. They are exported in `meta.hybrid`
(`meta.schemaVersion` 2) and pinned to TS by `fixtures/hybrid-fixture.json`.

`compare_runs.py label=metrics.json ...` prints the heuristic / model / hybrid test table. Ablation flags:
`--exclude-features REGEX`, `--merge-code-into-other`.

## Splits and ablation (splitVersion 2)

`make_split.py` merges three `--dump-features` JSONLs into one file with a **fixed per-group hash split**
(`sha256(groupKey)`, append-only: a new document never moves an old one; `-odt` twins and all files of one
Zenodo record share a group; manifest in `splits/splits-v2.json`):

```bash
bun tools/validation/src/a11y/runPdfA11yBench.ts --dump-features=$W/ablate/synth.jsonl --set=synth    --gt-dir=$W/synth
bun tools/validation/src/a11y/runPdfA11yBench.ts --dump-features=$W/ablate/latex.jsonl --set=external --gt-dir=$W/latex
uv run python make_split.py --roundtrip $W/line-features.jsonl --synth $W/ablate/synth.jsonl \
  --latex $W/ablate/latex.jsonl --out $W/ablate/combined.jsonl --manifest splits/splits-v2.json
uv run python train.py --data $W/ablate/combined.jsonl --out $W/ablate/runs/B --train-sources roundtrip,latex
uv run python bootstrap_ci.py --data $W/ablate/combined.jsonl --run B=$W/ablate/runs/B ...
```

- TRAIN = all 500 synthetic docs + 60% of real (round-trip 102 docs, arXiv 105); VAL = 20% real (44 + 32 docs,
  early stopping and model/weight selection); TEST = 20% real (49 + 42 = 91 docs, 76k lines). Synthetic is never
  evaluated on. The "7 well-tagged real PDFs" are not in the local corpus cache, so `--tagged` (always TEST) was not used.
- `train.py --train-sources synth|roundtrip,latex|all --real-weight W`; hybrid thresholds are tuned on **real**
  out-of-fold rows only. `outline_*` stays excluded.
- Synthetic `code` blocks are tagged `role: other` by the generator; `externalGtCorpus.ts` now maps blocks that
  are in `codeBlocks` to `code` (1,994 synthetic code lines instead of 1).
- **Comparability break:** `model-status.json` carries `splitVersion` (history entries without it are version 1).
  Scores across versions are not comparable (new TEST is 2x larger and half arXiv; the heuristic itself moves
  from 0.419 to 0.349 macro-F1).

Results on the same TEST (heuristic macro-F1 0.349; heading = level-agnostic F1; real weight picked on VAL only;
single seed):

| run | macro-F1 | val macro-F1 | h1 | h2 | h3 | list | table_cell | caption | footnote | code | heading F1 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| heuristic | 0.349 | - | 0.327 | 0.573 | 0.530 | 0.717 | 0.000 | 0.019 | 0.655 | 0.721 | 0.668 |
| A synthetic only (model) | 0.282 | 0.259 | 0.369 | 0.562 | 0.431 | 0.476 | 0.000 | 0.081 | 0.000 | 0.610 | 0.525 |
| A hybrid | 0.375 | 0.338 | 0.335 | 0.579 | 0.529 | 0.718 | 0.000 | 0.071 | 0.762 | 0.665 | 0.668 |
| **B real only (model)** | **0.594** | **0.573** | 0.410 | 0.749 | 0.630 | 0.751 | 0.439 | 0.407 | 0.836 | 0.911 | 0.685 |
| B hybrid | 0.573 | 0.558 | 0.426 | 0.687 | 0.607 | 0.749 | 0.438 | 0.410 | 0.832 | 0.904 | 0.691 |
| C synth+real w=1 (model) | 0.446 | 0.530 | 0.414 | 0.643 | 0.570 | 0.742 | 0.387 | 0.320 | 0.668 | 0.033 | 0.657 |
| C w=3 (model) | 0.515 | 0.521 | 0.380 | 0.711 | 0.640 | 0.751 | 0.448 | 0.380 | 0.699 | 0.031 | 0.670 |
| C w=5 (model) | 0.511 | 0.513 | 0.389 | 0.715 | 0.647 | 0.752 | 0.437 | 0.397 | 0.719 | 0.030 | 0.700 |

Document-level paired bootstrap on TEST (300 resamples, `bootstrap_ci.py`): 95% intervals are about
+-0.04 on macro-F1 and +-0.06 on heading F1.

| system | macro-F1 | delta vs heuristic | heading F1 | delta vs heuristic |
|---|---|---|---|---|
| heuristic | 0.334 [0.286, 0.377] | - | 0.666 [0.603, 0.718] | - |
| A model | 0.271 | -0.063 (sig) | 0.528 | -0.138 (sig) |
| A hybrid | 0.362 | +0.028 (sig) | 0.666 | 0.000 |
| B model | 0.585 [0.543, 0.619] | +0.250 (sig) | 0.685 | +0.019 (n.s.) |
| B hybrid | 0.559 | +0.225 (sig) | 0.689 | +0.023 [+0.009, +0.039] (sig, small) |
| C w=1 / 3 / 5 model | 0.469 / 0.520 / 0.515 | +0.135 / +0.186 / +0.181 (sig) | 0.657 / 0.672 / 0.701 | n.s. |

Reading: (1) real data matters most - B beats A by ~0.3 macro-F1 (significant); synthetic-only is worse than the
heuristic on headings. (2) Adding synthetic to real did **not** help on this TEST (C < B on VAL and TEST; weights
1/3/5 are within noise of each other, w=1 is best on VAL). Largest damage is `code`: TEST code is 1,544 lines of
which 1,522 are one document, so `code`/macro-F1 are high-variance, but C predicts that document as `body` while B
gets it right. (ML-J: the synthetic code had no gutter; see "Synthetic fix" below.)
(3) The macro-F1 gain over the heuristic is mostly classes the heuristic never emits (`table_cell`, `other`,
`formula`); level-agnostic heading F1 improves only +0.02 (n.s. for the model, marginally significant for the
hybrid), i.e. heading quality is roughly unchanged within noise. (4) Synthetic `table_cell` labels are nearly absent
(table lines merge several cells; the containment labeler cannot match them), so synthetic data teaches no tables.
Best by VAL macro-F1: B (real-only), exported as the `/status` model (465 KB, parity PASS; weights not committed,
`runtimeActive` stays false).

## Synthetic fix (ML-J): why synthetic hurt, what was wrong, what changed

ML-I left three suspicions: a code gutter cue, ~25 synthetic `table_cell` lines, and "synthetic doesn't help".
Tested on the same splitVersion 2 TEST/VAL (rows hash-identical; B reproduces 0.594 / 0.573 exactly).

**Diagnosis (v1 batch, 500 docs).**

| finding | v1 synthetic | real (round-trip / arXiv) | v2 batch `2026-12-17-b2` |
|---|---|---|---|
| long lines (>=25 chars) with no spaces | 86% | 3.8% / 0.7% | 0.3% |
| median `wordCount` of `body` lines | 1 | 11 / 9 | 7 |
| median font-size ratio of h1 / h2 / h3 lines | 5.8 / 4.8 / 2.7 | 1.0 / 1.1 / 1.1 (arXiv 1.3 / 1.2 / 1.0) | 1.28 / 1.18 / 1.14 |
| GT lines the labeler could not match (`other`) | 7.3% | - | 0.9% |
| synthetic `table_cell` lines | 25 | 3.5k + 10k | 3,195 |
| tables surviving into the dump | 5 / 496 | - | 337 / 754 |
| synthetic `code` lines (mono, mean width / column, chars) | 1,994 (0.16, 19) | 2,280 (0.48, 44) | 6,091 (0.33, 34) |

1. **Table labels were never a labeler bug** (`synth/table_coverage.py`): 491 of 496 tables were *detected by the
   pipeline's table detector*, which removes the spans of detected tables from the line stream
   (`consumedSpanIds`), so those cells never become dump lines at all. Only the 5 undetected (and perfectly
   labeled) tables left 25 lines. The real corpus gets its `table_cell` lines from tables the detector misses.
   v2 therefore mixes ruled, borderless, booktabs, zebra, key/value, text-heavy and auto-width tables (the
   labeler already handled merged-row lines through its row-concatenation fallback; mislabeled cell-like lines are
   ~2%).
2. **The code gutter hypothesis was wrong**: v1 code blocks had *no* line numbers (`startsWithNumbering` = 0 for
   synthetic and real code). What differs: synthetic code lines are short/narrow (median 16 chars, 0.14 of the
   column vs 46 / 0.50), small, and live in 10pt documents (real TEST code is an 18pt document). Removing the v1
   synthetic code rows from TRAIN (`--drop-synth-classes code`) restores `code` F1 from 0.033 to 0.915, so
   the synthetic code rows *are* what breaks `code` - through distribution mismatch, not a gutter.
3. **Two larger generator defects were found while checking features** (not hypothesized in ML-I):
   Chromium's PDF output has no space glyphs (one text run per glyph), which the ODV reader turns into spaceless
   lines (86% of long lines; `wordCount` ~1; list markers glued to the text so the GT labeler could not strip them
   -> 7% `other`), and the v1 heading CSS gave "Heading 1" up to 11x the body size (a 100pt heading). Chromium also
   embeds CFF/variable fonts as Type 3, which hides mono fonts (`monoFraction` 0) and drops spaces.

**Changes.** `generate.py --profile v2` (v1 is bit-for-bit unchanged; v2 ids are `synth2-*`):
TrueType-only font stacks, Chromium output re-written through `pdftocairo -pdf` (`renderers.normalize_pdf`),
realistic heading scale (30% same-size bold), 15 templates (adds `datasheet`, `manual`, `newsletter`, `form`),
page sizes letter/A4/A5/legal, 1-3 columns, body 8.5-20pt, margins, line height, list marker types,
paragraph indent vs spacing, header/footer variants, 7 table styles with caption above/below, and code blocks in
7 languages x {box, plain, paragraph-per-line, shaded} with and without line numbers, prompts/`##` output, long
lines, and inline `<code>` in body text. `-raw` reading order is used as a second page-matching text so
multi-column docs are not discarded (0 of 500 vs 19-20). New batch: `~/odv-ml-work/synth/2026-12-17-b2`
(500 docs, seed 200000, never committed). `make_split.py --synth-extra synth2=...` adds it to TRAIN only; the
manifest gained 500 entries and **no existing assignment moved** (874 old entries compared).

```bash
python3 generate.py --n 500 --seed 200000 --profile v2 --out ~/odv-ml-work/synth/2026-12-17-b2
bun tools/validation/src/a11y/runPdfA11yBench.ts --dump-features=$W/ablate/synth2.jsonl --set=synth \
  --gt-dir=$W/synth/2026-12-17-b2
python3 synth/table_coverage.py --dump $W/ablate/synth2.jsonl --gt-dir $W/synth/2026-12-17-b2
uv run python make_split.py --roundtrip ... --synth $W/ablate/synth.jsonl --synth-extra synth2=$W/ablate/synth2.jsonl \
  --latex ... --out $W/ablate/combined-b2.jsonl --manifest splits/splits-v2.json
uv run python train.py --data $W/ablate/combined-b2.jsonl --out $W/ablate/runs-b2/S2_w0.1 \
  --train-sources synth2,roundtrip,latex --synth-weight 0.1      # real rows weight 1, synthetic 0.1
uv run python bootstrap_ci.py --data ... --baseline B --run B=... --run S2w0.1=...   # paired deltas + per-class CIs
```

**Results** (same TEST, seed 1; `--synth-weight` = synthetic weight with real = 1, on top of class balancing;
model argmax, level-agnostic heading F1; S1 = v1 batch, S2 = new batch; macro-F1 selection on VAL only):

| run | val macro-F1 | test macro-F1 | macro-F1 w/o `code` | heading F1 | code | table_cell | h1 | h2 | h3 | list_item |
|---|---|---|---|---|---|---|---|---|---|---|
| **B real only** | 0.573 | **0.594** | 0.570 | 0.685 | 0.911 | 0.439 | 0.410 | 0.749 | 0.630 | 0.751 |
| S1 v1 w=0.1 | 0.565 | 0.506 | 0.543 | 0.649 | 0.032 | 0.444 | 0.280 | 0.738 | 0.677 | 0.754 |
| S1 v1 w=0.3 | 0.530 | 0.510 | 0.547 | 0.669 | 0.030 | 0.447 | 0.340 | 0.705 | 0.652 | 0.752 |
| S1 v1 w=1.0 (= ML-I C1) | 0.530 | 0.446 | 0.478 | 0.657 | 0.033 | 0.387 | 0.414 | 0.643 | 0.570 | 0.742 |
| S1 v1 w=1.0, synthetic `code` rows dropped | 0.573 | 0.558 | 0.531 | 0.655 | 0.915 | 0.435 | 0.356 | 0.696 | 0.601 | 0.748 |
| S2 new w=0.1 | **0.594** | 0.557 | 0.524 | 0.627 | 0.975 | 0.436 | 0.260 | 0.727 | 0.705 | 0.760 |
| S2 new w=0.3 | 0.536 | 0.523 | 0.561 | 0.691 | 0.032 | 0.445 | 0.381 | 0.693 | 0.689 | 0.754 |
| S2 new w=1.0 | 0.565 | 0.568 | 0.537 | 0.692 | 0.971 | 0.447 | 0.450 | 0.667 | 0.650 | 0.740 |

Three seeds (1/2/3; mean +- sd; the table above is seed 1):

| run | val macro-F1 | test macro-F1 | macro-F1 w/o `code` | heading F1 | code | h3 | h2 |
|---|---|---|---|---|---|---|---|
| B | 0.575 +- 0.007 | **0.579 +- 0.017** | 0.550 +- 0.020 | 0.684 +- 0.012 | 0.955 +- 0.031 | 0.633 | 0.741 |
| S2 w=0.1 | 0.588 +- 0.018 | 0.566 +- 0.007 | 0.535 +- 0.008 | 0.653 +- 0.032 | 0.966 +- 0.014 | 0.707 | 0.715 |
| S2 w=0.3 | 0.544 +- 0.021 | 0.526 +- 0.034 | 0.541 +- 0.016 | 0.664 +- 0.020 | 0.340 +- 0.435 | 0.681 | 0.694 |
| S2 w=1.0 | 0.559 +- 0.006 | 0.558 +- 0.022 | 0.534 +- 0.015 | 0.679 +- 0.020 | 0.874 +- 0.121 | 0.653 | 0.683 |

Paired document-level bootstrap vs B on TEST (300 resamples, seed 1 models; `bootstrap_ci.py --baseline B`),
delta [95% CI]:

| vs B | macro-F1 | heading F1 | code | table_cell | h1 | h2 | h3 | list_item |
|---|---|---|---|---|---|---|---|---|
| S1 w=1.0 | -0.116 [-0.173, -0.040] sig | -0.028 ns | -0.697 ns | -0.054 sig | +0.012 ns | -0.107 sig | -0.058 sig | -0.009 ns |
| S2 w=0.1 | -0.034 [-0.087, +0.014] ns | -0.051 ns | -0.041 ns | -0.001 ns | -0.138 ns | -0.024 ns | +0.072 [+0.025, +0.127] sig | +0.009 ns |
| S2 w=0.3 | -0.054 [-0.086, +0.000] ns | +0.007 ns | -0.752 sig | +0.008 ns | -0.021 ns | -0.055 sig | +0.057 [+0.010, +0.117] sig | +0.003 ns |
| S2 w=1.0 | -0.023 [-0.068, +0.016] ns | +0.008 [-0.033, +0.051] ns | -0.036 ns | +0.009 ns | +0.044 ns | -0.082 sig | +0.019 ns | -0.011 ns |

Reading (honest): **synthetic data still does not help.** (1) The fixed generator removes most of the damage
(macro-F1 at w=1: 0.446 -> 0.568; `code` collapses to ~0.03 in only 2 of 9 runs, both at w=0.3), so the v1 batch was actively harmful and
v2 is merely neutral-to-slightly-negative. (2) No variant beats B on TEST: best v2 test macro-F1 0.568 (w=1.0)
and 0.557 (w=0.1) vs 0.594, and over three seeds B 0.579 vs 0.566 / 0.558 - differences are inside the
seed noise (+-0.02) and the paired CIs include 0. (3) VAL would pick S2 w=0.1 (0.594 > B 0.573, seed-mean 0.588
vs 0.575, again within noise), which then loses on TEST, so it is not adopted. (4) Where synthetic data moves
things: `h3` improves significantly (+0.06 to +0.07 at w<=0.3) but `h2` degrades (-0.02 to -0.08) and `h1` is
noisy, so heading F1 is flat (+0.01 at best, ns). `table_cell` and `list_item` do not move at all even with
3k realistic synthetic table lines: real table lines are what the model is missing, not table syntax. (5)
`code` is one TEST document (1,522 of 1,549 lines), so it flips 0.03 <-> 0.97 between seeds/weights (w=0.3: 2
of 3 seeds collapse); read macro-F1 together with "w/o `code`", where B (0.550) still leads every synthetic
variant (0.534-0.541). Not changed: the exported `/status` model stays B (no variant beats B on VAL *and* TEST;
none is significant).

## Context features for headings (schema v3, `ml/headfeat`)

Goal: better heading detection / level assignment from context. Implemented in the shared `lineFeatures.ts`
(`CTX_FEATURE_NAMES`, `DOCHIST_FEATURE_NAMES`, `LINE_FEATURE_SCHEMA_VERSION = 3`; dump and runtime call the same
function). A model trained with any `ctx_*`/`dh_*` feature is exported with `meta.schemaVersion` 3 (release tooling accepts
2 and 3); the shipped/published model is untouched (still schema 2, no weights committed or published).

- **Neighbour (`ctx_*`)**: previous/next font-size ratio (`prev.size / size`), bold delta, same-font-family flag (TS only),
  vertical gap above/below normalised by the document's *body line height* (median baseline pitch of consecutive
  body-size lines), indent delta to prev/next (x0 / page width), is-first/last-on-page, distance of the line from the
  page's first text line (fraction of page height; `yRatio` already carries the distance to the page top).
- **Document histogram (`dh_*`)**: rank of this line's size among the document's distinct sizes (1 = largest), fraction
  of lines with that size, number of distinct sizes, number above body size, rank / line-fraction of its `(size, bold)`
  style cluster. (The body-size ratio was already `fontSizeRatioToBody`.)
- **Consistency (`harmonizeHeadingRoles` in `hybrid.ts` <-> `harmonize_levels` in `hybrid.py`, pinned by
  `fixtures/consistency-fixture.json`)**: optional post-model step, per document: `clusters` = every style cluster
  (`size|bold|family`) takes its most frequent heading level; `compress` = distinct levels present are renumbered
  consecutively from the document's top level (no skipped level). It never adds or removes a heading, so level-agnostic
  heading F1 is unchanged by construction. Not wired into the viewer (evaluation only; see results).

**How the data was built (important caveat).** The round-trip PDFs (LibreOffice conversions of the cached Zenodo/ODT
corpus) and `soffice` are not available on pika, so the 195 round-trip documents could not be re-dumped. Every
context feature except the two font-family flags is a function of columns the old dump already carries (font size, bold,
indent, spacing, y, body size, row order), so `ctx_features.py` derives them from the frozen `combined.jsonl` (same
rows, labels and splits, nothing re-split; synthetic rows dropped, they are never used by B). Faithfulness to the TS
function is verified two ways: (1) `ctx_features.py --verify <fresh TS dump>`: 263,347 re-dumped arXiv rows x 17
features, 0 mismatches, max abs diff 1.4e-14; (2) the derived columns of the 208,737 frozen arXiv rows equal the fresh
TS dump row for row (same text and labels). `test_ctx_features.py` pins the python mirror to a TS-dumped document
(`fixtures/ctx-parity-fixture.json`). Font family exists only in TS dumps (arXiv), so it is evaluated separately below.

Evaluation: same frozen splitVersion 2 TEST (91 docs, 76,247 lines), real-only training (`--train-sources roundtrip,latex`),
identical trainer settings, seeds 42/2/3; `base` = B with current features retrained on the same file (seed 42 reproduces
the committed B exactly: macro-F1 0.594, heading F1 0.685, parity PASS). Bootstrap: `bootstrap_ci.py --baseline base
--harmonize`, 300 document resamples, paired. "hlevel" = mean F1 of h1..h3.

Ablations (model = raw argmax; mean over 3 seeds, min-max in parentheses):

| run | macro-F1 | heading F1 (level-agnostic) | hlevel (h1-h3) | list_item | table_cell |
|---|---|---|---|---|---|
| heuristic | 0.349 | 0.668 | 0.477 | 0.717 | 0.000 |
| base (B, current features) | 0.579 (0.555-0.594) | 0.684 (0.669-0.699) | 0.589 (0.575-0.596) | 0.750 | 0.444 |
| + neighbours only | 0.597 (0.589-0.605) | 0.674 (0.661-0.682) | 0.593 (0.579-0.602) | 0.760 | 0.440 |
| + doc histogram only | 0.578 (0.568-0.583) | 0.657 (0.651-0.665) | 0.584 (0.579-0.589) | 0.762 | 0.405 |
| + both | 0.577 (0.575-0.580) | 0.663 (0.645-0.679) | 0.577 (0.546-0.602) | 0.761 | 0.415 |
| base hybrid | 0.562 | 0.690 | 0.575 | 0.746 | 0.445 |
| neighbours hybrid | 0.578 | 0.690 | 0.583 | 0.758 | 0.443 |

Paired document-level bootstrap vs `base` (per seed 42 / 2 / 3, * = 95% interval excludes 0):

| run | macro-F1 | heading F1 | hlevel | list_item | table_cell |
|---|---|---|---|---|---|
| neighbours | +0.004 / +0.034 / +0.017* | -0.007 / -0.008 / -0.017 | +0.006 / +0.004 / +0.001 | +0.011 / +0.004 / +0.020* | +0.007 / -0.011 / -0.008 |
| doc histogram | -0.012 / +0.013 / -0.006 | -0.030 / -0.004 / -0.049 | -0.018 / +0.010 / -0.007 | +0.015 / +0.008 / +0.016 | -0.006 / -0.057 / -0.055* |
| both | -0.015 / +0.020 / -0.014 | -0.022 / +0.011 / -0.055* | -0.012 / +0.027 / -0.050* | +0.011 / +0.006 / +0.018 | -0.023 / -0.046 / -0.019 |

(Seed 42, B itself vs heuristic: macro +0.246 sig, heading +0.018 n.s. [-0.018, +0.057], hlevel +0.119 sig.)

Consistency step on top of the seed-42 outputs (deltas vs the same system without the step, same bootstrap):

| system | step | macro-F1 | heading F1 | hlevel (h1-h3) |
|---|---|---|---|---|
| heuristic | +clusters | 0.337 (-0.012*) | 0.668 | 0.433 (-0.044*) |
| heuristic | +no-skip | 0.349 (0) | 0.668 | 0.477 (0) |
| base model | +clusters | 0.573 | 0.685 | 0.553 |
| base model | +no-skip | 0.577 | 0.685 | 0.593 |
| base model | +both | 0.513 | 0.685 | 0.501 |
| base hybrid | +clusters | 0.553 | 0.691 | 0.525 |
| base hybrid | +no-skip | 0.572 | 0.691 | 0.568 |
| base hybrid | +both | 0.504 | 0.691 | 0.467 |

Font family (arXiv/latex only, `--train-sources latex`, 42 TEST docs; the only corpus whose dump carries families):
adding `ctx_*` + `dh_*` without family vs with the two family flags: heading F1 0.785 vs 0.785, hlevel 0.824 vs 0.825,
macro-F1 0.588 vs 0.596 (3 seeds) - differences are within the +-0.05 bootstrap interval except macro-F1 on one seed.

Reading (honest): **none of the three pieces improves heading detection or level assignment on this TEST.**
(1) Neighbour features give a small, consistent gain on `list_item` (+0.004..+0.020, significant on one seed) and
macro-F1 (+0.004..+0.034, significant on one seed) but heading F1 is -0.007..-0.017 and hlevel +0.001..+0.006, all n.s.
(2) Document-histogram features hurt or do nothing (heading F1 -0.004..-0.049, `table_cell` -0.055 significant on one
seed 3): with ~200 training documents the document-level statistics let the trees memorise documents. (3) The cluster
step is significantly harmful: in the TEST ground truth only 88.6% of heading lines sit in their `(size,bold)` cluster's majority
level (40 of 231 clusters are mixed, e.g. run-in bold paragraph titles vs subsections at one size), so forcing one level per
cluster costs more than it fixes (hlevel 0.596 -> 0.553 for the model); no-skip compression is neutral on the raw model
(0.596 -> 0.593) and negative once clusters are merged. Seed noise (heading F1 range 0.03, macro-F1 range 0.04) is as large as
any effect, so even the most favourable numbers (neighbours: hlevel +0.006) are not distinguishable from zero.
Recommendation: keep the schema-v3 features in the dump (cheap, harmless) but do not enable cluster/compress consistency
or ship a model trained on them; heading quality is limited by label/level ambiguity and corpus size rather than missing
context. The next lever is data (more real docs, e.g. `ml/latex2`), not features.

## splitVersion 3: arXiv batch 2 appended (TEST 91 -> 169 docs)

`make_split.py --latex a.jsonl b.jsonl` now takes several arXiv dumps; `splits/splits-v3.json` is `splits-v2.json` plus the 372
batch-2 documents (`--check-against splits/splits-v2.json` asserts that all 874 old docs kept their split; a unit test
re-derives every v2 entry from the hash rule). New docs: 214 train / 80 val / 78 test. Real TRAIN is now 421 docs (was 207),
VAL 156, TEST 169 (49 round-trip + 42 batch-1 arXiv + 78 batch-2 arXiv; 226k lines, was 91 docs / 76k).
(Not to be confused with the feature `schemaVersion` 3 of `ml/headfeat`: that is a feature/export schema, this is the split.)
**Comparability break**: `model-status.json` carries `splitVersion` 3 and each history entry now also has `testDocs`;
scores on the 169-doc TEST are not comparable with the 91-doc TEST of splitVersion 2 (the heuristic itself moves from
0.349 to 0.284 macro-F1). The original 91 docs are still evaluable as a subset: `bootstrap_ci.py` / `before_after.py`
take `--only-docs-from splits/splits-v2.json`.

Batch-2 dump statistics: 692,854 lines from 372 docs (19 docs are >= 100 pages, max 440), 26.3% of lines unmatched by the
dump labeler (`other` fallback; batch 1: 20.8%), 4 `h6`, 2.8k `code` lines.

Recipe B (real only, `--train-sources roundtrip,latex`, defaults) re-trained on the enlarged TRAIN, **3 seeds each side**
(before = the splitVersion-2 recipe at seeds 42/1/2, after = splitVersion 3 at seeds 42/1/2); mean +- sd over seeds,
paired document bootstrap (1,000 resamples) of the seed-averaged difference. "sig" = 95% interval excludes 0. `before_after.py`.

| TEST | metric | heuristic | before | after | after - before [95% CI] |
|---|---|---|---|---|---|
| original 91 docs | macro-F1 | 0.349 | 0.577 +- 0.016 | 0.537 +- 0.025 | -0.040 [-0.081, -0.005] sig |
| original 91 docs | heading F1 | 0.668 | 0.681 +- 0.008 | 0.627 +- 0.008 | -0.054 [-0.091, -0.023] sig |
| new 169 docs | macro-F1 | 0.284 | 0.522 +- 0.006 | 0.527 +- 0.018 | +0.003 [-0.021, +0.023] ns |
| new 169 docs | heading F1 | 0.662 | 0.688 +- 0.011 | 0.666 +- 0.006 | -0.023 [-0.059, +0.009] ns |
| 78 new batch-2 docs only | macro-F1 | 0.244 | 0.477 +- 0.001 | 0.508 +- 0.019 | +0.035 [+0.012, +0.056] sig |
| 78 new batch-2 docs only | heading F1 | 0.658 | 0.692 +- 0.015 | 0.691 +- 0.015 | -0.004 [-0.062, +0.044] ns |

Per-class F1 (before -> after, mean of 3 seeds; sig/ns from the paired bootstrap):

| class | orig-91 | new-169 | batch-2-only |
|---|---|---|---|
| body | 0.867 -> 0.861 ns | 0.784 -> 0.800 sig | 0.725 -> 0.753 sig |
| h1 | 0.371 -> 0.349 ns | 0.384 -> 0.515 ns | 0.398 -> 0.766 sig |
| h2 | 0.738 -> 0.691 sig | 0.655 -> 0.671 ns | 0.606 -> 0.662 ns |
| h3 | 0.631 -> 0.632 ns | 0.649 -> 0.682 ns | 0.659 -> 0.714 ns |
| h4 | 0.510 -> 0.493 ns (sd 0.26 / 0.13) | 0.548 -> 0.457 ns | 0.564 -> 0.426 ns |
| h5 | 0.141 -> 0.068 sig | 0.173 -> 0.183 ns | 0.186 -> 0.223 ns |
| list_item | 0.751 -> 0.751 ns | 0.562 -> 0.584 ns | 0.402 -> 0.442 ns |
| caption | 0.386 -> 0.405 ns | 0.314 -> 0.385 sig | 0.278 -> 0.374 sig |
| footnote | 0.842 -> 0.805 ns | 0.643 -> 0.637 ns | 0.586 -> 0.593 ns |
| artifact | 0.744 -> 0.733 ns | 0.756 -> 0.754 ns | 0.759 -> 0.757 ns |
| table_cell | 0.440 -> 0.422 ns | 0.355 -> 0.363 ns | 0.317 -> 0.331 ns |
| formula | 0.251 -> 0.248 ns | 0.231 -> 0.258 ns | 0.229 -> 0.259 ns |
| other | 0.470 -> 0.430 sig | 0.434 -> 0.474 sig | 0.422 -> 0.486 sig |
| code | 0.934 -> 0.629 ns (sd 0.42 after) | 0.824 -> 0.617 ns | 0.545 -> 0.326 ns |

Reading (single recipe, seeds are training noise only; the bootstrap covers document sampling):
(1) **More real data did not help the original distribution**: on the 91 original TEST docs the model is significantly
worse (macro -0.04, heading -0.05; sd across seeds is 0.01-0.03, so this is larger than training noise). On the larger mixed
TEST nothing is distinguishable from zero for macro-F1 or heading F1; heading F1 point estimate is lower. The only
robust gains are on the new documents themselves (macro +0.035, `h1`, `caption`, `other`), i.e. in-distribution adaptation,
not general improvement. (2) `code` is one or two documents (in the original TEST 1,522 of 1,544 code lines are one document) and its F1 swings
with the seed (0.0-0.9); do not read anything into it. `h4`/`h5` also swing (sd up to 0.26). (3) Diagnostic: dropping the
unmatched (`matched: 0`) batch-2 TRAIN lines (`--drop-unmatched-train-docs`) is *worse* (original-91 macro 0.529, new-169
0.501, `other` F1 0.36 / 0.16): the unmatched fallback is not the main cause, and `other` is partly real (figure text,
math) there. Suspected causes of the regression, not tested: heading-level conventions in theses / long documents
(`\chapter` -> h2 with 440-page docs dominating TRAIN rows), math-heavy and single-column layouts that are rare in the
original TEST, and 26% `other` label noise in batch 2. The model is not promoted: `runtimeActive` stays false.

## Label audit (ML-N): systematic label errors in the arXiv corpus

Question: are noisy / convention-dependent labels what caps the heading score (batch-2's +372 papers did not help)?
Short answer: **label noise is real and large for the non-heading classes, but fixing the systematic part does not move
heading detection on the frozen TEST** (details and significance below). Everything here is evaluation-side tooling +
label-pipeline fixes; no model is promoted (`runtimeActive` stays false). Artefacts live in `~/odv-ml-work/audit/2026-12-18/`
(append-only; old files untouched), the canonical dataset in `~/odv-ml-work/datasets/v4-audit-2026-12-18/` (float32
parquet, `README.md`, `schema.json`; columns `label_v3` = frozen original, `label_audit` = audited).

**Protocol.** (1) `audit_cache.py` + `audit_oof.py`: 5-fold grouped-by-document out-of-fold predictions of the current real-only
recipe over real TRAIN+VAL documents only (577 docs, 752,888 lines; TEST rows are dropped before anything is fit; OOF accuracy
0.660). (2) `label_audit.py`: confident (p > 0.8) disagreements (14,505 lines) clustered by (corpus, label->pred, matcher,
doc type, line pattern); 712 clusters, the top 50 cover 75% (`reports/label-audit-2026-12-18.{md,json}`, each annotated with
diagnosis / fix / status). (3) `audit_doctypes.py`: per document type (paper < 25 p, long paper 25-79 p, thesis/book) heading
conventions and match coverage. (4) Fixes below, regenerated into a NEW dir (`reparse.py` -> `audit/2026-12-18/gt`,
TS re-dump -> `dump-out-v2`, `audit_merge.py` -> `combined-audit.jsonl`). (5) `audit_train.py` / `audit_eval.py`: the real-only
recipe (same `train.py` booster, weights, early stopping; 3 seeds 42/1/2) on v3 vs audited labels, scored on TEST against BOTH
label sets with the paired document bootstrap of `bootstrap_ci.py` (1,000 resamples). The v3 baseline reproduces the
splitVersion-3 table above exactly (169-doc TEST: macro 0.527, heading F1 0.666).

**What the audit found (per document type).**

| doc type | docs | mean pages | fallback title | chapter docs | chapter == section level (v3 -> now) | lowest heading level h1 / h2 / other | unmatched lines v3 -> now |
|---|---|---|---|---|---|---|---|
| paper (< 25 p) | 346 | 13.6 | 10 | 0 | 0 -> 0 | 2 / 338 / 6 | 24.3% -> 17.2% |
| long paper (25-79 p) | 177 | 38.8 | 13 | 0 | 0 -> 0 | 1 / 172 / 4 | 25.3% -> 18.0% |
| thesis / book | 28 | 120.5 | 12 | 22 | **21 -> 0** | 0 / 28 / 0 | 26.0% -> 18.5% |

Heading levels are consistent within a document type except for **theses: in 21 of 22 chapter-using docs `\chapter` and
`\section` were both "Heading 1"** (both h2), i.e. the chapter/section distinction the PDFs show (different sizes) was
labelled as one level (3 of those 21 are TEST documents). 26% of batch-2 lines were unmatched because (a) 435/551 papers have
`missing_input` notes (included files absent: their text is in the PDF but not in the GT), (b) the TeX flattener drops
`\cite` / `\ref` / inline math, so a PDF line containing them is not a substring of the GT paragraph, (c) bibliographies of
papers without a `.bbl`, (d) class-generated headings (References, Acknowledgments, Contents) and appendix numbering (`B.5`),
(e) colour switches leaking into text.

**Fixes (code + tests).** `latex-corpus`: **F6** `\color{..}` / `\pagecolor` / `\definecolor` no longer leak the colour name
(`{\color{black}Demand}` -> `blackDemand`; colour-name leaks changed the GT text of 195/551 papers); **F4** `\part` parsed and heading levels nest
(`part` > `chapter` > `section` ...; plain articles untouched; 31 papers' heading levels changed). `externalGtCorpus.ts`
(`ExternalBlockLabeler`): **F2** a 1-2 character / bare-number line matches a table-cell or formula block only on that block's
page; **F1** shingle (8-gram) fuzzy match after stripping citations / cross-references (same patterns as `align.py`), so lines
whose citations, inline math or hyphenation the GT lacks still reach their paragraph / caption / list / footnote block;
**F3** class-generated headings (`References`, `Acknowledgments and Disclosure of Funding`, `Contents`, ...) get the top
sectioning level, unmatched lines after a bibliography heading are `list_item` until running text resumes, `[n]` markers
prefer list-item blocks, TOC dot-leader lines stay body, chapter / part / appendix prefixes (`B.5`, `PART 1 -`) are stripped
before heading matching; **F5** bullet-glyph lines -> `list_item`; the arXiv margin stamp -> `artifact`. New match reasons
`generated-heading`, `bibliography`, `bullet` (the shingle match reports as `tokens`). Tests: `externalGtCorpus.test.ts`
(+7), `tests/test_tex_parse.py` (+4), `test_audit_merge.py`. The `reparse.py` regeneration is byte-identical for the 335 papers
no fix touches (pipeline determinism check).

**Effect on labels.** 85,122 of 901,591 arXiv lines (9.4%; TRAIN 46.6k, VAL 19.7k, TEST 18.9k) change: `other`->`body`
40.6k, `other`->`list_item` 19.2k, `body`->`caption` 9.6k, `other`->`caption` 2.4k, `other`->`code` 1.1k, `h2`->`h3` 1.0k
(chapter docs), `formula`->`artifact` 0.9k. Unmatched share 25.0% -> 17.8%. Round-trip rows are unchanged (no `soffice` on
pika: not re-dumpable). **Splits are unchanged** (`splits-v3.json`; same doc -> split, no new splitVersion) and **TEST-v3 is frozen**:
the training file keeps v3 labels on TEST rows, the audited TEST labels are a separate file (`test-audited.jsonl`). Both sets are scored.

**Results** (real-only recipe, 3 seeds, mean; paired document bootstrap of the seed-averaged difference, * = 95% interval
excludes 0; before = trained on v3 labels, after = trained on audited labels):

| TEST docs | TEST labels | macro-F1 | heading F1 (any level) | heading-level F1 (h1-h3) | h2 | h3 |
|---|---|---|---|---|---|---|
| all 169 | v3 (frozen) | 0.527 -> 0.515 (-0.014 [-0.036, +0.009]) | 0.666 -> 0.674 (+0.009 [-0.007, +0.025]) | 0.622 -> 0.609 (-0.012 [-0.058, +0.025]) | 0.671 -> 0.661 (ns) | 0.682 -> 0.643 (-0.036, ns) |
| all 169 | audited | 0.481 -> 0.505 (**+0.024 [+0.007, +0.043]***) | 0.724 -> 0.741 (**+0.017 [+0.000, +0.032]***, borderline) | 0.604 -> 0.636 (**+0.031 [+0.006, +0.055]***) | 0.641 -> 0.686 (**+0.043***) | 0.671 -> 0.718 (**+0.045***) |
| original 91 | v3 | 0.537 -> 0.528 (-0.016 [-0.070, +0.013]) | 0.627 -> 0.631 (+0.005 [-0.027, +0.033]) | 0.557 -> 0.553 (ns) | 0.691 -> 0.688 (ns) | 0.632 -> 0.641 (ns) |
| original 91 | audited | 0.548 -> 0.562 (+0.012 [-0.015, +0.039]) | 0.709 -> 0.718 (+0.010 [-0.022, +0.037]) | 0.614 -> 0.615 (ns) | 0.730 -> 0.737 (ns) | 0.765 -> 0.777 (ns) |
| 78 batch-2 | audited | 0.451 -> 0.476 (**+0.037 [+0.012, +0.086]***) | 0.733 -> 0.755 (**+0.021 [+0.006, +0.036]***) | 0.646 -> 0.704 (**+0.056 [+0.021, +0.100]***) | 0.596 -> 0.659 (**+0.062***) | 0.608 -> 0.679 (**+0.070***) |

Per class on all 169 docs, audited labels (before -> after): body 0.821 -> 0.840*, list_item 0.611 -> 0.667*, caption 0.381 -> 0.494*,
artifact 0.755 -> 0.761*, table_cell / formula / footnote unchanged (ns). On the frozen v3 labels `caption` (0.385 -> 0.317*) and
`other` (0.474 -> 0.396*) are significantly *lower*: the v3-trained model had learned the v3 labeler's quirks (caption
continuation lines = `body`, GT-less lines = `other`), the audited model deliberately does not. Full per-class tables with CIs:
`reports/label-audit-eval-2026-12-18.json`.

**Honest reading.** (1) Scores on audited TEST labels are *not* an apples-to-apples win: the audited model and the audited TEST
labels come from the same (improved) labeler, so part of the gain is agreeing with the new labeler; the frozen-v3 column is the
only comparison that cannot be flattered by the audit, and there **nothing is significant for macro-F1 / heading F1 /
heading-level F1** (heading +0.009, ns). (2) What the audit does show with significance is that the non-heading classes were
mislabeled in bulk (caption, list_item, body, `other` = "GT-less"), and that the heading *labels* of theses were wrong
(chapter == section) and now nest. (3) **The hypothesised heading cap is not label noise of this kind**: on the original 91
documents heading F1 stays 0.63 (v3 labels) / 0.72 (audited) with or without the audit (ns), and the batch-2 regression
(original-91 `h2` 0.74 -> 0.69 when batch 2 was added) is not repaired (audited-label `h2` 0.730 -> 0.737, ns). (4) Post-hoc
diagnostics on TEST (not a recipe choice, do not tune on them): training without the 28 thesis/book docs: original-91 heading
F1 +0.017 (ns), batch-2 macro-F1 -0.015*; training on papers < 25 p only: original-91 heading F1 0.718 -> 0.763 (**+0.044***, equals the
heuristic's 0.761) but batch-2 heading-level F1 -0.054* and macro-F1 -0.021* - i.e. a document-type-conditioned model
(or per-type heads) is the lever for heading quality, not more mixed data. Dropping unmatched lines from TRAIN/VAL and scoring only
matched TEST lines: macro-F1 +0.016* (audited labels), heading F1 +0.002 (ns). (5) OOF accuracy rose 0.660 -> 0.704, but the *count* of
confident disagreements did not fall (14.5k -> 15.5k): labels moved (new `caption`/`list_item` boundaries), so cluster counts
across label sets are indicative only (`linesAfterAudit` in the report).

**Not fixed (identified).** Running headers `AUTHOR: TITLE` on every page labelled `body` (needs a margin-band + repetition rule
*before* block matching; one more full re-dump); 17.8% still unmatched (63k running-text lines of papers whose `\input` files
are missing, 25k math-heavy lines, 14k single characters, 9k numbered math lines); `\paragraph` run-in headings share the
line with body text; round-trip (DOCX/ODT) cluster noise (RTL text, glued list numbers) needs `soffice`; abstract heading is
not a heading in the GT (left as is: ambiguous).

Reproduce (work dir `~/odv-ml-work/audit/2026-12-18`, <= 6 cores):

```bash
uv run python audit_cache.py --data combined3.jsonl --out real-v3.npz && uv run python audit_oof.py --cache real-v3.npz --out oof-v3.npz
python -m latex_corpus.reparse --work-dir ~/odv-ml-work/latex --old-gt ~/odv-ml-work/latex/gt --out-gt $W/gt   # from tools/validation/latex-corpus
bun tools/validation/src/a11y/runPdfA11yBench.ts --set=external --gt-dir=<dir with pdf/ + gt/> --dump-features=out.jsonl  # 2 shards, MemoryMax=4G each
uv run python audit_merge.py --doc-prefix latex/ --base combined3.jsonl --new-dumps out*.jsonl --out combined-audit.jsonl --test-audited-out test-audited.jsonl
uv run python audit_cache.py --data combined-audit.jsonl --out real-audit.npz
uv run python audit_train.py --cache real-audit.npz --out runs --labels v3      # and --labels audit
uv run python audit_eval.py --cache real-audit.npz --before runs/v3_s* --after runs/audit_s* --splits-v2 splits/splits-v2.json --out eval.json
uv run --with pyarrow python export_dataset.py --combined combined-audit.jsonl --out ~/odv-ml-work/datasets/v4-audit-2026-12-18 --version v4-audit-2026-12-18
```

## splitVersion 4: arXiv batch 3 appended (TEST 169 -> 265 docs)

`splits/splits-v4.json` is `splits-v3.json` plus the 414 batch-3 arXiv documents (`make_split.py --latex latex.jsonl latex-b2.jsonl latex-b3.jsonl
--check-against splits/splits-v3.json`: all 1,246 re-read old docs kept their split, the 500 `synth2` docs are carried over, 414 new docs hash in:
231 train / 87 val / 96 test; nothing rebalanced; `test_make_split.py` re-derives every v3 and v4 entry from the hash rule and asserts v4 only adds docs).
Real TRAIN is now 652 docs (was 421), VAL 243 (was 156), TEST 265 (49 round-trip + 42 batch-1 + 78 batch-2 + 96 batch-3 arXiv; 371k lines, was 169 docs / 227k).
Batch-3 features are a NEW dump (`latex-b3.jsonl`, 745,804 lines, never merged into the older files; `combined4.jsonl` is the v4 union). Details of the batch
(source mix, acceptance bar, spot-check) are in `latex-corpus/README.md`. **Comparability break**: scores on the 265-doc TEST are not comparable with the
169-doc (v3) or 91-doc (v2) TESTs; use the subset columns below.

Memory note: the batch-3 training runs used a compact float64 per-row feature container (identical values, checked cell-for-cell against the dict
loader on 20k rows; peak ~6.4 GB RSS for the 2.3M-row `combined4.jsonl`, the plain dict loader was OOM-killed at an 11 GB cap). Master's
`FeatureStore`/`FeatRow` loader (ML-N) does the same job and is what this branch ships; the two give identical matrices.

Recipe B (real only, `--train-sources roundtrip,latex`, defaults) re-trained on the enlarged TRAIN, **3 seeds each side** (before = the splitVersion-3 recipe,
seeds 42/1/2, already reported; after = splitVersion 4, seeds 42/1/2; the before models are scored on the v4 TEST rows, so on the batch-3 docs they are zero-shot);
mean +- sd over seeds, paired document bootstrap (1,000 resamples) of the seed-averaged difference, "sig" = 95% interval excludes 0 (`before_after.py`):

| TEST subset | metric | heuristic | before (v3 recipe) | after (v4 recipe) | after - before [95% CI] |
|---|---|---|---|---|---|
| original 91 docs | macro-F1 | 0.349 | 0.537 +- 0.025 | 0.533 +- 0.023 | -0.010 [-0.052, +0.012] ns |
| original 91 docs | heading F1 | 0.668 | 0.627 +- 0.008 | 0.608 +- 0.011 | -0.018 [-0.046, +0.009] ns |
| v3 TEST, 169 docs | macro-F1 | 0.284 | 0.527 +- 0.018 | 0.526 +- 0.017 | -0.001 [-0.017, +0.014] ns |
| v3 TEST, 169 docs | heading F1 | 0.662 | 0.666 +- 0.006 | 0.675 +- 0.007 | +0.008 [-0.015, +0.036] ns |
| **full v4 TEST, 265 docs** | macro-F1 | 0.287 | 0.527 +- 0.017 | 0.536 +- 0.015 | +0.010 [-0.004, +0.028] ns |
| **full v4 TEST, 265 docs** | heading F1 | 0.669 | 0.682 +- 0.003 | 0.694 +- 0.006 | +0.012 [-0.006, +0.032] ns |
| 96 new batch-3 docs only | macro-F1 | 0.287 | 0.498 +- 0.004 | 0.544 +- 0.004 | +0.046 [+0.013, +0.081] sig |
| 96 new batch-3 docs only | heading F1 | 0.684 | 0.713 +- 0.015 | 0.730 +- 0.006 | +0.017 [-0.008, +0.045] ns |

Per-class F1 on the full v4 TEST (before -> after): significant gains only for `caption` 0.338 -> 0.386, `h2` 0.676 -> 0.691, `formula` 0.273 -> 0.287;
`other` is lower on the original 91 (0.430 -> 0.378, sig) and on the v3 TEST (0.474 -> 0.453, sig), flat on batch 3 and ns on the full TEST. On the batch-3 docs alone the gains are `caption`
(0.276 -> 0.393), `h5` (0.153 -> 0.292), `formula`, and `code` (0.03 -> 0.29, one or two documents; its seed sd is 0.2-0.4 everywhere, read nothing into it).

Reading: **batch 3 does not clearly help.** On the original distribution (91 docs) the point estimates are slightly lower (macro -0.010, heading -0.018, both ns;
the batch-2 regression of -0.04 did not get worse and is no longer significant, but it did not recover either). On the combined 265-doc TEST macro-F1 (+0.010) and
heading F1 (+0.012) are positive but their intervals include 0. The only significant improvement is on the new documents themselves (+0.046 macro), i.e. the same
in-distribution adaptation seen after batch 2, and 96 of the 265 TEST docs are now batch-3 docs, so the full-TEST point estimate is partly that adaptation.
The spot-check shows batch-3 heading labels are noisier (67% PDF-side vs 81% for batch 2) and 27.7% of its lines fall back to `other`, which likely caps
the benefit. The model is not promoted: `runtimeActive` stays false and `model-status.json` is unchanged. Every run is on `~/odv-ml-work/leaderboard.jsonl`
(`corpus-v4`, seeds 42/1/2; `corpus-v3`, `corpus-v2` rows are back-filled).

## splitVersion 5: PMC batch 4 appended (TEST 265 -> 374 docs)

`splits/splits-v5.json` is `splits-v4.json` plus the 597 PMC documents (`make_split.py --pmc ... --check-against splits/splits-v4.json`: all 1,660 re-read old docs kept their split, the 500
`synth2` docs are carried over, 597 new docs hash in with source `pmc`, same sha256 rule as `latex`: 363 train / 125 val / 109 test). **The v4 TEST is unchanged** (265 docs; `test_make_split.py`
re-derives every v3 / v4 / v5 entry from the hash rule and asserts v5 only adds `pmc/*` docs). v5 TEST = 374 docs, 461,590 lines. Real TRAIN 1,015 docs (1.29M lines). Batch-4 features are a NEW dump
(`~/odv-ml-work/pmc-b4/pmc-b4.jsonl`, 469,611 lines; `combined5.jsonl` = v4 union + PMC, never merged into older files). Source mix, licences, journal / publisher / year / language spread, the heading-numbering
table, heading spot-check and the label-noise clusters are in `latex-corpus/README.md` ("Batch 4"). The canonical parquet of the PMC rows is `~/odv-ml-work/datasets/v5-pmc-2026-12-18/` (same format as
`v4-audit-2026-12-18`: 121 float32 feature columns = v4's 71 + the newer ctx / dh / lex columns; PMC labels come from the already-audited labeler, so `label_v3 == label_audit`).

**Labeler caveat (confound).** PMC labels come from the current labeler (audit matcher fixes F1-F5, 7.1% unmatched); the arXiv rows in the training file are the frozen v3 labels (26-28% unmatched in batches 2/3), because
the leaderboard and splitVersion comparability rest on them. A model trained on both therefore also learns "PMC conventions" (few `other`, many `list_item` bibliographies) that differ from the arXiv ones.

**Memory.** The 2.19M-row real-only file does not fit a 6 GB cap with the float64 loader (OOM-killed in the loader with float64, and again in the OOF hybrid tuning with float32). `dataset.load_jsonl` now fills ONE preallocated matrix (no `np.vstack` copy) and honours
`ODV_FEATURE_DTYPE=float32` (training peak 5.9 GB RSS inside the 6 GB cap); `train.py` got `--parity-test-sample N` and `--no-suspects` (the pure-Python exporter needs ~13 min per 460k rows and ~1 h for the suspect-label pass over all rows;
the exporter itself is unchanged and its parity check still ran, on 30k TEST + 3k train + 3k val rows: PASS in all six runs, max abs diff <= 2.7e-9) and `lean_combined.py` (drops synthetic rows, `outline_*` features and the text; the recipe never uses them).
`--hybrid-tune val` instead of the OOF tuning (also memory); the hybrid columns of these rows are therefore not comparable with the earlier leaderboard rows. Model columns are unaffected.
Because float32 differs from the v4 float64 runs, "before" is re-trained on the same float32 pipeline (`B4f_s*`: TRAIN = roundtrip + arXiv only, i.e. exactly the v4 recipe); the original float64 `B4_s*` models score within noise of it
(v4 TEST macro-F1 0.536 vs 0.542; orig-91 heading F1 0.613 vs 0.624; PMC TEST heading F1 0.672 vs 0.652; the only significant float64 -> float32 differences are on the PMC TEST: heading F1 -0.020, unnumbered-heading F1 -0.022; `pmc_eval_f32check`).

Recipe B (real only, defaults of `train.py`, `--train-sources roundtrip,latex` before / `roundtrip,latex,pmc` after), **3 seeds each side** (42, 1, 2), mean +- sd over seeds, paired document bootstrap (1,000 resamples)
of the seed-averaged difference, "sig" = 95% interval excludes 0 (`pmc_eval.py`; `before` scores the PMC TEST zero-shot). Heading F1 is level-agnostic (any `h1..h6` vs any); "numbered" / "unnumbered" restrict the
heading F1 to PDF lines that do / do not start with a number (`startsWithNumbering`), for gold, prediction and the false positives alike. "excl. code": macro-F1 without the `code` class (1-2 documents; its F1 swings 0.0-0.9 with the seed).

| TEST subset | metric | heuristic | before | after | after - before [95% CI] |
|---|---|---|---|---|---|
| original 91 docs | macro-F1 | 0.349 | 0.549 +- 0.004 | 0.531 +- 0.024 | -0.008 [-0.034, +0.027] ns |
| original 91 docs | macro-F1 (excl. code) | 0.320 | 0.523 +- 0.004 | 0.535 +- 0.007 | +0.010 [-0.005, +0.024] ns |
| original 91 docs | heading F1 | 0.668 | 0.624 +- 0.015 | 0.629 +- 0.016 | +0.004 [-0.020, +0.032] ns |
| original 91 docs | heading F1, unnumbered lines | 0.526 | 0.481 +- 0.016 | 0.491 +- 0.015 | +0.009 [-0.021, +0.041] ns |
| v4 TEST, 265 docs | macro-F1 | 0.287 | 0.542 +- 0.002 | 0.526 +- 0.013 | -0.011 [-0.031, +0.010] ns |
| v4 TEST, 265 docs | macro-F1 (excl. code) | 0.263 | 0.533 +- 0.004 | 0.535 +- 0.004 | +0.002 [-0.008, +0.011] ns |
| v4 TEST, 265 docs | heading F1 | 0.669 | 0.697 +- 0.007 | 0.687 +- 0.008 | -0.009 [-0.023, +0.004] ns |
| v4 TEST, 265 docs | heading F1, numbered lines | 0.850 | 0.888 +- 0.006 | 0.886 +- 0.003 | -0.003 [-0.012, +0.006] ns |
| v4 TEST, 265 docs | heading F1, unnumbered lines | 0.524 | 0.559 +- 0.010 | 0.548 +- 0.012 | -0.011 [-0.029, +0.007] ns |
| **new PMC TEST, 109 docs** | macro-F1 | 0.311 | 0.374 +- 0.009 | 0.542 +- 0.014 | +0.175 [+0.135, +0.225] sig |
| **new PMC TEST, 109 docs** | heading F1 | 0.633 | 0.652 +- 0.017 | 0.790 +- 0.008 | +0.138 [+0.093, +0.186] sig |
| **new PMC TEST, 109 docs** | heading F1, numbered lines | 0.515 | 0.854 +- 0.010 | 0.916 +- 0.005 | +0.062 [+0.030, +0.097] sig |
| **new PMC TEST, 109 docs** | heading F1, unnumbered lines | 0.657 | 0.602 +- 0.018 | 0.760 +- 0.009 | +0.157 [+0.102, +0.220] sig |
| full v5 TEST, 374 docs | macro-F1 | 0.266 | 0.475 +- 0.001 | 0.495 +- 0.010 | +0.025 [+0.004, +0.047] sig |
| full v5 TEST, 374 docs | macro-F1 (excl. code) | 0.247 | 0.469 +- 0.004 | 0.506 +- 0.005 | +0.038 [+0.027, +0.050] sig |
| full v5 TEST, 374 docs | heading F1 | 0.660 | 0.685 +- 0.008 | 0.715 +- 0.008 | +0.030 [+0.013, +0.049] sig |
| full v5 TEST, 374 docs | heading F1, numbered lines | 0.812 | 0.884 +- 0.006 | 0.890 +- 0.004 | +0.006 [-0.003, +0.016] ns |
| full v5 TEST, 374 docs | heading F1, unnumbered lines | 0.569 | 0.573 +- 0.009 | 0.619 +- 0.012 | +0.046 [+0.022, +0.073] sig |

(Full per-class tables: `~/odv-ml-work/pmc-b4/pmc_eval.md`; the heuristic column of the numbered / unnumbered rows is the shipped heuristic on the same lines.) On the PMC TEST, `after` per class (before -> after): `h2` 0.533 -> 0.731,
`h3` 0.420 -> 0.762, `list_item` 0.620 -> 0.873, `caption` 0.275 -> 0.574, `footnote` 0.066 -> 0.334, `table_cell` 0.362 -> 0.488, `other` 0.163 -> 0.359 (all sig; `h4` / `h5` ns, 142 / 9 lines).
On the old distributions the only significant per-class moves are `body` -0.012 (orig-91) / -0.009 (v4), `list_item` -0.023 and `h5` -0.021 (v4), `other` +0.058 / +0.016 and `h4` +0.109 (orig-91).

Reading: **the new corpus helps on the new corpus, and it does not help on the old one.** (1) On the PMC TEST the arXiv-trained model is barely better than the shipped heuristic (macro-F1 0.374 vs 0.311; unnumbered-heading F1 0.602, *below* the heuristic's
0.657): a model trained on arXiv layouts does not transfer to publisher templates. Adding PMC TRAIN lifts it to 0.542 macro / 0.790 heading F1 (+0.175 / +0.138, sig), and the unnumbered-heading F1 from 0.602 to 0.760.
(2) On the 91 original and the 265 v4 TEST documents nothing is distinguishable from zero: macro-F1 -0.008 / -0.011 (ns, driven by `code`: excl. `code` the point estimates are +0.010 / +0.002), heading F1 +0.004 / -0.009 (ns),
unnumbered-heading F1 +0.009 / -0.011 (ns). The model is not worse on arXiv, but it is not better either, as after batches 2 and 3. (3) The full v5 TEST gain (+0.025 macro, +0.030 heading) is the PMC part of it:
109 of 374 TEST docs are PMC, so it is mostly the in-distribution adaptation again, and the "unnumbered" gain (+0.046) is likewise carried by PMC (79% of PMC gold heading lines are unnumbered, vs 54% in the v4 TEST).
(4) Numbered headings were never the problem (F1 0.85-0.92 everywhere, before and after); the model's weakness is unnumbered headings (0.48-0.60 before), and PMC is where unnumbered headings are the majority.
Caveats: the "before" model never saw a publisher template, so the PMC gain is partly the unavoidable domain gap; the labeler difference described above is a second confound; only 3 seeds; `h4`-`h6`, `formula` and `code` are too rare / too
document-specific to read anything into. The model is not promoted: `runtimeActive` stays false, `model-status.json` unchanged. All six runs are on `~/odv-ml-work/leaderboard.jsonl` (`corpus-v5`: `B5_s*` after, `B4f_s*` before).
`~/odv-ml-work/current.env` was NOT switched to `combined5` (the nightly queue jobs train with `--train-sources roundtrip,latex` and would silently drop `pmc`, and this branch is not merged yet).

## Job queue, backlog and leaderboard

`ml/queue/` is a memory-aware job queue with systemd scopes, a backlog fed by an idle hook, and `leaderboard.py`; see `ml/queue/README.md`
(`./queue.sh status|enqueue|cancel|log|install|seed-backlog`). The batch-3 pipeline itself ran through it as chained jobs
(fetch -> process -> dump -> split -> train x3 -> before/after).

## Input contract

JSONL, one object per line:

```json
{
  "doc": "doc-id",
  "split": "train",
  "page": 1,
  "line": 0,
  "text": "Introduction",
  "label": "h1",
  "heuristic": "body",
  "features": {"font_size": 22.0, "is_bold": 1}
}
```

`split` is `train` | `val` | `test`. Documents must not appear in more than one
split. `label` and `heuristic` use this fixed class order (index = class id):

`body`, `h1`, `h2`, `h3`, `h4`, `h5`, `h6`, `list_item`, `caption`, `footnote`,
`artifact`, `table_cell`, `formula`, `other`, `code`

`code` (monospace blocks, label-set v2) is appended LAST because class ids are positional; the TS list is
`packages/pdf-a11y/src/model/lineRoleLabels.ts`. Its GT comes from the benchmark's code-block ground truth
(`A11yBodyBlock.kind === 'code'`, mono-font styles in the source DOCX/ODT); the heuristic emits it for
monospace-run code blocks.

Optional sidecar `<file>.schema.json` may list `featureNames`. The trainer
derives the feature list from the data (sorted) and stores it in the model.

## Commands

Synthetic smoke test (no real PDFs required):

```bash
cd tools/validation/ml
uv sync

uv run python make_synthetic.py \
  --out ~/odv-ml-work/synthetic.jsonl

uv run python train.py \
  --data ~/odv-ml-work/synthetic.jsonl \
  --out ~/odv-ml-work/run \
  --work-dir ~/odv-ml-work \
  --emit-fixtures ./fixtures
```

Optional Optuna search (N trials, maximize val macro-F1) and/or retrain on the
top-K gain features:

```bash
uv run python train.py \
  --data ~/odv-ml-work/synthetic.jsonl \
  --out ~/odv-ml-work/run-tuned \
  --work-dir ~/odv-ml-work \
  --tune 20 \
  --prune-features 12
```

Score rows with the exported JSON (no LightGBM):

```bash
uv run python score_export.py \
  --model ~/odv-ml-work/run/odv-gbdt-v1.json \
  --data ~/odv-ml-work/synthetic.jsonl \
  --split test \
  --out ~/odv-ml-work/run/preds.jsonl
```

`train.py` checks that `score_export` probabilities match LightGBM `predict` (same iteration count) to `1e-5`
on the full test split plus a seeded sample of train/val rows, and **exits non-zero (no fixtures written)** if
it does not. Regression test for the exporter: `uv run python test_export_parity.py`.

Export exactness: split thresholds are written at full float64 precision. (Rounding them to 6 significant
digits broke parity on real data — thresholds are midpoints between adjacent training values.) Nodes whose
`missing_type` is `None` are exported with `defaultLeft = (0 <= threshold)` because LightGBM maps NaN to 0.0
there.

## Outputs

| Path | Committed? |
| --- | --- |
| `--out/odv-gbdt-v1.json` | no (work dir) |
| `--out/model.txt` | no |
| `--out/metrics.json` | no |
| `--work-dir/suspect-labels.jsonl` | no |
| `fixtures/parity-model.json` | yes (< 200 KB) |
| `fixtures/parity-fixture.json` | yes (≤ 50 rows) |

`metrics.json` has per-class precision/recall/F1 for the model and the
`heuristic` baseline, macro-F1, confusion matrix, and gain importances.

Label-noise report: lines where the model predicts a *different* class with
probability > 0.9, top 200, written to `suspect-labels.jsonl`.

## Export format `odv-gbdt-v1`

Numerical splits only. Walk left when `value <= threshold`. Null/NaN goes left
iff `defaultLeft == 1`. Child `>= 0` is an internal node; child `< 0` is a leaf
encoded as `~leafIndex` (`-(leaf+1)`). Raw score for class `k` is
`initScore[k] + sum(leafValue)` over that class's trees; probabilities are
softmax.

The TypeScript scorer should consume `fixtures/parity-model.json` against
`fixtures/parity-fixture.json` (`expected` is the probability vector).

## Document-as-sequence models (ML-O, `seq/`)

A BiGRU (+ char-CNN over the line text) over the sequence of lines of a document beats the per-line LightGBM B on the
splitVersion 3 TEST: macro-F1 0.527 -> 0.633 (169 docs, sig) and 0.537 -> 0.656 (original 91 docs, sig); level-agnostic
heading F1 0.666 -> 0.739 (169, sig) and 0.627 -> 0.676 (91, ns [-0.011, +0.104]); 3 seeds, paired document bootstrap.
Most of it is sequence context (+0.06 macro, same features) and the rest line text (+0.04; B has no text features, so
that part is not like-for-like). 0.3-1.1 MB fp16 weights, ONNX-exportable, a dependency-free JS port reproduces it.
Stacking LightGBM scores (+0.014) and distilling it do not pay; Viterbi transition decoding does not help. Not wired into
the viewer, weights not published. Round 2: trained to plateau (5 seeds), int8 = 0.55 MB with no measurable loss, still +0.05 macro / +0.078 heading F1 over a lexical-feature LightGBM, replicates on audited labels. Details, ablations (GRU vs Transformer, window length, +text), export notes:
[`seq/README.md`](seq/README.md).

## Lexical features + stacked text model (schema v4/v5, `ml/textfeat`)

Hypothesis: headings / captions / footnotes / lists / code are signalled by the *text* of the line, and the schema-v3
features under-use it (before this change only `startsWithNumbering`, `startsWithBullet`, `endsWithPunct/Colon`,
`isAllCaps`, `capitalizedRatio`, `wordCount` and two English-only keyword flags existed).

### What was added (all strictly additive; no existing column changes name, value or position)

* **`lex_*` (31 columns, `LEX_FEATURE_NAMES`, `LINE_FEATURE_SCHEMA_VERSION = 4`)**: `computeLexicalFeatures(text)` in
  `lineFeatures.ts`, a pure function of the trimmed line text, mirrored by `lex_features.py` (so a dump can be upgraded
  from its `text` column). Unicode general categories instead of English words: digit / punctuation / symbol / math
  (Sm, Greek, math-alphanumerics) / CJK fractions, title-case word ratio, all-caps word fraction, comma density; ending
  cues (`,;` / hyphenated break / sentence terminator after closing quotes / digit / `(3.1)` equation number / `;{}`),
  `startsLower`; leading markers (roman or `A.` / `A.1`, `[12]` / `[Smith99]`, superscript or `*†‡§¶`, CJK `第N章` / `一、`,
  any symbol/dash/punctuation bullet); `Figure|Table` + id (+ separator) captions in en/de/fr/es/ru/zh/ja; keyword flags
  for Abstract / References / Appendix+Acknowledgements / Chapter-Section-Part in the same languages (+ ko headings);
  URL/DOI; code cues (`{}[]<>=;_\|&#$^~` density, assignment/operator tokens, language-neutral code starts such as
  `#include`, `def `, `//`); TOC dot leaders. Parity: `fixtures/lex-parity-fixture.json` (108 hand-picked multilingual
  lines, checked by `lexicalFeatures.test.ts` and `test_lex_features.py`) **and** 0 mismatches over 65,841 unique real
  lines (TS vs Python, all 31 columns) plus 0 mismatches between a fresh TS re-dump and the old dump on the 71 older
  columns (162,897 rows, 11.6 M cells).
* **`txt_p_<class>` (15 columns, schema 5)**: `text_stack.py` trains a hashed char 2-4-gram (FNV-1a over code points,
  2^13 buckets, digits -> `0`, first 64 code points + boundary markers, binary tf, `1/sqrt(nnz)` row scale) multinomial
  logistic regression on real TRAIN lines (class-balanced, power 0.5), **out-of-fold** (grouped by document, 5 folds) for TRAIN
  rows and the all-TRAIN model for VAL/TEST, using the *dequantised* int8 weights that the export contains. Text alone:
  VAL / TEST macro-F1 0.366 / 0.359 (OOF on TRAIN 0.344: no leakage; C = 1 beat 4 and 16). Exportability: a companion
  `odv-textlr-v1` JSON, **165 KB** (int8 weights, 15 x 8192, base64; limit was 300 KB), scored in TS by `textModel.ts`
  (pinned to the Python reference by `fixtures/textlr-fixture.json`; also 0.0000057 max abs difference on 17,228 real val/test
  rows vs the dump). `odv-gbdt-v1` itself is untouched; a model using `txt_p_*` is exported with `meta.schemaVersion` 5
  and `meta.companion = "odv-textlr-v1"`. The release tooling accepts schema 2-4 only, so a schema-5 model cannot be published
  until a loader wires the companion (not done: evaluation only). A linear SVM was not pursued: it has no probabilities and
  the LR already sits at the text-only ceiling of this corpus; `--C`/`--max-iter` are the only knobs.

### Data (versioned, never committed): `~/odv-ml-work/textfeat/`

* `combined3-lex-v4x.jsonl` = `combined3.jsonl` + `lex_*`. The round-trip PDFs are not on pika, but the arXiv PDFs (both batches)
  are, so **every arXiv row (901,591) is a fresh TS dump** (`runPdfA11yBench.ts --dump-features --set=external`, run in
  chunks of 30 docs to bound memory; text, labels and `charCount` agree with the frozen rows, 0 disagreements) and takes its
  `lex_*` from TS on the **full** line text. Round-trip/synthetic rows (116,442) are derived from the dump's `text`, **which
  the dump truncates to 80 chars**: for longer lines the fraction/head cues are computed on the prefix (approximate) and the six
  tail cues `lex_ends*` are `null` (38,786 rows). Hence the arXiv-only TEST subset is the clean read; the round-trip subset
  (49 docs) is approximate and shows no gain. A re-dump of the round-trip set would fix this.
* `combined3-textfeat-v1.jsonl` = the above + `txt_p_*`. Splits unchanged (`splits-v3.json`).
* Memory: `dataset.load_jsonl` now stores features in one float64 matrix (`FeatRow` views) - train.py's peak RSS fell from 13.4 GB to
  4.5-5.4 GB with bit-identical models (`test_dataset_lean.py`); `before_after.py` / `bootstrap_ci.py` load only TEST.

### Evaluation (splitVersion 3 TEST, recipe B = `--train-sources roundtrip,latex`, identical params)

`ablate_features.py` trains the exact recipe-B booster (`train_booster`) in-process for every (config, seed) and keeps the
per-document TEST confusion matrices; it reproduces `train.py` exactly (base seeds 42/1/2 = 0.5327 / 0.5028 / 0.5458, the committed
`B3_s*` numbers; `train.py --exclude-features '^(outline_|txt_)' --seed 42` = 0.578 test macro-F1, parity PASS, 485 KB, same as the in-process
`lex` seed 42). 6 seeds (42,1,2,3,4,5), paired document bootstrap (1,000 resamples) of the seed-averaged difference; **sig** =
95% interval excludes 0. Variants were compared on VAL macro-F1 (base 0.494 +- 0.009, lex 0.539, txt 0.534, lex+txt 0.546, 6 seeds); TEST
numbers below are for the final variants only (the group ablations are diagnostics, not used to select).
"macro w/o code" drops the `code` class: TEST code is one dominant document, so its F1 flips between ~0.03 and ~0.97 across
seeds/variants (base 0.61 +- 0.27, lex 0.50 +- 0.32) and dominates macro-F1 noise.

All 169 TEST docs (226,511 lines), mean over 6 seeds, delta vs base [95% CI]:

| metric | heuristic | base (B) | + lex | + txt | + lex + txt | lex - base | lex+txt - base |
|---|---|---|---|---|---|---|---|
| macro-F1 | 0.284 | 0.527 | 0.560 | 0.547 | 0.553 | +0.033 [+0.020,+0.046] sig | +0.031 [+0.017,+0.046] sig |
| macro-F1 w/o code | 0.257 | 0.521 | 0.565 | 0.543 | 0.565 | +0.044 [+0.032,+0.055] sig | +0.044 [+0.033,+0.056] sig |
| heading F1 (any level) | 0.662 | 0.664 | 0.680 | 0.687 | 0.702 | +0.016 [+0.005,+0.028] sig | +0.037 [+0.010,+0.074] sig |
| h1-h3 mean F1 | 0.454 | 0.628 | 0.649 | 0.632 | 0.651 | +0.021 [+0.003,+0.038] sig | +0.023 [+0.004,+0.043] sig |
| h1 / h2 / h3 | .38/.53/.45 | .530/.669/.683 | .558/.688/.703 | .497/.716/.682 | .527/.722/.703 | h1 +0.026 ns, h2 +0.018 sig, h3 +0.020 sig | h1 -0.004 ns, h2 +0.052 sig, h3 +0.020 sig |
| list_item | 0.530 | 0.584 | 0.618 | 0.609 | 0.612 | +0.034 [+0.009,+0.063] sig | +0.028 [+0.001,+0.061] sig |
| caption | 0.012 | 0.385 | 0.391 | 0.413 | 0.420 | +0.006 ns | +0.034 [-0.007,+0.076] ns |
| footnote | 0.442 | 0.642 | 0.659 | 0.652 | 0.649 | +0.019 [+0.002,+0.041] sig | +0.007 ns |
| table_cell | 0.000 | 0.368 | 0.417 | 0.409 | 0.424 | +0.049 [+0.008,+0.091] sig | +0.056 [+0.012,+0.100] sig |
| code | 0.633 | 0.608 | 0.496 | 0.607 | 0.401 | -0.109 ns [-0.250,+0.019] | -0.144 ns [-0.224,+0.001] |

Original 91 TEST docs (6 seeds): macro-F1 0.533 -> 0.555 (+0.022 [+0.001,+0.039] sig), w/o code 0.527 -> 0.555 (+0.027 sig), heading F1
0.630 -> 0.646 (+0.016 ns), h1-h3 0.562 -> 0.588 (+0.025 sig), list_item 0.752 -> 0.773 (+0.032 sig), table_cell 0.421 -> 0.415 (ns),
footnote 0.819 -> 0.817 (ns), caption 0.404 -> 0.391 (ns). lex+txt: macro-F1 +0.018 ns, heading F1 +0.010 ns, h2 +0.040 sig.
arXiv-only subset (120 docs, exact TS lexical features): lex macro-F1 0.520 -> 0.544 (+0.029 sig), w/o code 0.538 -> 0.580 (+0.042 sig),
heading F1 0.694 -> 0.711 (+0.017 sig), list_item +0.042 sig, table_cell +0.053 sig, h2 +0.023 sig; lex+txt heading F1 +0.042 sig, h2 +0.051 sig,
caption +0.035 [-0.002,+0.079] ns. Round-trip-only (49 docs, approximate lexical): no significant gain (macro-F1 +0.005 ns; h2 -0.022 sig).
Seed noise (sd across seeds) is 0.005-0.03 on macro-F1 and up to 0.05 on h1; 3-seed (42,1,2) results give the same signs with larger
swings (lex macro-F1 +0.047 on 169 docs, `code` flips).

Group ablations (drop one lex group from `lex`, 6 seeds, all 169 docs, delta vs full `lex`, w/o-code macro-F1 / heading F1): char-class
fractions (`digit/punct/symbol/math/cjk/titleCase/upperWord/startsLower/commaFrac`) -0.027 sig / -0.033 sig (h1 -0.065 sig, list -0.014 sig);
URL + dot leader -0.015 sig / -0.010 ns; leading markers -0.006 sig / -0.015 ns (list_item -0.011 sig); caption + section keywords -0.003 /
-0.012 ns (footnote -0.010 sig); ending cues -0.003 / -0.010 ns; code cues -0.003 / -0.013 ns (code F1 -0.094 sig). Individually the
keyword / caption / code / ending groups are small and statistically indistinguishable from redundant with the rest; the broad character-class
statistics carry most of the gain. The multilingual keyword lists are therefore cheap insurance rather than a measured win here (the
corpus is ~all English).

Full `train.py` exports (seed 42, with hybrid thresholds, parity vs LightGBM on 232,511 rows): `lex` 485 KB, schema 4, parity PASS, hybrid test
macro-F1 0.575 / heading F1 0.672 (model 0.578 / 0.665; base B model 0.533 / 0.658); `lex+txt` 494 KB, schema 5 + companion, parity PASS,
hybrid test macro-F1 0.560 / heading F1 0.714 (model 0.525 / 0.701, seed-42 `code` collapse).

Reading (honest):
1. **Lexical features help, modestly and significantly**: +0.03 macro-F1 (+0.044 without `code`), +0.016 heading F1, +0.02 h1-h3, and +0.03-0.05 on
   list_item / table_cell / footnote, consistent across seeds, the 91-doc and 169-doc TEST and the arXiv subset. Captions do not move
   (the heuristics' `Figure N:` handling plus the layout cues already carry them; F1 0.39 is limited by labels, not features).
2. **Heading F1 gains are real but small** (level-agnostic +0.016 [+0.005,+0.028]); still well below any threshold that would justify turning
   the runtime model on by itself. `h2`/`h3` gain, `h1` is noisy (+-0.05 across seeds).
3. **The stacked text model adds little on top of `lex`**: lex+txt vs lex is n.s. on macro-F1 (-0.002) and on heading F1 (+0.020 [-0.005,+0.055]);
   it does improve `h2` (+0.034 sig) and `caption` (+0.028 sig) and hurts `footnote` (-0.011 sig) and h1 (n.s.). Alone, txt gives +0.020 macro-F1.
   It also makes the `code` document less stable (a text-only model sees one document's code as prose), and it costs a 165 KB companion and
   a new schema. By VAL macro-F1 lex+txt (0.546) edges lex (0.539) but within one seed sd (0.007-0.008).
4. **Recommendation**: ship `lex` (schema 4: additive columns, same `odv-gbdt-v1` format, +3 KB model, no companion). Keep `text_stack.py` /
   `textModel.ts` as an option if heading-level quality becomes the priority (h2 +0.05) and the `code` instability is addressed (e.g. merge
   `txt_p_code` away or add code-heavy training docs). No model weights, dumps or corpora were committed or published.
5. Context: the document-as-sequence model above (ML-O, which has its own char-CNN over the line text) is still far ahead of any per-line
   LightGBM variant on this TEST (macro-F1 0.633 vs lex 0.560 vs B 0.527; heading F1 0.739 vs 0.680 vs 0.664); the lexical columns close
   roughly a third of that macro-F1 gap for the shipped GBDT format without changing the runtime architecture.

## Hyper-parameter sweep (ML-P, `sweep/`)

Noise-aware tuning of the LightGBM line-role model: grouped-by-document 5-fold CV over TRAIN+VAL (repeated with different fold
seeds; TEST never used for selection), Optuna TPE + pruning over LightGBM params and training choices (feature groups, class /
corpus / document-length / long-document weights), re-scoring of the top configs with fresh fold seeds, then **one** TEST
evaluation of the frozen config with a paired document bootstrap. Result in short: on the audited labels a `ctx+dh`
config (16 leaves, lr 0.063, ~84 rounds, 954 KB, parity PASS) improves heading F1 (+0.04) and h1-h3 level F1 (+0.03..0.04)
beyond the bootstrap CI on the full 169-doc TEST, while composite / macro-F1 do not clear their CI because the single-document
`code` class collapses; seed ensembles and thesis/paper split models do not help. Details, tables and caveats:
[`sweep/RESULTS.md`](sweep/RESULTS.md). Run / resume: `sweep/sweep_continue.sh` (header documents the knobs); the ledger lives in
`~/odv-ml-work/sweep4/ledger.jsonl`.
