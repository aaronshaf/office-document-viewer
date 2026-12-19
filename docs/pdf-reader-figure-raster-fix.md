# PDF Reader: figures rendered as one sharp vector region (tracemonkey p.11 "huge blurry bars")

**Report:** `pdfjs-tracemonkey.pdf` page 11 in Reader showed a huge, blurry, label-less grey bar chart.

## Root cause (pre-existing, not a regression of 4480116)

Figure 10 is **78 separate 47 px-wide bar images** (each clipped to the plot area) plus ~117 vector paths (axes, grid,
legend). Reader (`renderReflowImages`) appended every `page.images` entry as a bare `<img class="odv-image">` after the
page body: no placement, no size, no vector paths, no text labels, no caption. Vector content was never drawn at all
in Reader. Same on p.2 (Figure 2 diagram = 10 text-mask images → blurry black blobs). The old and new
figure-listing commits only changed which text blocks surround it.

## Fix

- `packages/renderer/src/pdfFigureRegion.ts` — `computeFigureRegion(page, rect, caption)`: the images, vector paths and
  text spans that belong to a figure; crop = inferred rect grown to cover the graphics it owns, minus the caption side
  (caption text becomes the HTML `<figcaption>`). `figureDisplaySize`, `neededRasterPixels` are the size maths.
- `renderReflowGraphicFigure` (pdfHtml.ts): the region is **one inline `<svg viewBox>`** containing the page's own layers
  (paths, images, text layer) in a `foreignObject`. Vector paths and text stay vector at any DPR; embedded bitmaps are
  drawn at their natural resolution and never CSS-upscaled. The SVG reserves its aspect ratio (no layout shift, no late
  loading → view-anchor stays stable), `max-width` = natural size, `max-height: 70vh`, `<title>` / `aria-label` = caption.
- Images owned by a region are no longer emitted loose; remaining loose images get width/height attributes, lazy
  loading and `max-height: 70vh`.
- `figures.ts`: for chart figures (and diagrams that carry images) the labels inside the graphics' extent are consumed,
  so axis labels / diagram node labels no longer reappear as stray body paragraphs (p.2 "Interpreting loop edge …").

## Measured

- `runPdfA11yBench.ts` (12 docs) identical before/after. (A first attempt that also consumed labels for plain
  picture-figures dropped body recall 0.941→0.885 on `ieee-two-column-paper`; restricted to charts/diagrams-with-images.)
- Reader p.11: 78 `<img>` (47×92…) → 1 `<svg>` 568×315 px; p.2 diagram 319×264 px.
- Tests: `packages/renderer/tests/pdf-figure-region.test.ts`, `tools/validation/tests/pdfFigureRegion.test.ts` (real p.11),
  `apps/viewer/e2e/pdf-figure-raster.spec.ts` (one SVG, ≤ 80vh, no loose images, no upscaled bitmaps, caption + labels).

## Known remaining

- The figure's caption text still also appears in the body (the caption line is merged with following body text into one
  paragraph, so it is not dropped), and `figcaption` is only the first caption line when the caption wraps
  ("Figure 2 … Trace-").
- Pre-existing false positives are untouched: p.11 "Inferred figure — Figure 10 shows…" (a body sentence taken as a
  caption) and the "(3d-morph, bitops-…)" paragraph shown as a code block.
- Not click-to-expand; a very tall figure is scaled down (≤ 70vh) rather than scrollable.
- Spans clipped by rotated labels (x-axis names) are drawn from the page text layer; their selection order follows page order.

## Evidence (live Pages, Reader, tracemonkey p.11, headless Chromium)

Before: `docs/evidence/figure-raster-before-live-dpr1.png`, `…-dpr2.png` (78 loose bar images).
After: `docs/evidence/figure-raster-after-live-dpr1.png`, `…-dpr2.png` — one 568×315 px SVG, 9 text labels, caption,
0 loose images, height < 80vh at both DPR 1 and 2; text and bars are vector-sharp at DPR 2.
