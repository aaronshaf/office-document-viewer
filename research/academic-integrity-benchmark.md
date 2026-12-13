# Academic Integrity Benchmark (Wave 12)

Measured with `tools/validation`:

- `bun tools/validation/src/coverage/runCoverage.ts` (Document Integrity gate)
- `bun tools/validation/src/oracle/runOracle.ts` (LibreOffice text-order recall)

Oracle: LibreOffice 24.2.7.2. Corpus: 38 documents (33 under `corpus/academic/`, 5 at the corpus root). Synthetic and torture fixtures (17) are also parsed and gated, for 55 documents in total, but are not part of the academic tables.

## 1. Corpus

The 33 academic documents are third-party public files. Upstream sources, licenses and features exercised are listed in `tools/validation/corpus/academic/SOURCES.md`.

- **Real theses and templates (4):** `ucl-thesis-template.docx` (UCL PhD template), `bme-engineering-thesis.docx` (BME engineering thesis), `libreoffice-thesis.odt` (LibreOffice thesis template), and `pandoc-formula.odt` (ODT formula fixture).
- **LibreOffice/core STEM and ODP fixtures (12, MPL-2.0):** OMML equation numbering, equation captions, math accents, delimiters, escaping, table captions, footnotes, and ODP 16:9 size, backgrounds, table fill and cell spans, and an SVG image.
- **Pandoc academic suite (17):** citation fields (Zotero, Mendeley), notes, comments, tracked moves, tables, ruby/BDO, ODT footnotes and endnotes, and PPTX lecture decks.

The 5 root corpus documents are `english-en.docx`, `test1.docx`, `test1.odt`, `torture-complex.docx`, and `sample-deck.pptx`.

## 2. Document Integrity: academic corpus

Measured by `computeDocumentIntegrity` in the final run. Counts: `notes` = footnotes + endnotes; `warnings` = distinct warning diagnostics.

| document | grade | words | headings | tables | figures | equations | notes | comments | warnings |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| bme-engineering-thesis.docx | verified | 5337 | 66 | 1 | 14 | 0 | 1 | 5 | 0 |
| libreoffice-thesis.odt | verified | 6263 | 34 | 7 | 8 | 0 | 0 | 0 | 0 |
| lo-equation-captions.docx | verified | 4 | 0 | 0 | 0 | 2 | 0 | 0 | 0 |
| lo-equation-scientific-numbering.docx | verified | 2 | 0 | 0 | 0 | 1 | 0 | 0 | 0 |
| lo-footnote.docx | verified | 2 | 0 | 0 | 0 | 0 | 1 | 0 | 0 |
| lo-math-accents.docx | verified | 0 | 0 | 0 | 0 | 1 | 0 | 0 | 0 |
| lo-math-delimiters.docx | verified | 0 | 0 | 0 | 0 | 9 | 0 | 0 | 0 |
| lo-math-escaping.docx | verified | 0 | 0 | 0 | 0 | 1 | 0 | 0 | 0 |
| lo-slides-16-9.odp | verified | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| lo-slides-background.odp | verified | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| lo-slides-cellspan.odp | verified | 24 | 0 | 1 | 0 | 0 | 0 | 0 | 0 |
| lo-slides-svg-image.odp | verified | 0 | 0 | 0 | 1 | 0 | 0 | 0 | 0 |
| lo-slides-table-fill.odp | verified | 0 | 0 | 1 | 0 | 0 | 0 | 0 | 0 |
| lo-table-captions.docx | verified | 2 | 0 | 1 | 0 | 0 | 0 | 0 | 0 |
| pandoc-comments.docx | verified | 31 | 0 | 0 | 0 | 0 | 0 | 5 | 0 |
| pandoc-cross-reference.docx | verified | 4 | 1 | 0 | 0 | 0 | 0 | 0 | 0 |
| pandoc-dir-bdo-ruby.docx | verified | 9 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| pandoc-endnote.odt | verified | 7 | 0 | 0 | 0 | 0 | 1 | 0 | 0 |
| pandoc-footnote.odt | verified | 7 | 0 | 0 | 0 | 0 | 1 | 0 | 0 |
| pandoc-formula.odt | verified | 0 | 0 | 0 | 0 | 1 | 0 | 0 | 0 |
| pandoc-image-textbox-caption.docx | verified | 23 | 0 | 0 | 1 | 0 | 0 | 0 | 0 |
| pandoc-lecture-endnotes.pptx | verified | 20 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| pandoc-lecture-images.pptx | verified | 6 | 0 | 0 | 3 | 0 | 0 | 0 | 0 |
| pandoc-lecture-speaker-notes.pptx | verified | 15 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| pandoc-lists-level-override.docx | verified | 113 | 8 | 0 | 0 | 0 | 0 | 0 | 0 |
| pandoc-mendeley-citations.docx | verified | 187 | 1 | 0 | 0 | 0 | 0 | 0 | 0 |
| pandoc-notes.docx | verified | 18 | 1 | 0 | 0 | 0 | 2 | 0 | 0 |
| pandoc-sdt-in-footnote.docx | verified | 48 | 0 | 0 | 0 | 0 | 1 | 0 | 0 |
| pandoc-table-gridbefore.docx | verified | 127 | 0 | 1 | 0 | 0 | 0 | 0 | 0 |
| pandoc-table-header-rowspan.docx | verified | 81 | 0 | 1 | 0 | 0 | 0 | 0 | 0 |
| pandoc-track-changes-move.docx | verified | 16 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| pandoc-zotero-citations.docx | verified | 186 | 1 | 0 | 0 | 0 | 0 | 0 | 0 |
| ucl-thesis-template.docx | verified | 3293 | 52 | 7 | 0 | 0 | 0 | 0 | 0 |

