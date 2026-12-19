# model-line-role-seq-v1 (BiGRU + text, int8) — OPT-IN release + evidence

- Release: https://github.com/aaronshaf/office-document-viewer/releases/tag/model-line-role-seq-v1 (second asset family next to `model-line-role-v1`)
- Asset `line-role-seq-2026-12-18-958b8315.bin` (557,680 B, cap < 1 MB), sha256
  `958b831584d22b3507669f8953e720e60b3854776651c98997c831ad942f0c62`; container `odv-seq-v1` = `ODVSEQ1\0` | u32le manifest length | manifest JSON | int8 weights (+ fp16 row scales).
  Weights: `export_r2_d128_int8` (2-layer BiGRU d=128 + char-CNN over the first 48 code points of the line text, seed 1). Never in git; pointer `tools/validation/ml/model-release-seq.json`.
- Flag: `?lineRoleModel=seq` (or `VITE_LINE_ROLE_MODEL=seq`). Default stays the GBDT; `?lineRoleModel=0` disables both. With `seq`, the GBDT is also loaded as the fallback
  (seq failure -> GBDT -> heuristics).
- Runtime parity (TS `seqNet.ts` vs the quantised torch model, full contract incl. page flags, char ids and 128/64 windows): max |log-prob diff| 8.6e-6 over 162 lines x 15 classes, argmax identical (fixture `seq/fixtures/seq-runtime-fixture.json`, generator `seq/make_runtime_fixture.py`); network parity vs `seq-parity{,-int8}.json` < 2e-4.
- Speed (bun, one thread): 0.70 ms/line over 3,000 lines at stride 64 (1.0 ms/line on a 162-line doc: fixed per-window cost); model load 15 ms. tracemonkey (≈1,300 lines) scores in 1.3 s, rfc9457 0.5 s, arXiv paper 0.56 s. Runs inside the existing parse worker (never on the main thread); default budget 12 s per document, stride-64 overlap is dropped when the projection exceeds the budget, then it aborts to the fallback.

## Honest offline metrics (frozen-v3 TEST, 169 docs, 5-seed mean of the same config; shipped weights = seed 1)
| | LightGBM B (= shipped GBDT recipe) | seq d128 int8 |
|---|---|---|
| macro-F1 | 0.527 | 0.638 |
| level-agnostic heading F1 | 0.666 | 0.762 |
| h1 / h2 / h3 F1 | 0.515 / 0.671 / 0.682 | 0.601 / 0.779 / 0.765 |
| heading-level accuracy | 0.622 | 0.715 |
| list_item / caption / footnote F1 | 0.584 / 0.385 / 0.637 | 0.650 / 0.614 / 0.678 |
Caveats (also on /status): part of the gain comes from reading the line text (a lexical LightGBM with the same text reaches macro-F1 0.587, i.e. closes about half the gap);
labels are the frozen v3 labeler ground truth (22.5% of TEST lines are unmatched `other`), not human annotation; h4-h6 are weak; in documents the model still only demotes / re-levels headings.

## In-product evaluation (round-trip bench, 12 core docs, `ODV_SEQ_MODEL=... ODV_PROMOTE=... bun tools/validation/src/a11y/runPdfA11yBench.ts`)
| metric | heuristic | GBDT (shipped) | seq, demote-guarded, promote OFF (shipped policy) | seq, promote guarded | seq, promote all |
|---|---|---|---|---|---|
| headingF1 | 0.6957 | 0.6957 | **0.7061** | 0.6847 | 0.6680 |
| headingLevelAcc | 0.3748 | 0.5521 | **0.6438** | 0.6327 | 0.6352 |
| hierarchyValidRate | 1.0 | 1.0 | 1.0 | 1.0 | 1.0 |
| listF1 / tableF1 / footnoteF1 / codeF1 | 0.4673 / 0.9089 / 1.0 / 0.9167 | identical | identical | identical | identical |
- Promotion of paragraphs to headings DROPS heading F1 (0.6847 guarded, 0.668 all vs 0.7061 off) => promotion stays OFF, as for the GBDT. Lists/tables/footnotes/code are not restructured by any model, so list F1 is unchanged by design (the sequence model scores them but the viewer only applies headings).
- These round-trip docs may overlap the training data; the level-accuracy gain is optimistic (same caveat as the GBDT note).
- Without the demote guard: heading F1 0.7038, level 0.6544.

