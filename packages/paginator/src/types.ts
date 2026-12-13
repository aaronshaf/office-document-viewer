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
  readonly slices?: readonly PaginatedSectionSlice[];
}

export interface PaginatedDocumentIR {
  readonly source: FlowDocumentIR;
  readonly pages: readonly PaginatedPage[];
}
