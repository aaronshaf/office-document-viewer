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

## Batch 2 (append-only, 372 more documents)

`manifest.json` entries with `"batch": 2` (batch-1 entries are byte-identical to before; `summaryBatch2` has the stats).
Built by `latex_corpus/batch2.py` (`fetch`, then `process`), same polite client (UA without personal info, >= 3.05 s between
any two arXiv requests, abs-page license is the accept/reject signal, CC-BY-4.0 / CC-BY-SA / CC0 only).

* **Fetch**: 420 licensed downloads from a plan that skips every batch-1 id and covers math (ST/AP/NA/DS/CO/PR/OC/AG/NT),
  physics (hep-th, quant-ph, astro-ph, cond-mat, optics, flu-dyn, gr-qc, comp-ph, nucl-th), stat, q-bio, econ/q-fin,
  eess, cs.PL/SE/DB/CR/RO/DS/LO/CY/NI + some conference-prior cs, and theses / dissertations / lecture notes.
  The families are interleaved so a capped run still touches all of them. About 1,000 abs-page license checks in total.
* **Accepted: 372** = 304 of the 420 new downloads (72%; batch 1: 60%) + 68 of the 117 batch-1 `low_coverage` skips
  re-aligned with the fixed aligner. 348 CC-BY-4.0, 15 CC-BY-SA-4.0, 9 CC0. cs is 41% (batch 1: 84%); 198 two-column,
  174 single-column; 170 math-heavy (>= 15 display equations); 20 with listings, 292 with tables, 149 with footnotes,
  315 with lists; 36 thesis / long documents (up to 440 pages). Other skips: 20 `pdf-only-source`, 1 parse, 144 `low_coverage`.

### What was behind `low_coverage` and what changed (bar unchanged: coverage >= 0.70)

Unmatched PDF lines in the 117 skipped papers (batch 1) were dominated by: (1) TeX-side leaks - the flattener dropped only
the *name* of `\cite`/`\label`/`\ref`, so citation keys (`pohozaev pohozaev`) and `sec:intro` stayed in the GT text and
broke containment for every line with a citation; optional arguments (`\cite[Thm. 1]{k}`) leaked too; (2) citations /
cross-references printed in the PDF (`[Gneiting et al., 2007]`, `Figure 3`) but absent from the source text; (3) author /
affiliation / venue-footer lines never parsed from the source; (4) glyph junk and number-only lines (display-math radicals,
figure ticks) counted as eligible; (5) inline-math lines whose symbols pdftotext interleaves with the words;
(6) a coincidental far-away hit for short strings (equation numbers) dragging the monotone cursor out of the window.
Fixes: argument-consuming drop list, citation/ref stripping on the PDF side, `\author`/`\affiliation`/`\thanks` body block,
venue-stamp artifacts, a word-only token fallback for math-interleaved lines, cursor guard, `lstlisting`/`verbatim`/`minted`
-> `code` blocks (before: skipped, so listings counted as unmatched), and an arXiv-title fallback Title block when the source
has no `\title` (35 docs; keeps Title -> h1, `\section` -> h2 consistent).

Honesty about the bar: three of those fixes (glyph junk, letterless number runs, inline-math-interleaved lines) *remove lines
from the denominator* like the existing display-math skip. `alignment.strictCoverage` is the old denominator; a paper must
pass `coverage >= 0.70` **and** `strictCoverage >= 0.60`. Of the 117 batch-1 skips: 31 pass at 0.70 on the strict
denominator alone (matching fixes only), 68 pass the combined rule, 83 would pass the relaxed 0.70 alone (not used).
Remaining failures are mostly interleaved inline math / sub-superscripts, small-caps headings split letter by letter
(IEEE style), and figure text with no source.

### Heading spot-check (5 new papers, independent of the parser)

`GT headings that have a matched h* PDF line` (source `\section` commands counted with a separate regex): 2612.27771 20/20,
2612.24680 7/7, 2612.28626 47/51, 2612.27097 73/81, 2612.29325 31/61 (IEEE small caps `I NTRODUCTION` is split per
letter by pdftotext, so most of its headings do not align) = 178/220 (81%). The old `spotcheck` (source vs GT lists from the
same parser) is 1.00 and says nothing about the PDF side.

Regenerate:

```bash
cd tools/validation/latex-corpus
PYTHONPATH=. python3 -m latex_corpus.batch2 fetch --max-licensed 420     # resumable
PYTHONPATH=. python3 -m latex_corpus.batch2 process                       # appends to manifest.json
```

## Files in git

| Path | Commit? |
| --- | --- |
| `latex_corpus/*.py`, `build_corpus.py` | yes |
| `manifest.json` | yes (ids / license / URLs / sha256) |
| PDFs, TeX, `gt/*.json`, JSONL | **no** (`~/odv-ml-work/latex`) |
