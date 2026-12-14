# ECMA-376 / ISO 29500 DOCX compliance matrix

Living reference for the **155 executable conformance clauses** in `tools/validation/src/spec/runSpecCompliance.ts` (`pnpm validate:spec`), covering **712** structured `office-format-facts` and **311** Lean vectors (through `office-format-facts` `#33` @ `11b210c`). Each harness clause is a synthetic or corpus fixture parsed with `@office-document-viewer/core`, IR-checked (`assertIrSound`), and (where noted) rendered with `@office-document-viewer/renderer`. Round 33 (clauses 151–155) syncs `office-format-facts` `#33` (`11b210c` — +24 Lean vectors across `columns-bidi-sdt`, `drawings`, `fonts-scripts`, `links-notes`, `page-layout`, and `tabs-breaks`, bringing Lean conformance to **311/311**) plus Alloy PPTX `alloy-mismatched-tblgrid.pptx` verification, mirror margins & ODF `page-usage` parity, bar tab / `middleDot` leader / `w:br/@w:clear` defaults, `footnotePos` / ODF `chapter` restart / custom mark / 77-footnote `hart-natural-law-thesis` `.docx`+`.odt` parity, and real-corpus 766x490 LZW TIFF decoding (`ieee-transactions-two-column.docx` `word/media/image3.tiff` -> `image/png` with 0 warnings). Round 2C (clauses 146–150) adds WASM media zero-startup plus `upgradeLegacyMediaAssets` corrupt-TIFF warnings, WASM shaper zero-startup pagination fallback, flat ODF `.fodt`/`.fodp` routing, combined PGP manifest / `DOCVARIABLE` / ActiveX-skip coverage, and OPC interleaved pieces with MCE `extLst` isolation. Round 1A (clauses 141–145) syncs the +30 Lean conformance vectors across `fields`, `numbering`, `presentation-slides`, `revisions-comments`, `style-resolution`, and `tables` (287/287 passing) plus Alloy structural counterexample DOCX verification (`alloy-dangling-abstractnum.docx`, `alloy-dangling-basedon.docx`), OOXML toggle vs non-toggle style properties and ODF percentage font-size inheritance, `w:tblGrid` + `w:gridBefore`/`w:gridAfter` + `w:tblW/@w:type="pct"` fiftieths-of-percent table layout, and `w:moveFrom`/`w:moveTo` revision view visibility + ODF `text:tracked-changes` default-active semantics. Round 31 (clauses 126–140) adds OPC interleaved pieces, MCE `extLst` isolation, PML `clrMapOvr`/`showMasterSp`, DrawingML `custDash`/`lnRef`, modern threaded PPTX comments, WML `clrSchemeMapping`/`DOCVARIABLE`, ActiveX skip + `showingPlcHdr`, ODF angle units, Flat ODF `.fodt`/`.fodp`, PGP encrypted manifests, numbered-paragraph/outline-style, contextual spacing/orphans/auto-indent, annotation reply threads, ODF fields/forms, and Impress master background visibility. Round 30 (clauses 101–125) exercises all 19 upgraded fact sets: MCE `mc:MustUnderstand` / `ProcessContent`, CFBF and ODF encryption rejection, macro/DDE/template hardening, ODF mimetype ZIP header, OOXML/ODF units, `docProps/app.xml` statistics, `w:docDefaults`/`w:link`, DrawingML colors/fills/custGeom/groups, ChartML radar/bubble/blanks/log, OMML paragraph justification, and ODF charts, colors, shapes, foreign content, MathML, Impress masters, metadata, and stream-scoped styles. Waves 27–28 add international `ST_NumberFormat` numbering with `ntu-dissertation-bilingual.docx` CJK script detection (clause 69), styled DrawingML/VML textboxes (70), `wp:wrapTight` floats (71), stacked ChartML charts (72), axis titles and legend placement (73), error bars and combo overlays (74), and renderer XSS plus page virtualization / web-component export (75). Round 6 adds `w:numStyleLink` / `w:styleLink` numbering indirection (clause 67), OMML `m:borderBox` / `m:phant` (clause 68), `w:em` emphasis marks, `w:kern`, `w:wordWrap`, margin line numbers with `w:suppressLineNumbers`, `w:hideMark` cell collapse, leaderless right-tab flex spacers, ChartML `c:dLbls` labels, and a **95-DOCX** multilingual corpus regression gate (Hebrew, Arabic RTL, Japanese/CJK, exotic layouts). Earlier rounds include numbering-style binding, language tags, tooltips, RTL tables, row revisions, section parity breaks, border spacing/shadow, SYMBOL/IF fields, per-field Roman page numbers, plus corrected **print-vs-web** `w:webHidden` semantics (TOC page numbers visible in `page-sheet` / paginated layout).

## Executable clause index

