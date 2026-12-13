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
  /** WordprocessingDrawingML group shape (wpg:wgp) */
  wpg: 'http://schemas.microsoft.com/office/word/2010/wordprocessingGroup',
  /** DrawingML SVG blip extension (asvg:svgBlip) */
  asvg: 'http://schemas.microsoft.com/office/drawing/2016/SVG/main',
  /** Word 2010 extensions */
  w14: 'http://schemas.microsoft.com/office/word/2010/wordml',
  /** Core properties */
  cp: 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties',
  dc: 'http://purl.org/dc/elements/1.1/',
  dcterms: 'http://purl.org/dc/terms/',
} as const;

/** Relationship type URI prefix; use suffix matching via `relsOfType`. */
export const REL_TYPE_PREFIX = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
