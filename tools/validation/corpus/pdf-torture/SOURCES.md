# Wonky & Adversarial Real-World PDF Torture Corpus

These **12** open-license edge-case PDF fixtures under `tools/validation/corpus/pdf-torture/` are third-party validation fixtures used exclusively by `tools/validation/tests/pdfTortureCorpus.test.ts` to test parser recovery, AcroForm widgets, Type 3 cycles, RTL scripts, blend modes, rotations, and PDF 2.0 edge cases.

## `pdf-association/pdf20examples` (CC-BY-SA-4.0 / Public Examples)

| File | Features exercised |
|---|---|
| `pdf20-offset-start.pdf` | Junk preamble bytes before `%PDF-2.0` (`pdf.parse.headerScan1024Bytes`) |
| `pdf20-incremental-save.pdf` | Multi-revision incremental `%%EOF` update |
| `pdf20-utf8-annot.pdf` | PDF 2.0 UTF-8 text strings and annotations |

## `mozilla/pdf.js` (`test/pdfs/`, Apache-2.0)

| File | Features exercised |
|---|---|
| `pdfjs-cycle-type3.pdf` | Cyclic Type 3 font nested inside Type 3 font (infinite recursion guard) |
| `pdfjs-type3-wordspacing.pdf` | Type 3 custom glyph font with word-spacing operator |
| `pdfjs-arabic-rtl.pdf` | Arabic RTL logical-order text extraction |
| `pdfjs-button-widget.pdf` | AcroForm checkboxes, radio button groups (`/AS` vs parent `/V`), read-only flags |
| `pdfjs-text-widget.pdf` | AcroForm text fields: `/Q` left/center/right alignment, `/MaxLen`, Comb bit 25, `/MK /BC`, Multiline bit 13 |
| `pdfjs-unbalanced-q.pdf` | Unbalanced `q`/`Q` graphics state stack (`pdf.parse.qQStackImbalanceAndDepth`) |
| `pdfjs-shading-text.pdf` | Text filled with a shading pattern (`PDF_PATTERN_UNSUPPORTED` graceful handling) |
| `pdfjs-blendmode.pdf` | 32 images exercising transparency blend modes |
| `pdfjs-rotated.pdf` | Multi-page rotated pages (5 pages across rotation angles) |
