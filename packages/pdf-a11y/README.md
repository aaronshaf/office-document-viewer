# `@office-document-viewer/pdf-a11y`

Zero-dependency, pure TypeScript inferential semantic accessibility engine for untagged and partially tagged PDFs.

## Purpose

Millions of real-world PDFs — academic papers, tax forms, manuals, and legal filings — ship without PDF/UA structure tags (`/StructTreeRoot`), leaving blind and low-vision screen-reader users with garbled multi-column text, unlabeled form fields, repeated running headers on every page turn, and silent figures or tables.

`@office-document-viewer/pdf-a11y` runs in browsers, Web Workers, Node, Bun, and Deno with **zero runtime dependencies**:

- **Author metadata always wins:** `/StructTreeRoot`, `/Artifact`, `/ActualText`, `/Alt`, and `/TU` (ISO 32000-1 §12.7.3.1) take strict precedence over inference.
- **First, do no harm:** Conservative confidence gating ensures body text and footnotes are never silently dropped; filtered running chrome is preserved in `page.artifacts`.
- **Transparent provenance:** Every inferred heading, list, table, code block, footnote, form label, and figure summary carries `{ source, confidence, rule }` and explicitly prefixes inferred visual descriptions with `"Inferred …"`.
- **Engine-agnostic:** Accepts plain top-down page geometry (`PdfA11yDocumentInput`) with thin adapters for PDF.js and Office Document Viewer, and outputs both a typed semantic AST (`inferPdfAccessibility`) and accessible HTML5/ARIA (`renderAccessibleHtml`).
