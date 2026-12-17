import {
  computeDocumentIntegrity,
  parseDocumentAsync,
  type OfficeDocumentIR,
  type RevisionViewMode,
} from '@office-document-viewer/core';

import type { OdvTheme } from './css.js';
import { type ArchivalHtmlOptions, exportSelfContainedHtml } from './exportHtml.js';
import type { OutlineItem, RenderMode } from './html/context.js';
import { mountDocument, type MountDocumentOptions, type RenderHandle } from './index.js';

const BaseElement = (typeof HTMLElement !== 'undefined' ? HTMLElement : class {}) as typeof HTMLElement;

const OBSERVED = ['src', 'mode', 'theme', 'show-markup', 'revision-mode', 'dyslexia'] as const;
type ObservedAttribute = (typeof OBSERVED)[number];

const VALID_MODES: readonly RenderMode[] = ['reflow', 'page-sheet', 'paginated'];
const VALID_REVISION_MODES: readonly RevisionViewMode[] = ['final', 'all-markup', 'original'];
const VALID_THEMES: readonly OdvTheme[] = [
  'light',
  'dark',
  'high-contrast',
  'high-contrast-light',
  'high-contrast-dark',
];

function isTruthyAttr(value: string | null): boolean {
  return value !== null && value !== '' && value !== 'false' && value !== '0';
}

function parseMode(value: string | null): RenderMode {
  if (value !== null && (VALID_MODES as readonly string[]).includes(value)) {
    return value as RenderMode;
  }
  return 'reflow';
}

function parseRevisionMode(value: string | null): RevisionViewMode | undefined {
  if (value !== null && (VALID_REVISION_MODES as readonly string[]).includes(value)) {
    return value as RevisionViewMode;
  }
  return undefined;
}

function parseTheme(value: string | null): OdvTheme {
  if (value !== null && (VALID_THEMES as readonly string[]).includes(value)) {
    return value as OdvTheme;
  }
  return 'light';
}

interface DataAttrTarget {
  setAttribute?: (name: string, value: string) => void;
  removeAttribute?: (name: string) => void;
  querySelector?: (selector: string) => unknown;
}

/**
 * Writes `data-*` on the custom element and its shadow `.odv-wc-host` / `.odv-root`.
 * Never touches `document.documentElement` — that leaked theme state onto the host page.
 */
function writeDataAttr(node: unknown, name: string, value: string | null): void {
  if (node === null || typeof node !== 'object') {
    return;
  }
  const el = node as DataAttrTarget;
  if (value === null) {
    if (typeof el.removeAttribute === 'function') {
      el.removeAttribute(name);
    }
    return;
  }
  if (typeof el.setAttribute === 'function') {
    el.setAttribute(name, value);
  }
}

function applyRootDisplay(element: DataAttrTarget, theme: OdvTheme, dyslexia: boolean): void {
  const themeValue = theme === 'dark' || theme === 'high-contrast-dark' ? 'dark' : 'light';
  const contrastValue =
    theme === 'high-contrast' || theme === 'high-contrast-light' || theme === 'high-contrast-dark'
      ? 'high'
      : null;
  const dyslexiaValue = dyslexia ? 'true' : null;
  const targets: unknown[] = [element];
  const shadow = (element as { shadowRoot?: DataAttrTarget | null }).shadowRoot;
  if (shadow !== null && shadow !== undefined && typeof shadow.querySelector === 'function') {
    const host = shadow.querySelector('.odv-wc-host');
    const root = shadow.querySelector('.odv-root');
    if (host !== null && host !== undefined) {
      targets.push(host);
    }
    if (root !== null && root !== undefined && root !== host) {
      targets.push(root);
    }
  }
  for (const target of targets) {
    writeDataAttr(target, 'data-theme', themeValue);
    writeDataAttr(target, 'data-contrast', contrastValue);
    writeDataAttr(target, 'data-dyslexia', dyslexiaValue);
  }
}

/**
 * @deprecated Use @office-document-viewer/element instead.
 *
 * Embeddable viewer for `.docx`, `.odt`, `.pptx`, `.odp`, `.pdf`, `.oxps`, and `.xps` bytes or URLs.
 *
 * **Attributes:** `src`, `mode` (`reflow` | `page-sheet` | `paginated`), `theme`, `show-markup`,
 * `revision-mode`, `dyslexia`, and optional `password` for encrypted packages.
 *
 * **Events:** `odv-load` (`detail: { doc, integrity }`) and `odv-error` (`detail: { error }`).
 *
 * **Slots:** `toolbar`, `empty` (shown before a document is loaded).
 */
export class OfficeDocumentViewerElement extends BaseElement {
  static readonly observedAttributes = OBSERVED;

  private handle: RenderHandle | null = null;
  private doc: OfficeDocumentIR | null = null;
  private loadSeq = 0;
  private emptySlot: HTMLElement | null = null;
  /** Optional decryption password for protected documents (also settable via the `password` attribute). */
  password: string | undefined;

