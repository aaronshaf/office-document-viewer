# Automatic LaTeX PDF ground-truth corpus

Builds a **source-derived** line-role ground-truth set from **real arXiv PDFs**
whose licenses allow redistribution and derived use. There is no hand labeling.

Dataset blobs (PDFs, TeX tarballs, GT JSON, JSONL) live **outside the repo**:

```
~/odv-ml-work/latex/
  pdf/<id>.pdf          # never commit
  src/<id>.bin          # e-print tarball, never commit
  unpacked/<id>/        # never commit
  gt/<id>.json          # A11yGroundTruth JSON + alignment, never commit
  logs/  reports/       # skip logs, coverage, spot-check
```

This directory commits **scripts**, this README, and `manifest.json` (ids,
license, title, URLs, pdf sha256 only).

## License filter

Only papers whose **arXiv abs-page / Atom `rel=license`** URL is one of:

| License | URL prefix |
| --- | --- |
| CC-BY-4.0 | `creativecommons.org/licenses/by/4.0` |
| CC-BY-SA (any version) | `creativecommons.org/licenses/by-sa/` |
| CC0 | `creativecommons.org/publicdomain/zero/1.0` |

Everything else is rejected, including arXiv’s non-exclusive
`nonexclusive-distrib/1.0` default, CC-BY-NC, CC-BY-ND, and CC-BY-3.0
(not 4.0). The Atom API often omits the license field; the builder then
reads `div.abs-license a[href]` on `https://export.arxiv.org/abs/<id>`.

Requests use `User-Agent: OfficeDocumentViewer-LaTeXCorpus/1.0
(https://github.com/aaronshaf/office-document-viewer; …)` and wait **≥ 3 s**
between any two arXiv hits.

Target mix: cs / physics / math / stat; single- and two-column; math-light
and math-heavy. Conference comments (`NeurIPS`, `ICLR`, `ACL`, …) are used
only as **search priors** to raise the CC-BY hit rate; the abs license is
still the accept/reject signal. Default target is **200** accepted papers
(floor 150, cap ~300 licensed downloads).

## Heading map (aligned with DOCX/ODT round-trip GT)

The closed-loop benchmark treats Word `Title` as **not** a heading in
`A11yGroundTruth.headings` (`isTitle: true` on a paragraph). 
`DocLineLabeler` (default `ODV_ML_TITLE_MODE=promote`) then emits `h1` for
that title and **shifts** `Heading N` → `h(N+1)`.

| TeX | GT field | Line role (promote) | DOCX equivalent |
| --- | --- | --- | --- |
| `\title` | `bodyBlocks[].isTitle` | **h1** | Title style |
| `\section` / `\chapter` | `headings[].level = 1` | **h2** | Heading 1 |
| `\subsection` | level 2 | **h3** | Heading 2 |
| `\subsubsection` | level 3 | **h4** | Heading 3 |
| `\paragraph` | level 4 | **h5** | Heading 4 |
| `\subparagraph` | level 5 | **h6** | Heading 5 |

If a paper has no `\title`, there is no promotion (`Heading N` → `hN`).

Other roles:

| Source | GT | Line role |
| --- | --- | --- |
| `\begin{itemize\|enumerate\|description} \item` | `listItems[]` | `list_item` |
| `\bibitem` / `.bbl` | `listItems[]` (`listId=bibliography`) | `list_item` |
| `\footnote{…}` | `footnotes[]` | `footnote` |
| `\caption{…}` (prefixed `figure`/`table` when missing) | paragraph (caption regex) | `caption` |
| abstract + body paragraphs | `bodyBlocks` paragraph | `body` |
| `tabular` / `table` | `tables[].cells` | `table_cell` |
| `equation` / `align` / `\[` / `$$` | `formulas[]` (adapter overlay) | `formula` |

`A11yGroundTruth` has no formula kind; formulas are extra (`formulas[]`) and
overlaid by the dump adapter. Display-math PDF lines that do not match are
**skipped from the coverage denominator** (`math → skip`).

## Build

Needs `python3` (stdlib only) and `pdftotext` (poppler-utils).

```bash
# from tools/validation/latex-corpus  (~30–50 min, rate-limited)
python3 build_corpus.py --target 200 --max-licensed 320

# resume after a download pass
python3 build_corpus.py --skip-fetch
```

Offline parser tests:

```bash
python3 tests/test_tex_parse.py
```

Papers that fail `\input` expansion / structure parse are skipped (see
`~/odv-ml-work/latex/logs/process_skips.jsonl`). Alignment coverage is the
fraction of **eligible** PDF lines (non-empty, non-skipped-math) that get a
confident label. Papers below **70%** are discarded.

Spot-check: five accepted papers, source `\section` list vs GT heading list
(`~/odv-ml-work/latex/reports/spotcheck.md`).

## Feed the PDF a11y benchmark / ML dump

GT JSON is the serializable form of `A11yGroundTruth` in
`tools/validation/src/a11y/extractGroundTruth.ts` (`bodyBlocks`, `headings`,
`listItems`, `tables`, `footnotes`, `codeBlocks`, `headerFooterTemplates`).
`body4Grams` is a `Set` and is recomputed by the adapter.

```bash
# adapter (no LibreOffice): PDF + JSON GT → line-features JSONL
# uses tools/validation/src/a11y/externalGtCorpus.ts (shared with the synth corpus)
bun tools/validation/src/a11y/runPdfA11yBench.ts \
  --dump-features=$HOME/odv-ml-work/latex/line-features.jsonl \
  --set=external \
  --gt-dir=$HOME/odv-ml-work/latex
```

The adapter hydrates JSON → `A11yGroundTruth`, runs `DocLineLabeler` (same
matcher as the DOCX dump), overlays `formula`, and writes the training
contract in `tools/validation/ml/README.md`. Then:

```bash
cd tools/validation/ml
uv run python train.py \
  --data ~/odv-ml-work/latex/line-features.jsonl \
  --out ~/odv-ml-work/latex-run \
  --work-dir ~/odv-ml-work
```

## Alignment

PDF lines: `pdftotext -tsv` (poppler word boxes; same geometry as
`-bbox-layout`, without brittle XHTML). Two-column pages are ordered left
column then right. Matching is compact-text containment (NFKC, ligatures,
lowercase, letters+digits only) plus a monotone block cursor — the same
idea as `matchLineGroundTruth.ts`. Hyphenation and whitespace are absorbed
by compaction. Running headers that repeat on ≥3 pages and arXiv stamps
are `artifact`. Display-math PDF lines are skipped from the coverage
denominator.

## Files in git

| Path | Commit? |
| --- | --- |
| `latex_corpus/*.py`, `build_corpus.py` | yes |
| `manifest.json` | yes (ids / license / URLs / sha256) |
| PDFs, TeX, `gt/*.json`, JSONL | **no** (`~/odv-ml-work/latex`) |
