# ECMA-376 OOXML Coverage & Gap Audit

**Scope:** Verified code-level audit of ECMA-376 OOXML support (`w:`, `p:`, `a:`, `wp:`, `pic:`, `m:`, `mc:`, OPC/Shared) across:
- [`packages/core/src/formats/docx/`](../packages/core/src/formats/docx/index.ts)
- [`packages/core/src/formats/pptx/`](../packages/core/src/formats/pptx/index.ts)
- [`packages/core/src/formats/ooxml/`](../packages/core/src/formats/ooxml/theme.ts)
- [`packages/core/src/ir/types.ts`](../packages/core/src/ir/types.ts)
- [`packages/renderer/src/`](../packages/renderer/src/html.ts)
- [`packages/paginator/src/`](../packages/paginator/src/paginate.ts)

Baseline corpus telemetry (`pnpm validate:coverage` on 2026-12-13): **22 documents** (5 corpus + 17 synthetic), **0 crashes**, **0 IR invariant violations**, **2 warnings** (`UNSUPPORTED_PICT` in `word/header1.xml` on `test1.docx`, and `UNSAFE_HREF` intentional security strip).

---

## 1. Current Implementation Matrix (Verified from Code)

### 1.1 Shared OOXML, OPC, XML & Security (`packages/core/src/`)

