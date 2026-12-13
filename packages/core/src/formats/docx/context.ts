import type { Archive } from '../../archive/zip.js';
import type { RelationshipSet } from '../../archive/opc.js';
import type { DiagnosticCollector } from '../../diagnostics.js';
import type { AssetEntry, BlockNode, InlineNode } from '../../ir/types.js';
import type { Theme } from '../ooxml/theme.js';
import type { NumberingState } from './numbering.js';
import type { StyleSheet, TableLayer } from './styles.js';

export interface FieldFrame {
  instr: string;
  phase: 'instr' | 'result';
  kind: 'page' | 'numpages' | 'date' | 'hyperlink' | 'xref' | 'other';
  /** Result nodes captured instead of emitted (page/numpages/date/hyperlink fields). */
  swallowed: InlineNode[];
  href?: string;
  tooltip?: string;
}

export interface DocxCounters {
  footnote: number;
  endnote: number;
  paragraph: number;
}

export interface DocxContext {
  readonly archive: Archive;
  readonly theme: Theme | undefined;
  readonly styles: StyleSheet;
  readonly numbering: NumberingState;
  readonly diagnostics: DiagnosticCollector;
  readonly assets: Record<string, AssetEntry>;
  readonly counters: DocxCounters;
  readonly headerFooterCache: Map<string, BlockNode[]>;
  /** Path of the part currently being parsed (for diagnostics and relationship resolution). */
  readonly partPath: string;
  /** Relationships of the current part. */
  readonly rels: RelationshipSet;
  /** Active table layer (table style + conditional formatting) for the cell being parsed. */
  table: TableLayer | undefined;
  /** Open complex fields; reset per part. */
  fieldStack: FieldFrame[];
  /** Blocks hoisted from text boxes in the paragraph currently being parsed. */
  hoist?: BlockNode[];
  /** Nesting depth for text box extraction (guards infinite recursion). */
  textboxDepth?: number;
  /** Ids of comments whose range is currently open (ranges may span paragraphs). */
  readonly activeCommentIds: Set<string>;
}

/** Derives a context for another part (header, footer, footnotes) sharing all global state. */
export function withPart(ctx: DocxContext, partPath: string, rels: RelationshipSet): DocxContext {
  const { hoist: _hoist, ...base } = ctx;
  return { ...base, partPath, rels, table: undefined, fieldStack: [], activeCommentIds: new Set<string>() };
}
