import type { FontDescriptor, OfficeDocumentIR, PageSetup, TabStop } from '@office-document-viewer/core';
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
  readonly assetUrls: ReadonlyMap<string, string>;
  readonly fonts: readonly FontDescriptor[];
  readonly theme: OdvTheme;
  readonly showMarkup: boolean;
  pageNumber?: number;
  totalPages?: number;
  /** §17.6.12 `pgNumType/@fmt` of the enclosing section, applied to PAGE / NUMPAGES field results. */
  pageNumberFormat?: string | undefined;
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
}

export function createContext(
  doc: OfficeDocumentIR,
  options: RenderOptions,
  theme: OdvTheme,
): RenderContext {
  return {
    assetUrls: options.assetUrls ?? new Map(),
    fonts: options.fonts ?? doc.fonts,
    theme,
    showMarkup: options.showMarkup ?? false,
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
  };
}

/** Scopes a context to one section so its §17.6.12 page-number format applies to PAGE / NUMPAGES fields. */
export function withSectionPageNumberFormat(outerCtx: RenderContext, pageSetup: PageSetup): RenderContext {
  return { ...outerCtx, pageNumberFormat: pageSetup.pageNumberFormat };
}