| Area | Implemented & Verified | Key Files & Symbols |
| :--- | :--- | :--- |
| **ZIP & OPC** | Safe ZIP inflation (entry count, byte cap, zip-bomb ratio check), `[Content_Types].xml` Default+Override, `.rels` resolution with `..` traversal guard & percent-decoded fallback | [`archive/zip.ts`](../packages/core/src/archive/zip.ts), [`archive/opc.ts`](../packages/core/src/archive/opc.ts) |
| **XML Parser** | Pure ES2022 namespace-aware XML parser, `MAX_XML_DEPTH = 256`, billion-laughs entity immunity, BOM strip | [`xml/parser.ts`](../packages/core/src/xml/parser.ts), [`xml/namespaces.ts`](../packages/core/src/xml/namespaces.ts) |
| **Theme & Color** | `clrScheme` (`dk1`..`folHlink` + `text1`/`background1` aliases), `fontScheme` (`majorFont`/`minorFont` latin/ea/cs), HSL `applyTint`/`applyShade`, `auto` color dark-background inversion | [`ooxml/theme.ts`](../packages/core/src/formats/ooxml/theme.ts), [`docx/styles.ts`](../packages/core/src/formats/docx/styles.ts#L857-L867) |
| **Units & Fonts** | Twips/half-points/eighths/EMUs → `pt`; `parseFontTable` + `deobfuscateOdttf` (32-byte XOR GUID key) + `panose1`/`altName`/`family`/`pitch` | [`ooxml/units.ts`](../packages/core/src/formats/ooxml/units.ts), [`ooxml/fonts.ts`](../packages/core/src/formats/ooxml/fonts.ts) |
| **Sanitization** | `sanitizeHref` (`http`, `https`, `mailto`, `tel`, `#anchor`; strips obfuscated control chars), `sanitizeCssColor` (`#RGB`, `#RRGGBB`, `rgb()`), HTML/attr escaping | [`security/sanitize.ts`](../packages/core/src/security/sanitize.ts), [`renderer/src/html.ts`](../packages/renderer/src/html.ts#L44-L55) |
| **Diagnostics & IR** | Deduplicated `(severity, code, part, qname)` collector; `collectIRViolations` verifying asset refs, safe hrefs, table spans, section IDs | [`diagnostics.ts`](../packages/core/src/diagnostics.ts), [`ir/validate.ts`](../packages/core/src/ir/validate.ts) |

### 1.2 WordprocessingML (`packages/core/src/formats/docx/`)

| Area | Implemented & Verified | Key Files & Symbols |
| :--- | :--- | :--- |
| **Style Cascade** | `docDefaults` → table style → paragraph style (`basedOn` chain with cycle detection) → character style (ECMA-376 §17.7.3 XOR toggle semantics for `b`/`i`/`strike`/`dstrike`/`caps`/`smallCaps`/`vanish`) → numbering `pPr` → direct `pPr`/`rPr`; `outlineLvl`/heading detection | [`docx/styles.ts`](../packages/core/src/formats/docx/styles.ts) |
| **Numbering** | `abstractNum` + `num` + `lvlOverride`/`startOverride`, `lvlRestart`, `isLgl`, `decimal`/`decimalZero`/`lowerLetter`/`upperLetter`/`lowerRoman`/`upperRoman`/`ordinal`/`bullet`/`none`, `%1`..`%9` substitution, PUA bullet normalization | [`docx/numbering.ts`](../packages/core/src/formats/docx/numbering.ts) |
| **Blocks & Runs** | `w:p`, `w:tbl`, block/inline `w:sdt` unwrapping, `w:ins`/`w:moveTo`/`w:smartTag`/`w:customXml`/`w:dir`/`w:bdo` recursion, `w:hyperlink` (external + `#anchor`), `w:bookmarkStart`, `w:fldSimple` & complex `fldChar` (`PAGE`, `NUMPAGES`, `DATE`, `HYPERLINK`), `w:br`/`w:cr`/`w:tab`/`w:noBreakHyphen`/`w:softHyphen`, `w:footnoteReference`/`w:endnoteReference`, CJK/CS per-run font switching | [`docx/blocks.ts`](../packages/core/src/formats/docx/blocks.ts), [`docx/paragraph.ts`](../packages/core/src/formats/docx/paragraph.ts), [`docx/run.ts`](../packages/core/src/formats/docx/run.ts), [`docx/fields.ts`](../packages/core/src/formats/docx/fields.ts) |
| **Tables** | `tblGrid`/`gridCol`, `gridSpan`, `vMerge` (`restart`/`continue`), legacy `hMerge`, `gridBefore`, nested tables, `tblHeader`, `cantSplit`, `trHeight`, `tcMar`/`tblCellMar`, `vAlign`, `shd` solid fill, `tblBorders`/`tcBorders` (`top`/`bottom`/`left`/`right`/`start`/`end`/`insideH`/`insideV`), `tblLook` + `tblStylePr` (`firstRow`/`lastRow`/`firstCol`/`lastCol`/`band1Horz`/`band2Horz`/`band1Vert`/`band2Vert`) | [`docx/table.ts`](../packages/core/src/formats/docx/table.ts) |
| **Drawings** | `wp:inline` & `wp:anchor` raster images (`a:blip` via `r:embed`), magic-byte MIME detection, `wp:extent`, `wp:docPr` alt/title, `a:xfrm/@rot`, legacy `w:pict`/`v:imagedata` | [`docx/drawing.ts`](../packages/core/src/formats/docx/drawing.ts) |
| **Sections & Parts** | `w:sectPr` (`pgSz`, `pgMar`, `gutter`, `cols/@num`, `titlePg`, `pgNumType/@start`), `headerReference`/`footerReference` (`default`/`first`/`even`) with section inheritance, `settings.xml/evenAndOddHeaders`, `footnotes.xml`, `endnotes.xml`, `docProps/core.xml` | [`docx/sections.ts`](../packages/core/src/formats/docx/sections.ts), [`docx/index.ts`](../packages/core/src/formats/docx/index.ts) |

### 1.3 PresentationML (`packages/core/src/formats/pptx/`)

| Area | Implemented & Verified | Key Files & Symbols |
| :--- | :--- | :--- |
| **Deck & Slides** | `sldSz` (EMU → pt), `sldIdLst` ordering, `p:bg`/`p:bgPr`/`a:solidFill` (with `schemeClr` `tint`/`shade`), `p:cSld/p:spTree` traversal, `p:grpSp` recursive coordinate scaling (`off`/`ext`/`chOff`/`chExt`), `notesSlide` speaker notes, `docProps/core.xml` | [`pptx/index.ts`](../packages/core/src/formats/pptx/index.ts), [`pptx/shapes.ts`](../packages/core/src/formats/pptx/shapes.ts) |
| **Shapes & Pics** | 12 `a:prstGeom` presets (`rect`, `roundRect` with `adj`, `ellipse`, `triangle`, `rtTriangle`, `diamond`, `line`, 4 arrows, `star5`), `a:solidFill`, `a:ln` solid stroke, `a:xfrm/@rot`, `p:pic` (`a:blip/@r:embed`), `p:ph` title extraction (`title`/`ctrTitle`) | [`pptx/shapes.ts`](../packages/core/src/formats/pptx/shapes.ts#L82-L178) |
| **Text & Tables** | `a:p` (`algn`, `buChar`, `buAutoNum`, `lvl`), `a:r` (`sz`, `b`, `i`, `u` attr+child, `strike` attr+child, `solidFill`, `latin/@typeface`, `hlinkClick`), `a:br`, `a:fld`, `a:tbl` (`gridCol`, `gridSpan`/`rowSpan`/`hMerge`/`vMerge` on `a:tc` or `a:tcPr`, cell fill, borders, margins) | [`pptx/text.ts`](../packages/core/src/formats/pptx/text.ts), [`pptx/table.ts`](../packages/core/src/formats/pptx/table.ts) |

### 1.4 Rendering & Pagination (`packages/renderer/src/`, `packages/paginator/src/`)

| Area | Implemented & Verified | Key Files & Symbols |
| :--- | :--- | :--- |
| **HTML/CSS Renderer** | `reflow`, `page-sheet`, `paginated`, and `presentation` modes; `@media print` page breaks; `AssetRegistry` blob URL lifecycle; `buildFontPlan` + `loadEmbeddedFonts` (`FontFace` API) + metric-twin `font-family` stacks (`Carlito`, `Caladea`, `Liberation*`, `Gelasio`); outline extraction; SVG slide shapes | [`renderer/src/html.ts`](../packages/renderer/src/html.ts), [`renderer/src/css.ts`](../packages/renderer/src/css.ts), [`renderer/src/fonts.ts`](../packages/renderer/src/fonts.ts), [`renderer/src/assets.ts`](../packages/renderer/src/assets.ts) |
| **Paginator** | Pure `paginateDocument(doc, measure)` supporting `HeuristicMeasureAdapter` and `DomMeasureAdapter`; inline `page` break splitting; `keepNext` chains; `pageBreakBefore`; table splitting across pages with repeating `isHeader` rows and `cantSplit`; per-page footnote reservation & numbering; `pageNumberStart` | [`paginator/src/paginate.ts`](../packages/paginator/src/paginate.ts), [`paginator/src/heuristicMeasure.ts`](../packages/paginator/src/heuristicMeasure.ts), [`paginator/src/domMeasure.ts`](../packages/paginator/src/domMeasure.ts) |

---

## 2. Prioritized OOXML Coverage Gaps (P0 / P1 / P2 / P3)

Ranked by **real-world document impact × visual severity**.

### Priority P0 — Critical / Breaks Most Real-World Files

#### P0-1. PPTX Slide Master, Slide Layout, and Placeholder Inheritance (`p:sldMaster` / `p:sldLayout` / `p:txStyles`)
- **ECMA-376 Spec:** Part 1 §19.3.1.42 (`p:sldMaster`), §19.3.1.39 (`p:sldLayout`), §19.3.1.36 (`p:ph` `@type`, `@idx`), §19.3.1.51 (`p:txStyles`: `p:titleStyle`, `p:bodyStyle`, `p:otherStyle`), §19.3.1.18 (`p:defaultTextStyle`), §19.3.1.4 (`p:bgRef`), §19.3.1.6 (`p:clrMap` / `p:clrMapOvr`), §20.1.4.2 (`a:fillRef`, `a:lnRef`, `a:effectRef`, `a:fontRef`), §19.3.1.44 (`p:sld/@showMasterSp`).
- **Current Gap:**
  - [`parseSlide`](../packages/core/src/formats/pptx/index.ts#L271-L310) reads **only** `ppt/slides/slideN.xml` and `notesSlide`. It never follows `/slideLayout` or `/slideMaster` relationships.
  - Because real PowerPoint slides omit `<a:xfrm>` on placeholder shapes (`<p:ph type="title"/>`, `<p:ph idx="1"/>`), [`readXfrm`](../packages/core/src/formats/pptx/shapes.ts#L160-L178) returns `{ xPt: 0, yPt: 0, widthPt: 0, heightPt: 0 }`, collapsing placeholders to invisible `0×0` boxes.
  - [`parseBackground`](../packages/core/src/formats/pptx/index.ts#L88-L93) ignores `sldLayout`/`sldMaster` backgrounds and `<p:bgRef>` (`a:fmtScheme/a:bgFillStyleLst`).
  - [`parseRunProps`](../packages/core/src/formats/pptx/text.ts#L34-L75) reads only direct `<a:rPr>`. Omitted `sz`, `color`, `latin/@typeface`, and `b` are not inherited from `txBody/a:lstStyle` → layout `p:ph` → `slideMaster/p:txStyles` (`titleStyle`/`bodyStyle`/`otherStyle`) → `presentation/p:defaultTextStyle`.
  - [`resolveSchemeHex`](../packages/core/src/formats/pptx/shapes.ts#L49-L58) hardcodes `{ bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' }`, ignoring `<p:clrMap>` and `<p:clrMapOvr>` (breaking dark-background themes).
  - Master/layout non-placeholder chrome (company logos, background bars, slide numbers, footers) is completely absent, and [`parsePptxArchive`](../packages/core/src/formats/pptx/index.ts#L395) loads only a single `theme1.xml` instead of per-master themes.

#### P0-2. DOCX Paginated Headers/Footers & First/Even Page Selection Missing in Renderer
- **ECMA-376 Spec:** Part 1 §17.6.10 (`w:headerReference`, `w:footerReference` `@type="default|first|even"`), §17.6.21 (`w:titlePg`), §17.15.1.32 (`w:evenAndOddHeaders`).
- **Current Gap:**
  - `docx/sections.ts` and `docx/index.ts` faithfully parse `defaultBlocks`, `firstBlocks`, `evenBlocks`, `differentFirstPage`, and `evenAndOddHeaders` into `DocumentSection`.
  - However, [`renderPaginated`](../packages/renderer/src/html.ts#L714-L733) **never renders headers or footers at all** (so `PAGE`/`NUMPAGES` fields in headers/footers never appear in Paginated mode!), and [`renderFlowSection`](../packages/renderer/src/html.ts#L652-L673) in `page-sheet` mode hardcodes `section.header?.defaultBlocks` / `section.footer?.defaultBlocks`, ignoring `firstBlocks` (`differentFirstPage`) and `evenBlocks` (`evenAndOddHeaders`).
  - Furthermore, [`paginateSection`](../packages/paginator/src/paginate.ts#L151) ignores `headerDistancePt`/`footerDistancePt` and `header`/`footer` height when computing `contentBox` height.

#### P0-3. DOCX Textboxes (`w:txbxContent` / `wps:txbx`), `mc:AlternateContent`, and Legacy VML Shapes (`w:pict`)
- **ECMA-376 Spec:** Part 1 §17.3.3.37 (`w:txbxContent`), Part 3 §10.2.1 (`mc:AlternateContent`, `mc:Choice`, `mc:Fallback`), `[MS-ODRAWXML]` (`wps:wsp`, `wps:txbx`, `wpg:wgp`, `wpc:wpc`), Part 4 §14.1 (`w:pict`, `v:shape`, `v:rect`, `v:textbox`, `v:imagedata`, `o:relid`).
- **Current Gap:**
  - [`pickAlternateContent`](../packages/core/src/formats/docx/run.ts#L20-L34) rejects `mc:Choice Requires="wps"` via `/\b(wps|wpg|wpc|wpi|cx\d?|c14)\b/` and falls back to `mc:Fallback`.
  - In `mc:Fallback`, [`parseVmlPicture`](../packages/core/src/formats/docx/drawing.ts#L113-L124) only handles `v:imagedata` (by `r:id` only—ignoring `o:relid` and CSS `style="width:...;height:..."` dimensions!). Any VML shape with `<v:textbox><w:txbxContent>` drops all text and emits `UNSUPPORTED_PICT`.
  - **Live corpus evidence:** This exact interaction triggers `UNSUPPORTED_PICT` on `tools/validation/corpus/test1.docx` (`word/header1.xml`), silently dropping the `"Document Title"` banner!
  - Likewise, [`parseDrawing`](../packages/core/src/formats/docx/drawing.ts#L67-L110) only reads `a:blip` and drops `wps:wsp` shapes/textboxes, `wpg:wgp` groups, and `wpc:wpc` canvases with `UNSUPPORTED_DRAWING`.

#### P0-4. DOCX List Rendering Disconnect (`markerText`, `marker.rPr`, `start`, and `lvl/pStyle`)
- **ECMA-376 Spec:** Part 1 §17.9 (`w:lvl`, `w:lvlText`, `w:numFmt`, `w:rPr`, `w:pStyle`, `w:lvlJc`, `w:startOverride`).
- **Current Gap:**
  - [`numbering.ts`](../packages/core/src/formats/docx/numbering.ts#L240-L259) computes `markerText` (multi-level `%1.%2.`, `lowerRoman`, custom `startOverride`, PUA bullet normalization) and parses `level.rPr` (bullet font/color/size).
  - [`parseParagraph`](../packages/core/src/formats/docx/paragraph.ts#L201-L204) **discards `marker.rPr`**, and `ListItemMeta` in [`ir/types.ts`](../packages/core/src/ir/types.ts#L185-L190) has no `markerStyle` field.
  - Worse, [`renderListForest`](../packages/renderer/src/html.ts#L590-L617) renders `<ul class="odv-list">`/`<ol class="odv-list">` relying on native browser `<li>` counters—completely ignoring `list.markerText`, `startOverride`, mixed ordered/bullet sublists at the same depth, and `level.rPr`!
  - [`parseLevel`](../packages/core/src/formats/docx/numbering.ts#L41-L58) also ignores `<w:pStyle>` inside `<w:lvl>` (used when a list level binds a paragraph style like `Heading 1`).

#### P0-5. Paginator Line-Level Paragraph Splitting Is Wired Out
- **ECMA-376 Spec:** Part 1 §17.3.1.14 (`w:keepLines`), §17.3.1.44 (`w:widowControl`).
- **Current Gap:**
  - [`planParagraphSplit`](../packages/paginator/src/paginate.ts#L37-L56) and [`MeasureAdapter.measureParagraphLineHeightsPt`](../packages/paginator/src/types.ts#L11-L14) are already implemented in [`heuristicMeasure.ts`](../packages/paginator/src/heuristicMeasure.ts#L198-L199) and [`domMeasure.ts`](../packages/paginator/src/domMeasure.ts#L448-L465), **but [`paginateSection`](../packages/paginator/src/paginate.ts#L305-L306) never calls them**—calling `placeAtomic(block, blockH(block))` for every paragraph.
  - Long paragraphs jump whole to the next page, leaving large blank gaps and making `keepLines`/`widowControl` no-ops.

---

### Priority P1 — High Visual & Structural Impact

#### P1-1. PPTX `a:lstStyle`, `a:defRPr`, Bullets (`a:bu*`), Paragraph Spacing, and `a:bodyPr`
- **ECMA-376 Spec:** Part 1 §21.1.2.4 (`a:lstStyle`, `a:lvl1pPr`..`a:lvl9pPr`, `a:defRPr`, `a:endParaRPr`), §21.1.2.2 (`a:pPr/@marL`, `@indent`, `a:spcBef`, `a:spcAft`, `a:lnSpc`, `a:buFont`, `a:buClr`, `a:buSzPct`, `a:buNone`, `a:buBlip`, `a:buAutoNum/@type`+`@startAt`), §21.1.2.1 (`a:bodyPr/@lIns`, `@tIns`, `@rIns`, `@bIns`, `@anchor`, `a:normAutofit/@fontScale`).
- **Current Gap:**
  - [`parseTextBody`](../packages/core/src/formats/pptx/text.ts#L149-L169) ignores `txBody/a:lstStyle`, `pPr/a:defRPr`, `pPr/@marL`/`@indent`, `spcBef`/`spcAft`/`lnSpc`, and `a:bodyPr` insets/vertical anchoring/`normAutofit`.
  - [`listMeta`](../packages/core/src/formats/pptx/text.ts#L137-L147) hardcodes `buAutoNum` to `'1.'` (ignoring `@type` such as `alphaUcPeriod`, `romanLcPeriod` and `@startAt`), and ignores `a:buNone`, `a:buClr`, `a:buFont`, `a:buSzPct`, and `a:buBlip`.

#### P1-2. PPTX Gradients (`a:gradFill`), Image Fills (`a:blipFill`), Connectors (`p:cxnSp`), Color Transforms, Arrows & Shadows
- **ECMA-376 Spec:** Part 1 §20.1.8.33 (`a:gradFill`, `a:gsLst`, `a:lin`, `a:path`), §20.1.8.14 (`a:blipFill`), §19.3.1.13 (`p:cxnSp`), §20.1.2.3 (`a:lumMod`, `a:lumOff`, `a:satMod`, `a:alpha`), §20.1.8.41 (`a:ln/@w`, `a:prstDash`, `a:headEnd`, `a:tailEnd`), §20.1.8.24 (`a:effectLst`/`a:outerShdw`), §20.1.9.8 (`a:custGeom`), §20.1.7.5 (`a:xfrm/@flipH`, `@flipV`).
- **Current Gap:**
  - [`walkSpTree`](../packages/core/src/formats/pptx/index.ts#L243-L266) ignores `p:cxnSp` (connector lines/arrows) and `<mc:AlternateContent>` (since `child.ns !== PML_NS`).
  - [`parseSolidFill`](../packages/core/src/formats/pptx/shapes.ts#L23-L47) only handles `a:solidFill` with `tint`/`shade`; `a:gradFill`, `a:blipFill` (backgrounds & shaped images), `lumMod`/`lumOff`/`satMod`/`alpha`, and `a:effectLst` shadows are dropped.
  - [`parseLineStroke`](../packages/core/src/formats/pptx/shapes.ts#L60-L66) drops `a:ln/@w` (line width), `a:prstDash`, and `a:headEnd`/`a:tailEnd` arrowheads (`html.ts:788` hardcodes default SVG stroke width).
  - [`presetGeomToPath`](../packages/core/src/formats/pptx/shapes.ts#L82-L139) covers 12 of ~187 presets; `a:custGeom` is unimplemented.
  - Neither [`readXfrm`](../packages/core/src/formats/pptx/shapes.ts#L160-L178) nor [`parseGraphicFrame`](../packages/core/src/formats/pptx/index.ts#L193-L215) reads `flipH`/`flipV` (and `parseGraphicFrame` omits `rot`).
  - `pptx/table.ts`: `parseDrawingTable` ignores `a:tblPr/a:tableStyleId`, `a:tr/@h` (`row.heightPt`), `a:tcPr/@anchor` (`verticalAlign`), and [`parseBorderEdge`](../packages/core/src/formats/pptx/table.ts#L16-L21) emits a visible `0.75pt` border even when `<a:lnT><a:noFill/></a:lnT>` explicitly disables it.

#### P1-3. DOCX Custom Tab Stops (`w:tabs` / Leader Dots), `w:ptab`, and `w:defaultTabStop`
- **ECMA-376 Spec:** Part 1 §17.3.1.38 (`w:tabs`/`w:tab` `@val`, `@pos`, `@leader="none|dot|hyphen|underscore|heavy|middleDot"`), §17.3.3.23 (`w:ptab` `@alignment`, `@relativeTo`, `@leader`), §17.15.1.25 (`settings.xml/w:defaultTabStop`).
- **Current Gap:**
  - `w:tabs` is ignored in [`parseParagraphProps`](../packages/core/src/formats/docx/styles.ts#L425-L516); `w:defaultTabStop` is ignored in [`parseDocxArchive`](../packages/core/src/formats/docx/index.ts#L90-L98); `w:ptab` (`run.ts:92`) drops its alignment/leader attributes.
  - [`renderInlineNode`](../packages/renderer/src/html.ts#L361-L362) + [`css.ts`](../packages/renderer/src/css.ts#L268-L271) turns every tab into `<span class="odv-inline-tab"> </span>` (`width: 2em`), breaking TOC right-aligned page numbers with dot leaders, two-column resume dates, and `test1.docx` `word/footer1.xml` (`w:ptab` + `w:tabs`).

#### P1-4. DOCX Floating Images (`wp:anchor`), Image Cropping (`a:srcRect`), Flip, Rotation Rendering, and `asvg:svgBlip`
- **ECMA-376 Spec:** Part 1 §20.4.2.3 (`wp:anchor`, `@behindDoc`, `wp:positionH`/`wp:positionV`, `wp:wrapSquare`, `wp:wrapTight`, `wp:wrapTopAndBottom`, `wp:wrapNone`), §20.1.8.55 (`a:srcRect`), §20.1.7.5 (`a:xfrm/@flipH`, `@flipV`), `[MS-OI29500]` (`asvg:svgBlip`).
- **Current Gap:**
  - [`parseDrawing`](../packages/core/src/formats/docx/drawing.ts#L85-L109) inlines every `wp:anchor` (`FLOATING_IMAGE_INLINED`), ignores `a:srcRect` (present in `test1.docx`!), ignores `flipH`/`flipV`, and ignores `asvg:svgBlip`.
  - Bug in [`renderInlineNode`](../packages/renderer/src/html.ts#L378-L396): `ImageNode.rotationDeg` is parsed in `drawing.ts:108` and present in `ir/types.ts:132`, **but `renderInlineNode` never emits `transform: rotate(...)` for DOCX images** (only PPTX `odv-slide-element` applies rotation).

#### P1-5. DOCX Table Layout & Conditional Formatting Completeness (`w:tblW` pct, `w:tblJc`, `w:tblInd`, `w:cnfStyle`, `nwCell..seCell`)
- **ECMA-376 Spec:** Part 1 §17.4.63 (`w:tblW` `@type="pct|auto|dxa"`), §17.4.51 (`w:tblInd`), §17.4.53 (`w:tblJc`), §17.4.45 (`w:tblCellSpacing`), §17.4.8 (`w:cnfStyle`), §17.7.6 (`w:tblStylePr` `nwCell`/`neCell`/`swCell`/`seCell`, `tcMar`, `vAlign`), §17.4.72 (`w:textDirection`).
- **Current Gap:**
  - [`widthOf`](../packages/core/src/formats/docx/table.ts#L71-L77) returns `undefined` for `w:type="pct"` (50ths of a percent) and `auto`. Combined with `.odv-table { width: 100% }` in [`css.ts`](../packages/renderer/src/css.ts#L107) and `<col style="width: 0pt">` emission in [`html.ts`](../packages/renderer/src/html.ts#L436) when `columnWidthsPt` entries are `0`, non-`dxa` tables size unpredictably.
  - [`parseTable`](../packages/core/src/formats/docx/table.ts#L83-L295) ignores `w:tblInd`, `w:tblJc` (centered tables render flush-left!), `w:tblCellSpacing`, `w:tcPr/w:textDirection`, and `w:cnfStyle` bitmasks (`0x0001`–`0x0800` + explicit attrs) on `trPr`/`tcPr`.
  - [`parseTableStyleProps`](../packages/core/src/formats/docx/styles.ts#L562-L587) ignores `tcPr/tcMar` and `tcPr/vAlign` inside `w:tblStylePr`, and `table.ts:157-171` never selects `nwCell`/`neCell`/`swCell`/`seCell`.
  - **Border precedence bug** (`table.ts:91, 258-261`): `tableBorders` merges `tstyle.borders` with `directBorders`, and `pick(tcBorders, cond?.borders, tableBorders)` places `cond?.borders` *above* direct `tblPr/tblBorders` (in Word, direct `tblBorders` overrides style conditional borders, except direct `tcBorders`).

#### P1-6. Embedded Font Weight/Style Descriptors & Lazy Metric-Compatible Webfont Loading
- **ECMA-376 Spec:** Part 1 §17.8.1 (`w:embedRegular`, `w:embedBold`, `w:embedItalic`, `w:embedBoldItalic`), Part 1 §19.2.1.13 (`p:embeddedFontLst`).
- **Current Gap:**
  - [`loadEmbeddedFonts`](../packages/renderer/src/fonts.ts#L170-L189) calls `factory.create(font.name, url(...))` **without `{ weight, style }` `FontFaceDescriptors`**, so embedded bold/italic/boldItalic `.odttf` faces collide with the regular face.
  - `renderDocumentToHtml` emits no `@font-face` blocks for SSR/`srcdoc` rendering, `mountDocument` does not re-paginate after async `FontFace.load()`, and metric-twin stacks (`Carlito`, `Caladea`, `Liberation*`, `Gelasio`) are CSS names only—with no lazy webfont loader when absent on client OSes (causing 5–15% line-wrap drift vs. LibreOffice).
  - PPTX `p:embeddedFontLst` (`ppt/fonts/*.fntdata`) is not parsed at all in `pptx/index.ts`.

#### P1-7. DOCX Section Layout (`w:cols` Multi-Column Bug, Continuous Section Breaks)
- **ECMA-376 Spec:** Part 1 §17.6.4 (`w:cols` `@num`, `@space`, `@sep`, `@equalWidth`, `w:col`), §17.6.22 (`w:type` `continuous|nextPage|nextColumn|evenPage|oddPage`).
- **Current Gap:**
  - [`parseSectPr`](../packages/core/src/formats/docx/sections.ts#L60) reads only `w:cols/@num`, discarding `w:space` (`html.ts:646` hardcodes `24pt`), `w:sep`, and per-column `w:col/@w`.
  - **Layout bug** in [`renderFlowSection`](../packages/renderer/src/html.ts#L644-L672): `column-count` is placed on `.odv-section-body`, which **also wraps `${header}` and `${footer}`**, squeezing page headers/footers into column 1. Meanwhile [`paginateSection`](../packages/paginator/src/paginate.ts#L151) measures paragraphs against full `contentW` rather than `contentW / columns`.
  - Continuous section breaks (`<w:type w:val="continuous"/>`) are ignored (`sections.ts`), forcing hard page breaks mid-page whenever a document switches column counts or margins.

---

### Priority P2 — Important Domain & Collaboration Features

#### P2-1. Office Math (`m:oMath` / `m:oMathPara`) → Native HTML5 MathML
- **ECMA-376 Spec:** Part 1 §22.1 (`m:oMathPara`, `m:oMath`, `m:f`, `m:sSup`, `m:sSub`, `m:sSubSup`, `m:rad`, `m:nary`, `m:m`, `m:d`, `m:acc`, `m:bar`, `m:r`, `m:t`), plus `a14:m` in PPTX.
- **Current Gap:** `NS` in [`xml/namespaces.ts`](../packages/core/src/xml/namespaces.ts) omits `m:`; [`blocks.ts`](../packages/core/src/formats/docx/blocks.ts#L46-L49) and [`paragraph.ts`](../packages/core/src/formats/docx/paragraph.ts#L105-L108) skip all `m:` elements with `UNSUPPORTED_ELEMENT`, dropping STEM/academic equations completely.

#### P2-2. DOCX Tracked Changes (`w:ins` / `w:del` / `w:rPrChange`) & Comments (`comments.xml`)
- **ECMA-376 Spec:** Part 1 §17.13.5 (`w:ins`, `w:del`, `w:moveFrom`, `w:moveTo`, `w:delText`, `w:rPrChange`, `w:pPrChange`, `@w:author`, `@w:date`), §17.13.4 (`w:commentRangeStart`, `w:commentRangeEnd`, `w:commentReference`, `word/comments.xml`).
- **Current Gap:**
  - `blocks.ts`, `paragraph.ts`, and `run.ts` hardcode "accept-all" view (unwrapping `w:ins`/`w:moveTo`, dropping `w:del`/`w:moveFrom`/`w:delText`). There is no revision IR or markup view toggle.
  - `w:commentRangeStart`/`End`/`Reference` are silently skipped and `word/comments.xml` is never loaded in `docx/index.ts`.

#### P2-3. PPTX Internal Slide Jumps (`ppaction://hlinksldjump`), Shape Hyperlinks, and Hidden Slides (`show="0"`)
- **ECMA-376 Spec:** Part 1 §20.1.2.2.23 (`a:hlinkClick` `@action`, `r:id` to `/slide`), §19.3.1.38 (`p:sld/@show="0"`).
- **Current Gap:**
  - [`parseHyperlinkRun`](../packages/core/src/formats/pptx/text.ts#L77-L99) passes `rel.target` (e.g. `../slides/slide4.xml` for internal slide jumps) to `sanitizeHref`, which returns `null` (emitting `UNSAFE_HREF` and stripping the link!). Shape/image `cNvPr/a:hlinkClick` is also ignored.
  - [`parseSlide`](../packages/core/src/formats/pptx/index.ts#L271-L310) ignores `p:sld/@show="0"` (rendering hidden slides with no `hidden` flag).

#### P2-4. DOCX `w:sdt` Inside Tables & `w:sdtPr` Control Semantics; `w:link` Style Links
- **ECMA-376 Spec:** Part 1 §17.5.2 (`w:sdt` in `w:tbl`/`w:tr`, `w:sdtPr`, `w:showingPlcHdr`, `w14:checkbox`), §17.7.4.6 (`w:link`).
- **Current Gap:**
  - [`parseTable`](../packages/core/src/formats/docx/table.ts#L113-L128) calls `childElements(el, NS.w, 'tr')` and `childElements(tr, NS.w, 'tc')` directly, dropping rows/cells wrapped in `<w:sdt><w:sdtContent>...</w:sdtContent></w:sdt>`.
  - [`parseStyles`](../packages/core/src/formats/docx/styles.ts#L602-L627) ignores `<w:link w:val="..."/>` between paired paragraph and character styles.

#### P2-5. Charts (`c:chart`) & SmartArt (`dgm:relIds`) Fallback Rendering
- **ECMA-376 Spec:** Part 1 §21.2 (`c:chart`), §21.4 (`dgm:relIds`), `[MS-ODRAWXML]` (`dsp:drawing` in `diagrams/drawing*.xml`).
- **Current Gap:**
  - Both [`parseDrawing`](../packages/core/src/formats/docx/drawing.ts#L75-L81) and [`parseGraphicFrame`](../packages/core/src/formats/pptx/index.ts#L214-L215) skip charts and SmartArt. In `.pptx`, `dgm:relIds` often has a sibling `.../diagramDrawing` (`ppt/diagrams/drawing*.xml`) containing pre-computed `dsp:spTree` shapes/text, and `mc:AlternateContent` around charts/diagrams often holds a fallback `<p:pic>`—both are currently dropped.

---

### Priority P3 — Specialized / Long-Tail Fidelity

#### P3-1. DOCX `w:sym` Font Mapping & `w:ruby` (CJK Furigana)
- **ECMA-376 Spec:** Part 1 §17.3.3.30 (`w:sym` `@w:font`, `@w:char`), §17.3.3.25 (`w:ruby`, `w:rubyPr`, `w:rt`, `w:rubyBase`).
- **Current Gap:**
  - [`symbolText`](../packages/core/src/formats/docx/run.ts#L42-L47) ignores `w:font` (`Symbol`, `Wingdings`, `Wingdings 2/3`, `Webdings`): `0x0061` with `w:font="Symbol"` renders as `'a'` instead of `'α'`, and PUA glyphs outside the 9-entry bullet map in `normalizeBullet` collapse to `'•'`.
  - `w:ruby` hits `default:` in `run.ts:169`, dropping both ruby annotation and base text (should emit `<ruby><rb>...</rb><rt>...</rt></ruby>`).

#### P3-2. DOCX Shading Patterns, Diagonal Borders, Page Borders (`w:pgBorders`), and Page Background (`w:background`)
- **ECMA-376 Spec:** Part 1 §17.3.1.31 (`w:shd/@w:val` patterns + `@w:color`), §17.4.73 (`w:tl2br`, `w:tr2bl`), §17.6.10 (`w:pgBorders`), §17.2.1 (`w:background` + `w:displayBackgroundShape`).
- **Current Gap:** [`parseShadingFill`](../packages/core/src/formats/docx/styles.ts#L191-L202) ignores pattern fills and `w:color`; [`parseTableBorders`](../packages/core/src/formats/docx/styles.ts#L274-L305) ignores diagonal borders; `sections.ts` and `docx/index.ts` ignore `w:pgBorders` and `w:background`.

#### P3-3. PPTX Slide Transitions Metadata (`p:transition`)
- **ECMA-376 Spec:** Part 1 §19.3.1.50 (`p:transition`, `@spd`, `@advClick`, `@advTm`).
- **Current Gap:** Ignored in `pptx/index.ts` and `SlideNode` (low visual impact for static slide viewing, useful for presentation mode).

---

## 3. Recommended Implementation Waves (Wave 6, Wave 7, Wave 8)

Each wave targets cohesive, verifiable slices following the existing architecture: **Core IR + Parser → Renderer/Paginator → Torture Fixtures (`tools/validation/src/synthetic/tortureSuite.ts`) → `@tanstack/oracles` Laws → `validate:coverage` & `validate:oracle` (LibreOffice)**.

### Wave 6 — Real-World Layout & Header/Footer Fidelity (DOCX + Paginator + Fonts)
**Goal:** Eliminate silent content loss in real-world `.docx` headers/textboxes/lists, wire line-level pagination, and fix header/footer + multi-column rendering.

1. **Textboxes & `mc:AlternateContent` (`docx/drawing.ts`, `docx/run.ts`, `ir/types.ts`):**
   - Support `wps:wsp` → `wps:txbx/w:txbxContent` inside `parseDrawing` (and enable `wps` in `pickAlternateContent`), plus VML `<v:textbox><w:txbxContent>` and `v:imagedata/@o:relid` + CSS `style` size parsing in `parseVmlPicture`.
   - **Immediate corpus win:** Clears the remaining `UNSUPPORTED_PICT` warning on `test1.docx` and recovers `"Document Title"`.
2. **Paginated Headers/Footers & First/Even Page Selection (`renderer/src/html.ts`, `paginator/src/paginate.ts`):**
   - Render `firstBlocks` (page 1 of section when `differentFirstPage`), `evenBlocks` (even `pageNumber` when `evenAndOddHeaders`), and `defaultBlocks` in both `page-sheet` and `paginated` modes.
   - Move `column-count` onto a dedicated `.odv-section-columns` wrapper inside `renderFlowSection` so headers/footers stay full-width. Parse `w:cols/@w:space` and `@w:sep`.
3. **Wire `planParagraphSplit` in `paginateSection` (`paginator/src/paginate.ts`):**
   - When a paragraph overflows `remainingPt`, invoke `measure.measureParagraphLineHeightsPt` + `planParagraphSplit` and split `ParagraphBlock.children` at line boundaries (respecting `keepLines` and `widowControl`).
4. **List Marker Rendering & FontFace Descriptors (`docx/paragraph.ts`, `renderer/src/html.ts`, `renderer/src/fonts.ts`):**
   - Carry `marker.rPr` + `start` into `ListItemMeta`; render `list.markerText` explicitly with `markerStyle` (suppressing native `list-style-type`) so multi-level numbering (`1.2.a`), `lowerRoman`, and `startOverride` match Word.
   - Pass `{ weight, style }` `FontFaceDescriptors` in `loadEmbeddedFonts` and emit inline `@font-face` rules when asset URLs are available.

- **Wave 6 Verification:**
  - **Torture fixture:** `torture-wave6-layout.docx` (`wps:txbx` + VML `v:textbox` fallback, multi-column `w:cols` with `w:sep`, `evenAndOddHeaders` + `titlePg`, 40-line `widowControl` paragraphs, multi-level `%1.%2` lists with colored `lvl/rPr`, embedded bold/italic `.odttf`).
  - **`@tanstack/oracles` laws:**
    - `paginator.paragraph-line-split`: split pieces conserve tokens in reading order, never violate `keepLines`, and never leave 1-line widows/orphans when `widowControl !== false`.
    - `renderer.header-footer-parity`: page 1 selects `firstBlocks`, even pages select `evenBlocks` iff `evenAndOddHeaders`.
  - **LibreOffice oracle (`pnpm validate:oracle` & `pnpm validate:coverage`):** 0 `UNSUPPORTED_PICT` warnings across corpus, and `test1.docx` token recall increases as `"Document Title"` appears in reading order.

---

### Wave 7 — PPTX Master/Layout Cascade & DrawingML Shape Fidelity
**Goal:** Bring `.pptx` rendering from slide-local XML to full master/layout/theme inheritance and complete DrawingML vector primitives.

1. **Slide Master & Slide Layout Inheritance (`pptx/index.ts`, `pptx/text.ts`, `pptx/shapes.ts`):**
   - Resolve `slide` → `slideLayout` → `slideMaster` → per-master `theme` chain.
   - Inherit `p:ph` (`type` + `idx`) geometry (`a:xfrm`), `a:lstStyle`, `p:txStyles` (`titleStyle`/`bodyStyle`/`otherStyle`), `p:defaultTextStyle`, `p:style` (`fillRef`/`lnRef`/`fontRef`), `p:clrMap`/`p:clrMapOvr`, and background (`p:bgPr`/`p:bgRef` cascade).
   - Render master/layout non-placeholder shapes (`showMasterSp !== "0"`) beneath slide elements.
2. **DrawingML Vectors, Connectors, Gradients & Transforms (`pptx/shapes.ts`, `pptx/index.ts`, `renderer/src/html.ts`):**
   - Handle `p:cxnSp` and `mc:AlternateContent` in `walkSpTree`.
   - Implement `a:gradFill` (linear/radial CSS/SVG gradients), `a:blipFill` (background & clipped shape fills), `a:custGeom` bezier path compiler, `a:ln/@w` + `a:prstDash` + `a:headEnd`/`a:tailEnd` SVG `<marker>` arrowheads, `flipH`/`flipV` transforms, and `lumMod`/`lumOff`/`satMod`/`alpha` color transforms.
3. **PPTX Bullets, Internal Slide Jumps & Table Fixes (`pptx/text.ts`, `pptx/table.ts`, `ir/types.ts`):**
   - Format `a:buAutoNum/@type` + `@startAt`, `a:buNone`, `a:buClr`/`a:buFont`/`a:buSzPct`, and `a:bodyPr` insets/vertical anchor.
   - Resolve `ppaction://hlinksldjump` / `r:id` internal `/slide` rels into `#odv-slide-N` anchors; add `hidden?: boolean` for `p:sld/@show="0"`.
   - Fix `pptx/table.ts` `noFill` border handling, `tr/@h`, and `tcPr/@anchor`.

- **Wave 7 Verification:**
  - **Torture fixture:** `torture-wave7-deck.pptx` (placeholders omitting `xfrm` & `sz`/`color` inherited from `slideMaster`/`slideLayout`, dark `clrMap`, `p:cxnSp` arrow connectors, `a:gradFill` + `a:blipFill` background, `a:custGeom` star/callout, `flipH`/`flipV`, `buAutoNum type="romanUcPeriod" startAt="3"`, internal slide jump, hidden slide `show="0"`).
  - **`@tanstack/oracles` laws:**
    - `pptx.inheritance-monotone`: slide `rPr`/`xfrm` overrides layout, which overrides master `txStyles`, which overrides `defaultTextStyle`; `buNone` clears inherited bullets.
    - `pptx.custgeom-bounds`: generated SVG path coordinates and `flipH`/`flipV`/`rot` transforms stay finite and well-formed.
  - **LibreOffice oracle:** `validate:oracle` against `sample-deck.pptx` and `torture-wave7-deck.pptx` (when `libreoffice-impress` is installed) verifies title/body font sizes, inherited master text recall, and connector/shape presence.

---

### Wave 8 — Advanced DOCX Tables, Tabs, MathML, Crop/Anchor, & Review Metadata
**Goal:** Close high-value document structure, typography, and STEM gaps in WordprocessingML.

1. **Table Layout, Tabs & Shading/Borders (`docx/table.ts`, `docx/styles.ts`, `docx/index.ts`, `renderer/src/html.ts`):**
   - Support `w:tblW`/`w:tcW` `pct` & `auto`, `w:tblInd`, `w:tblJc`, `w:tblCellSpacing`, `w:textDirection`, `w:cnfStyle` bitmasks, `nwCell..seCell`, and fix `direct tblBorders` > `tblStylePr` conditional precedence; omit `0pt` `<col>` widths.
   - Parse `settings.xml/w:defaultTabStop`, `w:tabs` (`left`/`center`/`right`/`decimal` + `w:leader`), and `w:ptab` into tab-stop layout (enabling TOC dot leaders).
   - Unwrap `w:sdt` around `w:tr`/`w:tc` in `table.ts`.
2. **DOCX Image Crop, Rotation Fix, Floating Wrap & `w:sym`/`w:ruby` (`docx/drawing.ts`, `docx/run.ts`, `renderer/src/html.ts`):**
   - Parse `a:srcRect`, `asvg:svgBlip`, `flipH`/`flipV`, and `wp:anchor` wrap hints (`float: left/right` for `wrapSquare` + `align`/`posOffset`); fix `ImageNode.rotationDeg` rendering in `html.ts`.
   - Implement `w:sym` font tables (`Symbol`, `Wingdings`, `Webdings`) and `<w:ruby>` → HTML5 `<ruby><rb/><rt/></ruby>`.
3. **OMML Math (`m:oMath` / `m:oMathPara`) & Tracked Changes / Comments (`docx/math.ts`, `docx/index.ts`, `ir/types.ts`):**
   - Compile `m:oMath`/`m:oMathPara` (`m:f`, `m:sSup`, `m:sSub`, `m:rad`, `m:nary`, `m:d`, `m:m`, `m:r`) into sanitized `<math>` MathML nodes.
   - Optionally retain `w:ins`/`w:del` revision spans + `word/comments.xml` annotations in IR for markup view mode (defaulting to Final view).

- **Wave 8 Verification:**
  - **Torture fixture:** `torture-wave8-advanced.docx` (`pct` + centered `tblJc` + `cnfStyle` table, TOC with right-aligned dot-leader `w:tabs`, `a:srcRect` cropped + rotated image + `wp:anchor` float, `w:sym` `Symbol`/`Wingdings` + `w:ruby`, quadratic formula `m:oMathPara`, `w:ins`/`w:del` + `comments.xml`).
  - **`@tanstack/oracles` laws:**
    - `docx.cnfstyle-precedence`: bitmask `w:cnfStyle` and `w:tblLook` select the exact ECMA-376 conditional format priority (`wholeTable < bandV < bandH < col < row < corner < direct tblBorders < tcBorders`).
    - `docx.omml-to-mathml`: every `m:oMath` text leaf is conserved in order inside balanced `<math>` tags with zero unescaped HTML.
  - **LibreOffice oracle:** `validate:oracle` confirms 95%+ token recall on `torture-wave8-advanced.docx` (catching math text, ruby text, and SDT table rows) and `validate:coverage` keeps 0 crashes and 0 IR violations.
