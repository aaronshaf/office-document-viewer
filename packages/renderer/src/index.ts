import type { OfficeDocumentIR } from '@office-document-viewer/core';
import { createHeuristicMeasureAdapter, paginateDocument } from '@office-document-viewer/paginator';

import { AssetRegistry } from './assets.js';
import { getBaseStylesheet } from './css.js';
import { loadEmbeddedFonts } from './fonts.js';
import {
  type OutlineItem,
  type RenderHtmlResult,
  type RenderMode,
  type RenderOptions,
  renderDocumentToHtml,
} from './html.js';

export type { OdvTheme } from './css.js';
export { getBaseStylesheet } from './css.js';
export { renderChartToSvg } from './chart.js';
export { AssetRegistry } from './assets.js';
export type { UrlAdapter } from './assets.js';
export {
  buildFontPlan,
  loadEmbeddedFonts,
  resolveFontStack,
  resolveFontStackFromDescriptor,
} from './fonts.js';
export type { FontFaceFactory, FontLoadCleanup, FontPlanEntry, FontPlanSource } from './fonts.js';
export {
  type OutlineItem,
  type RenderHtmlResult,
  type RenderMode,
  type RenderOptions,
  renderDocumentToHtml,
};

export interface RenderHandle {
  readonly outline: readonly OutlineItem[];
  dispose(): void;
}

const STYLE_MARKER = 'data-odv-styles';

function modeRootClass(mode: RenderMode): string {
  switch (mode) {
    case 'page-sheet':
      return 'odv-mode-page-sheet';
    case 'paginated':
      return 'odv-mode-paginated';
    case 'reflow':
      return 'odv-mode-reflow';
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}

function createDocumentId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `odv-doc-${crypto.randomUUID()}`;
  }
  return `odv-doc-${String(Date.now())}`;
}

/**
 * Mounts a document into a DOM container with styles, assets, and embedded fonts.
 */
export function mountDocument(
  container: HTMLElement,
  doc: OfficeDocumentIR,
  options: RenderOptions = {},
): RenderHandle {
  const registry = new AssetRegistry();
  const docId = createDocumentId();
  const assetUrls = registry.acquireDocument(docId, doc.assets);

  const mode = options.mode ?? 'reflow';
  const theme = options.theme ?? (options.highContrast ? 'high-contrast' : 'light');

  ensureBaseStylesInjected(theme);

  const paginated =
    options.paginated ??
    (mode === 'paginated' && doc.kind === 'flow'
      ? paginateDocument(doc, createHeuristicMeasureAdapter())
      : undefined);

  const renderOpts: RenderOptions = {
    ...options,
    mode,
    theme,
    assetUrls,
    ...(paginated !== undefined ? { paginated } : {}),
  };

  const { html, outline } = renderDocumentToHtml(doc, renderOpts);

  container.classList.add('odv-root', modeRootClass(mode));
  container.innerHTML = html;

  const fontCleanup = loadEmbeddedFonts(doc);

  return {
    outline,
    dispose(): void {
      fontCleanup();
      registry.releaseDocument(docId);
      container.replaceChildren();
      container.classList.remove('odv-root', modeRootClass(mode));
    },
  };
}

function ensureBaseStylesInjected(theme: Parameters<typeof getBaseStylesheet>[0]): void {
  if (typeof document === 'undefined') {
    return;
  }
  const existing = document.querySelector<HTMLStyleElement>(`style[${STYLE_MARKER}]`);
  if (existing !== null) {
    existing.textContent = getBaseStylesheet(theme);
    return;
  }
  const styleEl = document.createElement('style');
  styleEl.setAttribute(STYLE_MARKER, '');
  styleEl.textContent = getBaseStylesheet(theme);
  document.head.appendChild(styleEl);
}