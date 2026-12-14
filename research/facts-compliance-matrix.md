# `office-format-facts` Comprehensive Compliance Matrix

- **Upstream facts snapshot:** `aaronshaf/office-format-facts` @ `0099306064a3` (Round 24 Word/ODF form controls & Round 22 presentation text/layout, CC0-1.0)
- **Viewer scope:** Wordprocessing (`.docx`, `.odt`) and Presentations (`.pptx`, `.odp`). Spreadsheets (`.xlsx`, `.ods`, `spreadsheet-*.json`, `formula-semantics.json`) are intentionally out of scope.
- **Verification gates:**
  - `pnpm sync:facts --check` — SHA-256 verification of all vendored files against `UPSTREAM.json`
  - `pnpm validate:facts` — **27/27** viewer-scope Lean conformance suites, **210/210** vectors passing through real ODV parsers/renderers (`ViewerOracle`)
  - `tools/validation/tests/factsCorpusParity.test.ts` — **82/82** vendored fixtures (**29** paired DOCX↔ODT `t01–t29`, **6** paired PPTX↔ODP `p01–p06`, **12** Alloy counterexamples)
  - `pnpm validate:spec` — **98/98** executable ECMA-376 & ODF 1.3 conformance clauses

---

## 1. Vendored Lean Conformance Suites (27/27 — 210/210 Vectors)

| # | Suite | Vectors | Primary ODV Verification Surface | Status |
|---|---|---:|---|---|
| 1 | `charts.json` | 8 | `parseDocument` ChartML `c:numRef`/`c:numLit`, axis `c:orientation`, `renderDocumentToHtml` pie SVG | PASS |
| 2 | `columns-bidi-sdt.json` | 6 | `w:cols`, `w:bidi`, `w:outlineLvl`, `mc:AlternateContent` (`mc:Choice`/`mc:Fallback`) | PASS |
| 3 | `decorations-borders.json` | 9 | `clampBorderEighths`, `eighthsOfPointToPt`, `w:color`, `w:highlight` vs `w:shd`, `ST_Border nil`, `w:vertAlign` | PASS |
| 4 | `drawing-transforms.json` | 8 | PPTX `a:xfrm/@rot`, `flipH`/`flipV`, `p:grpSp` `a:chOff`/`a:chExt` scaling + zero `chExt` fallback | PASS |
| 5 | `drawings.json` | 6 | EMU→px/pt conversion, `a:srcRect` cropping, `wp:wrap*` and `wp:inline`/`wp:anchor` mapping | PASS |
| 6 | `fields.json` | 5 | `w:fldSimple` and complex `begin`/`instrText`/`separate`/`end` state machine | PASS |
| 7 | `fonts-scripts.json` | 7 | `ScriptDetector` slot classification, theme font fallback, `w:fontTable` generic family mapping | PASS |
| 8 | `form-controls.json` | 10 | `w:ffData` checkbox/dropdown/textInput maxLength, ODF tristate collapse, `w:sdtPr/w:lock` permissions | PASS |
| 9 | `links-notes.json` | 7 | External/internal `w:hyperlink`, internal `_`-prefixed bookmark filter, footnote/endnote separators & `w:footnotePr` restart | PASS |
| 10 | `markup-compat.json` | 10 | OOXML `mc:AlternateContent` allowlist `Requires` matching, first-fallback & no-fallback handling, ODF `office:process-content` | PASS |
| 11 | `math-equations.json` | 8 | OMML→MathML (`m:f`, `m:sSup`, `m:fPr/@type`), reverse tag mapping, paren balance | PASS |
| 12 | `numbering.json` | 5 | `w:start` / `w:startOverride` (including `0`), ODT list nesting depth, counter progression | PASS |
| 13 | `opc.json` | 12 | Round 18 strict `isValidPartName`, `partNamesEquivalent`, duplicate relationship IDs, `parseContentTypes` + `resolveContentType` (`Override` & dotfile defaults) | PASS |
| 14 | `page-layout.json` | 7 | Page content box twips, `w:evenAndOddHeaders` + `w:titlePg` slot selection, section header inheritance | PASS |
| 15 | `paragraph-layout.json` | 9 | `w:ind` (`left`/`firstLine`/`hanging`), `w:spacing` (`auto`/`exact`/`atLeast`), OOXML collapse vs ODF additive spacing, `w:jc` | PASS |
| 16 | `presentation-slides.json` | 6 | Hundredth-pt font size, slide → layout → master inheritance chain, placeholder type mapping | PASS |
| 17 | `presentation-text-layout.json` | 10 | `p:sld/@show` hidden slides, `p:hf` defaults, `a:normAutofit/@fontScale` clamping, `a:pPr/@lvl` 0..8 clamp, `a:buNone`/`buChar`/`buAutoNum` | PASS |
| 18 | `presentation-transitions.json` | 10 | Slide transition speed (`fast`/`med`/`slow`), `p:sldSz` aspect ratios (`16:9`/`4:3`/`custom`), SMIL click groups & slide-jump actions | PASS |
| 19 | `revisions-comments.json` | 5 | `RevisionViewMode` (`final`/`original`/`all-markup`) and comment range balance | PASS |
| 20 | `security-packaging.json` | 10 | OLE2 encrypted container rejection, ODF manifest encryption classification, zero external media fetch, ZIP path safety | PASS |
| 21 | `settings-metadata.json` | 9 | 5-tier style cascade (`docDefaults` → table → paragraph → char → direct), `w:defaultTabStop`, `compatibilityMode`, `w:zoom` | PASS |
| 22 | `style-resolution.json` | 6 | `w:basedOn` cycle termination and toggle XOR across paragraph/character/direct runs | PASS |
| 23 | `tables-advanced.json` | 9 | `w:tcBorders` vs `w:tblBorders`, `w:trHeight` (`exact`/`atLeast`/`auto`), contiguous `w:tblHeader` prefix, `w:tblLook` precedence | PASS |
| 24 | `tables.json` | 5 | `w:gridSpan` clamping, row slot totals, `w:vMerge` (`restart`/`continue`/omitted) | PASS |
| 25 | `tabs-breaks.json` | 7 | Custom/cleared `w:tabs` + `w:defaultTabStop`, ODF `<text:s text:c>`, `w:br/@w:type` | PASS |
| 26 | `theme-colors.json` | 9 | `p:clrMap` logical slot mapping (`bg1→lt1`), DrawingML `a:tint`/`a:shade` clamping, `a:gradFill` stop clamping | PASS |
| 27 | `units.json` | 7 | `halfPointsToPt`, `twipsToPt`, strict `ST_OnOff` lexical space | PASS |

