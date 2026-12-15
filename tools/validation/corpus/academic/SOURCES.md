# Public Academic Corpus: Sources and Attribution

These **103** real-world documents under `tools/validation/corpus/academic/` (plus `tools/validation/corpus/papaja-apa-manuscript.docx` one level up) are third-party public files used as **validation fixtures** for the ODV parser and renderer. They are not part of the product. Each section names the upstream project, its license, and the features the files exercise.

Scoring: `tools/validation/src/oracle/runOracle.ts` (LibreOffice oracle) and `tools/validation/src/coverage/runCoverage.ts` (IR coverage). Multilingual / RTL / CJK / exotic regressions: `tools/validation/tests/corpusConservation.test.ts`.

## `drkashifkhattak81-boop/Academic-Publishing-Toolkit` (MIT)

Journal and conference Word templates (IEEE, Elsevier, Nature, PLOS, MDPI).

| File | Features exercised |
|---|---|
| `ieee-transactions-two-column.docx` | IEEE Transactions two-column layout, headings, equations, footnotes |
| `ieee-access-template.docx` | IEEE Access open-access template (`w:numStyleLink` / publishing styles) |
| `elsevier-single-column.docx` | Elsevier single-column article shell |
| `nature-scientific-reports.docx` | Nature Scientific Reports template |
| `plos-one-template.docx` | PLOS ONE template with tables, figures, OMML |
| `mdpi-sensors-template.docx` | MDPI Sensors journal template |

## `jackieyyang/ntu-dissertation-template` (MIT)

| File | Features exercised |
|---|---|
| `ntu-dissertation-bilingual.docx` | Bilingual English + Chinese (CJK) dissertation; diagram labels |

## `davidgohel/officedown` (MIT)

| File | Features exercised |
|---|---|
| `officedown-bookdown-thesis.docx` | Bookdown academic thesis with `w:numStyleLink` / `w:styleLink` numbering styles |

## `davidgohel/officer` (MIT)

| File | Features exercised |
|---|---|
| `officer-complex-table.docx` | Complex Word tables from R officer |
| `officer-multilevel-lists.docx` | Deep multi-level list numbering |
| `officer-peer-comments.docx` | Comments and review markup |

## `crsh/papaja` (MIT) — `tools/validation/corpus/papaja-apa-manuscript.docx`

| File | Features exercised |
|---|---|
| `../papaja-apa-manuscript.docx` | APA journal manuscript with 25 OMML equations and 30+ DOI citations |

## `utlis/llls_depp-thesis_template` (public university template)

University of Tokyo Graduate School of Education — Japanese Master's thesis.

| File | Features exercised |
|---|---|
| `utokyo-master-thesis-ja.docx` | Japanese thesis: CJK body text, footnotes, figures |

## `kaityo256/master_thesis` (CC-BY-4.0)

| File | Features exercised |
|---|---|
| `jp-master-thesis-abstract.docx` | Japanese Master's thesis abstract (CJK) |

## `maehr/academic-pandoc-template` (MIT)

| File | Features exercised |
|---|---|
| `maehr-academic-thesis.docx` | Large academic thesis (~10k words, 189 headings) |

## `mwilliamson/mammoth.js` (BSD-2-Clause)

| File | Features exercised |
|---|---|
| `mammoth-iso-strict.docx` | ISO/IEC 29500 Strict OOXML sample |

## `OpenXmlDev/Open-Xml-PowerTools` (MIT)

Real Microsoft Word exports: Hebrew RTL, complicated layout, symbols, charts, tabs.

| File | Features exercised |
|---|---|
| `oxpt-hebrew-01.docx` | Hebrew RTL body text |
| `oxpt-hebrew-02.docx` | Hebrew RTL paragraphs and lists |
| `oxpt-rtl-table.docx` | RTL table with Hebrew content |
| `oxpt-complicated-layout.docx` | Multi-column and complex section layout |
| `oxpt-conflicting-borders.docx` | Conflicting table/paragraph borders |
| `oxpt-symbols.docx` | Symbol font (`w:sym`) runs |
| `oxpt-chart.docx` | Embedded native ChartML |
| `oxpt-tabs.docx` | Custom tab stops and leaders |

## `apache/poi` (Apache-2.0)

| File | Features exercised |
|---|---|
| `poi-rtl.docx` | Arabic RTL paragraphs |
| `poi-unicode-header-footer.docx` | Unicode in headers and footers |
| `poi-table-footnotes.docx` | Footnotes in tables |
| `poi-three-col-head-foot.docx` | Three-column headers/footers |
| `poi-themes.pptx` | Multi-theme 10-slide PowerPoint master/layout/scheme deck (`apps/viewer/public/test-documents/`) |
| `poi-chart-picture-bg.pptx` | Embedded DrawingML chart slide with picture background (`apps/viewer/public/test-documents/`) |

## `apache/tika` (Apache-2.0)