  constructor() {
    super();
    if (typeof this.attachShadow === 'function') {
      const shadow = this.attachShadow({ mode: 'open' });
      const toolbar = document.createElement('slot');
      toolbar.setAttribute('name', 'toolbar');
      const host = document.createElement('div');
      host.className = 'odv-wc-host';
      const empty = document.createElement('slot');
      empty.setAttribute('name', 'empty');
      shadow.appendChild(toolbar);
      shadow.appendChild(host);
      shadow.appendChild(empty);
      this.emptySlot = empty;
    }
  }

  connectedCallback(): void {
    this.syncDisplayAndMaybeRemount();
    const src = this.getAttribute('src');
    if (src !== null && src !== '') {
      void this.loadUrl(src);
    }
  }

  disconnectedCallback(): void {
    this.disposeHandle();
    this.doc = null;
    this.setEmptyVisible(true);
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
    if (
      name === 'mode' ||
      name === 'theme' ||
      name === 'show-markup' ||
      name === 'revision-mode' ||
      name === 'dyslexia'
    ) {
      this.syncDisplayAndMaybeRemount();
    }
  }

  loadDocument(doc: OfficeDocumentIR): void {
    this.clearError();
    this.doc = doc;
    this.disposeHandle();
    const host = this.mountHost();
    if (host === null) {
      return;
    }
    const options = this.buildRenderOptions();
    this.handle = mountDocument(host, doc, options);
    this.setEmptyVisible(false);
    const integrity = computeDocumentIntegrity(doc);
    this.dispatchEvent(
      new CustomEvent('odv-load', {
        detail: { doc, integrity },
        bubbles: true,
        composed: true,
      }),
    );
  }

  /** Heading outline of the currently loaded document (empty when none is loaded). */
  getOutline(): readonly OutlineItem[] {
    return this.handle?.outline ?? [];
  }

  /** Standalone, script-free HTML for the loaded document, or `undefined` when none is loaded. */
  exportArchivalHtml(options: ArchivalHtmlOptions = {}): string | undefined {
    if (this.doc === null) {
      return undefined;
    }
    const revisionMode = parseRevisionMode(this.getAttribute('revision-mode'));
    return exportSelfContainedHtml(this.doc, {
      theme: parseTheme(this.getAttribute('theme')),
      ...(revisionMode !== undefined ? { revisionMode } : {}),
      ...options,
    });
  }

  /** Parse raw document bytes (any supported format) and mount the viewer. */
  async loadBytes(bytes: Uint8Array): Promise<void> {
    const password = this.password ?? this.getAttribute('password') ?? undefined;
    try {
      const doc = await parseDocumentAsync(
        bytes,
        password !== undefined && password !== '' ? { password } : {},
      );
      this.loadDocument(doc);
    } catch (error: unknown) {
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

  /** Fetch `url`, parse the response, and mount the viewer (stale in-flight loads are ignored). */
  async loadUrl(url: string): Promise<void> {
    const seq = ++this.loadSeq;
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

  private buildRenderOptions(): MountDocumentOptions {
    const theme = parseTheme(this.getAttribute('theme'));
    const revisionMode = parseRevisionMode(this.getAttribute('revision-mode'));
    const dyslexia = isTruthyAttr(this.getAttribute('dyslexia'));
    return {
      mode: parseMode(this.getAttribute('mode')),
      theme,
      showMarkup: isTruthyAttr(this.getAttribute('show-markup')),
      ...(revisionMode !== undefined ? { revisionMode } : {}),
      ...(dyslexia ? { dyslexia: true } : {}),
    };
  }

  private syncDisplayAndMaybeRemount(): void {
    const theme = parseTheme(this.getAttribute('theme'));
    const dyslexia = isTruthyAttr(this.getAttribute('dyslexia'));
    applyRootDisplay(this, theme, dyslexia);
    if (this.doc !== null) {
      this.loadDocument(this.doc);
    }
  }

  private mountHost(): HTMLElement | null {
    const root = this.shadowRoot;
    if (root === null) {
      return null;
    }
    return root.querySelector<HTMLElement>('.odv-wc-host');
  }

  private disposeHandle(): void {
    this.handle?.dispose();
    this.handle = null;
  }

  private setEmptyVisible(visible: boolean): void {
    if (this.emptySlot !== null) {
      this.emptySlot.hidden = !visible;
    }
  }

  private showError(error: unknown): void {
    this.disposeHandle();
    this.doc = null;
    this.setEmptyVisible(false);
    const host = this.mountHost();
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
  }

  private clearError(): void {
    const host = this.mountHost();
    host?.querySelector('.odv-wc-error')?.remove();
  }
}

/**
 * @deprecated Use @office-document-viewer/element instead.
 *
 * Define the `<office-document-viewer>` custom element (idempotent).
 */
export function registerOfficeDocumentViewer(tagName = 'office-document-viewer'): void {
  if (typeof customElements === 'undefined') {
    return;
  }
  if (customElements.get(tagName) !== undefined) {
    return;
  }
  customElements.define(tagName, OfficeDocumentViewerElement);
}