---

## 2. Vendored Cross-Format Corpus & Alloy Counterexamples (82/82)

- **Paired DOCX ↔ ODT (`t01`–`t29`, 58 files):** All 29 pairs parse with `grade === 'verified'`, `0` IR violations, matching section/orientation/text parity, and clean page-sheet + paginated HTML rendering (including `t27` OMML↔MathML, `t28` MCE AlternateContent ↔ ODF `office:process-content`, and `t29` Word SDT/ffData ↔ ODF form controls).
- **Paired PPTX ↔ ODP (`p01`–`p06`, 12 files):** All 6 pairs parse `verified` with `0` IR violations, exact rendered text parity, and matching hidden-slide flags (`p06` hidden slides, footers, autofit & bullets).
- **Alloy Counterexamples (12 files):**
  - 8 DOCX malformed/dangling fixtures (including `alloy-dup-sdt-id.docx`) plus 2 PPTX (`alloy-dangling-slide-jump.pptx`, `alloy-missing-layout.pptx`) parse safely without crashing and with `0` IR violations.
  - `pptx/alloy-dangling-slide.pptx` emits a `MISSING_PART` warning instead of crashing and produces `0` IR violations.
  - `docx/alloy-traversal-part.docx` is rejected with `DocumentParseError` (`code === 'UNSAFE_PATH'`).

---

## 3. High-Impact Compliance Gaps Closed (290-Fact Audit)