### Real-PDF sanity (viewer parse path, `bun tools/validation/src/a11y/seqModelSanity.ts`) — heading counts heuristic / GBDT / seq
| doc | heuristic | GBDT | seq |
|---|---|---|---|
| pdfjs-tracemonkey | 24 | 24 | 24 (no heading lost; scoring 1.3 s) |
| rfc9457 | 33 | 33 | 29 (loses `Table of Contents` and three author-name "headings"; numbered `3.1.x` and `Appendix` kept) |
| arXiv 2411.12035 | 18 | 18 | 17 (14 re-levelled one level deeper: sections h1->h2, subsections h2->h3, plausible: title is the h1) |
| irs-form-w9 / 1040 | 28 / 4 | 28 / 4 | 28 / 4 (1 re-level) |
| pdfjs-canvas-vectors | 9 | 9 | **2 — REGRESSION:** `Attributes` / `Methods` / `TextMetrics interface` headings demoted |
- Found while evaluating: unguarded, the seq model confidently (P(heading) 0.02) labels tracemonkey `Abstract` and `References` as `other` and demotes real subsection headings
  (`3.1.1. "type"`, `Appendix B.`). Fix: a demote guard (new `demote: 'guarded'`) never demotes a heading carrying a strong structural cue the heuristics already trust (section keyword / numbered title);
  the model may only re-level those. The guard is a safety net, not a fix for the model: documents like canvas-vectors (API docs with unnumbered headings) still lose headings, which is one reason this stays opt-in.

## Live verification (https://aaronshaf.github.io/office-document-viewer/, Pages run 50353925523 for 5f5a068, local headless Chromium via Playwright against the live URLs)
Opt-in URL: `https://aaronshaf.github.io/office-document-viewer/?file=/office-document-viewer/test-documents/pdfjs-tracemonkey.pdf&lineRoleModel=seq`
- default (no flag): only the GBDT is requested (`line-role.manifest.json` 200, `line-role-2026-12-18-e31a023c.json` 200, body sha = pointer); no seq request; indicator "Structure: learned model + heuristics"; tracemonkey 24 reader headings, rfc9457 33 (unchanged).
- `?lineRoleModel=seq`: `models/line-role-seq.manifest.json` 200, `models/line-role-seq-2026-12-18-958b8315.bin` 200, **body sha256 = pointer sha256 `958b8315…0c62`**; indicator "Structure: sequence model + heuristics" (`data-model-kind="sequence"`, title names release `model-line-role-seq-v1`); Reader mode works: tracemonkey 24 headings (= heuristic), rfc9457 29 (33 heuristic; see the demotions above). The GBDT is fetched too (it is the fallback).
- `?lineRoleModel=0`: no model request of either family, no indicator, document opens (24 headings).
- seq URLs blocked: document opens, GBDT (default model) runs instead, indicator "Structure: learned model (sequence model unavailable)" (`data-fallback="sequence"`), 24 headings.
- all model URLs blocked: document opens, indicator "Structure: heuristics only (sequence model unavailable)", 24 headings.
- `/status?tab=a11y`: second row "Sequence line-role model (opt-in, not the default)" with release `model-line-role-seq-v1`, sha256 `958b831584d2…`, 557,680 bytes, metrics (macro-F1 0.638 vs 0.527, heading F1 0.762 vs 0.666, h1/h2/h3) and the caveats; with `&lineRoleModel=seq` the live check reads "Live check passed: this site serves release model-line-role-seq-v1 (sha256 958b831584d2…) and it verified."; with the seq URL blocked: "Live check failed (Failed to fetch) — … falls back to the default learned model, then to the heuristics."
- Known cosmetic gap: in the "fell back to the GBDT" tooltip the reason shows `—` when the sequence model never loaded (the failure happened in the loader, not in scoring).
- Offline specs: `apps/viewer/e2e/pdf-line-role-seq-model.spec.ts` (default / seq ok / 404 / blocked / tampered / corrupt / GBDT fallback / kill switch / status row).

## Known limitation (round 3, ML-O3)

The shipped model demotes real unnumbered headings (e.g. `pdfjs-canvas-vectors` 9 -> ~2). Round 3 (`tools/validation/ml/seq/README.md`, "Round 3") removed its dependence on the numbering token and improved unnumbered recall, but did NOT fix this regression on real API-reference style PDFs. Keep the model opt-in and keep the viewer's keyword/number demote guard.
