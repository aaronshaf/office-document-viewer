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

## Batch 3 (append-only, 414 more documents)

`manifest.json` entries with `"batch": 3` (batch 1/2 entries are byte-identical; `summaryBatch3` has the stats; the diff is additions only).
Built by `latex_corpus/batch3.py` (`fetch`, then `process`) through the job queue (`tools/validation/ml/queue/`), same polite client and the
**same acceptance bar as batch 2** (coverage >= 0.70 and strictCoverage >= 0.60, no relaxation; same aligner, no new fixes), abs-page license is
the accept/reject signal (CC-BY-4.0 / CC-BY-SA / CC0 only), generic User-Agent without personal data, >= 3.05 s between arXiv requests.

* **Different source distribution** than batches 1/2 (which were cs-heavy, then math / physics / stat / q-bio / econ / eess / cs main
  categories): the batch-3 plan (105 query slots, interleaved so a capped run covers every family) is `books` (lecture / course notes,
  textbooks, monographs, habilitations, PhD / Master theses, tutorials, surveys), `lang` (non-English: French, German, Spanish,
  Portuguese, Italian, Russian, found through the arXiv comment field), `mathpure` (math.AT/CA/CV/DG/FA/GR/GT/LO/MG/QA/RT/SP/SG/RA/CT/IT ...),
  `physics2` (physics.soc/atom/chem/bio/acc/ed/hist/geo/ao/plasm/med/class-ph, hep-ex, hep-lat, nlin, cond-mat.str-el/soft/supr-con/quant-gas,
  astro-ph.HE/SR/EP/IM, nucl-ex, math-ph), `bio`, `econ` (q-fin.RM/TR/MF/GN/EC, econ.TH/EM), `eess`, and `cs2` (cs.CC/CG/DM/DL/ET/FL/GT/GR/IT/MA/MM/MS/NE/OS/PF/SC/SD/SI/SY/AR/CE
  plus plain cs.AI/LG/CL/CV/DC/NA). It skips every id seen in batch 1/2 (fetched or license-rejected).
* **Fetch**: 600 licensed downloads (cap), about 2 h 30 min at the polite rate. **Accepted: 414** (69%; batch 2: 72%): 388 CC-BY-4.0, 17 CC-BY-SA-4.0, 9 CC0.
  Skips: 148 `low_coverage`, 37 `pdf-only-source`, 1 incomplete download, 0 parse failures.
* **Mix** (accepted): books/theses/lecture notes 69, non-English 40, physics2 103, cs2 79, mathpure 51, econ/q-fin 26, bio 25, eess 21.
  236 single-column / 178 two-column (batch 2: 174 / 198); 184 math-heavy (>= 15 display equations); 27 with listings, 292 with tables, 135 with footnotes,
  342 with lists; 34 papers needed the arXiv-title fallback Title block. Coverage of accepted papers: median 0.844, p25 0.788, p75 0.896
  (strictCoverage median 0.801, min 0.601).
* **Dump**: 745,804 lines from 414 docs (24 docs >= 100 pages, max 722; median 21 pages), 27.7% of lines unmatched by the dump labeler
  (`other` fallback; batch 2: 26.3%, batch 1: 20.8%), 8 `h6`, 10.8k `code` lines.

### Heading spot-check (5 new papers, PDF side)

`python -m latex_corpus.headcheck --ids ... --dump ... --work-dir ...`: source `\section`-family commands counted with a plain regex, GT headings, and GT
headings that have a PDF line labeled `h1..h6` in the feature dump (this is the PDF-side check; the older source-vs-GT `spotcheck` is 1.00 by
construction and says nothing about the PDF): 2612.07824 6/6, 2612.24714 23/24, 2612.27918 25/31, 2612.29444 30/49, 2601.09748 (Spanish
lecture notes) 13/34 = **97/144 (67%)**; batch 2 was 81%. The misses are real: in 2612.29444 appendix headings repeat the numbered titles (`J.2 ...`)
and the TOC lines carry the same text, so the dump labeler assigns them `other` / `table_cell` / `body`; in the Spanish notes most headings
are not found as separate labeled lines at all. Heading labels in batch 3 are therefore noisier than in batch 2.

Regenerate (resumable):

```bash
cd tools/validation/latex-corpus
PYTHONPATH=. python3 -m latex_corpus.batch3 fetch --max-licensed 600
PYTHONPATH=. python3 -m latex_corpus.batch3 process --jobs 5      # appends batch-3 entries to manifest.json
# next slices (queue backlog item): fetch --tag sliceN ; process --tag sliceN --batch 4 --manifest-out FRAGMENT.json
```

## Other automatically-labelable real sources (proof of concept, not in the corpus)

Both POCs: data in `~/odv-ml-work/tagged-poc/` (never committed), code in `tools/validation/ml/tagged_poc/` and `latex_corpus/jats_poc.py`,
`tools/validation/src/a11y/exportTaggedGt.ts`.

| source | docs | license | yield | labeling fidelity |
|---|---|---|---|---|
| PMC Open Access (AWS open-data bucket `pmc-oa-opendata`: publisher PDF + JATS XML) | 40 fetched, 39 accepted at the batch-2 bar | per-article CC-BY-4.0 (license URL read from the JATS, same classifier as arXiv; the bucket JSON `license_code` is only a prefilter) | 40 of 84 random 2021-2025 ids probed (48%; 74 existed) were CC-BY-4.0 with a PDF; 39/40 aligned (coverage median 0.86, min 0.71); 30 of 39 two-column | **high for structure, same recipe as LaTeX**: title, `sec/title` depth -> h2..h5, lists, captions, tables (18/39 docs have text tables; the rest are images), references; 98/103 GT headings (5 papers) found in `pdftotext`; heading text is the author's, not typeset (numbering is lowercase-normalized) |
| Zenodo CC-BY-4.0 article PDFs, only those with a struct tree | 39 scanned, 30 tagged (77%; one recent-upload window, mostly InDesign/Word) | CC-BY-4.0 per record (API `license.id`) | 30/39 have `/StructTreeRoot`, but only 9/30 have any `H1..H6` elements (InDesign exports tag headings as `P`), 20/30 tables, 8/30 lists, 1/30 notes | **poor for headings**: tags mislabel the most important class, and the viewer's author-struct-tree reader (`exportTaggedGt.ts`) produced a usable GT (>= 3 headings+lists+tables) for only 1/30; an independent `pikepdf` audit (`tagged_poc/struct_stats.py`) agrees on the role histogram. Useful only after filtering to heading-tagged docs (~30% of tagged) |

Not usable: GAO reports (403 to generic clients; not pursued), Europe PMC `ptpmcrender` (403). **Recommendation**: PMC OA + JATS is the better next
source: ~50% of random recent ids are CC-BY-4.0, labels come from author XML exactly like LaTeX, layouts are the real journal templates
(MDPI, Frontiers, BMC, JMIR, ...), and it is orders of magnitude larger. Caveats: PMC license varies per article (re-check the XML), figure/table images
carry no text so table_cell recall is limited, and the XML has no `code` or display-math text.

## Files in git

| Path | Commit? |
| --- | --- |
| `latex_corpus/*.py`, `build_corpus.py` | yes |
| `manifest.json` | yes (ids / license / URLs / sha256) |
| PDFs, TeX, `gt/*.json`, JSONL | **no** (`~/odv-ml-work/latex`) |