**Academic totals (33 documents):** 33 verified, 0 advisory, 0 degraded. The academic hard gate passes.

**Whole suite (55 parsed):** 54 verified, 1 advisory, 0 degraded, 0 crashes, 0 IR violations. The one advisory is the deliberately sanitized `javascript:` hyperlink in the synthetic fixture at `tools/validation/src/synthetic/docxBuilder.ts:665`, which yields `UNSAFE_HREF`. It is outside `corpus/academic/` and is tolerated by design. The coverage baseline (`tools/validation/coverage/baseline.json`) is ratcheted to `minDocuments: 55` and `totalWarningCount: 1`.

**Corpus totals across all 55 parsed documents:** 19,551 words, 191 headings, 39 tables, 34 figures, 17 equations, 16 footnotes, 2 endnotes, 10 comments.

## 3. LibreOffice 24.2 text-order recall (all 38 corpus documents, page-sheet mode)

Token recall is the percentage of LibreOffice-rendered tokens that appear, in order, in ODV's reading-order text. Flow documents render in `page-sheet` mode, so running headers, footers, footnotes and endnotes count toward ODV's text, the same as in the LibreOffice PDF. Presentations keep the reflow layout.

Results: **29 measured, 9 not measured** (avg 93.7%, min 66.7%).

The 9 unmeasured documents are presentations. `libreoffice-impress` is not installed on this machine, so LibreOffice cannot open `.pptx` or `.odp` files. They are reported as `n/a` with structural counts (slides, tables, figures, headings), not as failures.

| document | recall |
|---|---:|
| bme-engineering-thesis.docx | 99.2% |
| libreoffice-thesis.odt | 97.2% |
| lo-equation-captions.docx | 92.9% |
| lo-equation-scientific-numbering.docx | 92.9% |
| lo-footnote.docx | 66.7% |
| lo-math-accents.docx | 91.7% |
| lo-math-delimiters.docx | 91.7% |
| lo-math-escaping.docx | 100% |
| lo-slides-16-9.odp | n/a (no Impress) |
| lo-slides-background.odp | n/a (no Impress) |
| lo-slides-cellspan.odp | n/a (no Impress) |
| lo-slides-svg-image.odp | n/a (no Impress) |
| lo-slides-table-fill.odp | n/a (no Impress) |
| lo-table-captions.docx | 100% |
| pandoc-comments.docx | 100% |
| pandoc-cross-reference.docx | 100% |
| pandoc-dir-bdo-ruby.docx | 81.8% |
| pandoc-endnote.odt | 87.5% |
| pandoc-footnote.odt | 87.5% |
| pandoc-formula.odt | 100% |
| pandoc-image-textbox-caption.docx | 87% |
| pandoc-lecture-endnotes.pptx | n/a (no Impress) |
| pandoc-lecture-images.pptx | n/a (no Impress) |
| pandoc-lecture-speaker-notes.pptx | n/a (no Impress) |
| pandoc-lists-level-override.docx | 100% |
| pandoc-mendeley-citations.docx | 99.5% |
| pandoc-notes.docx | 90.9% |
| pandoc-sdt-in-footnote.docx | 98% |
| pandoc-table-gridbefore.docx | 100% |
| pandoc-table-header-rowspan.docx | 100% |
| pandoc-track-changes-move.docx | 69.6% |
| pandoc-zotero-citations.docx | 100% |
| ucl-thesis-template.docx | 91.3% |
| english-en.docx | 99.7% |
| sample-deck.pptx | n/a (no Impress) |
| test1.docx | 97.3% |
| test1.odt | 100% |
| torture-complex.docx | 93.8% |

