/** Well-known XML namespace URIs used by OOXML packages. */
export const NS = {
  xml: 'http://www.w3.org/XML/1998/namespace',
  xmlns: 'http://www.w3.org/2000/xmlns/',
  /** WordprocessingML (transitional) */
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  /** Office Math (OMML) */
  m: 'http://schemas.openxmlformats.org/officeDocument/2006/math',
  /** Office relationships (r:id, r:embed ...) */
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  /** Package relationships (.rels files) */
  rel: 'http://schemas.openxmlformats.org/package/2006/relationships',
  /** Content types */
  ct: 'http://schemas.openxmlformats.org/package/2006/content-types',
  /** DrawingML main */
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  /** DrawingML picture */
  pic: 'http://schemas.openxmlformats.org/drawingml/2006/picture',
  /** Word drawing (wp:inline / wp:anchor) */
  wp: 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  /** Markup compatibility */
  mc: 'http://schemas.openxmlformats.org/markup-compatibility/2006',
  /** VML */
  v: 'urn:schemas-microsoft-com:vml',
  /** VML Office extensions (o:relid, …) */
  o: 'urn:schemas-microsoft-com:office:office',
  /** VML Word extensions (w10:wrap, w10:anchorlock) */
  w10: 'urn:schemas-microsoft-com:office:word',
  /** WordprocessingDrawingML shapes (wps:wsp, wps:txbx) */
  wps: 'http://schemas.microsoft.com/office/word/2010/wordprocessingShape',
  /** DrawingML chart (c:chartSpace, c:ser, …) */
  c: 'http://schemas.openxmlformats.org/drawingml/2006/chart',
  /** DrawingML diagram / SmartArt (dgm:relIds, dgm:pt, …) */
  dgm: 'http://schemas.openxmlformats.org/drawingml/2006/diagram',
  /** DrawingML Locked Canvas — strict (dlckcnv:lockedCanvas, ECMA-376 §20.3) */
  dlckcnv: 'http://purl.oclc.org/ooxml/drawingml/lockedCanvas',
  /** DrawingML Locked Canvas — transitional */
  dlckcnvTransitional: 'http://schemas.openxmlformats.org/drawingml/2006/lockedCanvas',
  /** SmartArt 2008 cached layout drawing part (dsp:drawing, dsp:dataModelExt) */
  dsp: 'http://schemas.microsoft.com/office/drawing/2008/diagram',
  /** SmartArt 2010 data-model extensions (dgm14:cNvPr, dgm14:recolorImg) */
  dgm14: 'http://schemas.microsoft.com/office/drawing/2010/diagram',
  /** SmartArt 2016/11 auto-numbering extensions (dgm1611:autoBuNodeInfoLst) */
  dgm1611: 'http://schemas.microsoft.com/office/drawing/2016/11/diagram',
  /** SmartArt 2016/12 text list style & shape overlay extensions (dgm1612:lstStyle, spPr) */
  dgm1612: 'http://schemas.microsoft.com/office/drawing/2016/12/diagram',
  /** ThemeML 2012 theme family metadata (thm15:themeFamily) */
  thm15: 'http://schemas.microsoft.com/office/thememl/2012/main',
  /** DrawingML 2010 chart drawing contentPart (cdr14:contentPart) */
  cdr14: 'http://schemas.microsoft.com/office/drawing/2010/chartDrawing',
  /** DrawingML 2007/8/2 legacy chart extensions (c14:style, pivotOptions, invertSolidFillFmt) */
  c14: 'http://schemas.microsoft.com/office/drawing/2007/8/2/chart',
  /** DrawingML 2012 main extensions (a15:backgroundPr, signatureLine, objectPr) */
  a15: 'http://schemas.microsoft.com/office/drawing/2012/main',
  /** DrawingML 2010 picture extensions (pic14:style, extLst) */
  pic14: 'http://schemas.microsoft.com/office/drawing/2010/picture',
  /** SpreadsheetML 2010 drawing contentPart (xdr14:contentPart) */
  xdr14: 'http://schemas.microsoft.com/office/excel/2010/spreadsheetDrawing',
  /** DrawingML 2014 stable drawing ids (a16:creationId, colId, rowId, predDERef, cxnDERefs) */
  a16: 'http://schemas.microsoft.com/office/drawing/2014/main',
  /** DrawingML 2016/11 picture attribution source URL (a1611:picAttrSrcUrl) */
  a1611: 'http://schemas.microsoft.com/office/drawing/2016/11/main',
  /** DrawingML 2017 decorative accessibility flag (adec:decorative) */
  adec: 'http://schemas.microsoft.com/office/drawing/2017/decorative',
  /** DrawingML 2018 hyperlink color mode (ahyp:hlinkClr) */
  ahyp: 'http://schemas.microsoft.com/office/drawing/2018/hyperlinkcolor',
  /** DrawingML 2020 classification overlay shapes (aclsh:classification) */
  aclsh: 'http://schemas.microsoft.com/office/drawing/2020/classificationShape',
  /** Word 2020 oEmbed online content (aoe:oembed) */
  aoe: 'http://schemas.microsoft.com/office/word/2020/oembed',
  /** DrawingML 2021 Office Script link (asl:scriptLink) */
  asl: 'http://schemas.microsoft.com/office/drawing/2021/scriptlink',
  /** DrawingML 2021 live camera feed placeholder (alf:liveFeedProps) */
  alf: 'http://schemas.microsoft.com/office/drawing/2021/livefeed',
  /** DrawingML 2022 formula-driven picture (aif:imageFormula) */
  aif: 'http://schemas.microsoft.com/office/drawing/2022/imageformula',
  /** WordprocessingDrawingML group shape (wpg:wgp) */
  wpg: 'http://schemas.microsoft.com/office/word/2010/wordprocessingGroup',
  /** WordprocessingDrawingML drawing canvas (wpc:wpc) */
  wpc: 'http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas',
  /** WordprocessingDrawing 2010 extensions (wp14:pctPosHOffset, sizeRelH, …) */
  wp14: 'http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing',
  /** PowerPoint 2010 extensions (`p14:ripple`, `p14:dur`, `p14:sectionLst`, `p14:media`). */
  p14: 'http://schemas.microsoft.com/office/powerpoint/2010/main',
  /** DrawingML 2014 chart extensions (c16) */
  c16: 'http://schemas.microsoft.com/office/drawing/2014/chart',
  /** DrawingML 2014 chart cached-data companion (c16ac) */
  c16ac: 'http://schemas.microsoft.com/office/drawing/2014/chart/ac',
  /** DrawingML 2015/06 chart number-format extension (c16r2) */
  c16r2: 'http://schemas.microsoft.com/office/drawing/2015/06/chart',
  /** DrawingML 2017/03 chart display options (c16r3) */
  c16r3: 'http://schemas.microsoft.com/office/drawing/2017/03/chart',
  /** DrawingML SVG blip extension (asvg:svgBlip) */
  asvg: 'http://schemas.microsoft.com/office/drawing/2016/SVG/main',
  /** DrawingML 3D model extension (am3d:model3d) */
  am3d: 'http://schemas.microsoft.com/office/drawing/2017/model3d',
  /** DrawingML 3D model animation extension (a3danim) */
  a3danim: 'http://schemas.microsoft.com/office/drawing/2018/animation/model3d',
  /** DrawingML animation properties extension (aanim:animPr) */
  aanim: 'http://schemas.microsoft.com/office/drawing/2018/animation',
  /** DrawingML sketchy line shapes extension */
  asketch: 'http://schemas.microsoft.com/office/drawing/2018/sketchyshapes',
  /** DrawingML 2016 extended ink brushes */
  aink16: 'http://schemas.microsoft.com/office/drawing/2016/ink',
  /** Microsoft Ink Analysis context (msink:context) */
  msink: 'http://schemas.microsoft.com/ink/2010/main',
  /** PowerPoint 2014 Ink Actions (iact:actions) */
  iact: 'http://schemas.microsoft.com/office/powerpoint/2014/inkAction',
  /** W3C InkML */
  inkml: 'http://www.w3.org/2003/InkML',
  /** W3C EMMA */
  emma: 'http://www.w3.org/2003/04/emma',
  /** Word 2010 extensions */
  w14: 'http://schemas.microsoft.com/office/word/2010/wordml',
  /** Word 2012 extensions */
  w15: 'http://schemas.microsoft.com/office/word/2012/wordml',
  /** Word 2015 extended symbol extension */
  w16se: 'http://schemas.microsoft.com/office/word/2015/wordml/symex',
  /** Word 2016 durable comment/numbering IDs */
  w16cid: 'http://schemas.microsoft.com/office/word/2016/wordml/cid',
  /** Word 2018 extension list */
  w16: 'http://schemas.microsoft.com/office/word/2018/wordml',
  /** Word 2018 comments extensible */
  w16cex: 'http://schemas.microsoft.com/office/word/2018/wordml/cex',
  /** Word 2020 SDT store-item checksum */
  w16sdtdh: 'http://schemas.microsoft.com/office/word/2020/wordml/sdtdatahash',
  /** Word 2023 UTC tracked-change dates */
  w16du: 'http://schemas.microsoft.com/office/word/2023/wordml/word16du',
  /** Word 2024 SDT formatting-allowed lock */
  w16sdtfl: 'http://schemas.microsoft.com/office/word/2024/wordml/sdtformatlock',
  /** Word 2026 comment entity info */
  w16cei: 'http://schemas.microsoft.com/office/word/2026/wordml/cei',
  /** Core properties */
  cp: 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties',
  dc: 'http://purl.org/dc/elements/1.1/',
  dcterms: 'http://purl.org/dc/terms/',
} as const;

/** Relationship type URI prefix; use suffix matching via `relsOfType`. */
export const REL_TYPE_PREFIX = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
