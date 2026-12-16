import {
  computeDocumentIntegrity,
  parseDocumentAsync,
  type OfficeDocumentIR,
} from '@office-document-viewer/core';
import {
  createHeuristicMeasureAdapter,
  paginateDocument,
  type PaginatedDocumentIR,
} from '@office-document-viewer/paginator';
import {
  getBaseStylesheet,
  mountDocument,
  renderDocumentToHtml,
  type OdvTheme,
  type RenderHandle,
  type RenderMode,
} from '@office-document-viewer/renderer';
const BaseElement = (typeof HTMLElement !== 'undefined' ? HTMLElement : class {}) as typeof HTMLElement;

export type ElementRenderMode = 'paginated' | 'reflow';
export type ElementTheme = 'light' | 'dark' | 'high-contrast';

const OBSERVED = ['src', 'mode', 'theme', 'lang'] as const;
type ObservedAttribute = (typeof OBSERVED)[number];

const VALID_MODES: readonly ElementRenderMode[] = ['paginated', 'reflow'];
const VALID_THEMES: readonly ElementTheme[] = ['light', 'dark', 'high-contrast'];

export interface RenderBytesToHtmlOptions {
  readonly mode?: ElementRenderMode;
  readonly theme?: ElementTheme;
  readonly lang?: string;
}

export interface OdvLoadEventDetail {
  readonly doc: OfficeDocumentIR;
  readonly integrity: ReturnType<typeof computeDocumentIntegrity>;
}

export interface OdvErrorEventDetail {
  readonly error: unknown;
}

export interface OdvPageChangeEventDetail {
  readonly page: number;
  readonly pageCount: number;
}

export type OdvLoadEvent = CustomEvent<OdvLoadEventDetail>;
export type OdvErrorEvent = CustomEvent<OdvErrorEventDetail>;
export type OdvPageChangeEvent = CustomEvent<OdvPageChangeEventDetail>;

function parseMode(value: string | null): ElementRenderMode {
  if (value !== null && (VALID_MODES as readonly string[]).includes(value)) {
    return value as ElementRenderMode;
  }
  return 'paginated';
}

function parseTheme(value: string | null): ElementTheme {
  if (value !== null && (VALID_THEMES as readonly string[]).includes(value)) {
    return value as ElementTheme;
  }
  return 'light';
}

function toRendererMode(mode: ElementRenderMode): RenderMode {
  return mode;
}

function paginateFlowIfNeeded(
  doc: OfficeDocumentIR,
  mode: ElementRenderMode,
): PaginatedDocumentIR | undefined {
  if (mode !== 'paginated' || doc.kind !== 'flow') {
    return undefined;
  }
  return paginateDocument(doc, createHeuristicMeasureAdapter());
}

function defaultAriaLabel(lang: string | null, fileName: string | undefined): string {
  if (fileName !== undefined && fileName !== '') {
    return `Office document: ${fileName}`;
  }
  return lang === 'en' || lang === null ? 'Office document viewer' : 'Office document viewer';
}

export async function renderBytesToHtml(
  bytes: Uint8Array,
  options: RenderBytesToHtmlOptions = {},
): Promise<string> {
  const mode = options.mode ?? 'paginated';
  const theme = options.theme ?? 'light';
  const doc = await parseDocumentAsync(bytes);
  const paginated = paginateFlowIfNeeded(doc, mode);
  const { html } = renderDocumentToHtml(doc, {
    mode: toRendererMode(mode),
    theme: theme as OdvTheme,
    ...(paginated !== undefined ? { paginated } : {}),
  });
  const css = getBaseStylesheet(theme as OdvTheme);
  const langAttr = options.lang !== undefined && options.lang !== '' ? ` lang="${options.lang}"` : '';
  return `<style>${css}</style><div class="odv-root odv-mode-${mode}" data-theme="${theme}"${langAttr}>${html}</div>`;
}

export class OfficeDocumentViewerElement extends BaseElement {
  static readonly observedAttributes = OBSERVED;

