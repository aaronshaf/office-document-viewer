import type { FlowDocumentIR, OfficeDocumentIR } from '@office-document-viewer/core';
import {
  createDomMeasureAdapter,
  createHeuristicMeasureAdapter,
  paginateDocument,
} from '@office-document-viewer/paginator';

import { AssetRegistry } from './assets.js';
import { getBaseStylesheet } from './css.js';
import { loadEmbeddedFonts, loadEmbeddedFontsWithReady } from './fonts.js';
import { fitPdfTextLayerWidths } from './pdfHtml.js';
import { attachPdfSelectionStabilizer } from './pdfSelectionStability.js';
import {
  type OutlineItem,
  type RenderHtmlResult,
  type RenderMode,
  type RenderOptions,
  renderDocumentToHtml,
} from './html.js';

export type { OdvTheme } from './css.js';
export { exportSelfContainedHtml } from './exportHtml.js';
export type { ArchivalHtmlOptions } from './exportHtml.js';
export { exportDocumentToMarkdown } from './exportMarkdown.js';
export type { MarkdownExportOptions } from './exportMarkdown.js';
export { fitPdfTextLayerWidths, renderPdfDocumentToHtml } from './pdfHtml.js';
export { orderPdfSpansForSelection } from './pdfReadingOrder.js';
export type { OrderedPdfSpan } from './pdfReadingOrder.js';
export {
  attachPdfSelectionStabilizer,
  resolveSentinelPlacement,
} from './pdfSelectionStability.js';
export { getBaseStylesheet } from './css.js';
export { renderChartToSvg } from './chart.js';
export { AssetRegistry } from './assets.js';
export type { UrlAdapter } from './assets.js';
export {
  buildEmbeddedFontFaceCss,
  buildFontPlan,
  loadEmbeddedFonts,
  loadEmbeddedFontsWithReady,
  resolveFontStack,
  resolveFontStackFromDescriptor,
} from './fonts.js';
export type {
  FontFaceFactory,
  FontLoadCleanup,
  FontLoadWithReady,
  FontPlanEntry,
  FontPlanSource,
} from './fonts.js';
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

type MeasureMode = NonNullable<RenderOptions['measureMode']>;

function paginateForMount(doc: FlowDocumentIR, measureMode?: MeasureMode) {
  const useDom =
    measureMode === 'dom' ||
    ((measureMode ?? 'auto') === 'auto' &&
      typeof document !== 'undefined' &&
      document.body !== null);
  if (useDom && typeof document !== 'undefined') {
    const adapter = createDomMeasureAdapter(document);
    try {
      return paginateDocument(doc, adapter);
    } finally {
      adapter.dispose();
    }
  }
  return paginateDocument(doc, createHeuristicMeasureAdapter());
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

  const needsAutoPagination =
    mode === 'paginated' && doc.kind === 'flow' && options.paginated === undefined;

  if (doc.kind === 'pdf') {
    container.setAttribute('data-format', 'pdf');
    container.setAttribute('data-mode', mode);
    container.setAttribute('data-theme', theme);
  }

  const paginated = options.paginated ?? (needsAutoPagination ? paginateForMount(doc, options.measureMode) : undefined);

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

  let disposed = false;
  const fontHandle = loadEmbeddedFontsWithReady(doc);

  const shouldFitPdfWidths = doc.kind === 'pdf' && mode !== 'reflow';
  let detachPdfSelection: (() => void) | undefined;
  if (shouldFitPdfWidths) {
    fitPdfTextLayerWidths(container);
    detachPdfSelection = attachPdfSelectionStabilizer(container);
    const fontsReady = typeof document !== 'undefined' ? document.fonts?.ready : undefined;
    if (fontsReady !== undefined && typeof fontsReady.then === 'function') {
      void fontsReady.then(() => {
        if (disposed) {
          return;
        }
        for (const node of container.querySelectorAll('.odv-pdf-span[data-pdf-scaled]')) {
          const el = node as HTMLElement;
          el.style.transform = '';
          delete el.dataset.pdfScaled;
        }
        fitPdfTextLayerWidths(container);
      });
    }
  }

  if (needsAutoPagination) {
    void fontHandle.ready.then((loadedAny) => {
      if (!loadedAny || disposed) {
        return;
      }
      const repaginated = paginateForMount(doc, options.measureMode);
      const updated = renderDocumentToHtml(doc, { ...renderOpts, paginated: repaginated });
      container.innerHTML = updated.html;
    });
  }

  return {
    outline,
    dispose(): void {
      disposed = true;
      detachPdfSelection?.();
      fontHandle.cleanup();
      registry.releaseDocument(docId);
      container.replaceChildren();
      container.classList.remove('odv-root', modeRootClass(mode));
      if (typeof container.removeAttribute === 'function') {
        container.removeAttribute('data-format');
        container.removeAttribute('data-mode');
        container.removeAttribute('data-theme');
      }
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

export { OfficeDocumentViewerElement, registerOfficeDocumentViewer } from './web-component.js';