### Core OOXML (`packages/core/src/formats/docx/`)
1. **Highlight over shading (`styles.ts`):** `w:highlight` takes precedence over `w:shd` when computing `w:color="auto"` ink contrast.
2. **Underline auto color reset (`styles.ts`):** Explicit `w:u/@w:color="auto"` clears an inherited `underlineColor`.
3. **Table cell margin `nil` reset (`styles.ts`, `table.ts`):** `w:tcMar` / width `w:type="nil"` resets inherited padding to `0`.
4. **Logical indents & hanging reset (`styles.ts`):** `w:ind` prefers `start`/`end` over `left`/`right`, and `w:hanging="0"` cancels an inherited hanging indent.
5. **Explicit LTR run direction (`styles.ts`):** `w:rtl="0"` emits explicit `direction: 'ltr'` to override inherited RTL.
6. **Contiguous `w:tblHeader` prefix (`table.ts`):** Only a contiguous leading prefix of `w:tblHeader` rows is marked `isHeader`.
7. **Zero-based list start & `w:lvlRestart` (`numbering.ts`):** `w:start="0"` / `w:startOverride="0"` counts `0, 1, 2…` instead of repeating `0`; fixed `w:lvlRestart` threshold comparison and `w:lvlRestart="0"` no-reset semantics.
8. **Footnote/endnote custom mark (`run.ts`):** `w:customMarkFollows` emits an empty auto marker without incrementing the auto counter.
9. **Table `w:cnfStyle` row+cell union (`table.ts`):** When `<w:tcPr><w:cnfStyle>` declares only column flags (e.g., `firstColumn="1"`), row-level flags (`firstRow`, `lastRow`, `band1Horz`, `band2Horz`) from `<w:trPr><w:cnfStyle>` are preserved so corner cells `(0,0)` retain full header-row styling.

### Core ODF (`packages/core/src/formats/odf/`)
9. **Fixed `fo:line-height` P0 fix (`styles.ts`):** Length `fo:line-height` and `style:line-height-at-least` populate `lineHeightPt` (clearing unitless `lineHeight`); `fo:line-height="normal"` clears inherited line height.
10. **Hidden master headers/footers (`styles.ts`):** `style:display="false"` skips hidden headers/footers.
11. **ODF tab stops & defaults (`styles.ts`, `odt.ts`):** Parses `<style:tab-stops>/<style:tab-stop>` and `style:tab-stop-distance` into `ParagraphStyle.tabStops` and `PageSetup.defaultTabStopPt`.
12. **ODF column gap & separator (`styles.ts`):** Parses `fo:column-gap` and `<style:column-sep>` into `columnGapPt` and `columnRule`.
13. **ODF font face declarations (`styles.ts`):** Handles comma-separated quoted font lists, preserves primary `svg:font-family` with symbolic `style:name` in `altNames`, and prefers `style:font-name` over `fo:font-family`.
14. **Hidden ODT sections (`odt.ts`):** Skips `<text:section text:display="none">`.
15. **ODF `<draw:frame>` image fallback & inline binary data (`odt.ts`):** Selects the first browser-decodable raster/SVG `<draw:image>` fallback over `.svm`/`.emf`/`.wmf` and decodes inline `<office:binary-data>` base64 payloads.
16. **ODF annotation range pairing (`odt.ts`):** Pre-scans `<office:annotation-end>` names so unpaired `<office:annotation office:name="...">` entries do not leak open across following paragraphs.
17. **ODF table row height rules (`odt.ts`):** Sets `heightRule: 'exact'` for `style:row-height` and `'atLeast'` for `style:min-row-height`.
18. **ODP placeholders, z-order & `<draw:g>` groups (`odp.ts`):** Skips `presentation:placeholder="true"`, honors `draw:z-index`, and recursively traverses `<draw:g>` groups.

