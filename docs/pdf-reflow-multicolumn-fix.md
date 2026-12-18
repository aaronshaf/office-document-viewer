# PDF reflow: two-column body text misread as a table (tracemonkey p.4)

**Report:** `?file=/test-documents/pdfjs-tracemonkey.pdf&mode=reflow` near "3.1 Traces" showed a left
fragment ("A trace is simply a program path…") and a ~35 px right column with one word/syllable per line
("LIR / trac / es / are / nec- / es- …"), in a different font/size, plus out-of-order paragraphs.

## Root causes (both in `packages/pdf-a11y`, not the ML models)

The text is ordinary two-column body prose; it is not a figure. `?lineRoleModel=0` reproduced it
identically before the fix (1 table on p.4, "All LIR primitives…" after "3.1 Traces").

1. **False table** — `tables.ts` `detectAlignedColumnTables` ("aligned-columns-table", 32 rows × 2 cols).
   Paragraph first-line indents (x = 54/66 and 317/329) produced *four* column anchors, but both
   anti-prose guards were gated on `colCount === 2`, so the run slipped through. The table's cells were
   rendered inside a table with fixed `<col>` widths, hence the one-fragment-per-line column. Fix: count
   distinct columns after merging anchors closer than `max(20 pt, 2.2 × font size)` (indents / hanging
   indents) — `effectiveColCount` — and gate the guards on that. The same bug turned the two-column
   References list on p.14 into a table.
2. **Interleaved reading order** — `index.ts` `interleavePageBlocks` re-sorted *all* page blocks by `y0`,
   undoing the XY-cut's column-major order on every multi-column page (left para, right para, left para…).
   Fix: keep the semantic blocks' order and *insert* tables/figures/formulas next to the nearest block above
   them that shares their horizontal extent (same column or full-width band).

## Measured effect

Round-trip bench (`bun tools/validation/src/a11y/runPdfA11yBench.ts`, 12 DOCX/ODT docs) before → after:
only the two two-column IEEE docs change, reading-order Kendall τ **0.891 → 0.936** and **0.863 → 0.923**;
body recall, artifact FPR, heading/list/table/footnote/code F1 are identical for all 12 docs.
Across all 13 sample PDFs the only table-detector change is removal of the two false tables above
(tracemonkey pp. 4 and 14).

## Tests

- `packages/pdf-a11y/tests/multi-column-reflow.test.ts` (synthetic spans: column-major order, figure placement)
- `tools/validation/tests/pdfTracemonkeyReflow.test.ts` (real PDF: no tables on pp. 4/14, column order, no fragment paragraphs)
- `apps/viewer/e2e/pdf-reflow-columns.spec.ts` (reflow DOM: "3.1 Traces" is followed by its own column text,
  no prose-sized table, no run of ≥ 4 tiny blocks on p.4)

## Known remaining issues (pre-existing, not addressed here)

- "Type specialization." is a bold standalone line because the PDF puts that run-in heading on its own line.
- Missing spaces at italic/monospace span boundaries in reflow ("onloop traces", "type mapgiving", "variablexis").
- The x86 listing on p.3 is still detected as a 2-column table rather than a code block.

Evidence: `docs/evidence/reflow-columns-before.png` (live, before) and `reflow-columns-after.png` (live, after deploy).
