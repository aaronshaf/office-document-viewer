import type {
  BlockNode,
  FlowDocumentIR,
  PageSetup,
  ParagraphBlock,
  TableRow,
} from '@office-document-viewer/core';

export interface MeasureAdapter {
  measureBlockHeightPt(block: BlockNode, availableWidthPt: number): number;
  measureParagraphLineHeightsPt(
    paragraph: ParagraphBlock,
    availableWidthPt: number,
  ): readonly number[];
  measureTableRowHeightPt(row: TableRow, columnWidthsPt: readonly number[]): number;
}

export interface PaginatedSectionSlice {
  readonly sectionId: string;
  readonly pageSetup: PageSetup;
  readonly blocks: readonly BlockNode[];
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
  readonly slices?: readonly PaginatedSectionSlice[];
}

export interface PaginateOptions {
  /** Optional callback invoked as each page is finalized during incremental pagination. */
  readonly onPage?: ((page: PaginatedPage) => void) | undefined;
}

export interface PaginatedDocumentIR {
  readonly source: FlowDocumentIR;
  readonly pages: readonly PaginatedPage[];
  /** Number of pages carrying content (`page.blocks.length > 0`), excluding blank duplex parity pages. */
  readonly contentPageCount?: number;
}