| File | Features exercised |
|---|---|
| `tika-smartart-diagram.docx` | SmartArt diagram relationships |
| `tika-endnote-table.docx` | Large endnote table (~10k words) |
| `tika-custom-props.docx` | `docProps/custom.xml` properties |
| `tika-table-in-run.docx` | Table nested inside a run |

## `docling-project/docling` (MIT)

| File | Features exercised |
|---|---|
| `docling-east-asian-lists.docx` | East Asian list numbering |
| `docling-table-equations.docx` | OMML equations inside tables |
| `docling-multi-omml.docx` | Multiple display equations |
| `docling-symbol-glyphs.docx` | Symbol glyphs and special characters |
| `docling-sdt-table-cells.docx` | SDT (content control) in table cells |
| `docling-iso-strict.docx` | ISO Strict OOXML |

## `Unstructured-IO/unstructured` (Apache-2.0)

| File | Features exercised |
|---|---|
| `unstructured-jagged-table.docx` | Jagged tables with incomplete rows |

## `plutext/docx4j` (Apache-2.0)

| File | Features exercised |
|---|---|
| `docx4j-arabic-align.docx` | Arabic RTL paragraph alignment |
| `docx4j-arabic-numbering.docx` | Arabic numbering formats |
| `docx4j-bidi-word365.docx` | Word 365 BiDi settings |

## `LibreOffice/core` (MPL-2.0)

Writer OOXML export fixtures (`sw/qa/extras/ooxmlexport/data/`) unless noted. Impress fixtures from `sd/qa/unit/data/odp/`.

### RTL, Hebrew, Japanese

| File | Features exercised |
|---|---|
| `lo-rtl-table.docx` | RTL table direction |
| `lo-rtl-para-align.docx` | RTL paragraph alignment |
| `lo-rtl-footnote.docx` | RTL footnotes |
| `lo-rtl-bidi.docx` | BiDi runs and embedding |
| `lo-rtl-gutter.docx` | Gutter margins for binding |
| `lo-japanese-cjk-list.docx` | Japanese CJK list numbering |
| `lo-hebrew-rtl-list.docx` | Hebrew RTL lists |

### Exotic layout & math

| File | Features exercised |
|---|---|
| `lo-exotic-multicol-rule.docx` | Multi-column section rule |
| `lo-exotic-floating-table-math.docx` | Floating table with OMML |
| `lo-exotic-shape-in-floattable.docx` | Shapes inside floating tables |
| `lo-exotic-rotated-textframe.docx` | Rotated DrawingML text frames |
| `lo-exotic-vertical-text.docx` | Vertical text direction |
| `lo-exotic-mce-nested.docx` | Nested `mc:AlternateContent` |
| `lo-exotic-math-vertical-stacks.docx` | Vertical equation stacks |
| `lo-exotic-multicol-index.docx` | Multi-column index layout |
| `lo-exotic-dropcap-numbered.docx` | Numbered drop caps |
| `lo-exotic-dropcap-sdt.docx` | Drop caps in SDTs |

### Equations, tables, charts (LibreOffice)

| File | Features exercised |
|---|---|
| `lo-equation-scientific-numbering.docx` | OMML with equation numbering |
| `lo-equation-captions.docx` | Equation captions |
| `lo-math-accents.docx` | Math accents |
| `lo-math-delimiters.docx` | Delimiters |
| `lo-math-escaping.docx` | Character escaping in OMML |
| `lo-table-captions.docx` | Table captions |
| `lo-footnote.docx` | Footnotes |
| `lo-docx-chart.docx` | Native column/bar chart |
| `lo-docx-chart-prop.docx` | Chart legend and plot properties |
| `lo-docx-embedded-chart.docx` | OLE embedded chart + EMF preview |
| `lo-docx-groupshape-textbox.docx` | `wpg:wgp` grouped textboxes |
| `lo-docx-groupshape-picture.docx` | Grouped picture (`wpc` fallback) |
| `lo-docx-groupshape-sdt.docx` | Grouped shapes with `w:sdt` |
| `lo-docx-btlr-textbox.docx` | Bottom-to-top vertical textbox |
| `lo-docx-page-borders.docx` | `w:pgBorders` |
| `lo-docx-column-break.docx` | Column breaks |
| `lo-docx-toc.docx` | TOC field with internal hyperlinks |

### Impress (`lo-slides-*.odp`)

| File | Features exercised |
|---|---|
| `lo-slides-16-9.odp` | 16:9 slide size |
| `lo-slides-background.odp` | Slide backgrounds |
| `lo-slides-table-fill.odp` | Table cell fills |
| `lo-slides-cellspan.odp` | Merged table cells |
| `lo-slides-svg-image.odp` | Embedded SVG |
| `lo-shapes-test.odp` | Multi-slide Impress vector shapes, fills, strokes & tables (`apps/viewer/public/test-documents/`) |

## `jgm/pandoc` (GPL-2.0-or-later)

Test fixtures from the Pandoc suite (validation input only).