### What changed from the Wave 11 reflow measurements

Wave 11 rendered in `reflow`, which omits headers and footers, so any document with running headers or footers lost recall. Switching the oracle to `page-sheet` gave:

| document | Wave 11 (reflow) | Wave 12 (page-sheet) |
|---|---:|---:|
| test1.odt | 63.6% | 100% |
| torture-complex.docx | 91.9% | 93.8% |
| test1.docx | 96.8% | 97.3% |
| libreoffice-thesis.odt | 96.9% | 97.2% |
| ucl-thesis-template.docx | 91% | 91.3% |

No measured document dropped. The other flow documents measured in both waves are unchanged.

### Per-thesis recall floors (ratchet)

`RECALL_FLOORS` in `tools/validation/src/oracle/runOracle.ts` sets a floor for each flagship document. Every flagship passes its floor on this run. The tightest margin is `ucl-thesis-template.docx` (91.3% against 88).

| flagship | measured | floor |
|---|---:|---:|
| bme-engineering-thesis.docx | 99.2% | 95 |
| libreoffice-thesis.odt | 97.2% | 92 |
| ucl-thesis-template.docx | 91.3% | 88 |
| pandoc-formula.odt | 100% | 95 |
| pandoc-zotero-citations.docx | 100% | 95 |
| pandoc-mendeley-citations.docx | 99.5% | 95 |
| pandoc-sdt-in-footnote.docx | 98% | 92 |
| pandoc-comments.docx | 100% | 95 |
| lo-equation-captions.docx | 92.9% | 90 |
| english-en.docx | 99.7% | 95 |
| test1.docx | 97.3% | 92 |
| test1.odt | 100% | 95 |

Every other measured document must stay at or above the global 50% floor.

## 4. Harness changes in Wave 12

These changes affect how the oracle measures, not the engine.

- **Page-sheet comparison.** Flow documents render in `page-sheet` mode, so headers, footers, footnotes and endnotes count toward recall.
- **Presentation handling.** `.odp` joins `.pptx` as a presentation that degrades to `recall=n/a` when Impress is missing. Previously an `.odp` crashed the oracle run.
- **Stem fix.** The temp-file stem now strips `.odp`, so LibreOffice gets `name.odp`, not `name.odp.odp`.

## 5. Academic gaps closed from real documents

These gaps were found by the academic corpus and closed in the engine. They landed in commit `9c50155`, which added the Document Integrity engine.

- **Numbered headings in the outline.** Headings with list numbering now show their numbers in the outline.
- **ODT embedded MathML.** `formats/odf/mathml.ts` is new in `9c50155`. `pandoc-formula.odt` now yields 1 equation at 100% recall. The brief records the earlier figure as 0%; I did not re-measure the pre-fix state in this pass.
- **PPTX slide jump links.** Internal slide-jump hyperlinks resolve to 1-based slide numbers in `formats/pptx/text.ts`.
- **Inline comment anchors.** `w:commentRangeStart` / `w:commentRangeEnd` are tracked per run, so a comment marks the text it covers. `pandoc-comments.docx` has 5 comments.
- **`w:moveFrom` / `w:moveTo`.** Treated as deletion and insertion respectively, so the final text matches what Word shows after the move.
- **`w:ruby`.** Ruby annotations become a `RubyNode` with base text and annotation (`pandoc-dir-bdo-ruby.docx`).
- **`w:gridBefore`.** Leading grid offsets become spacer cells, so rows stay aligned (`pandoc-table-gridbefore.docx`, 100%).
- **Decorative VML.** Rule, frame and oval shapes with no text or picture are skipped and reported as `DECORATIVE_VML` info, not as warnings.

## 6. Open gaps

- `pandoc-track-changes-move.docx` (69.6%) and `lo-footnote.docx` (66.7%) have the lowest recall. Neither is in the flagship set, and both clear the 50% global floor. `lo-footnote.docx` was added in Wave 12 and has not been investigated yet.
- `pandoc-dir-bdo-ruby.docx` (81.8%) and `pandoc-image-textbox-caption.docx` (87%) are below the 90% mark.
- Nine presentations (`.pptx` and `.odp`) cannot be measured by the oracle until `libreoffice-impress` is installed. Their structural counts are still gated by the coverage run.
