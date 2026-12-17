import type { FlowDocumentIR, OfficeDocumentIR } from '@office-document-viewer/core';
import {
  createDomMeasureAdapter,
  createHeuristicMeasureAdapter,
  paginateDocument,
} from '@office-document-viewer/paginator';

import { AssetRegistry } from './assets.js';
import { getBaseStylesheet } from './css.js';
import { loadEmbeddedFontsWithReady, type HostFontStackOverride } from './fonts.js';
import {
  HostFontManager,
  type FontResolutionReport,
  type HostFontUsage,
  type OdvFontConfig,
} from './hostFonts.js';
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
export {
  exportAccessibleEpub,
  renderAccessibleHtmlDocument,
} from './accessibleExport.js';
export type {
  AccessibleEpubOptions,
  AccessibleExportLabels,
  AccessibleHtmlOptions,
} from './accessibleExport.js';
export { exportDocumentToMarkdown } from './exportMarkdown.js';
export type { MarkdownExportOptions } from './exportMarkdown.js';
export { renderPdfDocumentToHtml } from './pdfHtml.js';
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
  HostFontStackOverride,
} from './fonts.js';
export {
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_FIRST_PAINT_TIMEOUT_MS,
  HostFontManager,
  detectFontMagic,
  extractTtcFaceAsSfnt,
  normalizeHostFamilies,
  parseFontManifest,
  redactFontUrl,
  scopedHostFamilyName,
  unicodeRangeMatchesCodepoints,
} from './hostFonts.js';
export type {
  FontFetchContext,
  FontManifest,
  FontResolutionEntry,
  FontResolutionReport,
  FontResolveRequest,
  FontResolveResult,
  HostFontDisplay,
  HostFontFaceDescriptor,
  HostFontFamily,
  HostFontFormat,
  HostFontStyle,
  HostFontUsage,
  HostFontWeight,
  OdvFontConfig,
  ResolvedFontTier,
} from './hostFonts.js';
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

export interface MountDocumentOptions extends RenderOptions {
  readonly hostFonts?: OdvFontConfig;
  readonly onFontsResolved?: (report: FontResolutionReport) => void;
  readonly injectStyles?: 'auto' | 'none';
  readonly dyslexia?: boolean;
  readonly hostFontUsage?: readonly HostFontUsage[];
}

/** Pages beyond this count are shelled immediately and hydrated in idle/rAF chunks. */
export const DEFERRED_PAGE_THRESHOLD = 24;

const PT_TO_PX = 96 / 72;
const WIDTH_FIT_EPSILON = 0.015;
const WIDTH_FIT_MIN_RATIO = 0.55;
const WIDTH_FIT_MAX_RATIO = 1.45;
const WIDTH_FIT_SKIP_TINY_PX = 8;

function parseCssPt(value: string | undefined | null): number | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const match = /(-?[\d.]+)\s*pt/i.exec(value);
  if (match === null) {
    return undefined;
  }
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : undefined;
}

function pageWidthPtFromStyle(page: HTMLElement): number | undefined {
  const fromStyle = parseCssPt(page.style?.width);
  if (fromStyle !== undefined) {
    return fromStyle;
  }
  const attr = typeof page.getAttribute === 'function' ? page.getAttribute('style') : null;
  if (attr === null || attr === '') {
    return undefined;
  }
  const match = /(?:^|;)\s*width:\s*(-?[\d.]+)\s*pt/i.exec(attr);
  if (match === null) {
    return undefined;
  }
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : undefined;
}

function collectPdfPages(root: HTMLElement): HTMLElement[] {
  if (typeof root.matches === 'function' && root.matches('.odv-pdf-page')) {
    return [root];
  }
  if (typeof root.querySelectorAll !== 'function') {
    return [];
  }
  return Array.from(root.querySelectorAll<HTMLElement>('.odv-pdf-page'));
}

function pdfStaticScaleTransform(el: HTMLElement): string {
  const sx = el.dataset.pdfSx;
  return sx !== undefined && sx !== '' ? `scaleX(${sx})` : '';
}

