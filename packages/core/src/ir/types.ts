/**
 * Format-agnostic, JSON-serializable Intermediate Representation (IR) for Office documents.
 *
 * Designed from Day 1 around two complementary document families:
 * - `FlowDocumentIR` for flowing documents (`.docx`, future `.odt`)
 * - `PresentationIR` for fixed-canvas slide decks (future `.pptx`, `.odp`)
 *
 * All measurements are normalized to canonical units (`pt` for typography/geometry).
 * Raw XML DOM nodes NEVER cross the core boundary.
 */

export type DocumentFormat = 'docx' | 'odt' | 'pptx' | 'odp' | 'pdf' | 'oxps' | 'pages' | 'key';

export type DiagnosticSeverity = 'info' | 'warning' | 'error';

export interface Diagnostic {
  readonly severity: DiagnosticSeverity;
  readonly code: string;
  readonly part: string;
  readonly qname?: string;
  readonly message: string;
  readonly count: number;
  readonly samplePath?: string;
}

export interface DocumentMetadata {
  readonly title?: string;
  readonly author?: string;
  readonly subject?: string;
  readonly createdAt?: string;
  readonly modifiedAt?: string;
  readonly language?: string;
  /** Producer application name (`docProps/app.xml` or `meta:generator`). */
  readonly application?: string;
  /** Package specification version (`@office:version` in ODF, e.g. `'1.2'` / `'1.3'` / `'1.4'`). */
  readonly officeVersion?: string;
  /** True when the package uses a macro-enabled main content type (`.docm` / `.pptm`; macros are never executed). */
  readonly macroEnabled?: boolean;
  /** Informational document statistics (`docProps/app.xml` or ODF `meta:document-statistic`). */
  readonly statistics?: Readonly<Record<string, number>>;
  /** Custom / user-defined properties (`docProps/custom.xml` or ODF `meta:user-defined`). */
  readonly customProperties?: Readonly<Record<string, string>>;
  /** Advisory editing/write protection metadata (`w:documentProtection` / `w:writeProtection` / ODF `text:protected`). */
  readonly protection?: {
    readonly editMode?: string;
    readonly enforced?: boolean;
    readonly writeProtected?: boolean;
  };
  /** Parsed OOXML shared bibliography sources (`customXml` `b:Sources` / ECMA-376 §22.6). */
  readonly bibliographySources?: readonly {
    readonly tag: string;
    readonly sourceType?: string;
    readonly title?: string;
    readonly authors?: readonly string[];
    readonly year?: string;
  }[];
  /** Flat XMP metadata key/value properties (e.g. `dc:creator`, `xmp:CreatorTool`, `pdf:Producer`, `photoshop:Headline`). */
  readonly xmpProperties?: Readonly<Record<string, string>>;
}

export type FontGenericFamily =
  | 'sans-serif'
  | 'serif'
  | 'monospace'
  | 'cursive'
  | 'fantasy';

export interface FontDescriptor {
  readonly name: string;
  readonly altNames?: readonly string[];
  readonly genericFamily?: FontGenericFamily;
  readonly pitch?: 'fixed' | 'variable';
  readonly panose1?: string;
  readonly embedded?: {
    readonly regularAssetId?: string;
    readonly boldAssetId?: string;
    readonly italicAssetId?: string;
    readonly boldItalicAssetId?: string;
  };
}

export interface AssetEntry {
  readonly id: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
  readonly fileName?: string;
}

export interface BorderEdge {
  readonly style: 'none' | 'single' | 'double' | 'dotted' | 'dashed' | 'thick';
  readonly widthPt: number;
  readonly color?: string;
  /** Border padding offset in points (`w:space`, §17.3.1.2, 0..31). */
  readonly spacePt?: number;
  /** Drop shadow flag (`w:shadow="1"`, §17.3.1.2). */
  readonly shadow?: boolean;
}

export interface BoxBorders {
  readonly top?: BorderEdge;
  readonly right?: BorderEdge;
  readonly bottom?: BorderEdge;
  readonly left?: BorderEdge;
}