| File | Features exercised |
|---|---|
| `pandoc-unicode-multilingual.docx` | Mixed scripts and Unicode |
| `pandoc-zotero-citations.docx` | Zotero citations |
| `pandoc-mendeley-citations.docx` | Mendeley citations |
| `pandoc-notes.docx` | Footnotes and endnotes |
| `pandoc-sdt-in-footnote.docx` | SDT inside a footnote |
| `pandoc-comments.docx` | Comments |
| `pandoc-track-changes-move.docx` | Tracked moves |
| `pandoc-cross-reference.docx` | Cross-references |
| `pandoc-table-header-rowspan.docx` | Multi-row table headers |
| `pandoc-table-gridbefore.docx` | `gridBefore` table rows |
| `pandoc-image-textbox-caption.docx` | Image with textbox caption |
| `pandoc-lists-level-override.docx` | List level overrides |
| `pandoc-dir-bdo-ruby.docx` | `dir`/`bdo` and ruby |
| `pandoc-footnote.odt` | ODT footnotes |
| `pandoc-endnote.odt` | ODT endnotes |
| `pandoc-formula.odt` | ODT MathML |
| `pandoc-lecture-speaker-notes.pptx` | Speaker notes |
| `pandoc-lecture-images.pptx` | Slide images |
| `pandoc-lecture-endnotes.pptx` | Slide endnotes |

## Other thesis / showcase templates

| File | Upstream | License | Features exercised |
|---|---|---|---|
| `ucl-thesis-template.docx` | `opavon/ThesisTemplate` | CC BY-NC-SA 4.0 | UCL Word thesis: TOC, Roman footers, chapters |
| `bme-engineering-thesis.docx` | `ftsrg-edu/thesis-template-word` | See upstream | Engineering thesis: figures, comments, footnotes |
| `libreoffice-thesis.odt` | `moritz89/libreoffice-thesis` | See upstream | Multi-section ODT thesis |
| `hart-natural-law-thesis.docx` | Ubaldina Diaz Romero, *A Promethean Thesis: H.L.A. Hart's Minimum Contents of Natural Law* (`10.5281/zenodo.15244381`) | CC-BY-4.0 | Real jurisprudence thesis with 77 bottom-of-page footnotes across 20 pages, headings, tables |
| `hart-natural-law-thesis.odt` | LibreOffice Writer ODF conversion of Ubaldina Diaz Romero, *A Promethean Thesis: H.L.A. Hart's Minimum Contents of Natural Law* (`10.5281/zenodo.15244381`) | CC-BY-4.0 | OpenDocument twin of the 77-footnote thesis for DOCX/ODT footnote pagination parity |
| `ieee-two-column-paper.docx` | ODV synthetic IEEE paper (`tools/validation/src/synthetic/ieeePaper.ts`) | Project-owned | Continuous two-column IEEE layout gate (ECMA clause 30) |
| `rfc9457-problem-details.pdf` | M. Nottingham, E. Wilde, S. Dalal — IETF RFC 9457 (`https://www.rfc-editor.org/rfc/rfc9457.pdf`) | IETF Trust / BCP 78 | Real 16-page ISO 32000 PDF 1.7 technical standard with 237 links, outlines, rules, and verified integrity |
| `arxiv-2411-12035-dns-parsing.pdf` | J. Koekkoek & D. Lemire, *Parsing Millions of DNS Records per Second* (`https://arxiv.org/abs/2411.12035`) | CC-BY-4.0 | Real 17-page LaTeX PDF 1.5 paper with compressed object streams, rotated watermark, shaded abstract, 7 outlines, 92 links |
| `irs-form-w9.pdf` | U.S. Internal Revenue Service — Form W-9, Rev. March 2024 (`https://www.irs.gov/pub/irs-pdf/fw9.pdf`) | Public Domain (17 U.S.C. § 105) | Real 6-page Tagged PDF 1.7 AcroForm with 162 vector paths, 23 form widgets, rotated margin text, and document-level JS blocking |
| `pdf20-utf8-test.pdf` | PDF Association & Datalogics (`https://github.com/pdf-association/pdf20examples`) | CC-BY-SA-4.0 | Real ISO 32000-2 PDF 2.0 sample with UTF-8 bookmarks, embedded Flate RGB logo image, and Tagged PDF structure |

## Licensing notes

- **`lo-*` fixtures** — MPL-2.0 file-level copyleft; used only as validation inputs.
- **`ucl-thesis-template.docx`** — CC BY-NC-SA 4.0 (non-commercial); validation only.
- **`pandoc-*` fixtures** — GPL-2.0-or-later; not incorporated into ODV source.
- Files in this directory are third-party material. Do not treat them as project-owned assets.

## Showcase copies

Nine files are also copied to `apps/viewer/public/test-documents/` for manual viewing:

- `hart-natural-law-thesis.docx`
- `hart-natural-law-thesis.odt`
- `ucl-thesis-template.docx`
- `bme-engineering-thesis.docx`
- `libreoffice-thesis.odt`
- `pandoc-lecture-speaker-notes.pptx`
- `lo-equation-captions.docx`
- `lo-slides-cellspan.odp`
- `lo-docx-chart.docx`