function embeddedPdfFontFaceLoaded(el: HTMLElement): boolean {
  if (el.dataset.pdfEmbedded !== '1') {
    return true;
  }
  if (typeof document === 'undefined' || document.fonts === undefined) {
    return true;
  }
  const raw = el.style.fontFamily ?? '';
  const first = raw.split(',')[0]?.trim() ?? '';
  const family = first.replace(/^['"]|['"]$/g, '');
  if (family === '') {
    return false;
  }
  let sawFace = false;
  for (const face of document.fonts) {
    if (face.family !== family && face.family !== `"${family}"`) {
      continue;
    }
    sawFace = true;
    if (face.status === 'loaded') {
      return true;
    }
    if (face.status === 'loading' || face.status === 'unloaded' || face.status === 'error') {
      return false;
    }
  }
  return !sawFace;
}

/**
 * Horizontal `/Widths` locking with a single document-wide read pass then a single write pass,
 * so thousands of PDF text spans do not force a synchronous reflow per node.
 */
export function fitPdfTextLayerWidths(root: HTMLElement): void {
  if (root === undefined || root === null) {
    return;
  }
  const pages = collectPdfPages(root);
  if (pages.length === 0) {
    return;
  }

  type SpanWork = {
    readonly el: HTMLElement;
    readonly targetPx: number;
    readonly pageIndex: number;
  };

  const work: SpanWork[] = [];
  const toClear: HTMLElement[] = [];

  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex]!;
    if (typeof page.querySelectorAll !== 'function') {
      continue;
    }
    const spans = Array.from(page.querySelectorAll<HTMLElement>('.odv-pdf-span[data-pdf-target-w]'));
    for (const el of spans) {
      if (el.dataset.pdfRot !== undefined && el.dataset.pdfRot !== '') {
        continue;
      }
      if (el.dataset.pdfScaled === '1') {
        toClear.push(el);
      }
      if (!embeddedPdfFontFaceLoaded(el)) {
        continue;
      }
      const targetPt = Number(el.dataset.pdfTargetW);
      if (!(targetPt > 0) || !Number.isFinite(targetPt)) {
        continue;
      }
      const targetPx = targetPt * PT_TO_PX;
      const text = el.textContent ?? '';
      if (text.length <= 1 && targetPx < WIDTH_FIT_SKIP_TINY_PX) {
        continue;
      }
      if (typeof el.getBoundingClientRect !== 'function') {
        continue;
      }
      work.push({ el, targetPx, pageIndex });
    }
  }

  for (const el of toClear) {
    el.style.transform = pdfStaticScaleTransform(el);
    delete el.dataset.pdfScaled;
  }

  const pageScales = new Array<number>(pages.length);
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex]!;
    const widthPt = pageWidthPtFromStyle(page);
    if (widthPt === undefined || !(widthPt > 0) || typeof page.getBoundingClientRect !== 'function') {
      pageScales[pageIndex] = 1;
      continue;
    }
    const rect = page.getBoundingClientRect();
    const nominalPx = widthPt * PT_TO_PX;
    if (!(rect.width > 0) || !(nominalPx > 0)) {
      pageScales[pageIndex] = 1;
      continue;
    }
    const scale = rect.width / nominalPx;
    pageScales[pageIndex] = Number.isFinite(scale) && scale > 0 ? scale : 1;
  }

  const queued: Array<{ el: HTMLElement; transform: string }> = [];
  for (const item of work) {
    const pageScale = pageScales[item.pageIndex] ?? 1;
    const el = item.el;
    const savedTransform = el.style.transform;
    el.style.transform = '';
    const rawNaturalPx = el.getBoundingClientRect().width / pageScale;
    el.style.transform = savedTransform;
    const fsPt = Number(el.dataset.pdfFs);
    const padPx = fsPt > 0 && Number.isFinite(fsPt) ? fsPt * PT_TO_PX * 0.08 : 0;
    const naturalPx = rawNaturalPx > padPx + 0.5 ? rawNaturalPx - padPx : rawNaturalPx;
    if (!(naturalPx > 0) || !Number.isFinite(naturalPx)) {
      continue;
    }
    const ratio = item.targetPx / naturalPx;
    if (!Number.isFinite(ratio) || Math.abs(ratio - 1) <= WIDTH_FIT_EPSILON) {
      continue;
    }
    const clamped = Math.min(WIDTH_FIT_MAX_RATIO, Math.max(WIDTH_FIT_MIN_RATIO, ratio));
    queued.push({ el, transform: `scaleX(${clamped.toFixed(4)})` });
  }

  for (const { el, transform } of queued) {
    el.style.transform = transform;
    el.dataset.pdfScaled = '1';
  }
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
        composed: true,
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

type DeferredPage = {
  readonly page: HTMLElement;
  readonly content: DocumentFragment;
  hydrated: boolean;
};

