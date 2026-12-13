# Public Academic Corpus: Sources and Attribution

These 43 real-world documents are third-party public files used as **validation fixtures** for the
ODV parser and renderer. They are not part of the product. Each row names the upstream project,
its license, and the academic or Office features the file exercises.

Scoring for these files is done by `tools/validation/src/oracle/runOracle.ts` (LibreOffice
oracle) and `tools/validation/src/coverage/runCoverage.ts` (IR coverage).

## Inventory

| File | Format | Upstream repo / author | License & attribution | Academic features exercised |
|---|---|---|---|---|
| `ucl-thesis-template.docx` | DOCX | `opavon/ThesisTemplate` (`Thesis_and_Cover_Template.docx`), Oriol Pavon Arocas | CC BY-NC-SA 4.0 | Real Word 365 UCL thesis template: 21 sections, cover page, table of contents, chapters, appendices |
| `bme-engineering-thesis.docx` | DOCX | `ftsrg-edu/thesis-template-word` (`thesis.docx`), BME-VIK | Public university thesis template (see upstream repo for license terms) | Engineering thesis: figures, tables, comments, footnotes, heading hierarchy, table of contents |
| `libreoffice-thesis.odt` | ODT | `moritz89/libreoffice-thesis` (`Thesis Template.odt`) | Public LibreOffice Writer thesis template (see upstream repo for license terms) | Multi-section ODT thesis: figures, heading hierarchy, tables |
| `pandoc-zotero-citations.docx` | DOCX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Zotero field citations |
| `pandoc-mendeley-citations.docx` | DOCX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Mendeley field citations |
| `pandoc-notes.docx` | DOCX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Footnotes and endnotes |
| `pandoc-sdt-in-footnote.docx` | DOCX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Structured document tag (content control) inside a footnote |
| `pandoc-comments.docx` | DOCX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Inline comments |
| `pandoc-track-changes-move.docx` | DOCX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Tracked moves |
| `pandoc-cross-reference.docx` | DOCX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Cross-references |
| `pandoc-table-header-rowspan.docx` | DOCX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Multi-row table header spans |
| `pandoc-table-gridbefore.docx` | DOCX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Table rows with `gridBefore` offsets |
| `pandoc-image-textbox-caption.docx` | DOCX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Image with textbox caption |
| `pandoc-lists-level-override.docx` | DOCX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | List level overrides |
| `pandoc-dir-bdo-ruby.docx` | DOCX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Bidirectional text (BDO/dir) and ruby annotations |
| `pandoc-footnote.odt` | ODT | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | ODT footnotes |
| `pandoc-endnote.odt` | ODT | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | ODT endnotes |
| `pandoc-formula.odt` | ODT | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | ODT MathML formula |
| `pandoc-lecture-speaker-notes.pptx` | PPTX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Themed lecture deck with speaker notes |
| `pandoc-lecture-images.pptx` | PPTX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Themed lecture deck with images |
| `pandoc-lecture-endnotes.pptx` | PPTX | `jgm/pandoc` test fixtures | GPL-2.0-or-later (validation use only) | Themed lecture deck with slide endnotes |

## LibreOffice/core fixtures (MPL-2.0)

These 22 files are test fixtures from the `LibreOffice/core` project, licensed under the
Mozilla Public License 2.0 (MPL-2.0). The `lo-*.docx` files come from
`sw/qa/extras/ooxmlexport/data/` (Writer OOXML export tests). The `lo-*.odp` files come from
`sd/qa/unit/data/odp/` (Impress unit tests). Each is used only as a validation input.

| File | Format | Upstream repo / author | License & attribution | Academic features exercised |
|---|---|---|---|---|
| `lo-equation-scientific-numbering.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | OMML scientific equations with equation numbering |
| `lo-equation-captions.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | Equation captions (caption fields attached to display equations) |
| `lo-math-accents.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | OMML math accents (hats, bars, tildes over symbols) |
| `lo-math-delimiters.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | OMML delimiters (parentheses, brackets, braces, absolute value) |
| `lo-math-escaping.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | OMML character escaping inside equations |
| `lo-table-captions.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | Table captions |
| `lo-footnote.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | Footnotes |
| `lo-slides-16-9.odp` | ODP | `LibreOffice/core` (`sd/qa/unit/data/odp/`), LibreOffice contributors | MPL-2.0 | 16:9 widescreen slide size |
| `lo-slides-background.odp` | ODP | `LibreOffice/core` (`sd/qa/unit/data/odp/`), LibreOffice contributors | MPL-2.0 | Slide and page backgrounds |
| `lo-slides-table-fill.odp` | ODP | `LibreOffice/core` (`sd/qa/unit/data/odp/`), LibreOffice contributors | MPL-2.0 | Table cell fill colours |
| `lo-slides-cellspan.odp` | ODP | `LibreOffice/core` (`sd/qa/unit/data/odp/`), LibreOffice contributors | MPL-2.0 | Merged table cells (cell spans) |
| `lo-slides-svg-image.odp` | ODP | `LibreOffice/core` (`sd/qa/unit/data/odp/`), LibreOffice contributors | MPL-2.0 | Embedded SVG image |
| `lo-docx-chart.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | Native OOXML column/bar chart (`word/charts/chart1.xml`, 3 series) |
| `lo-docx-chart-prop.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | OOXML chart with legend & plot properties (`word/charts/chart1.xml`, 3 series) |
| `lo-docx-embedded-chart.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | Legacy OLE embedded chart object (`w:object` + `.emf` preview) |
| `lo-docx-groupshape-textbox.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | DrawingML `wpg:wgp` grouped textboxes |
| `lo-docx-groupshape-picture.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | Grouped picture drawing (`wpc` fallback) |
| `lo-docx-groupshape-sdt.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | DrawingML `wpg:wgp` grouped shapes containing `w:sdt` content controls |
| `lo-docx-btlr-textbox.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | Bottom-to-top (`btLr`) vertical text textbox |
| `lo-docx-page-borders.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | A4 page setup with `w:pgBorders` page borders |
| `lo-docx-column-break.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | Multi-column layout with `<w:br w:type="column"/>` column breaks |
| `lo-docx-toc.docx` | DOCX | `LibreOffice/core` (`sw/qa/extras/ooxmlexport/data/`), LibreOffice contributors | MPL-2.0 | Word TOC field with internal cross-reference hyperlinks |

## Licensing notes

- **`lo-*` fixtures** come from `LibreOffice/core` under MPL-2.0. MPL-2.0 is file-level copyleft: the
  files stay under MPL-2.0 and any modified copies must remain available under MPL-2.0. They are used
  only as validation inputs.

- **`ucl-thesis-template.docx`** is licensed CC BY-NC-SA 4.0: attribution is required, commercial
  use is not permitted, and derivatives must share alike. It is kept here for validation only.
- **`pandoc-*` fixtures** come from the `jgm/pandoc` test suite under GPL-2.0-or-later. They are
  used strictly as parser validation inputs and are not incorporated into ODV source code.
- Files in this directory are third-party material. Do not treat them as project-owned assets.

## Showcase copies

Seven of these files are also copied to `apps/viewer/public/test-documents/` so they can be opened
in the viewer:

- `ucl-thesis-template.docx`
- `bme-engineering-thesis.docx`
- `libreoffice-thesis.odt`
- `pandoc-lecture-speaker-notes.pptx`
- `lo-equation-captions.docx`
- `lo-slides-cellspan.odp`
- `lo-docx-chart.docx`
