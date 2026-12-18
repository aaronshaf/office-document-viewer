/**
 * Engine-agnostic input, semantic AST output, and provenance contracts for
 * `@office-document-viewer/pdf-a11y`.
 *
 * Canonical geometry: top-down page points where `(0, 0)` is the top-left corner
 * of the visible CropBox (`widthPt × heightPt`).
 *
 * Core principle — "First, do no harm":
 * - Author-supplied PDF/UA semantics (`/StructTreeRoot`, `/Artifact`, `/ActualText`,
 *   `/Alt`, `/TU`) ALWAYS take precedence over geometric inference.
 * - Every inferred landmark carries provenance (`source`, `confidence`, `rule`).
 * - Filtered running headers/footers are moved to `page.artifacts`, never silently lost.
 */

export interface PdfA11yBBox {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

export interface PdfA11ySpanInput {
  readonly id: string;
  readonly text: string;
  /** Left edge in top-down page points. */
  readonly xPt: number;
  /** Baseline Y in top-down page points. */
  readonly yPt: number;
  readonly widthPt?: number;
  readonly fontSizePt: number;
  readonly fontFamily?: string;
  /** True when the font is known fixed-pitch / monospace. */
  readonly isMono?: boolean;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly color?: string;
  readonly rotationDeg?: number;
  readonly opacity?: number;
  readonly lang?: string;
  /** Optional tracking adjustment in ems (for letter-spaced headings). */
  readonly trackEm?: number;
  /** Optional hidden flag (invisible OCG / `Tr 3`). */
  readonly hidden?: boolean;
  // Author-tagged PDF/UA signals (always authoritative when present):
  readonly mcid?: number;
  readonly markedTag?: string;
  /** True for normative ISO 32000-1 §14.8.2.2 `/Artifact BMC|BDC`. */
  readonly isArtifact?: boolean;
  /** ISO 32000-1 §14.9.4 replacement text. */
  readonly actualText?: string;
  /** ISO 32000-1 §14.9.3 alternate description. */
  readonly altText?: string;
}

/** Normalized vector primitive so callers (PDF.js, PDFium, MuPDF, Poppler, ODV) don't need SVG `d` strings. */
export interface PdfA11yRuleOrRect {
  readonly kind: 'h-line' | 'v-line' | 'rect' | 'curve-bbox';
  readonly bbox: PdfA11yBBox;
  readonly strokeWidthPt?: number;
  readonly filled?: boolean;
  readonly shaded?: boolean;
}

export interface PdfA11yImageInput {
  readonly id: string;
  readonly bbox: PdfA11yBBox;
  readonly alt?: string;
}

export type PdfA11yFieldType = 'text' | 'checkbox' | 'radio' | 'choice' | 'button' | 'signature';

export interface PdfA11yWidgetInput {
  readonly id: string;
  readonly rect: PdfA11yBBox;
  readonly fieldType: PdfA11yFieldType;
  /** Hierarchical `/T` field name. */
  readonly fieldName?: string;
  /** Authoritative `/TU` user-visible accessible description (ISO 32000-1 §12.7.3.1). */
  readonly tuLabel?: string;
  /** Annotation `/Contents` fallback. */
  readonly contents?: string;
  readonly value?: string;
  readonly checked?: boolean;
  readonly options?: readonly string[];
  readonly readOnly?: boolean;
}

export interface PdfA11yLinkInput {
  readonly rect: PdfA11yBBox;
  readonly href?: string;
  readonly targetPage?: number;
  readonly alt?: string;
}

export interface PdfA11yPageInput {
  /** 1-based page number. */
  readonly pageNumber: number;
  readonly pageLabel?: string;
  readonly widthPt: number;
  readonly heightPt: number;
  /** ISO 32000-1 §12.5.2 `/Tabs` annotation traversal order. */
  readonly tabOrder?: 'R' | 'C' | 'S';
  readonly spans: readonly PdfA11ySpanInput[];
  /** Optional `/StructTreeRoot` MCID → role map (e.g. `H1`, `P`, `LI`, `TH`, `Artifact`). */
  readonly structRoles?: ReadonlyMap<number, string>;
  readonly graphics?: readonly PdfA11yRuleOrRect[];
  readonly images?: readonly PdfA11yImageInput[];
  readonly widgets?: readonly PdfA11yWidgetInput[];
  readonly links?: readonly PdfA11yLinkInput[];
}

/** One PDF `/Outlines` bookmark, flattened in document order. */
export interface PdfA11yOutlineEntry {
  readonly title: string;
  /** 1-based nesting depth in the bookmark tree (top-level entries are 1). */
  readonly level: number;
  /** 1-based page the bookmark jumps to, when its destination resolves. */
  readonly pageNumber?: number;
}

export interface PdfA11yDocumentInput {
  readonly title?: string;
  readonly lang?: string;
  readonly tagged?: boolean;
  readonly pages: readonly PdfA11yPageInput[];
  /**
   * Author-supplied bookmarks (`/Outlines`). A strong signal for heading text + level: a line that
   * matches a bookmark title on its target page is a heading at the bookmark's depth.
   */
  readonly outline?: readonly PdfA11yOutlineEntry[];
}

// ---------------------------------------------------------------------------
// Semantic AST Output & Provenance
// ---------------------------------------------------------------------------

export type PdfA11ySource = 'author' | 'inferred' | 'hybrid';

export interface PdfA11yProvenance {
  readonly source: PdfA11ySource;
  /** Confidence score in `[0, 1]`. Author-tagged items report `1`. */
  readonly confidence: number;
  /** Rule identifier, e.g. `'struct-tree:H2'`, `'font-tier-cluster'`, `'vector-grid-table'`, `'tu-author'`. */
  readonly rule: string;
  readonly pageNumber: number;
  readonly bbox: PdfA11yBBox;
  readonly spanIds: readonly string[];
}

export type PdfA11yInlineNode =
  | {
      readonly kind: 'text';
      readonly text: string;
      readonly bold?: boolean;
      readonly italic?: boolean;
      readonly mono?: boolean;
      readonly fontSizePt?: number;
      readonly fontFamily?: string;
      readonly color?: string;
    }
  | {
      readonly kind: 'note-ref';
      readonly marker: string;
      readonly targetFootnoteId?: string;
    }
  | {
      readonly kind: 'link';
      readonly text: string;
      readonly href?: string;
      readonly targetPage?: number;
    };

export interface PdfA11yListItem {
  readonly level: number;
  readonly markerText?: string;
  readonly inlines: readonly PdfA11yInlineNode[];
  readonly text: string;
  readonly provenance: PdfA11yProvenance;
}

export interface PdfA11yTableCell {
  readonly text: string;
  readonly inlines: readonly PdfA11yInlineNode[];
  readonly isHeader: boolean;
  readonly scope?: 'col' | 'row';
  readonly colSpan?: number;
  readonly rowSpan?: number;
  readonly bbox: PdfA11yBBox;
}

export interface PdfA11yTableRow {
  readonly cells: readonly PdfA11yTableCell[];
  readonly isHeaderRow: boolean;
}

export type PdfA11yBlockNode =
  | {
      readonly kind: 'heading';
      readonly level: 1 | 2 | 3 | 4 | 5 | 6;
      readonly text: string;
      readonly inlines: readonly PdfA11yInlineNode[];
      readonly dir?: 'ltr' | 'rtl';
      readonly provenance: PdfA11yProvenance;
    }
  | {
      readonly kind: 'paragraph';
      readonly text: string;
      readonly inlines: readonly PdfA11yInlineNode[];
      readonly dir?: 'ltr' | 'rtl';
      readonly continuedFromPrevPage?: boolean;
      readonly provenance: PdfA11yProvenance;
    }
  | {
      readonly kind: 'list';
      readonly ordered: boolean;
      readonly start?: number;
      readonly items: readonly PdfA11yListItem[];
      readonly dir?: 'ltr' | 'rtl';
      readonly provenance: PdfA11yProvenance;
    }
  | {
      readonly kind: 'table';
      readonly rows: readonly PdfA11yTableRow[];
      readonly caption?: string;
      readonly dir?: 'ltr' | 'rtl';
      readonly provenance: PdfA11yProvenance;
    }
  | {
      readonly kind: 'code-block';
      readonly lines: readonly string[];
      readonly text: string;
      readonly provenance: PdfA11yProvenance;
    }
  | {
      readonly kind: 'figure';
      readonly id: string;
      readonly figureKind: 'figure' | 'chart' | 'diagram';
      readonly alt: string;
      readonly caption?: string;
      /** Boxed text listing: its text one line per row (indent and blank lines preserved), rendered preformatted. */
      readonly textLines?: readonly string[];
      /** Diagram node labels, one per node. */
      readonly nodes?: readonly string[];
      /** True when no author or image alt text was available for the graphic. */
      readonly altMissing?: boolean;
      readonly provenance: PdfA11yProvenance;
    }
  | {
      readonly kind: 'formula';
      readonly mathml: string;
      readonly ariaLabel: string;
      readonly display: 'inline' | 'block';
      readonly provenance: PdfA11yProvenance;
    }
  | {
      readonly kind: 'footnote';
      readonly id: string;
      readonly marker: string;
      readonly text: string;
      readonly inlines: readonly PdfA11yInlineNode[];
      readonly provenance: PdfA11yProvenance;
    };

export interface PdfA11yArtifact {
  readonly text: string;
  readonly kind: 'running-header' | 'running-footer' | 'page-number' | 'author-artifact';
  readonly provenance: PdfA11yProvenance;
}

export interface PdfA11yLabeledWidget {
  readonly id: string;
  readonly fieldType: PdfA11yFieldType;
  readonly rect: PdfA11yBBox;
  readonly label: string;
  readonly source: 'author' | 'inferred' | 'field-name' | 'generic';
  readonly confidence: number;
  readonly rule: string;
  readonly groupLabel?: string;
}

/** A geometry-inferred math cluster, with MathML and a spoken fallback. */
export interface PdfA11yMathExpression {
  readonly mathml: string;
  /** Spoken form, e.g. "x squared plus y squared equals z squared". */
  readonly ariaLabel: string;
  readonly display: 'inline' | 'block';
  readonly bbox: PdfA11yBBox;
  readonly spanIds: readonly string[];
  readonly confidence: number;
}

export interface PdfA11yPageResult {
  readonly pageNumber: number;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly multiColumn: boolean;
  readonly blocks: readonly PdfA11yBlockNode[];
  readonly artifacts: readonly PdfA11yArtifact[];
  readonly widgets: readonly PdfA11yLabeledWidget[];
  readonly figures: readonly Extract<PdfA11yBlockNode, { readonly kind: 'figure' }>[];
  readonly footnotes: readonly Extract<PdfA11yBlockNode, { readonly kind: 'footnote' }>[];
  /** Unified reading-order sequence of input `span.id`s (shared between fixed-page & reflow views). */
  readonly spanOrder: readonly string[];
  /** Display and inline math clusters. Omitted when the page has none. */
  readonly math?: readonly PdfA11yMathExpression[];
}

export interface PdfA11ySummary {
  readonly source: 'struct-tree' | 'inferred' | 'hybrid';
  readonly multiColumnPages: number;
  readonly artifactsFiltered: number;
  readonly headingsInferred: number;
  readonly listsInferred: number;
  readonly tablesInferred: number;
  readonly codeBlocksInferred: number;
  readonly footnotesInferred: number;
  readonly formLabelsInferred: number;
  readonly figuresInferred: number;
}

export interface PdfA11yDocument {
  readonly title?: string;
  readonly lang?: string;
  readonly pages: readonly PdfA11yPageResult[];
  readonly summary: PdfA11ySummary;
}

export interface PdfA11yOptions {
  /** Minimum confidence threshold for promoting inferred structures (default `0.6`). */
  readonly minConfidence?: number;
  /** Enable cross-page running header/footer artifact detection (default `true`). */
  readonly filterRunningArtifacts?: boolean;
  /** Enable table reconstruction from vector grids and aligned columns (default `true`). */
  readonly inferTables?: boolean;
  /** Enable spatial AcroForm widget label inference when author `/TU` is absent (default `true`). */
  readonly inferWidgetLabels?: boolean;
  /** Enable figure/chart/diagram caption pairing & summaries (default `true`). */
  readonly inferFigures?: boolean;
}

export interface RenderAccessibleHtmlOptions {
  /** `'semantic-flow'` emits linear reading HTML; `'spatial-overlay'` emits zero-ink screen-reader landmarks positioned by bbox. */
  readonly mode?: 'semantic-flow' | 'spatial-overlay';
  readonly minConfidence?: number;
  readonly includeProvenanceAttrs?: boolean;
}
