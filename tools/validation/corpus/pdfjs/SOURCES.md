# PDF.js visual parity corpus (validation-only)

Fixtures in this directory are **committed-in-Git** copies of PDF test files from the Mozilla [PDF.js](https://github.com/mozilla/pdf.js) project. They are used only by `tools/validation` harnesses and are **not** copied into `apps/viewer/public/`.

| Field | Value |
| --- | --- |
| Upstream repository | https://github.com/mozilla/pdf.js |
| License | [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) |
| Upstream commit | `79cabe3657648676ceaeb76d3677fd1abff73e77` |
| Upstream path prefix | `test/pdfs/` |
| Fixture count | 32 |
| Total size (approx.) | 426 KiB |

Only `*.pdf` blobs committed directly under `test/pdfs/` were eligible. Every `*.pdf.link` indirection file was excluded.

See [NOTICE](./NOTICE) for copyright and license attribution.

## Fixture index

| filename | upstream path | size (bytes) | category | features exercised |
| --- | --- | ---: | --- | --- |
| `axial_shading_pattern_matrix.pdf` | `test/pdfs/axial_shading_pattern_matrix.pdf` | 1427 | Shadings | Type 2 axial shading pattern matrix |
| `function_based_shading.pdf` | `test/pdfs/function_based_shading.pdf` | 3869 | Shadings | Function-based (Type 4) shading |
| `gradientfill.pdf` | `test/pdfs/gradientfill.pdf` | 1444 | Shadings | Axial gradient fill |
| `issue7847_radial.pdf` | `test/pdfs/issue7847_radial.pdf` | 1467 | Shadings | Type 3 radial shading |
| `radial_gradients.pdf` | `test/pdfs/radial_gradients.pdf` | 11851 | Shadings | Multiple radial gradient stops |
| `tiling-pattern-tiny-steps.pdf` | `test/pdfs/tiling-pattern-tiny-steps.pdf` | 688 | Patterns | Colored tiling pattern, small step size |
| `tiling-pattern-fold-order.pdf` | `test/pdfs/tiling-pattern-fold-order.pdf` | 715 | Patterns | Tiling pattern paint order |
| `tiling_patterns_variations.pdf` | `test/pdfs/tiling_patterns_variations.pdf` | 2326 | Patterns | Uncolored and colored tiling pattern variants |
| `smask_alpha_bc.pdf` | `test/pdfs/smask_alpha_bc.pdf` | 945 | SMask/Blend | `/SMask` alpha soft mask |
| `knockout_smask.pdf` | `test/pdfs/knockout_smask.pdf` | 1153 | SMask/Blend | Knockout group with soft mask |
| `blendmode.pdf` | `test/pdfs/blendmode.pdf` | 50567 | SMask/Blend | ExtGState blend modes over images |
| `jbig2_symbol_offset.pdf` | `test/pdfs/jbig2_symbol_offset.pdf` | 1157 | Codecs/Masks | `JBIG2Decode` image |
| `jpx_smaskindata.pdf` | `test/pdfs/jpx_smaskindata.pdf` | 2515 | Codecs/Masks | `JPXDecode` with embedded SMask |
| `jpx_subsampling.pdf` | `test/pdfs/jpx_subsampling.pdf` | 5146 | Codecs/Masks | `JPXDecode` chroma subsampling |
| `colorkeymask.pdf` | `test/pdfs/colorkeymask.pdf` | 161533 | Codecs/Masks | Colour-key `/Mask` image mask |
| `simpletype3font.pdf` | `test/pdfs/simpletype3font.pdf` | 1624 | Fonts/CJK | Type 3 font `/CharProcs` |
| `issue18768_type3.pdf` | `test/pdfs/issue18768_type3.pdf` | 951 | Fonts/CJK | Type 3 glyph metrics |
| `text_clip_cff_cid.pdf` | `test/pdfs/text_clip_cff_cid.pdf` | 7393 | Fonts/CJK | CFF CIDFont with text clip |
| `cid_cff.pdf` | `test/pdfs/cid_cff.pdf` | 19970 | Fonts/CJK | Embedded CFF CID font |
| `vertical.pdf` | `test/pdfs/vertical.pdf` | 6905 | Fonts/CJK | Vertical writing mode CJK |
| `ArabicCIDTrueType.pdf` | `test/pdfs/ArabicCIDTrueType.pdf` | 39370 | Fonts/CJK | CID TrueType Arabic RTL |
| `copy_paste_ligatures.pdf` | `test/pdfs/copy_paste_ligatures.pdf` | 32408 | Fonts/CJK | Ligature glyph sequences |
| `checkbox_no_appearance.pdf` | `test/pdfs/checkbox_no_appearance.pdf` | 694 | Forms/Annotations | Checkbox widget without appearance stream |
| `acroform_calculation_order.pdf` | `test/pdfs/acroform_calculation_order.pdf` | 1041 | Forms/Annotations | AcroForm field calculation order |
| `annotation-ink-without-appearance.pdf` | `test/pdfs/annotation-ink-without-appearance.pdf` | 6288 | Forms/Annotations | Ink annotation without appearance |
| `highlight.pdf` | `test/pdfs/highlight.pdf` | 12710 | Forms/Annotations | Highlight annotation |
| `file_url_link.pdf` | `test/pdfs/file_url_link.pdf` | 856 | Forms/Annotations | Link annotation URI |
| `red_stamp.pdf` | `test/pdfs/red_stamp.pdf` | 5860 | Forms/Annotations | Stamp annotation |
| `clippath.pdf` | `test/pdfs/clippath.pdf` | 459 | Geometry | Vector path clipping |
| `rotated.pdf` | `test/pdfs/rotated.pdf` | 12963 | Geometry | Page `/Rotate` and CropBox |
| `structure_form_xobject_mcid.pdf` | `test/pdfs/structure_form_xobject_mcid.pdf` | 2299 | Geometry | Tagged PDF structure / MCID in form XObject |
| `xref_command_missing.pdf` | `test/pdfs/xref_command_missing.pdf` | 631 | Geometry | Cross-reference table edge case |