function canDeferMount(container: HTMLElement): boolean {
  return (
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function' &&
    typeof document.createDocumentFragment === 'function' &&
    typeof container.querySelectorAll === 'function' &&
    typeof container.appendChild === 'function'
  );
}

function collectMountedPages(root: HTMLElement): HTMLElement[] {
  if (typeof root.querySelectorAll !== 'function') {
    return [];
  }
  return Array.from(root.querySelectorAll<HTMLElement>('.odv-page'));
}

function applyHtml(container: HTMLElement, html: string, deferLarge: boolean): DeferredPage[] {
  if (!deferLarge || !canDeferMount(container)) {
    container.innerHTML = html;
    return [];
  }

  const staging = document.createElement('div');
  staging.innerHTML = html;
  const pages = collectMountedPages(staging);
  const deferred: DeferredPage[] = [];
  if (pages.length > DEFERRED_PAGE_THRESHOLD) {
    for (let i = DEFERRED_PAGE_THRESHOLD; i < pages.length; i++) {
      const page = pages[i]!;
      const content = document.createDocumentFragment();
      while (page.firstChild) {
        content.appendChild(page.firstChild);
      }
      deferred.push({ page, content, hydrated: false });
    }
  }
  container.replaceChildren();
  while (staging.firstChild) {
    container.appendChild(staging.firstChild);
  }
  return deferred;
}

function hydrateDeferredPage(entry: DeferredPage): void {
  if (entry.hydrated) {
    return;
  }
  entry.page.appendChild(entry.content);
  entry.hydrated = true;
}

function scheduleDeferredHydration(
  deferred: DeferredPage[],
  shouldFitPdf: boolean,
  isDisposed: () => boolean,
): () => void {
  if (deferred.length === 0) {
    return () => undefined;
  }

  let rafId = 0;
  let idleId = 0;
  let cursor = 0;
  let io: IntersectionObserver | undefined;

  const fitIfNeeded = (page: HTMLElement): void => {
    if (shouldFitPdf) {
      fitPdfTextLayerWidths(page);
    }
  };

  const hydrateOne = (entry: DeferredPage): void => {
    if (entry.hydrated) {
      return;
    }
    hydrateDeferredPage(entry);
    fitIfNeeded(entry.page);
  };

  const flushAll = (): void => {
    for (const entry of deferred) {
      hydrateOne(entry);
    }
    cursor = deferred.length;
  };

  const pump = (): void => {
    if (isDisposed()) {
      return;
    }
    const started = typeof performance !== 'undefined' ? performance.now() : Date.now();
    while (cursor < deferred.length) {
      const entry = deferred[cursor]!;
      cursor++;
      hydrateOne(entry);
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - started >= 8) {
        break;
      }
    }
    while (cursor < deferred.length && deferred[cursor]!.hydrated) {
      cursor++;
    }
    if (cursor < deferred.length && !isDisposed()) {
      rafId = requestAnimationFrame(pump);
    }
  };

  const onBeforePrint = (): void => {
    flushAll();
  };

  const onFindKey = (event: KeyboardEvent): void => {
    if ((event.ctrlKey || event.metaKey) && (event.key === 'f' || event.key === 'F' || event.key === 'g' || event.key === 'G')) {
      flushAll();
    }
  };

  if (typeof IntersectionObserver === 'function') {
    io = new IntersectionObserver(
      (entries) => {
        if (isDisposed()) {
          return;
        }
        for (const observed of entries) {
          if (!observed.isIntersecting) {
            continue;
          }
          const match = deferred.find((d) => d.page === observed.target);
          if (match !== undefined) {
            hydrateOne(match);
            io?.unobserve(match.page);
          }
        }
      },
      { root: null, rootMargin: '800px 0px', threshold: 0 },
    );
    for (const entry of deferred) {
      io.observe(entry.page);
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeprint', onBeforePrint);
    window.addEventListener('keydown', onFindKey);
  }

  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(pump);
  } else {
    flushAll();
  }

  const ric = (
    typeof requestIdleCallback === 'function'
      ? requestIdleCallback
      : undefined
  );
  if (ric !== undefined) {
    const idlePump = (): void => {
      if (isDisposed() || cursor >= deferred.length) {
        return;
      }
      pump();
      if (cursor < deferred.length) {
        idleId = ric(idlePump) as unknown as number;
      }
    };
    idleId = ric(idlePump) as unknown as number;
  }

  return () => {
    if (rafId !== 0 && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    if (idleId !== 0 && typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(idleId);
    }
    io?.disconnect();
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeprint', onBeforePrint);
      window.removeEventListener('keydown', onFindKey);
    }
  };
}