  private handle: RenderHandle | null = null;
  private doc: OfficeDocumentIR | undefined;
  private loadSeq = 0;
  private currentPage = 1;
  private pageCount = 0;
  private fileName: string | undefined;
  private ownedSrcBlobUrl: string | null = null;
  private styleEl: HTMLStyleElement | null = null;
  private regionEl: HTMLElement | null = null;
  private statusEl: HTMLElement | null = null;
  private hostEl: HTMLElement | null = null;

  constructor() {
    super();
    if (typeof this.attachShadow === 'function') {
      const shadow = this.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      style.textContent = getBaseStylesheet('light');
      const region = document.createElement('div');
      region.className = 'odv-wc-region';
      region.setAttribute('role', 'region');
      const status = document.createElement('div');
      status.className = 'odv-wc-status odv-visually-hidden';
      status.setAttribute('aria-live', 'polite');
      status.setAttribute('aria-atomic', 'true');
      const host = document.createElement('div');
      host.className = 'odv-wc-host';
      region.appendChild(status);
      region.appendChild(host);
      shadow.appendChild(style);
      shadow.appendChild(region);
      this.styleEl = style;
      this.regionEl = region;
      this.statusEl = status;
      this.hostEl = host;
      this.syncChromeFromAttributes();
    }
  }

  connectedCallback(): void {
    this.syncChromeFromAttributes();
    const src = this.getAttribute('src');
    if (src !== null && src !== '') {
      void this.loadUrl(src);
    }
  }

  disconnectedCallback(): void {
    this.revokeOwnedSrcBlob();
    this.disposeHandle();
    this.doc = undefined;
    this.pageCount = 0;
    this.currentPage = 1;
  }

  attributeChangedCallback(name: ObservedAttribute, oldValue: string | null, newValue: string | null): void {
    if (oldValue === newValue) {
      return;
    }
    if (name === 'src') {
      if (newValue !== null && newValue !== '') {
        void this.loadUrl(newValue);
      }
      return;
    }
    this.syncChromeFromAttributes();
    if (this.doc !== undefined && (name === 'mode' || name === 'theme')) {
      this.renderDocument(this.doc);
    }
  }

  getDocument(): OfficeDocumentIR | undefined {
    return this.doc;
  }

  getPageCount(): number {
    if (this.pageCount > 0) {
      return this.pageCount;
    }
    return this.countPagesInDom();
  }

  goToPage(page: number): void {
    const total = this.getPageCount();
    if (total === 0) {
      return;
    }
    const clamped = Math.min(Math.max(1, Math.floor(page)), total);
    this.currentPage = clamped;
    const host = this.hostEl;
    if (host !== null && typeof host.querySelector === 'function') {
      const target =
        host.querySelector<HTMLElement>(`[data-page-number="${clamped}"]`) ??
        host.querySelectorAll<HTMLElement>('.odv-page')[clamped - 1];
      if (target !== null && target !== undefined && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }
    }
    this.setStatus(`Page ${clamped} of ${total}`);
    this.dispatchEvent(
      new CustomEvent('odv-page-change', {
        detail: { page: clamped, pageCount: total },
        bubbles: true,
        composed: true,
      }),
    );
  }

  async loadBytes(bytes: Uint8Array, fileName?: string): Promise<OfficeDocumentIR> {
    if (fileName !== undefined) {
      this.fileName = fileName;
      this.syncChromeFromAttributes();
    }
    try {
      const doc = await parseDocumentAsync(bytes);
      this.renderDocument(doc);
      return doc;
    } catch (error: unknown) {
      this.showError(error);
      this.dispatchEvent(
        new CustomEvent('odv-error', {
          detail: { error },
          bubbles: true,
          composed: true,
        }),
      );
      throw error;
    }
  }

  async loadFile(file: File | Blob, fileName?: string): Promise<OfficeDocumentIR> {
    const name = fileName ?? (file instanceof File ? file.name : undefined);
    this.revokeOwnedSrcBlob();
    if (typeof URL.createObjectURL === 'function') {
      const url = URL.createObjectURL(file);
      this.ownedSrcBlobUrl = url;
    }
    const buf = new Uint8Array(await file.arrayBuffer());
    return this.loadBytes(buf, name);
  }

