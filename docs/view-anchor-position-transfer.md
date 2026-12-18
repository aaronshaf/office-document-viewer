# Semantic reading position across Pages, Reader, zoom and reload

**Request:** "be smarter about staying on the same page when switching between Pages and Reader". Before this
change the position carried over as a scroll *fraction* (`pos=`). Pages and Reader have different heights (tracemonkey:
15 204 px vs 40 922 px), so the same fraction is different text; e.g. tracemonkey `page=4` → Reader landed on page 5.

## How position was tracked before

| Piece | Behaviour |
|---|---|
| URL `pos` | scroll fraction of the workspace, written 250 ms after scrolling settles; restored on first paint (`useViewerNavigation`) |
| URL `page` | PDF / flow page from a 35 %-viewport telemetry line; only written in Pages; **ignored when `pos` was present** |
| Mode switch (`selectRenderMode`, also used by webMcp `onSetMode`, keyboard, mobile sheet, Structure jumps) | remounts the document; nothing carried the position over (browser kept the old `scrollTop`) |
| Reader resize | already kept the top paragraph (`reflowAnchorRef`), Reader only |
| Zoom | CSS `zoom` on the stage; `scrollTop` unchanged, so the text moved |

## Design

`apps/viewer/src/lib/viewAnchor.ts` (pure) and `viewAnchorDom.ts` (DOM).

* **Anchor** = squashed text (case, punctuation, whitespace, hyphen and ligature insensitive) that *starts at the
  top of the viewport* (first fully visible line; the on-screen selection/caret wins when there is one), plus the
  page, the block's document ordinal (to tell repeated text apart), the nearest preceding heading, four alternate
  probes (running headers and page numbers exist in Pages but not in Reader) and the scroll fraction.
* **Blocks** are leaf text containers (`p`, headings, `li`, `td`, `pre`, PDF `.odv-pdf-sem-block`, and grouped bare
  PDF spans) in DOM order; page furniture (`header.odv-header`, footnotes, `aria-hidden`) is excluded.
* **Mapping** (`locateAnchor`): exact probe text in the same page → anywhere (nearest by ordinal) → alternates →
  shorter prefixes → 4-gram fuzzy block match → nearest preceding heading → page element → fraction.
* **Capture** happens during render of the layout change (mode or zoom key changes), while the old layout is still
  in the DOM; **restore** is a layout effect after the new layout commits, i.e. before paint (no flash of the top).
  A short hold (≤ 0.9 s) keeps the target at the same screen position through late layout (fonts, text-layer
  fitting, hydration) and stops when the user takes over, or when anything else scrolls with stable content height.
  There is no scroll → anchor → scroll feedback: the anchor is only *read* at discrete events and by the debounced
  URL sync; while the user has not scrolled since a restore, the exact restored anchor is reused (otherwise each
  switch would snap to the start of the line containing the target and drift one line per switch).
* **URL:** new `b=<squashed text>` (≤ 40 chars, readable) next to `page=` and the legacy `pos=`. Restore order on
  load: `b` → `page` → `pos`; links with only `pos` (all old links) work as before. Reader now also writes `page=`
  for PDFs. URL writes are `replace`, so reload restores the same place; there are no per-scroll history entries to
  go back to (unchanged).
* Outline / keyboard / Structure jumps need no special code: they scroll, and the next capture reads the new top.
* Presentations (PPTX, ODP, KEY) have no Reader; `slide=` is unchanged and zoom keeps the slide.

## Tests

* `src/lib/__tests__/viewAnchor.test.ts` – squash, synthetic documents (repeated paragraphs, running headers,
  prefix/heading/fraction fallbacks, round trip, URL param).
* `src/lib/__tests__/viewAnchorPdf.test.ts` – real PDFs rendered in both modes, every block mapped
  Pages → Reader → Pages: tracemonkey 315 blocks, 92 % same block, 100 % same page (misses are figure captions and
  code-listing lines that repeat inside one page); rfc9457 ≥ 95 % same block, ≥ 97 % same page.
* `e2e/view-anchor.spec.ts` (12 specs, also runnable against a deployed site with `ODV_BASE_URL=<url>/`):
  tracemonkey p.4 round trip + no jump after the switch (anchored paragraph moves ≤ 40 px across frames, scrollTop
  never returns to the top), rfc9457, DOCX, reload in both modes, legacy `pos`, stale `b`, zoom in Pages and Reader,
  outline navigation, PPTX zoom keeps the slide, and position sweeps over three documents.

## Live verification (GitHub Pages, commit 44ee918, headless Chromium 1280×800)

`e2e/view-anchor.spec.ts` against `https://aaronshaf.github.io/office-document-viewer/`: **12 / 12 passed**.
Position sweep (`docs/evidence/view-anchor-live-sweep.json`): 24 positions over tracemonkey.pdf, rfc9457.pdf,
hart-natural-law-thesis.docx and pages-hamsci-methodology.pages, each Pages → Reader → Pages:
**23 / 24** return to the same passage *and* the same page; Reader shows the same passage in 24 / 24 where the
viewport had text. Example (tracemonkey, 40 %): Pages page 6 "our prediction algorithm is based…" → Reader scroll
fraction 0.362 (a proportional mapping would have said 0.400) with that paragraph at the top → Pages page 6, same
paragraph. DOCX at 70 %: Pages p.24 "Cartesian rationality…" → Reader fraction 0.502 (not 0.70) → back p.24.

## Where it still drifts (honest list)

* **Viewport with no text** (pages-hamsci at 85 %: a full-page image). The anchor is the end of the nearest text
  above, so Pages → Reader → Pages lands one paragraph-ish above/below the image (page 6 → 7 in the sweep).
* **Granularity is a line, not a pixel.** Reader and Pages wrap differently, so after a switch the first *line* at
  the top starts at a different word. When a block's last line is the only visible part, the next block can stand
  in for it (the specs allow that).
* **Figures, code listings and synthetic "inferred figure" captions** that exist in only one layout, or repeat in
  one page, can map to a neighbouring block on the same page (tracemonkey figs. 3/4/10/12, rfc9457 XML listing).
* **Lazily hydrated pages** (> 24-page PDFs/flow docs): if the target page has no text yet, the restore lands on the
  page, and the hold retries for ~0.9 s; a very slow hydration could leave it at the page top. The 33-page DOCX
  sweep was fine; not separately stress-tested on a 100-page PDF.
* Selections are not restored after a mode switch (the document remounts), only used as the position to follow.
* `pos`/`page` written for flow documents in Pages are still the old telemetry; they are only fallbacks now.
* `ui-a11y-audit › Status dashboard › tables have captions…` fails on clean master as well (unrelated).
