import type { Archive } from '../../archive/zip.js';
import { DiagnosticCollector } from '../../diagnostics.js';
import type {
  AssetEntry,
  BlockNode,
  CommentEntry,
  FootnoteEntry,
  InlineNode,
  ListItemMeta,
} from '../../ir/types.js';
import { ScriptDetector } from '../../text/scripts.js';
import { getAttr, type XmlElement } from '../../xml/parser.js';
import { ODF_NS } from './ns.js';
import type { ListLevelDef, OdfStyleSheet, StyleScope } from './styles.js';
import type { OdfCheckboxState } from '../ooxml/formControls.js';

export const LOEXT_NS = 'urn:org:documentfoundation:names:experimental:office:xmlns:loext:1.0';

export type OdfFormDef =
  | {
      readonly kind: 'checkbox';
      readonly tristate: boolean;
      readonly currentState: OdfCheckboxState | null;
      readonly defaultState: OdfCheckboxState | null;
      readonly label?: string;
    }
  | {
      readonly kind: 'radio';
      readonly checked: boolean;
      readonly label?: string;
    }
  | {
      readonly kind: 'listbox';
      readonly options: readonly string[];
      readonly resultIdx: number | null | undefined;
      readonly defaultIdx: number | null | undefined;
    }
  | {
      readonly kind: 'combobox';
      readonly options: readonly string[];
      readonly selectedText?: string;
    }
  | {
      readonly kind: 'text';
      readonly currentValue: string | null;
      readonly defaultValue: string | null;
      readonly maxLength?: number | null;
    };

export const MAX_REPEAT = 1000;
export const MAX_SPACES = 10_000;
export const MAX_TABLE_CELLS = 200_000;
export const MAX_BLOCK_DEPTH = 64;

export interface OdfTrackedChange {
  readonly kind: 'ins' | 'del';
  readonly author?: string;
  readonly date?: string;
  readonly deletedText?: string;
}

export interface OdtCtx {
  readonly archive: Archive;
  readonly styles: OdfStyleSheet;
  readonly diag: DiagnosticCollector;
  readonly assets: Record<string, AssetEntry>;
  readonly footnotes: Record<string, FootnoteEntry>;
  readonly comments: Record<string, CommentEntry>;
  readonly trackedChanges: Map<string, OdfTrackedChange>;
  readonly activeChanges: string[];
  readonly activeAnnotations: string[];
  readonly annotationEndNames: ReadonlySet<string>;
  readonly formControls: ReadonlyMap<string, OdfFormDef>;
  readonly counters: { footnote: number; endnote: number; list: number; comment: number; inlineImage: number };
  readonly lists: Map<string, number[]>;
  readonly lastListByStyle: Map<string, string>;
  readonly outlineCounters: number[];
  readonly variables: Map<string, string>;
  tableCellBudget: number;
  part: string;
  scope: StyleScope;
  /** Blocks that must follow the paragraph currently being built (text boxes, shapes). */
  hoist: BlockNode[] | undefined;
  noteDepth: number;
  depth: number;
  /** `fo:break-after="page"` from the previous block; consumed by the next block or flushed as a page break. */
  pendingPageBreak: boolean;
  /** TOC, index, and bibliography metadata captured while the cached index body is rendered. */
  readonly indexCatalog: OdfIndexCatalogMutable;
}

export interface OdfTocEntryTemplate {
  readonly outlineLevel?: number;
  readonly styleName?: string;
  readonly tokens: readonly string[];
}

export interface OdfIndexSourceMeta {
  readonly outlineLevel?: number;
  readonly useOutlineLevel?: boolean;
  readonly useIndexMarks?: boolean;
  readonly useIndexSourceStyles?: boolean;
  readonly indexScope?: string;
  readonly titleTemplate?: string;
  readonly entryTemplates?: readonly OdfTocEntryTemplate[];
  readonly ignoreCase?: boolean;
  readonly combineEntries?: boolean;
  readonly combineEntriesWithDash?: boolean;
  readonly combineEntriesWithPp?: boolean;
  readonly alphabeticalSeparators?: boolean;
  readonly sortByPosition?: boolean;
}

export interface OdfIndexRecord {
  readonly kind: string;
  readonly name?: string;
  readonly protected: boolean;
  readonly hasIndexBody: boolean;
  readonly indexBodyEmpty: boolean;
  readonly source?: OdfIndexSourceMeta;
}

export interface OdfBibliographyMarkMeta {
  readonly type?: string;
  readonly identifier?: string;
  readonly author?: string;
  readonly title?: string;
  readonly year?: string;
  readonly isbn?: string;
  readonly url?: string;
  readonly text: string;
}

export interface OdfBibliographyConfiguration {
  readonly prefix?: string;
  readonly suffix?: string;
  readonly numberedEntries?: boolean;
  readonly sortByPosition?: boolean;
  readonly language?: string;
  readonly country?: string;
  readonly sortKeys: readonly { readonly key: string; readonly ascending: boolean }[];
}

export interface OdfIndexCatalog {
  readonly indexes: readonly OdfIndexRecord[];
  readonly bibliographyMarks: readonly OdfBibliographyMarkMeta[];
  readonly bibliographyConfiguration?: OdfBibliographyConfiguration;
}

interface OdfIndexCatalogMutable {
  indexes: OdfIndexRecord[];
  bibliographyMarks: OdfBibliographyMarkMeta[];
  bibliographyConfiguration?: OdfBibliographyConfiguration;
}

export function emptyIndexCatalog(): OdfIndexCatalogMutable {
  return { indexes: [], bibliographyMarks: [] };
}

export interface ListFrame {
  readonly listId: string;
  readonly styleName: string | undefined;
  readonly level: number;
}

export interface ParagraphOptions {
  readonly heading?: boolean;
  readonly list: { readonly meta: ListItemMeta; readonly level: ListLevelDef | undefined } | undefined;
}

export interface InlineState {
  lastSpace: boolean;
}

export type ParseBlocksFn = (parent: XmlElement, ctx: OdtCtx, out: BlockNode[], list: ListFrame | undefined) => void;
export type ParseBlockElementFn = (el: XmlElement, ctx: OdtCtx, out: BlockNode[], list: ListFrame | undefined) => void;
export type BuildParagraphFn = (el: XmlElement, ctx: OdtCtx, opts: ParagraphOptions) => BlockNode[];

export const tx = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.text, name);
export const tb = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.table, name);
export const dr = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.draw, name);
export const sv = (el: XmlElement | undefined, name: string): string | undefined => getAttr(el, ODF_NS.svg, name);

export function repeatCount(v: string | undefined, cap = MAX_REPEAT): number {
  const n = Number.parseInt(v ?? '1', 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, cap) : 1;
}

export function intAttr(v: string | undefined): number {
  const n = Number.parseInt(v ?? '1', 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_REPEAT) : 1;
}

export function odfBool(value: string | undefined): boolean | undefined {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return undefined;
}

export function collectText(blocks: readonly BlockNode[] | undefined, detector: ScriptDetector): void {
  if (blocks === undefined) return;
  const inline = (nodes: readonly InlineNode[]): void => {
    for (const n of nodes) {
      if (n.kind === 'text') detector.add(n.text);
      else if (n.kind === 'hyperlink') inline(n.children);
      else if (n.kind === 'field') detector.add(n.fallbackText);
    }
  };
  for (const b of blocks) {
    if (b.kind === 'paragraph') inline(b.children);
    else if (b.kind === 'table') {
      for (const row of b.rows) for (const cell of row.cells) collectText(cell.blocks, detector);
    }
  }
}
