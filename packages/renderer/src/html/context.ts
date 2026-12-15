import type { AssetEntry, FontDescriptor, OfficeDocumentIR, PageSetup, RevisionViewMode, TabStop } from '@office-document-viewer/core';
import type { PaginatedDocumentIR } from '@office-document-viewer/paginator';

import type { OdvTheme } from '../css.js';

export type RenderMode = 'reflow' | 'page-sheet' | 'paginated';

export interface OutlineItem {
  readonly id: string;
  readonly level: 1 | 2 | 3 | 4 | 5 | 6;
  readonly text: string;
}

export interface RenderOptions {
  readonly mode?: RenderMode;
  readonly theme?: OdvTheme;
  readonly highContrast?: boolean;
  readonly showMarkup?: boolean;
  /** Tracked-change display mode: `'final'` (default), `'all-markup'`, or `'original'`. Overrides `showMarkup`. */
  readonly revisionMode?: RevisionViewMode;
  readonly assetUrls?: ReadonlyMap<string, string>;
  readonly paginated?: PaginatedDocumentIR;
  readonly fonts?: readonly FontDescriptor[];
  readonly measureMode?: 'auto' | 'dom' | 'heuristic';
  readonly embedFontFaceCss?: boolean;
}

export interface RenderHtmlResult {
  readonly html: string;
  readonly css: string;
  readonly outline: readonly OutlineItem[];
}

export interface RenderContext {
  readonly mode: RenderMode;
  readonly assetUrls: ReadonlyMap<string, string>;
  readonly assets: Readonly<Record<string, AssetEntry>>;
  readonly fonts: readonly FontDescriptor[];
  readonly theme: OdvTheme;
  readonly showMarkup: boolean;
  readonly revisionMode: RevisionViewMode;
  pageNumber?: number;
  totalPages?: number;
  /** §17.6.12 `pgNumType/@fmt` of the enclosing section, applied to PAGE / NUMPAGES field results. */
  pageNumberFormat?: string | undefined;
  /** Per-page restarted footnote markers (`noteId -> marker`) when `w:numRestart="eachPage"` is active. */
  pageFootnoteMarkers?: Readonly<Record<string, string>> | undefined;
  /** Occurrence counts of in-body note refs, used to mint unique `id="odv-fnref-…"` values. */
  seenNoteRefCounts?: Map<string, number>;
  /** Note ids present on the document (`Object.keys(doc.footnotes)`); dangling refs miss this set. */
  knownNoteIds?: ReadonlySet<string>;
  outline: OutlineItem[];
  headingSlugCounts: Map<string, number>;
  seenCommentRefs: Set<string>;
  paragraphTabStops?: readonly TabStop[];
  paragraphTabIndex: number;
  /** Table cell (or other block) with explicit light fill — dark text stays legible in dark theme. */
  containerHasLightBg: boolean;
  inlineContainerHasLightBg: boolean;
  lineNumbering?: PageSetup['lineNumbering'];
  lineNumberCounter: number;
  lineNumbersEnabled: boolean;
  bodyLineNumbersActive: boolean;
  inHeaderFooter: boolean;
  tableCellDepth: number;
  /** Monotonic count of tables rendered so far; yields deterministic header-cell ids (`t1-h0-0`). */
  tableCounter: number;
  /** `w:compat/w:noLeading`: drop OpenType OS/2 external leading (natural line factor → 1.0). */
  noLeading?: boolean;
  /** Active section `pageSetup.lineGridPitchPt` for body paragraph line-grid snapping. */
  lineGridPitchPt?: number;
}

export function createContext(
  doc: OfficeDocumentIR,
  options: RenderOptions,
  theme: OdvTheme,
): RenderContext {
  const revisionMode: RevisionViewMode = options.revisionMode ?? (options.showMarkup ? 'all-markup' : 'final');
  return {
    mode: options.mode ?? 'reflow',
    assetUrls: options.assetUrls ?? new Map(),
    assets: doc.assets,
    fonts: options.fonts ?? doc.fonts,
    theme,
    showMarkup: revisionMode === 'all-markup',
    revisionMode,
    outline: [],
    headingSlugCounts: new Map(),
    seenCommentRefs: new Set(),
    paragraphTabIndex: 0,
    containerHasLightBg: false,
    inlineContainerHasLightBg: false,
    lineNumberCounter: 0,
    lineNumbersEnabled: false,
    bodyLineNumbersActive: false,
    inHeaderFooter: false,
    tableCellDepth: 0,
    tableCounter: 0,
    ...(doc.kind === 'flow' && doc.compat?.noLeading === true ? { noLeading: true } : {}),
  };
}

/** Scopes a context to one section so its §17.6.12 page-number format applies to PAGE / NUMPAGES fields. */
export function withSectionPageNumberFormat(outerCtx: RenderContext, pageSetup: PageSetup): RenderContext {
  const scoped: RenderContext = {
    ...outerCtx,
    pageNumberFormat: pageSetup.pageNumberFormat,
  };
  if (pageSetup.lineGridPitchPt !== undefined) {
    scoped.lineGridPitchPt = pageSetup.lineGridPitchPt;
  } else {
    delete scoped.lineGridPitchPt;
  }
  // Keep the table counter shared with the outer context so ids stay unique across sections.
  Object.defineProperty(scoped, 'tableCounter', {
    get: () => outerCtx.tableCounter,
    set: (value: number) => {
      outerCtx.tableCounter = value;
    },
    enumerable: true,
    configurable: true,
  });
  return scoped;
}