### Renderer (`packages/renderer/src/`)
19. **Superscript/subscript sizing (`html/styles.ts`):** Scales `font-size` (`0.65×` or `0.65em`) and sets `line-height: 0` so baselines don't distort line spacing.
20. **Valid CSS `small-caps` & explicit off (`html/styles.ts`):** Emits `font-variant-caps: small-caps` (not invalid `text-transform: small-caps`), gives `highlight` priority over `backgroundColor`, and emits `font-weight: normal` / `font-style: normal` when `bold === false` / `italic === false`.
21. **CSS pagination hints & table semantics (`html/blocks.ts`, `html/tables.ts`):** Emits `break-before: page`, `break-after: avoid`, and `break-inside: avoid`; wraps only the leading contiguous `isHeader` prefix in `<thead>`; skips `height` on `heightRule === 'auto'`; adds `break-inside: avoid` on `cantSplit` rows.
22. **Default 36pt column gap & tab size (`html/blocks.ts`, `css.ts`):** Aligns default `column-gap` and `--odv-tab-size` to OOXML's `720 twips` (`36pt`).
23. **20-hex-char PANOSE-1 & `altNames` font stacks (`fonts.ts`):** Parses OOXML's 10-byte hex `w:panose1` strings and includes `descriptor.altNames` in resolved CSS `font-family` stacks.
24. **True `a:srcRect` crop-to-fill (`html/inlines.ts`, `css.ts`):** Renders cropped images inside an `overflow: hidden` `.odv-image-crop` wrapper with percentage-scaled inner `<img>` and negative `pt` offsets.
25. **TOC hyperlink flex dot-leaders (`html/inlines.ts`, `css.ts`):** Recursively detects tab leaders inside `<w:hyperlink>` and applies `.odv-link-tab-leader` (`display: flex; width: 100%; text-decoration: none`) so TOC dot/hyphen/underscore leaders stretch full width with flush-right page numbers.
26. **Custom list alignment (`html/blocks.ts`, `css.ts`):** Removes double indentation on nested `.odv-list-custom` lists by positioning `.odv-list-row` via `padding-inline-start` + `.odv-list-marker` `min-width` from OOXML `w:ind` left/hanging geometry and stripping duplicate indent from the inner `<p>`.
27. **Empty decorative textbox guard (`html/blocks.ts`):** Suppresses blank fallback card chrome for whitespace-only `odv-textbox` groups that have no explicit fill or border.
28. **Academic thesis rendering polish (`html.ts`, `inlines.ts`, `css.ts`, `App.module.css`):** Resets `text-indent: 0` on `.odv-math`, locks `.odv-line-numbered::before` to uniform `8.5pt` tabular numerals in the left margin, renders unparseable/corrupt legacy WMF/EMF/TIFF images as accessible `.odv-image-placeholder` figures instead of broken `<img>` tags, omits empty whitespace-only `.odv-header`/`.odv-footer` divider rules, and fixes CSS Grid `min-width: 0` outline ellipsis truncation + toolbar find placeholder.

### Wave A1–A3 & Round 18–19 Enhancements
29. **WMF/EMF → SVG transcoder (`metafileToSvg.ts`, `drawing.ts`):** Zero-dependency, bounds-checked WMF/EMF GDI vector transcoder emits sanitized `image/svg+xml` assets for DrawingML, VML, and OLE preview images, while corrupt/unparseable metafiles retain original bytes and fall back to `.odv-image-placeholder`.
30. **Round 18 OPC hardening (`opc.ts`):** Enforces strict part-name rules (rejecting trailing `.`, spaces, backslashes, and `%2F`/`%5C`) and `resolveContentType` precedence (case-insensitive `Override` beats `Default`; dotfiles like `/_rels/.rels` resolve via extension `rels`).
31. **MathML → LaTeX & Speech (`mathLatex.ts`):** Converts Presentation MathML into clean LaTeX (`mathMlToLatex`) and screen-reader spoken English (`mathMlToSpeech`) with a total, non-throwing guard on malformed input.
32. **Table-aware diff & CSP redline HTML (`diffDocuments.ts`):** Tracks `blockKind: 'table'` and row-level `tableRows` statuses (`unchanged`/`modified`/`added`/`removed`) in `diffFlowDocuments`, and exports XSS-escaped, CSP-locked HTML reports with `<ins>`/`<del>` redlines via `exportDiffToHtmlReport`.
33. **Paginator calibration, streaming & parse progress (`packages/paginator/`, `packages/core/`):** Adds `contentPageCount` excluding synthetic parity blanks (e.g., 39 content pages vs 56 total on `ucl-thesis-template.docx`), `paginateDocumentIncremental` page-by-page streaming, table/CJK heuristic calibration, and `parseDocumentWithProgress` (`unzip` → `detect` → `parse` → `complete`).
34. **Visual SSIM parity gate (`tools/validation/src/visual/ssim.ts`, `runVisualDiff.ts`):** Adds structural similarity (`SSIM`) perceptual scoring alongside pixel diffing in the visual parity suite.

---

## 4. Remaining Low-Priority Backlog (Tracked)

- **WordprocessingML:** `w:numPr` `w:ins`/`w:del` list-marker revision tracking; `w:pPrChange`/`w:rPrChange` property-change history inspection; `w:cnfStyle` bitmask fallback alongside `w:tblLook`; multi-paragraph ODF `<style:drop-cap>`.
- **DrawingML / PresentationML:** Compound shape stroke dash presets beyond solid/dashed/dotted; 3D perspective/bevel effects; full radial/path gradient stops (`a:path`).
- **Security:** Optional user opt-in policy UI for external linked images (currently strictly blocked offline-first, matching the `external-blocked-default` Lean law).