| # | Clause ID | Normative anchor | What we prove | Primary implementation |
|---|-----------|------------------|---------------|------------------------|
| 1 | `OPC-Part2-§9` | ECMA-376 Part 2 §9 | ZIP safety, content types, relationships | `packages/core/src/archive/opc.ts`, `packages/core/src/archive/zip.ts` |
| 2 | `WML-§17.3.1` | Part 1 §17.3.1 | Paragraph alignment, spacing, borders, shading, indents | `packages/core/src/formats/docx/styles.ts`, `packages/core/src/formats/docx/paragraph.ts` |
| 3 | `WML-§17.3.2` | Part 1 §17.3.2 | Run emphasis, scripts, caps, colour, highlight, border | `packages/core/src/formats/docx/run.ts`, `styles.ts` |
| 4 | `WML-§17.3.1.38` | Part 1 §17.3.1.38 | Custom tab stops & leaders | `packages/core/src/formats/docx/styles.ts`, `packages/renderer/src/html.ts` |
| 5 | `WML-§17.3.3.23` | Part 1 §17.3.3.23 | Positional tabs (`w:ptab`) | `packages/core/src/formats/docx/run.ts`, `packages/renderer/src/html.ts` |
| 6 | `WML-§17.3.3.30` | Part 1 §17.3.3.30 | Symbol font (`w:sym`) decoding | `packages/core/src/formats/docx/run.ts` |
| 7 | `WML-§17.3.3.25` | Part 1 §17.3.3.25 | Ruby furigana | `packages/core/src/formats/docx/run.ts`, `packages/renderer/src/html.ts` |
| 8 | `WML-§17.4` | Part 1 §17.4 | Table spans, merges, widths, diagonals | `packages/core/src/formats/docx/table.ts` |
| 9 | `WML-§17.5.2` | Part 1 §17.5.2 | Structured document tags | `packages/core/src/formats/docx/blocks.ts` |
| 10 | `WML-§17.6` | Part 1 §17.6 | Sections, columns, page setup | `packages/core/src/formats/docx/sections.ts`, `packages/paginator/src/paginate.ts` |
| 11 | `WML-§17.7` | Part 1 §17.7 | Style cascade, XOR toggles, cycles | `packages/core/src/formats/docx/styles.ts` |
| 12 | `WML-§17.8` | Part 1 §17.8 | Font table, obfuscated `.odttf` | `packages/core/src/formats/docx/fonts.ts` |
| 13 | `WML-§17.9` | Part 1 §17.9 | Multi-level numbering | `packages/core/src/formats/docx/numbering.ts` |
| 14 | `WML-§17.11` | Part 1 §17.11 | Footnotes & endnotes | `packages/core/src/formats/docx/run.ts`, `blocks.ts` |
| 15 | `WML-§17.13` | Part 1 §17.13 | Tracked changes & comments | `packages/core/src/formats/docx/blocks.ts`, `comments.ts` |
| 16 | `WML-§17.16` | Part 1 §17.16 | Fields (PAGE, REF, HYPERLINK, …) | `packages/core/src/formats/docx/fields.ts` |
| 17 | `DML-§20.4` | Part 1 §20.4 | Images, crop, rotation, textboxes, groups | `packages/core/src/formats/docx/drawing.ts`, `packages/renderer/src/html.ts` |
| 18 | `ChartML-§21.2` | Part 1 §21.2 | Native charts → SVG | `packages/core/src/formats/docx/chart.ts`, `packages/renderer/src/charts.ts` |
| 19 | `DML-§21.4` | Part 1 §21.4 | SmartArt data text | `packages/core/src/formats/docx/diagram.ts` |
| 20 | `OMML-§22.1` | Part 1 §22.1 | Office Math → MathML | `packages/core/src/formats/docx/math.ts`, `packages/renderer/src/html.ts` |
| 21 | `Security` | ODV hardening | UNSAFE_HREF, HTML escape, MathML script strip | `packages/core/src/formats/docx/hyperlink.ts`, `packages/renderer/src/sanitize.ts` |
| 22 | `Paginate` | ODV pagination | Line splits, widow control, continuous column slices | `packages/paginator/src/paginate.ts` |
| 23 | `ISO-29500-Strict` | ISO/IEC 29500 Strict | `purl.oclc.org` namespaces & rel types → same IR as Transitional | `packages/core/src/xml/parser.ts`, `packages/core/src/archive/opc.ts` |
| 24 | `WML-§17.3.1.40` | Part 1 §17.3.1.40 | `w:contextualSpacing` between same-style paragraphs | `packages/core/src/formats/docx/blocks.ts`, `styles.ts` |
| 25 | `WML-§17.3.1.12` | Part 1 §17.3.1.12 | Logical `w:ind/@w:start` & `@w:end` | `packages/core/src/formats/docx/styles.ts` |
| 26 | `WML-§17.18.10` | Part 1 §17.18.10 | `ST_Border="nil"` suppresses inherited borders | `packages/core/src/formats/docx/styles.ts`, `table.ts` |
| 27 | `WML-§17.11.12` | Part 1 §17.11.12 | `footnotePr` / `endnotePr` formats & `numRestart` | `packages/core/src/formats/docx/sections.ts`, `run.ts` |
| 28 | `WML-§17.3.2.28` | Part 1 §17.3.2.28 | `w:position`, drop caps, `defaultTabStop` | `packages/core/src/formats/docx/styles.ts`, `sections.ts`, `packages/renderer/src/css.ts` |
| 29 | `MCE-Part3-§10` | Part 3 §10 | `mc:Ignorable` silences extension noise | `packages/core/src/formats/docx/index.ts`, `context.ts` |
| 30 | `IEEE-Continuous-Layout` | Corpus gate | `ieee-two-column-paper.docx` page-sheet layout | `packages/renderer/src/html.ts`, corpus under `tools/validation/corpus/academic/` |
| 31 | `WML-§17.4.60` | Part 1 §17.4.59–60 | `w:tblStyleRowBandSize` / `w:tblStyleColBandSize` multi-row/col banding | `packages/core/src/formats/docx/table.ts`, `styles.ts` |
| 32 | `WML-§17.3.1.5` | Part 1 §17.3.1.5 | `w:pBdr/w:between` consecutive paragraph box border merging | `packages/core/src/formats/docx/blocks.ts`, `styles.ts` |
| 33 | `WML-§17.3.1.33` | Part 1 §17.3.1.33 | `beforeAutospacing` / `afterAutospacing` vs explicit overrides | `packages/core/src/formats/docx/styles.ts` |
| 34 | `WML-§17.3.2.CS` | Part 1 §17.3.2.2/17/39 | Complex-script `w:bCs`, `w:iCs`, `w:szCs` on RTL runs | `packages/core/src/formats/docx/styles.ts`, `run.ts` |
| 35 | `WML-§17.3.2.44` | Part 1 §17.3.2.44 | `w:webHidden` preserved in page-sheet (`.odv-web-hidden`); hidden only in reflow via CSS; `w:vanish` still omitted | `packages/core/src/formats/docx/styles.ts`, `run.ts`, `packages/renderer/src/html.ts`, `css.ts` |
| 36 | `WML-§17.3.1.31` | Part 1 §17.3.1.31 | `w:shd pctNN` pattern tint blending across fg/bg & theme colors | `packages/core/src/formats/docx/styles.ts` |
| 37 | `WML-§17.3.1.29` | Part 1 §17.3.1.29 | `w:pPr/w:rPr` paragraph-mark styling inherited beneath list marker `rPr` | `packages/core/src/formats/docx/paragraph.ts`, `numbering.ts` |
| 38 | `WML-§17.3.2.35` | Part 1 §17.3.2.35 | `w:rPr/w:spacing` signed character letter-spacing cascade & CSS | `packages/core/src/formats/docx/styles.ts`, `packages/renderer/src/html.ts` |
| 39 | `WML-§17.3.2.40` | Part 1 §17.3.2.40 | Complete `ST_Underline` variants & `w:u/@w:color` rendering | `packages/core/src/formats/docx/styles.ts`, `packages/renderer/src/html.ts` |
| 40 | `WML-§17.3.2.36` | Part 1 §17.3.2.36 / §17.3.1.22 | `w:specVanish` omission & `w:outlineLvl="9"` clearing inherited headings | `packages/core/src/formats/docx/styles.ts`, `run.ts` |
| 41 | `WML-§17.3.1.15` | Part 1 §17.3.1.14–44 | `keepNext`/`keepLines`/`widowControl` cascade with `val="0"` overrides | `packages/core/src/formats/docx/styles.ts` |
| 42 | `WML-§17.4.81` | Part 1 §17.4.81 / §17.4.29 | `w:trHeight/@w:hRule="exact"` & `w:tcPr/w:noWrap` cell rendering | `packages/core/src/formats/docx/table.ts`, `packages/renderer/src/html.ts` |
| 43 | `WML-§17.15.1` | Part 1 §17.15.1.10 / §17.15.1.57 | `word/settings.xml` `w:autoHyphenation` & `w:mirrorMargins` | `packages/core/src/formats/docx/index.ts`, `packages/renderer/src/html.ts` |
| 44 | `WML-§17.16.5` | Part 1 §17.16.5 | `TITLE`/`AUTHOR` metadata fields & `SEQ` caption numbering (`\r`, `\* ROMAN`) | `packages/core/src/formats/docx/fields.ts`, `paragraph.ts` |
| 45 | `WML-§17.3.2.43` | Part 1 §17.3.2.43 & §17.3.2.10–31 | `w:rPr/w:w` horizontal text scaling & text effects (`shadow`/`outline`/`emboss`/`imprint`) | `packages/core/src/formats/docx/styles.ts`, `packages/renderer/src/html.ts` |
| 46 | `WML-§17.3.1.16` | Part 1 §17.3.1.33 | Line spacing modes `exact`, `atLeast`, and `auto` | `packages/core/src/formats/docx/styles.ts`, `packages/renderer/src/html.ts` |
| 47 | `WML-§17.3.1.37` | Part 1 §17.3.1.37 & §17.3.1.39 | `w:suppressAutoHyphens` cascade & `w:textAlignment` | `packages/core/src/formats/docx/styles.ts`, `packages/renderer/src/html.ts` |
| 48 | `WML-§17.4.43` | Part 1 §17.4.43 / §17.4.47 / §17.4.57 | Accessible `w:tblCaption`, `w:tblDescription`, & `w:tblLayout="fixed"` | `packages/core/src/formats/docx/table.ts`, `packages/renderer/src/html.ts` |
| 49 | `WML-§17.3.3.1` | Part 1 §17.3.3.1 / §17.3.3.18 / §17.3.3.29 | Float-clearing `<w:br w:clear="all"/>`, non-breaking & soft hyphens | `packages/core/src/formats/docx/run.ts`, `packages/renderer/src/html.ts` |
| 50 | `WML-§17.6.12` | Part 1 §17.6.12 & §17.6.23 | Section `w:pgNumType/@w:fmt` (`lowerRoman`) & `w:vAlign="center"` title pages | `packages/core/src/formats/docx/sections.ts`, `packages/renderer/src/html.ts` |
| 51 | `WML-§17.16.5.Custom` | Part 1 §17.16.5 & Part 2 `custom.xml` | `docProps/custom.xml` `DOCPROPERTY`, `CREATEDATE`, & `SAVEDATE` fields | `packages/core/src/formats/docx/index.ts`, `fields.ts` |
| 52 | `WML-§17.9.10` | Part 1 §17.9.10 | `w:lvl/w:pStyle` reverse binding, `basedOn` inheritance, `numId="0"` suppression | `packages/core/src/formats/docx/numbering.ts`, `paragraph.ts` |
| 53 | `WML-§17.3.2.20` | Part 1 §17.3.2.20 | `w:rPr/w:lang` BCP-47 cascade (`val`/`bidi`/`eastAsia`) + HTML `lang` + doc language fallback | `packages/core/src/formats/docx/styles.ts`, `packages/renderer/src/html.ts` |
| 54 | `WML-§17.16.22` | Part 1 §17.16.22 | `w:hyperlink/@w:tooltip` & `HYPERLINK \\o` → HTML `title` | `packages/core/src/formats/docx/paragraph.ts`, `hyperlink.ts`, `fields.ts` |
| 55 | `WML-§17.4.1` | Part 1 §17.4.1 / §17.4.6 | `w:tblPr/w:bidiVisual` RTL table cascade → `dir="rtl"` | `packages/core/src/formats/docx/table.ts`, `styles.ts`, `packages/renderer/src/html.ts` |
| 56 | `WML-§17.13.5` | Part 1 §17.13.5 | `w:trPr/w:ins` & `w:trPr/w:del` row revisions (markup vs final) | `packages/core/src/formats/docx/table.ts`, `packages/renderer/src/html.ts` |
| 57 | `WML-§17.6.22` | Part 1 §17.6.22 & §17.6.7 | `w:sectPr/w:type` `oddPage`/`evenPage` parity pages + `w:lnNumType` line numbering | `packages/core/src/formats/docx/sections.ts`, `packages/paginator/src/paginate.ts` |
| 58 | `WML-§17.3.1.24` | Part 1 §17.3.1.24 | `w:pBdr` `@w:space` padding & `@w:shadow` drop-shadow CSS | `packages/core/src/formats/docx/styles.ts`, `packages/renderer/src/html.ts` |
| 59 | `WML-§17.16.5.SymIf` | Part 1 §17.16.5 | `SYMBOL` glyph decoding & `IF` numeric/lexical conditional fields | `packages/core/src/formats/docx/fields.ts` |
| 60 | `WML-§17.16.4.3` | Part 1 §17.16.4.3 | `PAGE \\* roman` / `NUMPAGES \\* ROMAN` per-field formats + `ucl-thesis-template.docx` Roman footers | `packages/core/src/formats/docx/fields.ts`, `packages/renderer/src/html.ts`, corpus `tools/validation/corpus/academic/` |
| 61 | `WML-§17.3.2.9` | Part 1 §17.3.2.9 | `w:em` emphasis marks (`dot`/`comma`/`circle`/`underDot`, `none` override) → IR + `text-emphasis-*` CSS | `packages/core/src/formats/docx/styles.ts`, `packages/renderer/src/html.ts` |
| 62 | `WML-§17.3.2.19` | Part 1 §17.3.2.19 | `w:kern` half-point threshold → `font-kerning: none` / `normal` when `fontSizePt >= kerningPt` | `packages/core/src/formats/docx/styles.ts`, `packages/renderer/src/html.ts` |
| 63 | `WML-§17.3.1.45` | Part 1 §17.3.1.45 | `w:wordWrap` `val="0"` → `word-break: break-all`; `val="1"` clears inherited nowrap | `packages/core/src/formats/docx/styles.ts`, `packages/renderer/src/html.ts` |
| 64 | `WML-§17.3.1.38.LineNum` | Part 1 §17.3.1.38 & §17.6.7 | `w:lnNumType` margin numbers (`odv-line-numbered`, `data-line-number`) + `w:suppressLineNumbers` + copy-safe `::before` | `packages/core/src/formats/docx/styles.ts`, `sections.ts`, `packages/renderer/src/html.ts`, `css.ts` |
| 65 | `WML-§17.4.18` | Part 1 §17.4.18 & §17.3.1.38 | `w:tcPr/w:hideMark` empty cell collapse (`odv-cell-hide-mark`, no `<br />`) + right `w:tabs` `.odv-tab-spacer` without leader | `packages/core/src/formats/docx/table.ts`, `packages/renderer/src/html.ts`, `css.ts` |
| 66 | `ChartML-§21.2.2.49` | Part 1 §21.2.2.49 | `c:dLbls` `c:showVal` / `c:showPercent` → `ChartNode.showDataLabels` + `.odv-chart-data-label` in SVG | `packages/core/src/formats/docx/chart.ts`, `packages/renderer/src/charts.ts` |
| 67 | `WML-§17.9.21` | Part 1 §17.9.21 / §17.9.27 | `w:numStyleLink` → `w:styleLink` numbering-style indirection with cycle guard; `ieee-access-template.docx` & `officedown-bookdown-thesis.docx` verified | `packages/core/src/formats/docx/numbering.ts`, corpus `tools/validation/corpus/academic/` |
| 68 | `OMML-§22.1.2.11` | Part 1 §22.1.2.11 / §22.1.2.81 | `m:borderBox` → `mrow.odv-math-box` + side-hide classes & CSS; `m:phant` → `<mphantom>` hidden unless `m:show` | `packages/core/src/formats/docx/math.ts`, `packages/renderer/src/css.ts` |
| 69 | `WML-§17.18.59.Intl` | Part 1 §17.18.59 | International `ST_NumberFormat` (`hebrew1` 15=טו/16=טז, `arabicAbjad`, `aiueo`, `iroha`, `japaneseCounting`, `ideographTraditional`, `ganada`) + `ntu-dissertation-bilingual.docx` `detectedScripts` includes `CJK` | `packages/core/src/formats/docx/numbering.ts`, `packages/core/src/formats/docx/index.ts` |
| 70 | `DML-§20.4.TextboxStyle` | Part 1 §20.4 | Styled `wps:wsp` (`a:solidFill`, `a:ln`, `roundRect`, `bodyPr` insets) & VML textboxes → `<aside class="odv-textbox">` with fill/border/radius/padding CSS | `packages/core/src/formats/docx/drawing.ts`, `packages/renderer/src/html/blocks.ts`, `packages/renderer/src/css.ts` |
| 71 | `DML-§20.4.WrapTight` | Part 1 §20.4 | `wp:wrapTight` → `layout.wrap === 'tight'` and `.odv-image-tight` + `shape-outside: margin-box` | `packages/core/src/formats/docx/drawing.ts`, `packages/renderer/src/html/inlines.ts`, `packages/renderer/src/css.ts` |
| 72 | `ChartML-§21.2.Stacked` | Part 1 §21.2 | `c:grouping` `stacked` / `percentStacked` on column, bar, area charts; `c:valAx/c:numFmt` (`0%`, `$#,##0`) tick formatting in SVG | `packages/core/src/formats/docx/chart.ts`, `packages/renderer/src/chart.ts` |
| 73 | `ChartML-§21.2.AxesLegend` | Part 1 §21.2 | `c:catAx` / `c:valAx` titles (`.odv-chart-axis-title`); `c:legend/c:legendPos` top/bottom/left/right/none | `packages/core/src/formats/docx/chart.ts`, `packages/renderer/src/chart.ts` |
| 74 | `ChartML-§21.2.ErrCombo` | Part 1 §21.2 | Symmetric `c:errBars` (`fixedVal` / `percentage` / `cust`) → `.odv-chart-error-bar`; `barChart` + `lineChart` → `secondarySeries` combo overlay | `packages/core/src/formats/docx/chart.ts`, `packages/renderer/src/chart.ts` |
| 75 | `Renderer-XSS-Virtual` | ODV renderer hardening | Hostile `<script>` / `onerror=` / `javascript:` / `</style>` strings escaped; `.odv-page` `content-visibility: auto` (print `visible`); `OfficeDocumentViewerElement` export | `packages/renderer/src/html/escape.ts`, `packages/renderer/src/css.ts`, `packages/renderer/src/web-component.ts` |
| 101 | `MCE-§10.1.MustUnderstand` | Part 3 §10.1 | Active unknown `mc:MustUnderstand` → `MALFORMED_XML`; unselected `mc:Choice` exempt; `mc:ProcessContent` QName/`prefix:*` unwrap; `mc:PreserveElements` ignored | `packages/core/src/formats/ooxml/mce.ts` |
| 102 | `OPC-Sec.CFBF-Encrypted` | MS-OFFCRYPTO / Part 2 | 8-byte CFBF header `D0CF11E0A1B11AE1` → `ENCRYPTED_DOCUMENT` before ZIP | `packages/core/src/formats/ooxml/security.ts`, `packages/core/src/index.ts` |
| 103 | `OPC-Sec.Macro-Protection-DDE` | Part 1 §17.15 / §17.16 | `.docm` `macroEnabled` + `MACRO_CONTENT_IGNORED`; advisory `w:documentProtection`; `DDE`/`DDEAUTO`/`INCLUDETEXT` | `packages/core/src/formats/ooxml/security.ts`, `detect.ts` |
| 104 | `OPC-ODF.Mimetype-Zip-Header` | ODF 1.3 Part 2 §3.3 | Stored entry-0 `mimetype` extraLen=0; reject compressed/newline/extra; `parseOdfManifestVersion` | `packages/core/src/archive/opc.ts` |
| 105 | `Units-OOXML.Angles-Pct-TblWidth` | §20.1.10.3 / §17.4.88 | `dmlAngleToDeg`, `dmlFixedPercentToRatio`, `parseWmlTblWidth` (`pct` 5000=100%), signed twips, `N*` weights | `packages/core/src/formats/ooxml/units.ts`, `packages/core/src/formats/odf/units.ts` |
| 106 | `WML-Meta.AppStats-Compat-Template` | Part 1 §22.2 / §17.15.1.8 | `docProps/app.xml` application/statistics; `w:compat`; `EXTERNAL_TEMPLATE_BLOCKED` | `packages/core/src/formats/docx/index.ts` |
| 107 | `WML-Style.DocDefaults-Latent-Link` | Part 1 §17.7 | `w:docDefaults` baseline; `latentStyles`/`next`/`qFormat` ignore; `w:link` resolution | `packages/core/src/formats/docx/styles.ts` |
| 108 | `DML-Color.Spaces-Modifiers` | Part 1 §20.1.10 | `prstClr`/`hslClr`/`scrgbClr`/`sysClr`/`phClr`; XML-order `lumMod`/`lumOff`/`alpha`/`inv`/`comp` | `packages/core/src/formats/ooxml/theme.ts` |
| 109 | `DML-Theme.FmtScheme-Fills` | Part 1 §20.1.4.1.16 | `resolveFmtSchemeFill` idx 0 / 1–999 / ≥1001; `noFill`/`solidFill`/`gradFill`/`pattFill` | `packages/core/src/formats/ooxml/theme.ts` |
| 110 | `DML-Shape.CustGeom-Effects-Hidden` | Part 1 §20.1.9 / §19.3.1.12 | `a:custGeom` path, `a:outerShdw` `drop-shadow`, `p:cNvPr/@hidden` | `packages/core/src/formats/pptx/shapes.ts`, `packages/renderer/src/html.ts` |
| 111 | `DML-Group.Nested-Transform` | Part 1 §19.3.1.22 | Nested `p:grpSp` `a:xfrm` inside-out composition | `packages/core/src/formats/pptx/shapes.ts` |
| 112 | `PML-Text.TxStyles-9Level-AutoNum` | Part 1 §19.3.1.50 | `p:txStyles` 9-level, `a:buAutoNum`, `a:normAutofit/@fontScale` | `packages/core/src/formats/pptx/text.ts`, `masters.ts` |
| 113 | `DML-Chart.Radar-Bubble-Render` | Part 1 §21.2 | `radarChart` polygons; `bubbleChart` `xVal`/`yVal`/`bubbleSize` | `packages/core/src/formats/docx/chart.ts`, `packages/renderer/src/chart.ts` |
| 114 | `DML-Chart.Blanks-Log-PointColors` | Part 1 §21.2.2.45 | `dispBlanksAs=gap` split paths, `logBase`, `c:dPt` colors, deleted `legendEntry` | `packages/core/src/formats/docx/chart.ts`, `packages/renderer/src/chart.ts` |
| 115 | `OMML-§22.1.2.ParaJc-Pre-Nary-Matrix` | Part 1 §22.1.2 | `m:jc=left` → `.odv-math-left`; `m:sPre`; `naryPr/@limLoc`; `m:mcs`; `m:bar`; `m:nor`; `m:scr` | `packages/core/src/formats/docx/math.ts`, `packages/renderer/src/html.ts` |
| 116 | `ODF-Chart.Embedded-ODT` | ODF 1.3 §11 | Embedded `chart:bar` stacked/log/leave-gap → `ChartNode` + SVG | `packages/core/src/formats/odf/chart.ts` |
| 117 | `ODF-Chart.Embedded-ODP-Slide` | ODF 1.3 §11 | Slide `chart:circle` / `chart:radar` as `content.type === 'chart'` | `packages/core/src/formats/odf/odp.ts` |
| 118 | `ODF-Color.Gradients-Opacity-Theme` | ODF 1.3 §10.3 | Axial + `loext:gradient-stop`, `draw:opacity-name`, hatch, `loext:theme-colors` | `packages/core/src/formats/odf/styles.ts` |
| 119 | `ODF-Shape.EnhancedGeom-Primitives-Transform` | ODF 1.3 §10.6 | `draw:enhanced-geometry`, corner-radius, LTR `draw:transform`, shadow, hidden layers, `z-index` | `packages/core/src/formats/odf/odp.ts` |
| 120 | `ODF-Foreign.ProcessContent-Cascade-Annotations` | ODF 1.3 §3.17 | `office:process-content` defaults; annotation isolation; `draw:frame` cascade | `packages/core/src/formats/odf/odt.ts` |
| 121 | `ODF-Math.MLabeledTr-Semantics-MSpace` | ODF 1.3 / MathML | Strip `<annotation>`; keep `mlabeledtr`, `mspace`, `mmultiscripts`, `mfenced` | `packages/core/src/formats/odf/mathml.ts` |
| 122 | `ODF-Impress.MasterOutline-Layout-HF` | ODF 1.3 §9 / §16.36 | Page-layout placeholder geometry; header/footer/date-time decls; empty placeholder skip | `packages/core/src/formats/odf/odp.ts` |
| 123 | `ODF-Meta.Stats-UserDefined-Settings-Version` | ODF 1.3 §4 | `meta.xml` stats/user-defined, `ZoomFactor`, `@office:version`, `text:protected`, signature skip | `packages/core/src/formats/odf/odt.ts` |
| 124 | `ODF-Style.StreamScoping-DefaultStyle` | ODF 1.3 §16.3 | Colliding automatic `P1` isolated by `styles.xml` vs `content.xml` + `style:default-style` | `packages/core/src/formats/odf/styles.ts` |
| 125 | `ODF-Sec.Encrypted-Manifest-Rejection` | ODF 1.3 Part 2 §3.4.1 | `manifest:encryption-data` → `ENCRYPTED_DOCUMENT`; unencrypted signature streams stay valid | `packages/core/src/formats/odf/odt.ts`, `odp.ts` |
| 126 | `OPC-§10.1.3.Interleaved-Pieces` | Part 2 §10.1.3 | `reassembleInterleavedPart` concatenates `[0].piece`…`[n].last.piece`; gaps / missing terminal return `undefined` | `packages/core/src/archive/opc.ts` |
| 127 | `MCE-§10.1.ExtLst-Isolation` | Part 3 §10.1 | `preprocessMce` suspends errors inside `extLst`/`a:ext`/`p:ext`, drops leaked text, still aborts unknown `mc:MustUnderstand` outside | `packages/core/src/formats/ooxml/mce.ts` |
| 128 | `PML-§19.3.ClrMapOvr-ShowMasterSp` | Part 1 §19.3 | `p:clrMapOvr/a:overrideClrMapping` remaps `accent1`; `p:sld/@showMasterSp="0"` suppresses master shapes | `packages/core/src/formats/pptx/index.ts` |
| 129 | `DML-§20.1.CustDash-LnRef` | Part 1 §20.1 | `a:custDash/a:ds` → `strokeDashArray`; `a:lnRef/@idx` resolves `fmtScheme.lineStyles` with `phClr` | `packages/core/src/formats/pptx/shapes.ts` |
| 130 | `PML-Comments.Modern-Threaded` | MS-PPTX modern comments | `ppt/comments/modernComment1.xml` (`p188:cmLst` + `p188:replyLst`) with `ppt/authors.xml` lookup | `packages/core/src/formats/pptx/index.ts` |
| 131 | `WML-Settings.ClrSchemeMapping-DocVars` | Part 1 §17.15.1.20 / §17.15.1.32 | `w:clrSchemeMapping` remaps `themeColor`; `w:docVars` resolve `DOCVARIABLE` | `packages/core/src/formats/docx/index.ts`, `fields.ts` |
| 132 | `WML-Forms.ActiveX-ShowingPlcHdr` | Part 1 §17.3.3.17 / §17.5.2.39 | `w:control` → `ACTIVEX_CONTROL_IGNORED` (VML fallback kept); `w:showingPlcHdr` placeholder is not a dropdown selection | `packages/core/src/formats/docx/paragraph.ts` |
| 133 | `Units-ODF.Angle-Units` | ODF 1.3 `draw:angle` | `parseOdfAngleDeg`: `450` → 45°, `45deg`, `100grad` → 90°, `3.14159265rad` ≈ 180° | `packages/core/src/formats/odf/units.ts` |
| 134 | `ODF-Flat.SingleXml-FODT-FODP` | ODF 1.3 Part 3 §3.1 | `isFlatOdfXml` + `parseDocument` / `parseFlatOdf` on `.fodt` / `.fodp` | `packages/core/src/formats/odf/index.ts` |
| 135 | `ODF-Sec.PGP-Encrypted-Manifest` | ODF 1.3 Part 2 §3.4.2 | `<manifest:encrypted-key><manifest:PGPData/>` → `ENCRYPTED_DOCUMENT` | `packages/core/src/formats/odf/odt.ts` |
| 136 | `ODF-List.NumberedPara-OutlineStyle` | ODF 1.3 Part 3 §5.3.6 / §16.36 | `text:numbered-paragraph`, `text:outline-style` chapter numbering, `text:h/@text:is-list-header` | `packages/core/src/formats/odf/odt.ts` |
| 137 | `ODF-Para.ContextualSpacing-OrphansWidows-AutoIndent` | ODF 1.3 Part 3 §20.255 | `style:contextual-spacing`, `fo:orphans/widows="0"` (`widowControl: false`), `style:auto-text-indent` | `packages/core/src/formats/odf/styles.ts` |
| 138 | `ODF-Comments.Metadata-ReplyThread` | ODF 1.3 Part 3 §14.1 / loext | `meta:creator-initials`, `meta:date-string`, `loext:parent-name` → `CommentEntry.parentId` | `packages/core/src/formats/odf/odt.ts` |
| 139 | `ODF-Fields-Forms.CrossRef-Vars-Radio-ContentControl` | ODF 1.3 Part 3 §7 / §13 | `text:page-number`, `text:reference-mark-start`, variables, `form:radio`/`combobox`, `text:text-input`, `loext:content-control` | `packages/core/src/formats/odf/odt.ts` |
| 140 | `ODP-Impress.MasterBgVisibility-StrokeOpacity` | ODF 1.3 Part 3 §20.231 / §20.409 | `presentation:background-visible` / `background-objects-visible` false; `svg:stroke-opacity` | `packages/core/src/formats/odf/odp.ts` |
| 141 | `Alloy-Structural.Dangling-AbstractNum` | Part 1 §17.9.16 / Alloy | `alloy-dangling-abstractnum.docx` parses cleanly without throwing and passes `assertIrSound` | `packages/core/src/formats/docx/numbering.ts` |
| 142 | `Alloy-Structural.Dangling-BasedOn` | Part 1 §17.7.4.17 / Alloy | `alloy-dangling-basedon.docx` parses cleanly without throwing and passes `assertIrSound` | `packages/core/src/formats/docx/styles.ts` |
| 143 | `WML-ODF.Style-ToggleProps-PercentFont` | Part 1 §17.7.3 & ODF 1.3 §20.183 | Toggle XOR vs `w:dstrike`, ODF `fo:font-size="150%"` on `12pt` parent → `18pt` | `packages/core/src/formats/docx/styles.ts`, `odf/styles.ts` |
| 144 | `WML-§17.4.GridBeforeAfter-TblWidthPct` | Part 1 §17.4.15–16 / §17.4.63 | `w:tblGrid` + `w:gridBefore`/`w:gridAfter` slot sum and `w:tblW w:type="pct"` fiftieths-of-percent | `packages/core/src/formats/docx/table.ts` |
| 145 | `WML-ODF.MoveRevisions-TrackedChanges` | Part 1 §17.13.5 & ODF 1.3 §5.5 | `w:moveFrom`/`w:moveTo` visibility in `final`/`original`/`all-markup`; ODF `text:tracked-changes` default active | `packages/core/src/formats/docx/paragraph.ts`, `renderer/src/html.ts`, `odf/odt.ts` |
| 146 | `WASM-Media.ZeroStartup-And-Upgrade` | ODV WASM media lazy loader | `parseDocumentAsync` plain DOCX never calls `wasmMediaLoader`; `upgradeLegacyMediaAssets` warns `LEGACY_MEDIA_DECODE_FAILED` on corrupt TIFF | `packages/core/src/formats/media/wasmMedia.ts` |
| 147 | `WASM-Shaper.ZeroStartup-Fallback` | ODV WASM shaper lazy loader | `createWasmShaperMeasureAdapter` with no fonts → `loadedWasm: false`; `paginateDocumentWithShaper` page counts match `paginateDocument` | `packages/paginator/src/shaperMeasure.ts` |
| 148 | `ODF-§2.2.FlatOdf-Fodt-Fodp` | ODF 1.3 Part 3 §2.2 | `parseDocument` routes flat `office:document` `.fodt` text and `.fodp` presentation payloads | `packages/core/src/formats/odf/index.ts` |
| 149 | `ODF-PGP-And-WML-DocVars` | ODF 1.3 Part 2 §3.4.2 & Part 1 §17.15.1.32 | `manifest:PGPData` → `ENCRYPTED_DOCUMENT`; `DOCVARIABLE` + `w:docVars`; `w:control` → `ACTIVEX_CONTROL_IGNORED` | `packages/core/src/formats/odf/odt.ts`, `docx/fields.ts`, `paragraph.ts` |
| 150 | `OPC-Interleaved-And-MCE-ExtLst` | Part 2 §10.1.3 & Part 3 §10.1 | `reassembleInterleavedPart` piece order / gap rejection; MCE suspends inside `extLst` without unknown `MustUnderstand` throws | `packages/core/src/archive/opc.ts`, `formats/ooxml/mce.ts` |
| 151 | `Alloy-PPTX.Mismatched-TblGrid` | Part 1 §21.1.3.13 / Alloy | `alloy-mismatched-tblgrid.pptx` parses cleanly without crashing, has 0 IR violations, and renders safely | `packages/core/src/formats/pptx/presentation.ts`, `tools/validation/tests/factsCorpusParity.test.ts` |
| 152 | `WML-ODF.MirrorMargins-And-PageUsage` | Part 1 §17.15.1.57 & ODF 1.3 §19.476 | `mirrorMargins` swaps `effectiveLeftTwips` on even pages; ODF `page-usage="left"` blocks right pages while `"mirrored"` allows both | `tools/validation/src/facts/viewerOracle.ts` |
| 153 | `WML-ODF.Tabs-Bar-And-Leaders` | Part 1 §17.3.1.38 / §17.3.3.1 | `w:val="bar"` tab skipped, `middleDot` leader valid vs `wave` invalid, omitted `w:br/@w:clear` defaults to `none` | `tools/validation/src/facts/viewerOracle.ts` |
| 154 | `WML-ODF.FootnotePos-And-CustomMark` | Part 1 §17.11.12 & ODF 1.3 §19.865 | `footnotePos` `beneathText` valid vs `margin` invalid, ODF `chapter` restart → `eachSect`, `customMark="*"`, and 77-footnote `hart-natural-law-thesis.docx`+`.odt` verified | `tools/validation/src/facts/viewerOracle.ts`, `tools/validation/src/spec/runSpecCompliance.ts` |
| 155 | `WASM-Media.TIFF-LZW-Real-Corpus` | ODV WASM TIFF LZW decoder | `parseDocumentAsync` on `ieee-transactions-two-column.docx` decodes `word/media/image3.tiff` (766x490 LZW) to valid `image/png` (`89 50 4E 47`) with 0 warnings | `packages/core/src/formats/media/wasmMedia.ts`, `tools/validation/src/spec/runSpecCompliance.ts` |