/**
 * Mounts a document into a DOM container with styles, assets, and embedded fonts.
 * Large paginated Flow documents and PDFs mount page shells immediately and hydrate
 * remaining page interiors in idle/rAF chunks.
 */
export function mountDocument(
  container: HTMLElement,
  doc: OfficeDocumentIR,
  options: MountDocumentOptions = {},
): RenderHandle {
  const registry = new AssetRegistry();
  const docId = createDocumentId();
  const assetUrls = registry.acquireDocument(docId, doc.assets);

  const mode = options.mode ?? 'reflow';
  const theme = options.theme ?? (options.highContrast ? 'high-contrast' : 'light');

  if (shouldInjectBaseStyles(container, options)) {
    ensureBaseStylesInjected(theme);
  }

  const ownerDocument =
    container.ownerDocument ?? (typeof document !== 'undefined' ? document : undefined);
  const hostFontManager =
    options.hostFonts !== undefined
      ? new HostFontManager(options.hostFonts, {
          ...(ownerDocument !== undefined ? { ownerDocument } : {}),
        })
      : undefined;

  const needsAutoPagination =
    mode === 'paginated' && doc.kind === 'flow' && options.paginated === undefined;

  if (typeof container.setAttribute === 'function') {
    container.setAttribute('data-format', doc.format);
    container.setAttribute('data-mode', mode);
    container.setAttribute('data-theme', theme);
    if (options.dyslexia === true) {
      container.setAttribute('data-dyslexia', 'true');
    }
  }

  const paginated = options.paginated ?? (needsAutoPagination ? paginateForMount(doc, options.measureMode) : undefined);

  const renderOpts: RenderOptions & {
    readonly dyslexia?: boolean;
    readonly hostFontStack?: (family: string) => HostFontStackOverride | undefined;
  } = {
    ...options,
    mode,
    theme,
    assetUrls,
    ...(paginated !== undefined ? { paginated } : {}),
    ...(options.dyslexia === true ? { dyslexia: true } : {}),
    ...(hostFontManager !== undefined
      ? { hostFontStack: (family: string) => hostFontManager.stackOverrideFor(family) }
      : {}),
  };

  const { html, outline } = renderDocumentToHtml(doc, renderOpts);

  container.classList.add('odv-root', modeRootClass(mode));

  const deferLarge =
    (doc.kind === 'pdf' && mode !== 'reflow') ||
    (doc.kind === 'flow' && mode === 'paginated');
  const deferred = applyHtml(container, html, deferLarge);

  let disposed = false;
  let cancelHydration = scheduleDeferredHydration(
    deferred,
    doc.kind === 'pdf' && mode !== 'reflow',
    () => disposed,
  );
  const fontHandle = loadEmbeddedFontsWithReady(doc);

  if (hostFontManager !== undefined) {
    const usage: readonly HostFontUsage[] =
      options.hostFontUsage ?? doc.fonts.map((font) => ({ family: font.name }));
    void hostFontManager.loadForUsage(usage).then((report) => {
      if (disposed) {
        return;
      }
      options.onFontsResolved?.(report);
    });
  }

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
      cancelHydration();
      const nextDeferred = applyHtml(container, updated.html, true);
      cancelHydration = scheduleDeferredHydration(
        nextDeferred,
        false,
        () => disposed,
      );
    });
  }

  return {
    outline,
    dispose(): void {
      disposed = true;
      cancelHydration();
      detachPdfSelection?.();
      detachPdfForms?.();
      fontHandle.cleanup();
      hostFontManager?.dispose();
      registry.releaseDocument(docId);
      container.replaceChildren();
      container.classList.remove('odv-root', modeRootClass(mode));
      if (typeof container.removeAttribute === 'function') {
        container.removeAttribute('data-format');
        container.removeAttribute('data-mode');
        container.removeAttribute('data-theme');
        container.removeAttribute('data-dyslexia');
      }
    },
  };
}

function isShadowMount(container: HTMLElement): boolean {
  if (typeof ShadowRoot === 'undefined' || typeof container.getRootNode !== 'function') {
    return false;
  }
  return container.getRootNode() instanceof ShadowRoot;
}

function shouldInjectBaseStyles(container: HTMLElement, options: MountDocumentOptions): boolean {
  if (options.injectStyles === 'none') {
    return false;
  }
  return !isShadowMount(container);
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