  async loadUrl(url: string): Promise<void> {
    const seq = ++this.loadSeq;
    this.revokeOwnedSrcBlob();
    try {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Failed to fetch document (${response.status} ${response.statusText})`);
      }
      const buf = await response.arrayBuffer();
      if (seq !== this.loadSeq) {
        return;
      }
      await this.loadBytes(new Uint8Array(buf));
    } catch (error: unknown) {
      if (seq !== this.loadSeq) {
        return;
      }
      this.showError(error);
      this.dispatchEvent(
        new CustomEvent('odv-error', {
          detail: { error },
          bubbles: true,
          composed: true,
        }),
      );
    }
  }

  private syncChromeFromAttributes(): void {
    const theme = parseTheme(this.getAttribute('theme'));
    if (this.styleEl !== null) {
      this.styleEl.textContent = getBaseStylesheet(theme as OdvTheme);
    }
    const lang = this.getAttribute('lang');
    if (this.regionEl !== null) {
      if (lang !== null && lang !== '') {
        this.regionEl.setAttribute('lang', lang);
      } else {
        this.regionEl.removeAttribute('lang');
      }
      this.regionEl.setAttribute('aria-label', defaultAriaLabel(lang, this.fileName));
    }
  }

  private renderDocument(doc: OfficeDocumentIR): void {
    this.clearError();
    this.doc = doc;
    this.disposeHandle();
    const host = this.hostEl;
    if (host === null) {
      return;
    }
    const mode = parseMode(this.getAttribute('mode'));
    const theme = parseTheme(this.getAttribute('theme'));
    this.handle = mountDocument(host, doc, {
      mode: toRendererMode(mode),
      theme: theme as OdvTheme,
    });
    this.refreshPageMetrics(host);
    const integrity = computeDocumentIntegrity(doc);
    this.setStatus('Document loaded');
    this.dispatchEvent(
      new CustomEvent('odv-load', {
        detail: { doc, integrity },
        bubbles: true,
        composed: true,
      }),
    );
  }

  private refreshPageMetrics(host: HTMLElement): void {
    this.pageCount = this.countPagesInDom(host);
    if (this.pageCount > 0) {
      const attrTotal = host.querySelector<HTMLElement>('[data-total-pages]')?.getAttribute('data-total-pages');
      const parsed = attrTotal !== null && attrTotal !== undefined ? Number(attrTotal) : NaN;
      if (Number.isFinite(parsed) && parsed > 0) {
        this.pageCount = parsed;
      }
    }
    this.currentPage = Math.min(this.currentPage, Math.max(this.pageCount, 1));
  }

  private countPagesInDom(root?: HTMLElement): number {
    const host = root ?? this.hostEl;
    if (host === null || typeof host.querySelectorAll !== 'function') {
      return 0;
    }
    const numbered = host.querySelectorAll('[data-page-number]').length;
    if (numbered > 0) {
      return numbered;
    }
    return host.querySelectorAll('.odv-page').length;
  }

  private setStatus(message: string): void {
    if (this.statusEl !== null) {
      this.statusEl.textContent = message;
    }
  }

  private disposeHandle(): void {
    this.handle?.dispose();
    this.handle = null;
  }

  private revokeOwnedSrcBlob(): void {
    if (this.ownedSrcBlobUrl !== null && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(this.ownedSrcBlobUrl);
      this.ownedSrcBlobUrl = null;
    }
  }

  private showError(error: unknown): void {
    this.disposeHandle();
    this.doc = undefined;
    this.pageCount = 0;
    const host = this.hostEl;
    if (host === null) {
      return;
    }
    const message =
      error instanceof Error ? error.message : 'The document could not be loaded or parsed.';
    host.replaceChildren();
    const alert = document.createElement('div');
    alert.className = 'odv-wc-error';
    alert.setAttribute('role', 'alert');
    alert.textContent = message;
    host.appendChild(alert);
    this.setStatus(message);
  }

  private clearError(): void {
    this.hostEl?.querySelector('.odv-wc-error')?.remove();
  }
}

export function registerOfficeDocumentViewer(tagName = 'office-document-viewer'): void {
  if (typeof customElements === 'undefined') {
    return;
  }
  if (customElements.get(tagName) !== undefined) {
    return;
  }
  customElements.define(tagName, OfficeDocumentViewerElement);
}