**Summary:** 155 / 155 executable clauses (`pnpm validate:spec`) and **311 / 311** Lean conformance vectors (`office-format-facts` `#33` @ `11b210c`).

## Formal verification & mutation audit

| Surface | Mutation / property score | Notes |
|---------|---------------------------|-------|
| `packages/core/src/archive/opc.ts` | **183/183 (100%)** | `136` oracle tests, `0` gaps, `0` unowned |
| `packages/core/src/formats/docx/chart.ts` | **279/280 (99.6%)** | `102` oracle tests, `0` unowned |
| `packages/core/src/archive/zip.ts` | **112/114 (98.2%)** | `137` oracle tests, `0` unowned |
| `packages/core/src/formats/docx/sections.ts` | **293/293 (100%)** | `56` oracle tests, `0` gaps, `0` unowned |
| `packages/core/src/security/sanitize.ts` | **91/91 (100%)** | `81` oracle tests, `0` gaps, `0` unowned |
| `packages/core/src/xml/parser.ts` | **452/453 (99.78%)** | `0` unowned, `1` provably equivalent survivor |
| `packages/renderer/src/html/escape.ts` | **204/206 (99.0%)** | `0` unowned, `2` provably equivalent sRGB luminance thresholds |
| `packages/core/src/formats/docx/numbering.ts` | **286/286 (100%)** | Spock + oracle-backed level formats |
| `packages/core/src/formats/docx/math.ts` | **537/549 (97.8%)** | OMML → sanitized MathML + plain-text fallback oracle (`47` tests) |
| `packages/core/src/formats/docx/fields.ts` | **721/741 (97.3%)** | Field instruction parser, SEQ/IF/SYMBOL/DOCPROPERTY, lifecycle & sanitization oracle (`35` tests, `0` unowned) |
| `packages/core/src/formats/docx/table.ts` | **531/560 (94.8%)** | Remaining gaps: exotic conditional borders / rare `w:tblLook` combos |
| `packages/paginator/src/paginate.ts` | **375/404 (92.8%)** | Column slicing & widow/orphan heuristics |
| `packages/core/src/formats/docx/styles.ts` | **16 known gaps** | Mostly theme tint edge cases & legacy VML style bridges |
| Spock models | **7/7** | `specs/load_coordinator`, `specs/paginator`, `specs/asset_registry` (+ trace harness) |
| Tear concurrency | **80/80** passes @ 40 runs (precommit) / 500 (nightly) | `coordinator.tear.ts`, `assets.tear.ts` |
| Document corpus gate | **126** documents min (`tools/validation/coverage/baseline.json`) | `pnpm validate:coverage` |
| Corpus text conservation | **95** `.docx` files ≥ **98%** word recall (`page-sheet`) | `tools/validation/tests/corpusConservation.test.ts` |
| Performance benchmark | **5** flagship theses in ~**0.7s** suite gate | `tools/validation/tests/perfBench.test.ts` (`pnpm validate:bench`) |
| Visual / page-count parity | **6** flagship academic docs vs LibreOffice PDF page counts | `tools/validation/src/visual/runVisualDiff.ts` (`pnpm validate:visual`) |
| LibreOffice oracle | **109** corpus docs, **96** measured, **94.0%** avg recall | `pnpm validate:oracle` nightly / validation-area nightly |

CI: `validate:spec` runs on changes to **core**, **paginator**, **renderer**, or **validation** (`tools/validation/src/ci/runAffected.ts`).

## Intentional non-goals & security boundaries

ODV is a **read-only, client-side** OOXML viewer. We do **not** aim to execute or preserve active content:

- **VBA macros**, **ActiveX**, and embedded OLE automation objects (preview text/metadata only where harmless).
- **External entity expansion / XXE** — XML parsing is non-validating and does not resolve external DTD subsets.
- **Legacy EMF/WMF** binary metafiles as live vectors (raster fallbacks or skip with diagnostics).
- Dangerous hyperlink schemes: **`javascript:`**, **`vbscript:`**, **`data:`** URIs are rejected (`UNSAFE_HREF`) and never emitted in HTML.

Capabilities outside ECMA-376 WordprocessingML (e.g. full SmartArt layout engine, macro replay, slide animations) are explicitly out of scope; clause tests assert **lossless text/structure** or **safe rendering**, not pixel-perfect Microsoft Office parity.