export interface BoxSpacingPt {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export type TextAlignment = 'left' | 'center' | 'right' | 'justify' | 'start' | 'end';

export interface RunStyle {
  readonly fontFamily?: string;
  readonly fontSizePt?: number;
  readonly bold?: boolean;
  readonly italic?: boolean;
  /** `w:u` (§17.3.2.40) style. `wave` is the IR spelling of ECMA-376's `wave` / `wavyHeavy` / `wavyDouble` (wavy) underlines. */
  readonly underline?: 'none' | 'single' | 'double' | 'dotted' | 'dashed' | 'wave';
  /** `w:u/@w:color` (themed colors resolved) as `#rrggbb`; only present when an underline is drawn. */
  readonly underlineColor?: string;
  /** Character spacing in pt (`w:spacing/@w:val`, §17.3.2.35): positive expands, negative condenses. Never 0. Clamped to -10..100. */
  readonly letterSpacingPt?: number;
  readonly strikethrough?: 'none' | 'single' | 'double';
  readonly verticalAlign?: 'baseline' | 'superscript' | 'subscript';
  readonly textTransform?: 'none' | 'uppercase' | 'small-caps';
  readonly color?: string;
  readonly backgroundColor?: string;
  readonly highlight?: string;
  readonly border?: BorderEdge;
  readonly language?: string;
  readonly direction?: 'ltr' | 'rtl';
  /** `w:bdo` bidi override: the run's direction is forced regardless of the characters' own bidi class. */
  readonly bidiOverride?: boolean;
  /** Baseline shift in pt (`w:position`, half-points / 2): positive raises the run, negative lowers it. Never 0. */
  readonly baselineShiftPt?: number;
  /** Horizontal text scaling in percent (`w:w/@w:val`, §17.3.2.43), clamped to 10..600. Omitted when 100 (no scaling). */
  readonly textScalePct?: number;
  /**
   * Text effect (`w:shadow` / `w:outline` / `w:emboss` / `w:imprint`, §17.3.2.10 / .17 / .23 / .31).
   * When several are on, `emboss` wins over `imprint`, then `outline`, then `shadow`.
   */
  readonly textEffect?: 'shadow' | 'outline' | 'emboss' | 'imprint';
  /** DrawingML `a:rPr/a:ln` outline width for presentation text (pt). */
  readonly textOutlineWidthPt?: number;
  /** DrawingML `a:rPr/a:ln` outline color (`#rrggbb`). */
  readonly textOutlineColor?: string;
  /** Safe CSS gradient for `a:rPr/a:gradFill` text fill. */
  readonly textFillGradient?: string;
  /** Safe CSS `drop-shadow(...)` from `a:rPr/a:effectLst/a:outerShdw`. */
  readonly textShadowCss?: string;
  /** `w:webHidden` (§17.3.2.44): hidden in web-layout (reflow) view, visible in print/page-sheet layout (e.g. TOC page numbers). */
  readonly webHidden?: boolean;
  /** `w:em/@w:val` (§17.3.2.9): emphasis mark drawn over/under each character (`dot` / `comma` / `circle` / `underDot`). */
  readonly emphasisMark?: 'dot' | 'comma' | 'circle' | 'underDot';
  /** `w:kern/@w:val` (§17.3.2.19): font kerning threshold in pt (`0` disables kerning; `> 0` enables at or above this size). */
  readonly kerningPt?: number;
}

export interface RunRevision {
  readonly kind: 'ins' | 'del';
  readonly author?: string;
  readonly date?: string;
}

export interface TextRunNode {
  readonly kind: 'text';
  readonly text: string;
  readonly style: RunStyle;
  /** Tracked change (`w:ins` / `w:del`) this run belongs to. */
  readonly revision?: RunRevision;
  /** Ids of comments (`w:commentRangeStart` … `w:commentRangeEnd`) whose range covers this run. */
  readonly commentIds?: readonly string[];
}

export interface BreakNode {
  readonly kind: 'break';
  readonly breakType: 'line' | 'page' | 'column';
  /** `w:br/@w:clear` (§17.3.3.1) on a line break: continue below floating objects on that side. Absent for `none`. */
  readonly clear?: 'left' | 'right' | 'all';
}

export interface TabNode {
  readonly kind: 'tab';
  /** Positional-tab (`w:ptab/@w:alignment`) alignment relative to its margin. */
  readonly alignment?: 'left' | 'center' | 'right';
  /** Positional-tab (`w:ptab/@w:leader`) fill between the previous text and the tab position. */
  readonly leader?: 'none' | 'dot' | 'hyphen' | 'underscore';
  /** `w:webHidden` (§17.3.2.44) on the enclosing run: hidden in web-layout (reflow) view, visible in page layout. */
  readonly webHidden?: boolean;
}

export interface HyperlinkNode {
  readonly kind: 'hyperlink';
  readonly href: string;
  readonly external: boolean;
  readonly tooltip?: string;
  readonly children: readonly InlineNode[];
}

export interface ImageNode {
  readonly kind: 'image';
  readonly assetId: string;
  readonly alt: string;
  readonly title?: string;
  readonly widthPt?: number;
  readonly heightPt?: number;
  readonly rotationDeg?: number;
  /** Mirrored horizontally (`a:xfrm/@flipH`). */
  readonly flipH?: boolean;
  /** Mirrored vertically (`a:xfrm/@flipV`). */
  readonly flipV?: boolean;
  /** Accessible text items for vector diagrams such as SmartArt (`dgm:dataModel`). */
  readonly altList?: readonly string[];
  /** Source-rectangle crop (`a:srcRect`) as percentages of the original image, each 0..95. */
  readonly crop?: {
    readonly topPct: number;
    readonly rightPct: number;
    readonly bottomPct: number;
    readonly leftPct: number;
  };
  /** Multiplicative blip alpha (`a:alphaModFix/@amt`), CSS opacity in `[0, 1]`. */
  readonly opacity?: number;
  /**
   * Out-of-flow placement of a decorative shape or watermark (`wp:anchor` with `wp:wrapNone`, VML `position:absolute`).
   * The node then has `widthPt` / `heightPt` of 0 so line measurement ignores it; the real box lives here and the
   * renderer paints it at the page-relative position instead of in the text flow.
   */
  readonly anchor?: AnchoredPlacement;
  /** Floating-figure layout from `wp:anchor` (absent for `wp:inline` images). */
  readonly layout?: {
    readonly wrap: 'inline' | 'none' | 'square' | 'tight' | 'through' | 'topAndBottom';
    readonly align?: 'left' | 'center' | 'right';
    /** `wp:wrapPolygon` vertices normalized to 0..1 of the image box. */
    readonly wrapPolygon?: ReadonlyArray<readonly [number, number]>;
    /** Text clearance around the figure in points (`max(distL, distR)`). */
    readonly wrapDistancePt?: number;
    /** `behindDoc="1"`: the figure sits behind the text layer. */
    readonly behindText?: boolean;
  };
}

/** One axis of an {@link AnchoredPlacement} (`wp:positionH` / `wp:positionV`, VML `mso-position-*`). */
export interface AnchorAxis {
  /** Reference box: the whole page edge, or the page margin box (ECMA-376 §20.4.2.1 / §20.4.2.2 `relativeFrom`). */
  readonly relativeFrom: 'page' | 'margin';
  /** `wp:align`: `start` = left / top, `end` = right / bottom. Mutually exclusive with `offsetPt` / `offsetFraction`. */
  readonly align?: 'start' | 'center' | 'end';
  /** `wp:posOffset` (EMU → pt) from the reference box's start edge. */
  readonly offsetPt?: number;
  /** `wp14:pctPosHOffset` / `wp14:pctPosVOffset` as a fraction (0..1) of the reference box's extent. */
  readonly offsetFraction?: number;
}

/** Page-relative box of an out-of-flow decorative shape or watermark (see `ImageNode.anchor`). */
export interface AnchoredPlacement {
  readonly widthPt: number;
  readonly heightPt: number;
  readonly horizontal: AnchorAxis;
  readonly vertical: AnchorAxis;
  /** `behindDoc="1"` / negative VML `z-index`: painted beneath the body text. */
  readonly behindText: boolean;
}

export interface FormControlState {
  readonly kind: 'checkbox' | 'dropdown' | 'text';
  readonly checked?: boolean;
  readonly odfState?: 'unchecked' | 'checked' | 'unknown';
  readonly selectedText?: string;
  readonly options?: readonly string[];
  readonly maxLength?: number;
  readonly canEdit?: boolean;
  readonly canDelete?: boolean;
}

export interface FieldNode {
  readonly kind: 'field';
  readonly fieldType: 'page' | 'numpages' | 'date' | 'toc' | 'unknown';
  readonly fallbackText: string;
  readonly style: RunStyle;
  /** Per-field `\* roman|ROMAN|alphabetic|ALPHABETIC|arabic` format switch (§17.16.4.3), overriding section `pgNumType/@fmt`. */
  readonly numberFormat?: string;
  /** Structured legacy `w:ffData` / `w:sdtPr` / ODF `<office:forms>` state when present. */
  readonly formControl?: FormControlState;
}

export interface FootnoteRefNode {
  readonly kind: 'footnoteRef';
  readonly noteId: string;
  readonly noteKind: 'footnote' | 'endnote';
  readonly marker: string;
  /** True when the source explicitly supplied a custom mark (e.g. `*`, `†`, or intentionally unmarked). */
  readonly customMark?: boolean;
}

export interface BookmarkNode {
  readonly kind: 'bookmark';
  readonly name: string;
}

/** Math converted from OMML to a sanitized, self-contained MathML string (no scripts, no foreign markup). */
export interface MathNode {
  readonly kind: 'math';
  readonly display: 'inline' | 'block';
  /** `<math xmlns="http://www.w3.org/1998/Math/MathML" display="...">…</math>` */
  readonly mathml: string;
  /** Readable plain-text rendering for fallback / search. */
  readonly fallbackText: string;
  /** Display equation paragraph justification (`m:oMathParaPr/m:jc`). */
  readonly justification?: 'left' | 'right' | 'center' | 'centerGroup';
}

/** Ruby / furigana annotation (`w:ruby`): `base` text with a short phonetic `annotation`. */
export interface RubyNode {
  readonly kind: 'ruby';
  readonly base: readonly InlineNode[];
  readonly annotation: string;
}

export type ChartKind =
  | 'column'
  | 'bar'
  | 'line'
  | 'pie'
  | 'doughnut'
  | 'area'
  | 'scatter'
  | 'radar'
  | 'bubble'
  | 'boxWhisker'
  | 'waterfall'
  | 'funnel'
  | 'treemap'
  | 'sunburst';

/** DrawingML run styling from chart `c:txPr` (title, axes, legend). */
export interface ChartTextStyle {
  readonly fontSizePt?: number;
  readonly bold?: boolean;
  readonly color?: string;
}

export interface ChartSeries {
  readonly name: string;
  readonly values: readonly number[];
  /** X coordinates of a scatter or bubble series (`c:xVal`). */
  readonly xValues?: readonly number[];
  /** Bubble radii/sizes for a bubble series (`c:bubbleSize`). */
  readonly bubbleSizes?: readonly number[];
  /** Series color as `#rrggbb`. */
  readonly color?: string;
  /** Per-point color overrides (`c:dPt` / ODF `chart:data-point`) aligned by index with `values`. */
  readonly pointColors?: readonly (string | undefined)[];
  /** Per-point label overrides (`c:dLbl` / ODF `chart:data-label`) aligned by index with `values`. */
  readonly pointLabels?: readonly (string | undefined)[];
  /** Symmetric error-bar magnitudes (`±value`, from `c:errBars`) aligned by index with `values`. */
  readonly errorBars?: readonly number[];
  /** Zero-based category indices that were explicitly blank/missing in the source chart data. */
  readonly blankIndices?: readonly number[];
  /** Data marker symbol (`c:marker/c:symbol/@val`); `'none'` suppresses point dots on line/scatter charts. */
  readonly markerSymbol?: 'none' | 'circle' | 'square' | 'diamond' | 'triangle' | 'x' | 'plus' | 'dash' | 'dot' | 'auto';
  /** Raw per-observation category labels (used by ChartEx `boxWhisker` where multiple values share one category). */
  readonly observationCategories?: readonly string[];
}

/** A native OOXML chart (`c:chartSpace`) reduced to its cached data. */
export interface ChartNode {
  readonly kind: 'chart';
  readonly chartKind: ChartKind;
  readonly title?: string;
  readonly categories: readonly string[];
  readonly series: readonly ChartSeries[];
  readonly widthPt?: number;
  readonly heightPt?: number;
  readonly alt: string;
  /** `c:dLbls` (§21.2.2.49): show numeric/percent value labels directly on plotted points, bars, or slices. */
  readonly showDataLabels?: boolean;
  /** `c:grouping/@val` (§21.2.2.76): series stacking mode for column/bar/area/line charts. */
  readonly grouping?: 'clustered' | 'stacked' | 'percentStacked';
  /** `c:legend/c:legendPos/@val` (§21.2.2.94): placement of chart legend, or `none` when omitted/hidden. */
  readonly legendPosition?: 'top' | 'bottom' | 'left' | 'right' | 'none';
  /** Category / horizontal axis title (`c:catAx/c:title`). */
  readonly xAxisTitle?: string;
  /** Value / vertical axis title (`c:valAx/c:title`). */
  readonly yAxisTitle?: string;
  /** Value axis number format code (`c:valAx/c:numFmt/@formatCode`, e.g. `0%`, `$#,##0`). */
  readonly valueFormat?: string;
  /** Secondary series in a combo chart (e.g. a line overlay over clustered columns). */
  readonly secondarySeries?: readonly ChartSeries[];
  /** Chart kind of `secondarySeries` in a combo chart. */
  readonly secondaryChartKind?: ChartKind;
  /** True when the value axis orientation is reversed (`c:scaling/c:orientation="maxMin"`). */
  readonly reverseAxis?: boolean;
  /** Pie chart starting angle in degrees `[0, 360)` (`c:pieChart/c:firstSliceAng/@val`). */
  readonly firstSliceAngleDeg?: number;
  /** Blank-cell plotting policy (`c:dispBlanksAs` or ODF `chart:treat-empty-cells`). */
  readonly dispBlanksAs?: 'gap' | 'span' | 'zero';
  /** Value-axis logarithmic base (`c:scaling/c:logBase` or ODF `chart:logarithmic="true"` → `10`). */
  readonly logBase?: number;
  /** Explicit value-axis minimum (`c:scaling/c:min` or ODF `chart:minimum`). */
  readonly axisMin?: number;
  /** Explicit value-axis maximum (`c:scaling/c:max` or ODF `chart:maximum`). */
  readonly axisMax?: number;
  /** Chart area solid fill (`c:chartSpace/c:spPr/a:solidFill`) as CSS color. */
  readonly backgroundColor?: string;
  /** Chart area picture fill (`c:chartSpace/c:spPr/a:blipFill`) asset id. */
  readonly backgroundImageAssetId?: string;
  /** Chart area border stroke color (`c:chartSpace/c:spPr/a:ln/a:solidFill`). */
  readonly borderColor?: string;
  /** Chart area border stroke width in points (`c:chartSpace/c:spPr/a:ln/@w`). */
  readonly borderWidthPt?: number;
  /** Bar/column gap width (`c:gapWidth`, §21.2.2.75): percent of single bar width, default `150`, range `0..500`. */
  readonly gapWidth?: number;
  /** Bar/column series overlap (`c:overlap`, §21.2.2.131): percent, default clustered `0` / stacked `100`, range `-100..100`. */
  readonly overlap?: number;
  /** Chart title `c:txPr` styling (applies to synthesized auto-title text too). */
  readonly titleStyle?: ChartTextStyle;
  /** Category axis tick label `c:catAx/c:txPr` styling. */
  readonly categoryAxisLabelStyle?: ChartTextStyle;
  /** Value axis tick label `c:valAx/c:txPr` styling. */
  readonly valueAxisLabelStyle?: ChartTextStyle;
  /** Legend `c:legend/c:txPr` styling. */
  readonly legendLabelStyle?: ChartTextStyle;
  /** Value-axis major gridline stroke (`c:valAx/c:majorGridlines/c:spPr/a:ln`). */
  readonly valueGridColor?: string;
  readonly valueGridWidthPt?: number;
  /** Category-axis baseline stroke (`c:catAx/c:spPr/a:ln`). */
  readonly categoryAxisLineColor?: string;
  /** Category-axis label offset (`c:catAx/c:lblOffset`, percent of font height, default 100). */
  readonly categoryLabelOffsetPct?: number;
}

export type InlineNode =
  | TextRunNode
  | BreakNode
  | TabNode
  | HyperlinkNode
  | ImageNode
  | FieldNode
  | FootnoteRefNode
  | BookmarkNode
  | MathNode
  | RubyNode
  | ChartNode;

export interface ParagraphPaginationHints {
  readonly keepNext?: boolean;
  readonly keepLines?: boolean;
  readonly pageBreakBefore?: boolean;
  readonly widowControl?: boolean;
  /** Minimum lines kept at the bottom of a page before a break (1..16). */
  readonly orphans?: number;
  /** Minimum lines carried to the top of the next page after a break (1..16). */
  readonly widows?: number;
}

export interface TabStop {
  readonly positionPt: number;
  readonly alignment: 'left' | 'center' | 'right' | 'decimal';
  readonly leader?: 'none' | 'dot' | 'hyphen' | 'underscore';
}

export interface ParagraphStyle {
  readonly alignment?: TextAlignment;
  readonly spaceBeforePt?: number;
  readonly spaceAfterPt?: number;
  readonly lineHeight?: number;
  /** `w:spacing/@w:lineRule` (§17.3.1.16): `auto` = `lineHeight` is a multiple of the line; `exact` / `atLeast` = fixed height. */
  readonly lineHeightRule?: 'auto' | 'exact' | 'atLeast';
  /** Line height in pt; present only when `lineHeightRule` is `exact` or `atLeast` (from `w:spacing/@w:line` twips). */
  readonly lineHeightPt?: number;
  readonly indentLeftPt?: number;
  readonly indentRightPt?: number;
  readonly firstLineIndentPt?: number;
  readonly backgroundColor?: string;
  readonly borders?: BoxBorders;
  /** `w:pBdr/w:between` (§17.3.1.5): rule drawn between consecutive paragraphs sharing identical borders. */
  readonly borderBetween?: BorderEdge;
  readonly direction?: 'ltr' | 'rtl';
  readonly tabStops?: readonly TabStop[];
  /** `w:contextualSpacing`: spacing between adjacent paragraphs of the same style is suppressed. */
  readonly contextualSpacing?: boolean;
  /** Drop-cap height in lines (`w:framePr/@w:dropCap` = `drop`|`margin`, `@w:lines`, default 3). */
  readonly dropCapLines?: number;
  /** `w:suppressAutoHyphens` (§17.3.1.37): automatic hyphenation is suppressed for this paragraph. Only present when true. */
  readonly suppressHyphens?: boolean;
  /** `w:textAlignment` (§17.3.1.39): vertical alignment of text on each line when fonts/sizes differ. */
  readonly textVerticalAlign?: 'top' | 'center' | 'baseline' | 'bottom' | 'auto';
  /** w:snapToGrid (§17.3.1.32) / ODF style:snap-to-layout-grid. Only stored when explicitly false (default is true). */
  readonly snapToGrid?: boolean;
  /** ODF style:line-spacing extra vertical gap between consecutive lines, in pt. Only present when fo:line-height is omitted and > 0. */
  readonly lineSpacingExtraPt?: number;
  /** `w:wordWrap/@w:val="0"` (§17.3.1.45): disable word-boundary wrapping (allow mid-word line breaks). Only present when false. */
  readonly wordWrap?: boolean;
  /** `w:suppressLineNumbers` (§17.3.1.38): omit margin line numbers on this paragraph even when section line numbering is active. */
  readonly suppressLineNumbers?: boolean;
  /** ECMA-376 §17.3.1.29 `w:pPr/w:rPr`: resolved paragraph-mark font size in pt for empty paragraphs (`children.length === 0`). */
  readonly emptyLineFontSizePt?: number;
  /** ECMA-376 §17.3.1.29 `w:pPr/w:rPr`: resolved paragraph-mark font family for empty paragraphs (`children.length === 0`). */
  readonly emptyLineFontFamily?: string;
}

export interface ListItemMeta {
  readonly listId: string;
  readonly level: number;
  readonly ordered: boolean;
  readonly markerText: string;
  /** Run formatting of the numbering level's `w:rPr` (colour, bold, …) for the marker. */
  readonly markerStyle?: RunStyle;
  /** Counter value of this item (ordered lists only). */
  readonly start?: number;
}

/** Visual frame metadata for paragraphs hoisted from a DrawingML (`wps:wsp`) or VML (`v:shape`) text box. */
export interface TextboxFrameStyle {
  /** Shared identity grouping consecutive paragraphs belonging to the same text box. */
  readonly id: string;
  readonly backgroundColor?: string;
  readonly borders?: BoxBorders;
  readonly paddingPt?: BoxSpacingPt;
  readonly widthPt?: number;
  readonly align?: 'left' | 'center' | 'right';
  readonly borderRadiusPt?: number;
}

export interface ParagraphBlock {
  readonly kind: 'paragraph';
  readonly id?: string;
  readonly styleId?: string;
  readonly headingLevel?: 1 | 2 | 3 | 4 | 5 | 6;
  readonly list?: ListItemMeta;
  readonly style: ParagraphStyle;
  readonly pagination: ParagraphPaginationHints;
  /** Present when this paragraph was hoisted from a styled DrawingML/VML text box or callout shape. */
  readonly textboxFrame?: TextboxFrameStyle;
  readonly children: readonly InlineNode[];
}

export interface TableCell {
  readonly colSpan: number;
  readonly rowSpan: number;
  readonly widthPt?: number;
  readonly backgroundColor?: string;
  readonly borders?: BoxBorders;
  readonly paddingPt?: BoxSpacingPt;
  readonly verticalAlign?: 'top' | 'middle' | 'bottom';
  /** Vertical text flow (`w:textDirection`): `tbRl` reads top-to-bottom, `btLr` bottom-to-top. */
  readonly textDirection?: 'tbRl' | 'btLr';
  /** `w:tcPr/w:noWrap` (§17.4.29): cell content must not wrap onto multiple lines. Only present when set. */
  readonly noWrap?: boolean;
  /** Diagonal border from top-left to bottom-right (`w:tl2br`). */
  readonly diagonalDown?: BorderEdge;
  /** Diagonal border from top-right to bottom-left (`w:tr2bl`). */
  readonly diagonalUp?: BorderEdge;
  /** `w:tcPr/w:hideMark` (§17.4.18): ignore end-of-cell paragraph mark height when the cell is otherwise empty. */
  readonly hideMark?: boolean;
  readonly blocks: readonly BlockNode[];
}

export interface TableRow {
  readonly isHeader: boolean;
  readonly cantSplit: boolean;
  readonly heightPt?: number;
  /** `w:trHeight/@w:hRule` (§17.4.81); absent means Word's default (`atLeast`). */
  readonly heightRule?: 'auto' | 'atLeast' | 'exact';
  /** Row-level tracked insertion or deletion (`w:trPr/w:ins` / `w:trPr/w:del`, §17.13.5). */
  readonly revision?: RunRevision;
  readonly cells: readonly TableCell[];
}

export interface TableBlock {
  readonly kind: 'table';
  readonly id?: string;
  readonly widthPt?: number;
  /** Preferred table width as a percentage of the available width (0..100). */
  readonly widthPct?: number;
  readonly alignment?: 'left' | 'center' | 'right';
  /** Leading indent (`w:tblInd`) in pt. */
  readonly indentPt?: number;
  /** Spacing between cells (`w:tblCellSpacing`) in pt. */
  readonly cellSpacingPt?: number;
  /** `w:tblLayout/@w:type` (§17.4.57), cascaded from the table style when not set directly. */
  readonly layout?: 'fixed' | 'autofit';
  /** Accessible table caption (`w:tblPr/w:tblCaption/@w:val`, §17.4.43). */
  readonly caption?: string;
  /** Accessible table description / summary (`w:tblPr/w:tblDescription/@w:val`, §17.4.47). */
  readonly description?: string;
  /** Right-to-left visual column order (`w:tblPr/w:bidiVisual`, §17.4.6). */
  readonly bidiVisual?: boolean;
  readonly columnWidthsPt: readonly number[];
  readonly borders?: BoxBorders;
  readonly rows: readonly TableRow[];
}

export interface PageBreakBlock {
  readonly kind: 'pageBreak';
}

export type BlockNode = ParagraphBlock | TableBlock | PageBreakBlock;

export interface PageSetup {
  /** Section document/layout line grid pitch in pt (w:sectPr/w:docGrid/@w:linePitch or ODF layout-grid-base-height + layout-grid-ruby-height). */
  readonly lineGridPitchPt?: number;
  /** Active line grid mode (w:docGrid/@w:type or ODF style:layout-grid-mode). */
  readonly lineGridMode?: 'default' | 'lines' | 'linesAndChars' | 'snapToChars';
  readonly widthPt: number;
  readonly heightPt: number;
  readonly orientation: 'portrait' | 'landscape';
  readonly marginsPt: BoxSpacingPt;
  readonly headerDistancePt: number;
  readonly footerDistancePt: number;
  readonly columns: number;
  readonly differentFirstPage: boolean;
  readonly evenAndOddHeaders: boolean;
  readonly pageNumberStart?: number;
  /** `w:pgNumType/@w:fmt` (§17.6.12): page-number format, e.g. `decimal`, `lowerRoman`, `upperRoman`, `lowerLetter`, `upperLetter`. */
  readonly pageNumberFormat?: string;
  /** `w:sectPr/w:vAlign` (§17.6.23): vertical alignment of the section's text on the page. */
  readonly verticalAlign?: 'top' | 'center' | 'bottom' | 'both';
  /** Gap between text columns, in points (`w:cols/@w:space`). */
  readonly columnGapPt?: number;
  /** Draw a rule between columns (`w:cols/@w:sep`). */
  readonly columnRule?: boolean;
  /** Section starts on the same page as the previous one (`w:type="continuous"`). */
  readonly continuous?: boolean;
  /** Section break type (`w:sectPr/w:type/@w:val`, §17.6.22). */
  readonly sectionType?: 'nextPage' | 'continuous' | 'nextColumn' | 'evenPage' | 'oddPage';
  /** Academic manuscript margin line numbering (`w:sectPr/w:lnNumType`, §17.6.7). */
  readonly lineNumbering?: {
    readonly countBy: number;
    readonly start: number;
    readonly restart: 'newPage' | 'newSection' | 'continuous';
  };
  /** Page borders (`w:sectPr/w:pgBorders`). */
  readonly pageBorders?: BoxBorders;
  /** Page background color as `#rrggbb` (`w:document/w:background`). */
  readonly backgroundColor?: string;
  /** Safe CSS `linear-gradient(...)` page backdrop from `w:background/w:drawing`. */
  readonly backgroundGradient?: string;
  /** Asset id of a picture page backdrop from `w:background/w:drawing`. */
  readonly backgroundImageAssetId?: string;
  /** Default tab-stop interval in pt (`w:settings/w:defaultTabStop`). */
  readonly defaultTabStopPt?: number;
  /** `w:settings/w:autoHyphenation` (§17.15.1.10): automatic hyphenation is enabled for the document. */
  readonly autoHyphenation?: boolean;
  /** `w:settings/w:mirrorMargins` (§17.15.1.57): inside/outside margins mirror on facing pages. */
  readonly mirrorMargins?: boolean;
  /** `w:footnotePr/w:pos/@w:val` (§17.11.21): place footnotes at page bottom (default) or immediately beneath text. */
  readonly footnotePosition?: 'pageBottom' | 'beneathText';
  /** `w:footnotePr/w:numRestart/@w:val` (§17.11.18): footnote numbering restart policy. */
  readonly footnoteRestart?: 'continuous' | 'eachSect' | 'eachPage';
  /** `w:footnotePr/w:numFmt/@w:val`: footnote numbering format (used for per-page restart in paginated mode). */
  readonly footnoteNumFmt?: string;
  /** `w:footnotePr/w:numStart/@w:val`: starting footnote number (default 1). */
  readonly footnoteStart?: number;
  /** `w:sectPr/w15:footnoteColumns/@w:val` (MS-DOCX §2.2.8): explicit footnote-area column count when > 0. */
  readonly footnoteColumns?: number;
}

export interface HeaderFooterSet {
  readonly defaultBlocks?: readonly BlockNode[];
  readonly firstBlocks?: readonly BlockNode[];
  readonly evenBlocks?: readonly BlockNode[];
}

export interface DocumentSection {
  readonly id: string;
  readonly pageSetup: PageSetup;
  readonly header?: HeaderFooterSet;
  readonly footer?: HeaderFooterSet;
  readonly blocks: readonly BlockNode[];
}

export interface FootnoteEntry {
  readonly id: string;
  readonly kind: 'footnote' | 'endnote';
  readonly blocks: readonly BlockNode[];
}

interface BaseDocumentIR {
  readonly format: DocumentFormat;
  readonly metadata: DocumentMetadata;
  readonly fonts: readonly FontDescriptor[];
  readonly detectedScripts: readonly string[];
  readonly assets: Readonly<Record<string, AssetEntry>>;
  readonly diagnostics: readonly Diagnostic[];
}

export interface CommentEntry {
  readonly id: string;
  readonly author?: string;
  readonly initials?: string;
  readonly date?: string;
  readonly text: string;
  /** Parent `CommentEntry.id` for threaded replies (from `word/commentsExtended.xml`). */
  readonly parentId?: string;
  /** True when the thread is marked resolved (`w15:commentEx/@w15:done` is `1`/`true`). */
  readonly resolved?: boolean;
}

export interface FlowDocumentIR extends BaseDocumentIR {
  readonly kind: 'flow';
  readonly sections: readonly DocumentSection[];
  readonly footnotes: Readonly<Record<string, FootnoteEntry>>;
  readonly comments?: Readonly<Record<string, CommentEntry>>;
  /** Word compatibility mode integer (`w:compatSetting[@w:name='compatibilityMode']`). */
  readonly compatibilityMode?: number;
  /** Relevant document layout compatibility flags from word/settings.xml (w:compat) or ODF settings.xml. */
  readonly compat?: {
    readonly noLeading?: boolean;
    readonly suppressTopSpacing?: boolean;
    readonly suppressTopSpacingWP?: boolean;
    /** LibreOffice Writer ODF settings.xml `AddParaTableSpacingAtStart` (default true; false collapses Page-1 `fo:margin-top`). */
    readonly addParaTableSpacingAtStart?: boolean;
  };
  /** Document view zoom percentage clamped to `[10, 500]` (`w:zoom/@w:percent`). */
  readonly zoomPercent?: number;
}

export type ArrowMarkerKind = 'none' | 'triangle' | 'stealth' | 'diamond' | 'oval' | 'arrow';
export type ConnectorRouteKind = 'straight' | 'bent' | 'curved' | 'lines';
export type StrokeLineCap = 'butt' | 'round' | 'square';

export interface SlideAnimationStep {
  /** Element IDs revealed or animated together in this click step. */
  readonly elementIds: readonly string[];
  readonly trigger?: 'click' | 'withPrevious' | 'afterPrevious';
  readonly effect?: string;
}

export interface SlideElement {
  readonly id: string;
  readonly xPt: number;
  readonly yPt: number;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly rotationDeg?: number;
  readonly zIndex: number;
  /** Optional 0-based target slide index for internal slide-jump actions (`hlinkClick` / `presentation:action`). */
  readonly slideJumpIndex?: number;
  /** Safe CSS drop-shadow / effect filter (`a:effectLst` or ODF `draw:shadow`). */
  readonly shadowCss?: string;
  readonly content:
    | {
        readonly type: 'text';
        readonly blocks: readonly BlockNode[];
        /** Vertical text anchoring (`a:bodyPr/@anchor`: `t` → `top`, `ctr` → `middle`, `b` → `bottom`). */
        readonly verticalAlign?: 'top' | 'middle' | 'bottom';
        /** Text-box internal insets (`a:bodyPr/@lIns,@rIns,@tIns,@bIns`, ECMA-376 defaults: 7.2pt L/R, 3.6pt T/B). */
        readonly insetsPt?: BoxSpacingPt;
      }
    | { readonly type: 'image'; readonly image: ImageNode }
    | { readonly type: 'table'; readonly table: TableBlock }
    | { readonly type: 'chart'; readonly chart: ChartNode }
    | {
        readonly type: 'shape';
        readonly svgPath: string;
        /** Optional custom viewBox `"minX minY width height"` for `a:custGeom` / ODF `draw:enhanced-geometry`. */
        readonly svgViewBox?: string;
        readonly fill?: string;
        /** Optional fill opacity in `[0, 1]`. */
        readonly fillOpacity?: number;
        readonly stroke?: string;
        readonly strokeWidthPt?: number;
        readonly strokeDash?: 'solid' | 'dashed' | 'dotted';
        /** SVG stroke-linecap (`flat`→`butt`, `rnd`→`round`, `sq`→`square`). */
        readonly strokeLineCap?: StrokeLineCap;
        /** Optional SVG stroke-dasharray for preset/custom line dashes. */
        readonly strokeDashArray?: string;
        /** Connector/line start arrowhead (`a:headEnd/@type` or ODF `draw:marker-start`). */
        readonly headMarker?: ArrowMarkerKind;
        /** Connector/line end arrowhead (`a:tailEnd/@type` or ODF `draw:marker-end`). */
        readonly tailMarker?: ArrowMarkerKind;
        /** Connector routing preset (`straight`, `bent`, `curved`, `lines`). */
        readonly connectorRoute?: ConnectorRouteKind;
        /** Bound start shape identifier (`a:stCxn/@id` or ODF `draw:start-shape`). */
        readonly startShapeId?: string;
        /** Bound end shape identifier (`a:endCxn/@id` or ODF `draw:end-shape`). */
        readonly endShapeId?: string;
        /** Safe CSS `linear-gradient(...)` / `radial-gradient(...)`. */
        readonly fillGradient?: string;
        /** Asset id of a picture/bitmap shape fill (`a:blipFill` / ODF `draw:fill="bitmap"`). */
        readonly fillImageAssetId?: string;
        /** Bitmap fill repeat mode (`stretch` / `repeat` / `no-repeat`, ODF `style:repeat` §20.341 or OOXML `a:tile`). */
        readonly fillImageRepeat?: 'stretch' | 'repeat' | 'no-repeat';
        /** Explicit tile size in pt when `fillImageRepeat === 'repeat'`. */
        readonly fillImageSizePt?: { readonly widthPt: number; readonly heightPt: number };
      };
}

export interface SlideComment {
  readonly id: string;
  readonly author?: string;
  readonly initials?: string;
  readonly authorId?: number;
  readonly date?: string;
  readonly xPt?: number;
  readonly yPt?: number;
  readonly text: string;
}

export interface SlideTransition {
  readonly kind?: string;
  readonly speed?: 'fast' | 'med' | 'slow';
  readonly durationMs: number;
  readonly advanceOnClick?: boolean;
  readonly advanceAfterMs?: number;
}

export interface SlideHeaderFooterFlags {
  readonly header?: boolean;
  readonly footer?: boolean;
  readonly dateTime?: boolean;
  readonly slideNumber?: boolean;
}

export interface SlideNode {
  readonly index: number;
  /** Logical slide identifier (`draw:page/@draw:name` in ODP or slide `r:id` in PPTX). */
  readonly name?: string;
  readonly title?: string;
  /** True when the slide is hidden (`p:sld/@show="0"` in PPTX or `presentation:visibility="hidden"` in ODP). */
  readonly hidden?: boolean;
  readonly backgroundColor?: string;
  /** Safe CSS `linear-gradient(...)` slide background. */
  readonly backgroundGradient?: string;
  /** Asset id of a picture slide background. */
  readonly backgroundImageAssetId?: string;
  /** Picture slide background repeat mode (`stretch` default, `repeat` for tiled `style:repeat="repeat"` / `a:tile`, `no-repeat`). */
  readonly backgroundImageRepeat?: 'stretch' | 'repeat' | 'no-repeat';
  /** Explicit tile size in pt when `backgroundImageRepeat === 'repeat'` (ODF `draw:fill-image-width`/`height`). */
  readonly backgroundImageSizePt?: { readonly widthPt: number; readonly heightPt: number };
  /** Safe CSS `background-position` when `backgroundImageRepeat` is `repeat` or `no-repeat`. */
  readonly backgroundImagePosition?: string;
  readonly elements: readonly SlideElement[];
  readonly speakerNotes?: readonly BlockNode[];
  /** Slide comments (`ppt/comments/comment*.xml` in PPTX or `draw:page/office:annotation` in ODP). */
  readonly comments?: readonly SlideComment[];
  /** Slide transition metadata (`p:transition` in PPTX or `smil:type` in ODP). */
  readonly transition?: SlideTransition;
  /** Ordered click-step build animations (`p:timing` in PPTX or SMIL `presentation:node-type="on-click"` in ODP). */
  readonly animationSteps?: readonly SlideAnimationStep[];
  /** Slide header/footer slot visibility (`p:hf`). */
  readonly headerFooterFlags?: SlideHeaderFooterFlags;
}

export interface PresentationCustomShow {
  readonly id?: number;
  readonly name: string;
  /** Ordered 0-based indices into `PresentationIR.slides` (unknown references dropped). */
  readonly slideIndices: readonly number[];
}

export interface PresentationShowSettings {
  readonly mode: 'present' | 'browse' | 'kiosk';
  readonly loop: boolean;
  readonly showNarration?: boolean;
  readonly showAnimation?: boolean;
  readonly useTimings?: boolean;
  readonly kioskRestartMs?: number;
  readonly activeCustomShowName?: string;
  /** 1-based inclusive slide subset (`p:sldRg[@st, @end]` or ODF `presentation:start-page`). */
  readonly slideRange?: { readonly start: number; readonly end: number };
}

export interface PresentationIR extends BaseDocumentIR {
  readonly kind: 'presentation';
  readonly slideWidthPt: number;
  readonly slideHeightPt: number;
  readonly slides: readonly SlideNode[];
  /** Named custom slide shows (`p:custShowLst` / `presentation:show`). */
  readonly customShows?: readonly PresentationCustomShow[];
  /** Playback mode, loop, and active slide-selection settings (`p:showPr` / `presentation:settings`). */
  readonly showSettings?: PresentationShowSettings;
}

/** Axis-aligned rectangle in default user space points (`x0,y0` lower-left, `x1,y1` upper-right unless noted). */
export interface PdfRect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** A positioned run of text in top-down page points (origin: top-left of the visible CropBox). */
export interface PdfTextSpan {
  readonly text: string;
  readonly xPt: number;
  /** Baseline Y in top-down page points. */
  readonly yPt: number;
  readonly fontSizePt: number;
  readonly fontFamily?: string;
  readonly bold?: boolean;
  readonly italic?: boolean;
  readonly color?: string;
  readonly widthPt?: number;
  readonly opacity?: number;
  readonly rotationDeg?: number;
  /** ISO 32000-1 §9.4.4 horizontal anisotropy (`Tz` × `Tm`/`CTM`); omitted when ≈ 1. */
  readonly horizontalScale?: number;
  /**
   * ISO 32000-1 §9.3.3 (`Tw`) / §9.4.3 (`TJ`) justified word spacing: extra advance in page points added to each ASCII
   * space (`U+0020`) in `text` beyond the font's nominal space width; omitted when `|value| < 0.05`.
   */
  readonly wordSpacingPt?: number;
  readonly ocgId?: string;
}

/** A linear gradient stop for a PDF Type 2 axial shading (ISO 32000-1 §8.7.4.5.4). */
export interface PdfGradientStop {
  readonly offset: number;
  readonly color: string;
}

/** A PDF Type 2 axial shading mapped to top-down page coordinates (ISO 32000-1 §8.7.4.5.4). */
export interface PdfLinearGradient {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly stops: readonly PdfGradientStop[];
}

/** A PDF Type 3 radial shading mapped to top-down page coordinates (ISO 32000-1 §8.7.4.5.5). */
export interface PdfRadialGradient {
  readonly fx: number;
  readonly fy: number;
  readonly fr: number;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly stops: readonly PdfGradientStop[];
}

/** A PDF Type 1 tiling pattern cell mapped to top-down page coordinates (ISO 32000-1 §8.7.3). */
export interface PdfTilingPattern {
  readonly widthPt: number;
  readonly heightPt: number;
  readonly xStepPt: number;
  readonly yStepPt: number;
  readonly offsetXPt?: number;
  readonly offsetYPt?: number;
  readonly paths: readonly PdfPathOp[];
}

/** A painted path as an SVG `d` string in top-down page points. */
export interface PdfPathOp {
  readonly d: string;
  readonly fill?: string;
  /** Optional axial linear gradient fill from PDF `sh` Type 2 shading (ISO 32000-1 §8.7.4.5.4). */
  readonly fillGradient?: PdfLinearGradient;
  /** Optional radial gradient fill from PDF `sh` Type 3 shading (ISO 32000-1 §8.7.4.5.5). */
  readonly fillRadialGradient?: PdfRadialGradient;
  /** Optional Type 1 tiling pattern fill from PDF `/Pattern` color space (ISO 32000-1 §8.7.3). */
  readonly fillPattern?: PdfTilingPattern;
  readonly stroke?: string;
  readonly strokeWidthPt?: number;
  readonly lineCap?: 'butt' | 'round' | 'square';
  readonly lineJoin?: 'miter' | 'round' | 'bevel';
  readonly miterLimit?: number;
  readonly fillRule?: 'nonzero' | 'evenodd';
  readonly fillOpacity?: number;
  readonly strokeOpacity?: number;
  readonly blendMode?: string;
  readonly dashArray?: readonly number[];
  readonly ocgId?: string;
  /** Optional active rectangular clip region [x0, y0, x1, y1] in top-down page points (ISO 32000-1 §8.5.4). */
  readonly clipRect?: readonly [number, number, number, number];
  /** Optional non-rectangular SVG clip path `d` in top-down page points (ISO 32000-1 §8.5.4 `W` / `W*`). */
  readonly clipPathD?: string;
  /** Optional clip path fill rule (`nonzero` for `W`, `evenodd` for `W*`). */
  readonly clipRule?: 'nonzero' | 'evenodd';
  /** Optional text-rendering-mode 7 (`Tr=7`) vector text clip glyph run (ISO 32000-1 §9.3.6). */
  readonly clipText?: {
    readonly text: string;
    readonly xPt: number;
    readonly yPt: number;
    readonly fontSizePt: number;
    readonly fontFamily: string;
    readonly bold?: boolean;
    readonly italic?: boolean;
    readonly horizontalScale?: number;
  };
}

export interface PdfImagePlacement {
  readonly assetId: string;
  readonly xPt: number;
  readonly yPt: number;
  readonly widthPt: number;
  readonly heightPt: number;
  readonly opacity?: number;
  /** PDF `/BM` blend mode from active ExtGState (ISO 32000-1 §11.3.5). */
  readonly blendMode?: string;
  /** Optional active rectangular clip region [x0, y0, x1, y1] in top-down page points (ISO 32000-1 §8.5.4). */
  readonly clipRect?: readonly [number, number, number, number];
  /** Optional non-rectangular SVG clip path `d` in top-down page points (ISO 32000-1 §8.5.4). */
  readonly clipPathD?: string;
  /** Optional clip path fill rule (`nonzero` or `evenodd`). */
  readonly clipRule?: 'nonzero' | 'evenodd';
  /** Optional `Tr=7` text clip applied to this image (ISO 32000-1 §9.3.6). */
  readonly clipText?: PdfPathOp['clipText'];
  /** PDF `/Interpolate` flag (ISO 32000-1 §8.9.5.3); defaults to `false` (nearest-neighbor when upscaled). */
  readonly interpolate?: boolean;
  /** Intrinsic pixel width of the decoded image (used to detect heavy upscaling when `interpolate === false`). */
  readonly pixelWidth?: number;
  /** Intrinsic pixel height of the decoded image. */
  readonly pixelHeight?: number;
  readonly alt?: string;
  readonly ocgId?: string;
}

export interface PdfAnnotation {
  readonly kind: 'link' | 'text' | 'highlight' | 'underline' | 'freetext' | 'widget' | 'other';
  readonly rect: PdfRect;
  readonly href?: string;
  readonly targetPage?: number;
  readonly contents?: string;
  readonly author?: string;
  readonly hidden?: boolean;
  readonly printable?: boolean;
  readonly noView?: boolean;
  readonly fieldName?: string;
  readonly fieldType?: 'text' | 'checkbox' | 'radio' | 'choice' | 'signature' | 'button';
  readonly fieldValue?: string;
  readonly readOnly?: boolean;
  /** Text alignment from the inherited `/Q` (widget → `/Parent` → `/AcroForm`); only set for widgets. */
  readonly textAlign?: 'left' | 'center' | 'right';
  /** `/MK /BC` border colour as `#rrggbb` (gray, RGB or CMYK components). */
  readonly borderColor?: string;
  /** `/MK /BG` background colour as `#rrggbb` (gray, RGB or CMYK components). */
  readonly backgroundColor?: string;
  /** Inherited `/MaxLen` when a positive integer. */
  readonly maxLen?: number;
  /** Comb text field: Comb flag set, `/MaxLen` > 0, and Multiline / Password / FileSelect clear. */
  readonly comb?: boolean;
  /** Text field `/Ff` Multiline flag. */
  readonly multiline?: boolean;
  /** Declarative `AFSimple_Calculate` formula parsed without JS eval (ISO 32000-1 §12.7.5.2). */
  readonly simpleCalc?: {
    readonly op: 'SUM' | 'AVG' | 'PRD' | 'MIN' | 'MAX';
    readonly sources: readonly string[];
  };
  /** Locked by a PDF `/FieldMDP` signature transform dictionary. */
  readonly lockedBySignature?: boolean;
  /** Text field `/Ff` Password flag. */
  readonly password?: boolean;
  /** Indirect PDF object number of the widget annotation (used for lossless incremental form saving). */
  readonly objectNumber?: number;
  /** Non-`/Off` appearance state name for checkboxes and radio buttons (from `/AP /N`, e.g. `Yes`, `1`). */
  readonly onValue?: string;
  /** Selectable option labels from `/Opt` for `/FT /Ch` choice fields. */
  readonly options?: readonly string[];
  /** Author `/TU` tooltip/accessible name (inherited from `/Parent` per ISO 32000-1 §12.7.3.1). */
  readonly tuLabel?: string;
  /** Spatially inferred accessible label when author `/TU` (`contents`) is absent. */
  readonly inferredLabel?: string;
}

export interface PdfInferredFigure {
  readonly id: string;
  readonly kind: 'chart' | 'diagram' | 'figure';
  readonly rect: PdfRect;
  readonly caption?: string;
  /** Explicitly prefixed inferential description for assistive technology (e.g. "Inferred bar chart: ..."). */
  readonly summary: string;
  /** Boxed text listing: text one line per row (indent / blank lines kept); Reader renders it preformatted. */
  readonly textLines?: readonly string[];
  /** Diagram node labels, one per node (Reader renders a list instead of a run-on sentence). */
  readonly nodes?: readonly string[];
  /** Reading-order slot in `PdfPage.blocks` when the figure belongs inline (Reader mode). */
  readonly blockIndex?: number;
}

export interface PdfA11yInferenceSummary {
  readonly source: 'struct-tree' | 'inferred' | 'hybrid';
  readonly multiColumnPages: number;
  readonly artifactsFiltered: number;
  readonly headingsInferred?: number;
  readonly tablesInferred?: number;
  readonly footnotesInferred?: number;
  readonly listsInferred: number;
  readonly codeBlocksInferred: number;
  readonly formLabelsInferred: number;
  readonly figuresInferred: number;
  /**
   * Present only when the learned line-role model was applied on top of the heuristics for this document
   * (hybrid policy). Absent => pure heuristic structure (model not loaded, killed, failed, or document tagged).
   */
  readonly lineRoleModel?: {
    /** Which model produced the roles: the default GBDT (`'gbdt'`, absent in old documents) or the opt-in sequence model. */
    readonly kind?: 'gbdt' | 'sequence';
    /** Set when the sequence model was requested but failed for this document and the GBDT ran instead. */
    readonly fellBackFromSequence?: string;
    readonly modelVersion: string;
    readonly releaseTag?: string;
    readonly sha256?: string;
    readonly linesChanged: number;
    readonly headingsPromoted: number;
    readonly headingsDemoted: number;
    readonly headingsReleveled: number;
    /** Wall-clock milliseconds spent scoring + applying the model for this document. */
    readonly scoringMs: number;
  };
}

export interface PdfOutlineItem {
  readonly title: string;
  readonly targetPage?: number;
  readonly href?: string;
  readonly children: readonly PdfOutlineItem[];
}

export interface PdfOcgEntry {
  readonly id: string;
  readonly name: string;
  readonly visible: boolean;
}

export interface PdfSignatureInfo {
  readonly name?: string;
  readonly reason?: string;
  readonly location?: string;
  readonly byteRangeValid: boolean;
  readonly docMdpP?: 1 | 2 | 3;
  /** Cryptographic digest verification over `/ByteRange` via local WASM CMS verifier. */
  readonly cryptoStatus?: 'intact' | 'modified' | 'unverified' | 'unsupported';
  /** Hash algorithm OID/name from CMS `SignerInfo` (e.g. `SHA-256`, `SHA-384`, `SHA-512`). */
  readonly digestAlgorithm?: string;
  /** Parsed X.509 signer Common Name / Subject from embedded CMS certificate. */
  readonly signerSubject?: string;
  /** Parsed X.509 issuer Common Name / Subject from embedded CMS certificate. */
  readonly issuerSubject?: string;
  /** Whether the signed messageDigest matched the actual PDF byte ranges (independent of CA trust). */
  readonly digestMatches?: boolean;
  /** Signature `/SubFilter` (e.g. `adbe.pkcs7.detached`, `ETSI.CAdES.detached`, `ETSI.RFC3161`). */
  readonly subFilter?: string;
  /** True when `/SubFilter` is `ETSI.RFC3161` (PAdES DocTimeStamp). */
  readonly isDocTimeStamp?: boolean;
  /** True when `/ByteRange` covers the entire PDF up to EOF (no trailing incremental update). */
  readonly coversFullFile?: boolean;
  /** True when an incremental update after `/ByteRange` modifies page/annotation objects (shadow-attack signal). */
  readonly shadowAttackRisk?: boolean;
  /** Parsed `/FieldMDP` transform parameters restricting edits on locked fields. */
  readonly fieldMdp?: {
    readonly action: 'All' | 'Include' | 'Exclude';
    readonly fields: readonly string[];
  };
  /** Uppercase SHA-1 hex digest of raw `/Contents` DER used to match `/DSS /VRI/<KEY>`. */
  readonly vriKeySha1?: string;
  /** PAdES `/DSS` / `/VRI` long-term validation metadata when present in the catalog. */
  readonly ltv?: {
    readonly dssPresent: boolean;
    readonly hasLtvMaterial: boolean;
    readonly certCount: number;
    readonly ocspCount: number;
    readonly crlCount: number;
    readonly vriCount: number;
    readonly vriMatched?: boolean;
    readonly vriTimestamp?: string;
    readonly hasTimestampToken?: boolean;
  };
}

export interface PdfPermissions {
  readonly print: boolean;
  readonly modify: boolean;
  readonly copy: boolean;
  readonly annotate: boolean;
  readonly fillForms: boolean;
  readonly accessibility: boolean;
  readonly assemble: boolean;
  readonly highQualityPrint: boolean;
}

export interface PdfEncryptionInfo {
  readonly v: number;
  readonly r: number;
  readonly cipher: 'RC4' | 'AES-128' | 'AES-256' | 'None';
  readonly encryptMetadata: boolean;
}

/** One list item inside a {@link PdfPageSemanticBlock} of kind `'list'`. */
export interface PdfPageSemanticListItem {
  /** Top-down page-point bounding box of the item. */
  readonly bbox: PdfRect;
  /** Indices into `PdfPage.textSpans` that make up this item. */
  readonly spanIndices: readonly number[];
}

/** One cell of a {@link PdfPageSemanticBlock} of kind `'table'`. */
export interface PdfPageSemanticTableCell {
  /** Top-down page-point bounding box of the cell (non-overlapping with every other cell of the table). */
  readonly bbox: PdfRect;
  /** Indices into `PdfPage.textSpans` that sit in this cell (may be empty for blank cells). */
  readonly spanIndices: readonly number[];
  /** `true` for `<th>`-like cells (`columnheader` / `rowheader`). */
  readonly isHeader: boolean;
  /** Header scope; `'row'` makes the cell a `rowheader`, otherwise a header is a `columnheader`. */
  readonly scope?: 'col' | 'row';
  /** 0-based grid row of the cell's top edge (accounts for `rowSpan` cells from earlier rows). */
  readonly rowIndex: number;
  /** 0-based grid column of the cell's left edge (accounts for `rowSpan` cells from earlier rows). */
  readonly colIndex: number;
  readonly colSpan?: number;
  readonly rowSpan?: number;
}

/** One row of a {@link PdfPageSemanticBlock} of kind `'table'`. */
export interface PdfPageSemanticTableRow {
  /** Union of the row's cell boxes. */
  readonly bbox: PdfRect;
  readonly isHeaderRow: boolean;
  readonly cells: readonly PdfPageSemanticTableCell[];
}

/**
 * Semantic structure for Pages mode (fixed layout): which `PdfPage.textSpans` form a heading, paragraph, list,
 * blockquote, footnote or table. The renderer wraps the real `.odv-pdf-span` elements in absolutely positioned
 * semantic elements at `bbox` so painted pixels stay identical while assistive tech gets real document structure.
 *
 * `kind: 'table'` is only emitted past a high-precision gate (author-tagged, or ruled / high-confidence inferred
 * grids of at least 2 × 2 cells with valid, non-overlapping cell boxes) so ordinary multi-column prose is never
 * mistaken for a table.
 */
export interface PdfPageSemanticBlock {
  readonly kind: 'heading' | 'paragraph' | 'list' | 'blockquote' | 'footnote' | 'table';
  /** Heading level (`kind === 'heading'`). */
  readonly level?: 1 | 2 | 3 | 4 | 5 | 6;
  /** `true` for `<ol>` (`kind === 'list'`). */
  readonly ordered?: boolean;
  /** First number of an ordered list. */
  readonly start?: number;
  /** Top-down page-point bounding box of the block. */
  readonly bbox: PdfRect;
  /** Indices into `PdfPage.textSpans` (for lists: the union of all item spans). */
  readonly spanIndices: readonly number[];
  /** List items (`kind === 'list'` only). */
  readonly items?: readonly PdfPageSemanticListItem[];
  /** Table rows (`kind === 'table'` only). `spanIndices` is the union of every cell's spans. */
  readonly rows?: readonly PdfPageSemanticTableRow[];
  /** Total grid rows (`aria-rowcount`) of a `'table'`. */
  readonly rowCount?: number;
  /** Total grid columns (`aria-colcount`) of a `'table'`. */
  readonly colCount?: number;
  /** Optional visible caption text of a `'table'` (used as its accessible name). */
  readonly caption?: string;
  /** `'struct-tree'` when author-tagged, otherwise `'inferred'`. */
  readonly source: 'struct-tree' | 'inferred';
}

/**
 * A display (block) math expression inferred from scattered glyph fragments on a PDF page. In Pages mode the
 * renderer emits a zero-ink `role="math"` landmark at `bbox` and hides the raw fragments in `spanIndices` from
 * assistive tech (they stay painted and selectable).
 */
export interface PdfInferredMath {
  readonly id: string;
  /** Top-down page-point bounding box. */
  readonly bbox: PdfRect;
  /** Indices into `PdfPage.textSpans` that make up the raw equation glyphs. */
  readonly spanIndices: readonly number[];
  /** Spoken form, e.g. "x squared plus y squared equals z squared". */
  readonly ariaLabel: string;
  /** Presentation MathML for the expression. */
  readonly mathml?: string;
  readonly confidence: number;
}

export interface PdfPage {
  readonly pageNumber: number;
  /** Visible width in pt after CropBox clamping, `/Rotate` and `/UserUnit`. */
  readonly widthPt: number;
  readonly heightPt: number;
  readonly mediaBox: PdfRect;
  readonly cropBox: PdfRect;
  readonly rotateDeg: 0 | 90 | 180 | 270;
  readonly userUnit: number;
  readonly label?: string;
  readonly transition?: string;
  /** ISO 32000-1 §12.5.2 `/Tabs` annotation focus traversal order for this page. */
  readonly tabOrder?: 'R' | 'C' | 'S' | 'A' | 'W';
  readonly textSpans: readonly PdfTextSpan[];
  readonly paths: readonly PdfPathOp[];
  readonly images: readonly PdfImagePlacement[];
  readonly annotations: readonly PdfAnnotation[];
  /** Reading-order paragraphs reconstructed from `textSpans` (reflow, search, export). */
  readonly blocks: readonly BlockNode[];
  readonly inferredFigures?: readonly PdfInferredFigure[];
  readonly inferredArtifactCount?: number;
  /** Unified reading-order indices into `textSpans` produced by `@office-document-viewer/pdf-a11y`. */
  readonly spanOrder?: readonly number[];
  /** Indices into `textSpans` for running headers / footers / page numbers (hidden from assistive tech in Pages mode). */
  readonly artifactSpanIndices?: readonly number[];
  /** Semantic blocks over `textSpans` for Pages-mode wrappers (headings, paragraphs, lists, footnotes, tables). */
  readonly pageSemantics?: readonly PdfPageSemanticBlock[];
  /** Display math landmarks inferred from scattered equation glyphs (Pages mode `role="math"`). */
  readonly inferredMath?: readonly PdfInferredMath[];
}

/** Fixed-layout PDF (ISO 32000-1 / 32000-2) or OpenXPS / XPS 1.0 (ECMA-388) document. */
export interface PdfDocumentIR extends BaseDocumentIR {
  readonly kind: 'pdf';
  readonly format: 'pdf' | 'oxps';
  /** Present when `format === 'oxps'`: distinguishes ECMA-388 OpenXPS 1.0 from Microsoft XPS 1.0. */
  readonly oxpsVariant?: 'oxps-1.0' | 'xps-1.0';
  readonly pdfVersion: string;
  readonly linearized?: boolean;
  readonly tagged?: boolean;
  readonly pages: readonly PdfPage[];
  readonly outlines?: readonly PdfOutlineItem[];
  readonly permissions?: PdfPermissions;
  readonly encryption?: PdfEncryptionInfo;
  readonly ocgs?: readonly PdfOcgEntry[];
  readonly signatures?: readonly PdfSignatureInfo[];
  readonly a11yInference?: PdfA11yInferenceSummary;
  /** AcroForm `/CO` field calculation order (fully-qualified field names). */
  readonly calcOrder?: readonly string[];
  /** True when the PDF carries a dynamic `/AcroForm /XFA` stub form. */
  readonly hasDynamicXfa?: boolean;
  /** Declared archival / accessibility / print-exchange profile claims from XMP & `/OutputIntents`. */
  readonly pdfProfiles?: {
    readonly pdfA?: string;
    readonly pdfUA?: string;
    readonly pdfX?: string;
  };
}

export type OfficeDocumentIR = FlowDocumentIR | PresentationIR | PdfDocumentIR;
