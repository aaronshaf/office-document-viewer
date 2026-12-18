# Synthetic PDF line-role corpus

Generates many varied PDFs with **exact** ground-truth structure for training and
benchmarking the PDF line-role classifier (`body`, `h1`–`h6`, `list_item`,
`caption`, `footnote`, `artifact`, `table_cell`, `formula`, `other`).

**Generated PDFs, HTML, JSONL, and GT JSON are never committed.** They live
under `~/odv-ml-work/synth/` (outside the repo). The pre-commit size/extension
guard already rejects `.pdf` and oversized dumps.

## Heading-level convention (must match round-trip GT)

Round-trip extraction (`extractGroundTruth`) keeps Word styles:

| Word / source     | `bodyBlocks` / `headings`                          |
|-------------------|----------------------------------------------------|
| Title style       | `kind: paragraph`, `isTitle: true` (not a heading) |
| Heading N         | `kind: heading`, `headings[].level = N`            |

`matchLineGroundTruth.ts` default `titleMode=promote` (unless `ODV_ML_TITLE_MODE=body`):

- Title → line role **`h1`**
- Heading N → **`h(N+1)`** when a Title exists (clamped to `h6`)
- Heading N → **`hN`** when there is no Title

This generator **always emits a Title**, so Heading 1 labels as `h2`, … Heading 5
as `h6`. The same shift is what ML-F (arXiv LaTeX GT) uses. JSON files record
both the round-trip fields and a `blocks[]` array of `{role, text, page}` after
promotion.

Code listings are round-trip `kind: code`; the generator tags them `role: other` in `blocks[]` and the
TS labeler maps blocks listed in `codeBlocks` to the **`code`** class. Display equations use role **`formula`**.

## Renderers

| Engine        | How                                              | On this machine (typical) |
|---------------|--------------------------------------------------|---------------------------|
| `chromium`    | headless Chromium `--print-to-pdf` + CSS `@page` | Playwright cache          |
| `libreoffice` | `soffice --convert-to pdf` from HTML             | skipped if missing        |
| `latex`       | `pdflatex`/`xelatex` from generated `.tex`       | skipped if missing        |

Unavailable engines in `--renderers` are skipped (not a hard error).

## Generate

```bash
cd tools/validation/synth
python3 generate.py --n 500 --seed 1 --out ~/odv-ml-work/synth --renderers chromium,libreoffice,latex
```

Layout is randomized per seed: 1–3 CSS columns, `@page` margins, serif/sans/mono
stacks, body sizes, line-heights, heading size ratios 1.05–2.0, same-size bold
headings, small-caps headings, numbered vs unnumbered, alignment, hanging
indents, hyphenation, footnotes at section end vs document end, optional TOC.

Templates: `journal` (2-col), `thesis`, `report`, `slides`, `memo`, `legal`,
`resume`, plus oversampled `deep` (h4–h6), `figures` (captions), `formulas`,
`code`.

Text is drawn from Project Gutenberg (cached under `~/odv-ml-work/synth/corpus/`)
or `tools/validation/.cache/external-corpus/` when present — never lorem ipsum.
GT block text is the same string as the HTML (HTML-escaped only for markup).

Docs with page-alignment coverage **below 95%** are discarded. Page numbers come
from `pdftotext` per-page compact-text containment (prefix match if a block
splits across pages).

Outputs:

```
~/odv-ml-work/synth/pdf/*.pdf
~/odv-ml-work/synth/gt/*.json     # round-trip shape + blocks[] + style
~/odv-ml-work/synth/html/*.html   # debug only
~/odv-ml-work/synth/manifest.json
```

## Profile v2 (`--profile v2`)

`generate.py --profile v2` (ids `synth2-<seed>-<template>`, new seeds, own output dir, e.g.
`~/odv-ml-work/synth/2026-12-17-b2`) adds variety and fixes distribution defects found in ML-J; profile `v1`
(default) is unchanged so the first batch stays reproducible. Everything v2-specific lives in
`odv_synth/variety.py` (see its docstring for the reasons):

- **TrueType-only fonts** (Liberation, DejaVu, Noto) and **`pdftocairo -pdf` normalisation** of the Chromium PDF.
  Chromium emits one text run per glyph with no space glyphs and embeds Type1/CFF/variable fonts as Type 3, so the
  ODV reader produced spaceless lines (86% of long lines vs 4% in real PDFs) and could not see mono fonts.
- Realistic heading scale (title 1.15-1.9x body, Heading N tapering; 30% same-size bold). v1 gave Heading 1 up
  to 11x body.
- Templates `datasheet`, `manual`, `newsletter`, `form` on top of the v1 set; page sizes letter / A4 / A5 / legal /
  landscape, 1-3 columns, body 8.5-20pt, margins, line height, list marker types, paragraph indent vs spacing,
  header / footer position.
- Tables: `grid`, `plain`, `booktabs`, `zebra`, `kv`, `textual`, `narrow` (the table kind is stored in
  `gt.tables[].style`), caption above or below. The pipeline's table detector removes detected tables from the line
  stream, so what matters for training is how many cells survive as lines: `table_coverage.py --dump ... --gt-dir ...`
  reports tables / surviving tables / labeled `table_cell` lines per style (v1: 5 of 496 tables, 25 lines; v2: 337
  of 754, ~3.2k lines per 500 docs).
- Code: 7 languages, 4 renderings (`pre` box / plain, paragraph-per-line plain / shaded), optional line numbers,
  shell prompts and `##` output, long lines, inline `<code>` in body paragraphs.
- Page matching uses both `pdftotext -layout` and `-raw` text, so multi-column documents are no longer discarded.

## Feed the ML dump

```bash
# from repo root, after pnpm install
bun tools/validation/src/a11y/runPdfA11yBench.ts \
  --dump-features=/home/shaf/odv-ml-work/synth-features.jsonl \
  --set=external \
  --gt-dir=/home/shaf/odv-ml-work/synth
```

`--set=synth` is an alias of `external`. Pairing is `pdf/<id>.pdf` + `gt/<id>.json`
via `tools/validation/src/a11y/externalGtCorpus.ts`.

## Heuristic F1 on synthetic PDFs

```bash
bun tools/validation/src/a11y/evalSynthA11y.ts --dir ~/odv-ml-work/synth --n 20
```

Compares Headings / list / table / footnote F1 of `inferPdfAccessibility` against
the known round-trip heading F1 (≈ 0.64).

## Tests

```bash
cd tools/validation/synth
python3 -m unittest discover -s tests -q
```

(`tests/test_variety.py` covers v1 stability, v2 determinism, font whitelist, table / code variety.)

TypeScript: `vitest` picks up `tools/validation/tests/externalGtCorpus.test.ts`.
