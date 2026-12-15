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

function attachPdfFormHandlers(container: HTMLElement): () => void {
  const emitChange = (el: HTMLElement, value: string | boolean): void => {
    const key = el.dataset.fieldKey ?? el.dataset.fieldName ?? '';
    if (key === '') {
      return;
    }
    container.dispatchEvent(
      new CustomEvent('odv-form-change', {
        bubbles: true,
        detail: {
          key,
          fieldName: el.dataset.fieldName,
          fieldType: el.dataset.fieldType,
          value,
        },
      }),
    );
  };

  const selectRadio = (control: HTMLElement): void => {
    const name = control.dataset.fieldName;
    if (name !== undefined && name !== '') {
      for (const sibling of container.querySelectorAll<HTMLElement>(
        '.odv-pdf-field-control[role="radio"]',
      )) {
        if (sibling.dataset.fieldName === name && sibling !== control) {
          sibling.setAttribute('aria-checked', 'false');
          sibling.dataset.fieldChecked = 'false';
          sibling.textContent = '';
        }
      }
    }
    control.setAttribute('aria-checked', 'true');
    control.dataset.fieldChecked = 'true';
    control.textContent = '●';
    emitChange(control, control.dataset.fieldOnValue ?? 'On');
  };

  const onClick = (event: MouseEvent): void => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) {
      return;
    }
    const control = target.closest<HTMLElement>('.odv-pdf-field-control[role="checkbox"], .odv-pdf-field-control[role="radio"]');
    if (control === null || !container.contains(control)) {
      return;
    }
    const role = control.getAttribute('role');
    if (role === 'checkbox') {
      const next = control.getAttribute('aria-checked') !== 'true';
      control.setAttribute('aria-checked', next ? 'true' : 'false');
      control.dataset.fieldChecked = next ? 'true' : 'false';
      control.textContent = next ? '✓' : '';
      emitChange(control, next);
    } else if (role === 'radio') {
      selectRadio(control);
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) {
      return;
    }
    const radio = target.closest<HTMLElement>('.odv-pdf-field-control[role="radio"]');
    if (radio === null || !container.contains(radio)) {
      return;
    }
    const delta =
      event.key === 'ArrowDown' || event.key === 'ArrowRight'
        ? 1
        : event.key === 'ArrowUp' || event.key === 'ArrowLeft'
          ? -1
          : 0;
    if (delta === 0) {
      return;
    }
    const name = radio.dataset.fieldName;
    if (name === undefined || name === '') {
      return;
    }
    const group = Array.from(
      container.querySelectorAll<HTMLElement>('.odv-pdf-field-control[role="radio"]'),
    ).filter((el) => el.dataset.fieldName === name);
    if (group.length < 2) {
      return;
    }
    event.preventDefault();
    const index = group.indexOf(radio);
    const next = group[(index + delta + group.length) % group.length];
    if (next !== undefined) {
      next.focus();
      selectRadio(next);
    }
  };

  const onInput = (event: Event): void => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.classList.contains('odv-pdf-comb-input')) {
      const host = target.closest<HTMLElement>('.odv-pdf-annot-comb');
      if (host === null || !container.contains(host)) {
        return;
      }
      const chars = Array.from(target.value);
      const cells = host.querySelectorAll<HTMLElement>('.odv-pdf-comb-cell');
      cells.forEach((cell, idx) => {
        cell.textContent = chars[idx] ?? '';
      });
      emitChange(host, target.value);
      return;
    }
    if (
      (target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement) &&
      target.classList.contains('odv-pdf-field-control') &&
      container.contains(target)
    ) {
      emitChange(target, target.value);
    }
  };

  container.addEventListener('click', onClick);
  container.addEventListener('keydown', onKeyDown);
  container.addEventListener('input', onInput);
  container.addEventListener('change', onInput);
  return () => {
    container.removeEventListener('click', onClick);
    container.removeEventListener('keydown', onKeyDown);
    container.removeEventListener('input', onInput);
    container.removeEventListener('change', onInput);
  };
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

  if (typeof container.setAttribute === 'function') {
    container.setAttribute('data-format', doc.format);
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
  let detachPdfForms: (() => void) | undefined;
  if (shouldFitPdfWidths) {
    fitPdfTextLayerWidths(container);
    detachPdfSelection = attachPdfSelectionStabilizer(container);
    detachPdfForms = attachPdfFormHandlers(container);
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
      detachPdfForms?.();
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