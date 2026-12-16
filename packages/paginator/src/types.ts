import type {
  BlockNode,
  FlowDocumentIR,
  PageSetup,
  ParagraphBlock,
  TableRow,
} from '@office-document-viewer/core';

export interface LineHeightContext {
  readonly lineGridPitchPt?: number;
  readonly noLeading?: boolean;
  /** When true, trim extra auto line-spacing above the first line (ECMA-376 compat flags). */
  readonly suppressTopAutoLeading?: boolean;
  /** Source format (`docx` / `odt` / …) so spacing collapse can follow the right spec. */
  readonly documentFormat?: string;
  readonly defaultFontSizePt?: number;
  /** Section column count. Multi-column DOCX body runs without `w:sz` use 10pt. */
  readonly columns?: number;
}

export interface MeasureAdapter {
  measureBlockHeightPt(block: BlockNode, availableWidthPt: number, ctx?: LineHeightContext): number;
  measureParagraphLineHeightsPt(
    paragraph: ParagraphBlock,
    availableWidthPt: number,
    ctx?: LineHeightContext,
  ): readonly number[];
  measureTableRowHeightPt(
    row: TableRow,
    columnWidthsPt: readonly number[],
    ctx?: LineHeightContext,
  ): number;
  /**
   * Plain-text start offset of each wrapped line, plus the paragraph's total plain-text
   * length as the last entry. Used to split at real wrap points instead of a proportional
   * character guess (mid-book pagination drift).
   */
  measureParagraphWrapOffsets?(
    paragraph: ParagraphBlock,
    availableWidthPt: number,
    ctx?: LineHeightContext,
  ): readonly number[];
}

export interface PaginatedSectionSlice {
  readonly sectionId: string;
  readonly pageSetup: PageSetup;
  readonly blocks: readonly BlockNode[];
  /**
   * When a multi-column slice (`columns > 1`) owns column-width footnotes (Word / LibreOffice
   * default for multi-column sections), marks the block index where Column 1 ends above the
   * footnote area and Columns 2..N begin full-height flow to the bottom margin.
   */
  readonly columnFootnoteSplitIndex?: number;
}

export interface PaginatedPage {
  readonly pageNumber: number;
  readonly totalPages: number;
  readonly sectionId: string;
  readonly pageSetup: PageSetup;
  readonly blocks: readonly BlockNode[];
  readonly footnoteIds: readonly string[];
  /** Footnote placement for this page (`w:footnotePr/w:pos`, §17.11.21). Defaults to `'pageBottom'`. */
  readonly footnotePosition?: 'pageBottom' | 'beneathText';
  /** Per-page restarted footnote markers (`noteId -> marker`) when `w:numRestart="eachPage"` is active. */
  readonly footnoteMarkers?: Readonly<Record<string, string>>;
  /** Present only when a footnote was split across pages, giving its exact blocks on this page. */
  readonly footnoteSlices?: Readonly<Record<string, readonly BlockNode[]>>;
  /** Present only when one or more footnotes on this page are continuations from the previous page. */
  readonly footnoteContinuedIds?: readonly string[];
  readonly slices?: readonly PaginatedSectionSlice[];
}

export interface PaginateOptions {
  /** Optional callback invoked as each page is finalized during incremental pagination. */
  readonly onPage?: ((page: PaginatedPage) => void) | undefined;
  /**
   * ECMA-376 Part 1 §17.6.22 / §17.18.77: insert blank even/odd verso sheets so the next
   * section starts on the requested parity. Default `true` (print / duplex).
   *
   * LibreOffice Writer PDF export omits these automatic placeholders unless
   * `ExportPlaceholders` is on. Screen mode should pass `false`: skip physical blank
   * sheets while still advancing logical `pageNumber` (PAGE fields / running headers).
   */
  readonly insertDuplexBlankPages?: boolean;
}

export interface PaginatedDocumentIR {
  readonly source: FlowDocumentIR;
  readonly pages: readonly PaginatedPage[];
  /** Number of pages carrying content (`page.blocks.length > 0`), excluding blank duplex parity pages. */
  readonly contentPageCount?: number;
}
