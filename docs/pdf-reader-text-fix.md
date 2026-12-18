# PDF Reader mode: text fidelity fixes (rfc9457, tracemonkey)

**Report:** on `rfc9457-problem-details.pdf` (mobile Reader mode) "and SHOULD comprise" read `andSHOULDcomprise`,
"appropriate" showed as `appropri-/ate`, the ordered list that crosses a page break had a large blank band
between items 1 and 2, and links were plain text.

## Root causes and fixes

1. **Missing spaces at bold/italic/mono boundaries** — `packages/pdf-a11y/src/headingsAndLists.ts` `appendProseLine`
   stripped the leading whitespace of *every* inline run of a wrapped line instead of only the first. The paragraph
   `text` was right; the styled `inlines` (what Reader renders) lost the space before each run that began after one.
   Only the first node is trimmed now. Related word-gap bug found on tracemonkey in `layout.ts` `weldItems`: the
   "letter-spaced text, one glyph per span" inference fired on prose rows holding a few one-letter italic variables
   (`L`, `O`) and subtracted a bogus tracking value from all gaps ("that LO must" → `thatLOmust`). It is skipped
   when the row has a long Latin run next to ≥ 2 single Latin letters that are *not* a run of ≥ 4 (a run of ≥ 4 is
   genuinely tracked text: `F I G U R E`).
2. **"appropri-ate"** — not a data defect. The text was `appropriate`; the browser inserted the hyphen because
   `.odv-mode-reflow .odv-paragraph` sets `hyphens: auto` (meant for authored DOCX/ODT paragraphs). PDF paragraphs
   (`.odv-pdf-reflow-page .odv-paragraph`) are now `hyphens: manual`. (A literal hyphen such as `Retry-After` may
   still wrap at the hyphen; that is the real character.)
   Real hard-hyphen line breaks *are* handled by `dehyphenateProseJoin` (`scripts.ts`). Rule: join when the next line
   starts with a lowercase letter and the stem word has ≥ 2 letters, is not already hyphenated, is not an all-caps
   acronym (`API-` + `specific` → `API-specific`, previously `APIspecific`) and is not a compound prefix
   (`self non well cross semi anti half ill all` always keep the hyphen). Short ambiguous prefixes
   (`ex co re sub pre`) keep it only before a vowel (`re-enter`, `pre-empt`) and are joined otherwise
   (`re-lated` → `related`, `ex-pensive` → `expensive`). Next line uppercase/digit (`Retry-` / `After`) is never
   joined. Soft hyphens (U+00AD) are always removed. Code is never dehyphenated. Lines are joined per paragraph, so
   page/column breaks take the same path.
3. **List over a page break** — Reader renders one `<section>` per page, with `margin-bottom: 1.5rem`, and each list
   item was rendered as its own `<ol>`. Fixes: (a) `mergeListsAcrossPages` (`packages/core/.../a11yInference.ts`)
   moves a continuation list (ordered: first number = last + 1; bullets: same marker; same level) from the head of
   page N+1 to the tail of page N under the same `listId`, so it is one `<ol>` with 3 items; (b) the reflow page loop
   renders consecutive items of one `listId` as one list; (c) `.odv-pdf-reflow-page` no longer has a bottom margin
   (Reader is one continuous flow) except the last page. The dropped running header leaves no empty element.
4. **Links** — pdf-a11y already received `/Link` annotations but never emitted them. `lineInlines` now maps a span
   whose box lies ≥ 60 % inside a link rectangle to a `link` inline (a multi-word link on one line stays one anchor; a link wrapped over two lines becomes two anchors with the same target),
   and core maps it to a `hyperlink` node: external `http(s)/mailto/tel` URIs (other schemes are dropped) or an
   in-document anchor `#odv-pdf-page-N` for internal destinations. Spans only partly covered stay plain text.

## Measured

Round-trip bench (`bun tools/validation/src/a11y/runPdfA11yBench.ts`, 12 docs), before → after: body recall
0.980 → 0.994 and τ 0.899 → 0.906 / 0.887 → 0.893 on the two `hart-natural-law-thesis` docs; one tiny dip,
`ieee-transactions-two-column` body recall 0.9733 → 0.9721 (one word, "re-size", now joined by the prefix rule);
all other metrics (headings, lists, tables, footnotes, code, artifacts, τ elsewhere) identical.

Word-level F1 against Poppler `pdftotext` on the text Reader actually displays (inlines), sample PDFs:
arxiv-dns 0.949 → 0.970, irs-w9 0.986 → 0.991, canvas-vectors 0.909 → 0.995, tracemonkey 0.969 → 0.982,
rfc9457 0.969 → 0.972; the other sample PDFs unchanged (the two image-only PDFs have no text).

## Tests

- `packages/pdf-a11y/tests/reader-text-fidelity.test.ts` (synthetic spans: font-change gaps, math-variable row,
  hyphenation cases, link annotations)
- `tools/validation/tests/pdfReaderText.test.ts` (real PDFs: rfc9457 strings, one list of 3 items, links, no gap
  element; tracemonkey)
- `apps/viewer/e2e/pdf-reader-text.spec.ts` (Reader DOM; `PW_PORT` selects the preview port)

## Known remaining

- A literal hyphen (`Retry-After`) can still wrap after the hyphen in a narrow viewport.
- Page-attribution: the continuation items of a cross-page list now belong to page N's section (the item text still
  carries its own provenance). Pages mode is unaffected.
- Links inside tables and links only partly covering a span stay plain text; the brackets of `[HTTP]` are outside
  the anchor.
- Ambiguous hyphenation without a dictionary will always be wrong sometimes (`re-size`).
- tracemonkey still has a small-caps run `FORCESSTACK` and the `activmain` column-merge from the PDF's own layout.

## Evidence

Live, rfc9457 Reader mode at 390 px: `docs/evidence/reader-text-before.png` (before the fix) vs
`docs/evidence/reader-text-after.png` and `reader-list-after.png` (after the deploy of `20acfba`).
Live DOM check after deploy: "and SHOULD comprise" / "they SHOULD be" present and no glued variants, computed
`hyphens: manual`, the list is one `<ol>` with 3 items and 2 px item gaps, 15 anchors on page 9; tracemonkey has none
of `onloop traces | mapgiving | variablexis | thatLOmust` and reads "Note that LO must".
