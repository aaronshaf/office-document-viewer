import type { Archive } from '../../archive/zip.js';
import type { RelationshipSet } from '../../archive/opc.js';
import type { DiagnosticCollector } from '../../diagnostics.js';
import type { AssetEntry, BlockNode, InlineNode, RunStyle } from '../../ir/types.js';
import type { Theme } from '../ooxml/theme.js';
import type { NumberingState } from './numbering.js';
import type { StyleSheet, TableLayer } from './styles.js';

export interface FieldFrame {
  instr: string;
  phase: 'instr' | 'result';
  kind: 'page' | 'numpages' | 'date' | 'hyperlink' | 'xref' | 'docprop' | 'seq' | 'symbol' | 'if' | 'other';
  /** Result nodes captured instead of emitted (page/numpages/date/hyperlink fields). */
  swallowed: InlineNode[];
  href?: string;
  tooltip?: string;
  /** Style of the run holding the `begin` field character: used for text synthesised when Word cached no result. */
  style?: RunStyle;
}

/**
 * Document properties that `TITLE` / `AUTHOR` / `SUBJECT` / `KEYWORDS` / `DOCPROPERTY` / `CREATEDATE` / `SAVEDATE` fields display:
 * the core properties (`docProps/core.xml`) plus the custom ones (`docProps/custom.xml`).
 */
export interface DocumentProperties {
  readonly title?: string | undefined;
  readonly author?: string | undefined;
  readonly subject?: string | undefined;
  readonly keywords?: string | undefined;
  /** `dc:description` (Word's "Comments"). */
  readonly comments?: string | undefined;
  /** `dcterms:created`, as stored (ISO 8601). */
  readonly createdAt?: string | undefined;
  /** `dcterms:modified`, as stored (ISO 8601). */
  readonly modifiedAt?: string | undefined;
  /** `docProps/custom.xml` properties by (original-case) name; look names up case-insensitively. */
  readonly custom?: Readonly<Record<string, string>> | undefined;
}

export interface DocxCounters {
  footnote: number;
  endnote: number;
  paragraph: number;
  /** Zero-based index of the body section being parsed (incremented at every section break). */
  section: number;
  /** Footnote / endnote references seen since the current section began (for `numRestart="eachSect"`). */
  footnoteInSection: number;
  endnoteInSection: number;
}

/** `w:footnotePr` / `w:endnotePr` numbering and positioning properties (§17.11). */
export interface NoteNumbering {
  /** `w:pos/@w:val` (`ST_FtnPos`, §17.11.21): `pageBottom` (default) or `beneathText`. */
  pos?: 'pageBottom' | 'beneathText';
  /** `w:numFmt/@w:val` (`ST_NumberFormat`). */
  numFmt?: string;
  /** `w:numStart/@w:val`. */
  numStart?: number;
  /** `w:numRestart/@w:val`. */
  numRestart?: 'continuous' | 'eachSect' | 'eachPage';
}

export interface NoteProps {
  footnote: NoteNumbering;
  endnote: NoteNumbering;
}

/** Document-wide (`word/settings.xml`) note numbering plus per-section (`w:sectPr`) overrides, indexed by section. */
export interface NoteSettings {
  readonly document: NoteProps;
  readonly sections: readonly NoteProps[];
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
  /** Namespace URIs declared `mc:Ignorable` on the root element: their unknown elements are dropped silently. */
  ignorableNamespaces?: ReadonlySet<string>;
  /** Footnote / endnote numbering settings (document defaults and per-section overrides). */
  noteSettings?: NoteSettings;
  /** Core properties resolved by `TITLE` / `AUTHOR` / `SUBJECT` / `KEYWORDS` fields without cached text. */
  documentProperties?: DocumentProperties;
  /** Document-wide `SEQ` counters keyed by lower-cased sequence identifier (shared by every part). */
  seqCounters?: Map<string, number>;
}

/** `true` when `ns` is an `mc:Ignorable` extension namespace of the document. */
export function isIgnorableNamespace(ctx: DocxContext, ns: string | null): boolean {
  return ns !== null && ctx.ignorableNamespaces?.has(ns) === true;
}

/** Derives a context for another part (header, footer, footnotes) sharing all global state. */
export function withPart(ctx: DocxContext, partPath: string, rels: RelationshipSet): DocxContext {
  const { hoist: _hoist, ...base } = ctx;
  return { ...base, partPath, rels, table: undefined, fieldStack: [], activeCommentIds: new Set<string>() };
}
