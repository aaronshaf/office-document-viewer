# PDF Reader: figure captions, duplicate figures and boxed listings (arxiv-dns p.6)

**Report:** `arxiv-2411-12035-dns-parsing.pdf` page 6 has two boxed figures — FIGURE 1 (zone file) and FIGURE 2 (ABNF
grammar), captions *below* each box. Reader showed the zone file as code, then **two** identical
"Inferred diagram (nodes: ⟨non-special⟩ ::= …)" run-on blobs, the first with FIGURE 1's caption, the second with FIGURE 2's.

## Root causes (`packages/pdf-a11y/src/figures.ts`)

1. **Caption linking was per caption, not one-to-one.** Each caption searched ±260 pt for graphics *fully inside*
   the window. The zone-file box is 250 pt tall, so for FIGURE 1 its far edge fell outside the window; the only box
   left was the ABNF box below, so both captions picked the ABNF box (the "duplicate", and the wrong caption).
2. **Boxed text was treated as a diagram.** One rounded frame holding text ⇒ "diagram node"; the node label was all
   its text joined into one sentence.
3. **Consumed code blocks were not removed** (`index.ts` `interleavePageBlocks` only dropped `paragraph`s whose spans a
   figure consumed, not `code-block`s).

## Fix

- **One-to-one assignment.** Per-caption geometry (column extent, hard stops at the next caption/heading) is computed
  once. Then a greedy closest-pair loop assigns graphics: the caption/side with the smallest gap claims its
  graphics and images, which are no longer available to others. A graphic belongs to a side when its *nearest* edge is
  within 260 pt (tall boxes allowed) and it does not cross a hard stop. Above is preferred unless the box below is
  clearly (> 8 pt) closer.
- **Boxed listing** (`extractBoxedListing`): the figure's graphics are one frame (+ concentric border/fill copies), no
  images/axes, and ≥ 3 text lines averaging ≥ 14 chars. Emitted as `textLines` (one per visual row; indent, wide
  gaps and blank lines preserved), the text spans are consumed, `alt = "Inferred listing (N lines) — caption"`.
  Reader renders `<figure><pre class="odv-code-block">…</pre><figcaption>caption</figcaption></figure>`.
- **Diagrams stay diagrams** (several node boxes / curves) but carry `nodes[]`; Reader renders a list, one node per
  `<li>` under "Inferred diagram — caption" instead of a run-on sentence. Pages mode / tagged export still use `summary`.
- **Duplicates:** stacked images at the same rectangle (blend-mode layers) yield one standalone figure, not N.

## Measured (before → after)

- `runPdfA11yBench.ts` (12 docs): every metric identical (body recall, τ, headings, lists, tables, footnotes, code).
- All 13 `test-documents` PDFs through the Reader pipeline: figures 81 → 65, duplicate figure bodies/rects 17 → 0
  (16 stacked images in `pdfjs-blendmode`, 1 on arxiv-dns p.6), "Inferred diagram" 5 → 3 (arxiv-dns 3 → 1, the 2 ABNF/
  zone-file figures became listings; the remaining 3 are 2 in tracemonkey + 1 in arxiv-dns, not inspected here), adjacent identical text blocks 1 → 1
  (genuinely repeated text in `canvas-vectors`).

## Tests

`packages/pdf-a11y/tests/figure-caption-listing.test.ts` (synthetic two boxes + two captions below, caption above,
real diagram, claimed-box), `tools/validation/tests/pdfFigureListing.test.ts` (real page 6),
`apps/viewer/e2e/pdf-figure-listing.spec.ts` (Reader DOM).

## Known remaining

- A listing whose frame is only a left rule or shading without a closed box is not detected (stays body text).
- Multi-box figures that mix a text listing and graphics still become a diagram with node text.
- Italic nonterminals are not preserved inside the preformatted block (plain text only).
- Two captions sharing one multi-panel figure: the closer caption gets the graphic, the other stays caption-only.

## Evidence (live Pages, Reader, page 6)

`docs/evidence/figure-listing-before-live.png` (two "Inferred diagram" blobs) →
`docs/evidence/figure-listing-after-live.png` (two preformatted blocks, each with its own caption below; 8 ABNF lines).
