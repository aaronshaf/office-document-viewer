import {
  collectDocumentFontUsage,
  computeDocumentIntegrity,
  parseDocumentAsync,
  type BlockNode,
  type InlineNode,
  type OfficeDocumentIR,
  type PresentationIR,
  type RevisionViewMode,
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
  type FontManifest,
  type FontResolutionReport,
  type HostFontUsage,
  type OdvFontConfig,
  type OdvTheme,
  type RenderHandle,
  type RenderMode,
} from '@office-document-viewer/renderer';

import {
  createA11yMediaWatcher,
  normalizeViewMode,
  resolveA11yState,
  type OdvA11yConfig,
  type OdvViewMode,
  type ResolvedA11yState,
} from './a11y.js';
import {
  ElementI18nController,
  isRtlLocale,
  type OdvI18nConfig,
  type ResolvedI18nState,
} from './i18n.js';

const BaseElement = (typeof HTMLElement !== 'undefined' ? HTMLElement : class {}) as typeof HTMLElement;

/** @deprecated Use Carbon `pages` / `reader` view modes via attributes instead. */
export type ElementRenderMode = 'paginated' | 'reflow';
/** @deprecated Use orthogonal `theme` + `contrast` instead. */
export type ElementTheme = 'light' | 'dark' | 'high-contrast';

export const OBSERVED_ATTRIBUTES = [
  'src',
  'src-credentials',
  'mode',
  'theme',
  'contrast',
  'dyslexia-font',
  'reduced-motion',
  'pdf-a11y',
  'text-scale',
  'line-spacing',
  'reading-width',
  'document-title',
  'aria-label',
  'announce-page-changes',
  'keyboard-shortcuts',
  'focus-ring',
  'initial-focus',
  'revision-mode',
  'lang',
  'locale',
  'dir',
  'font-manifest',
  'font-credentials',
  'use-document-fonts',
  'csp-nonce',
] as const;

type ObservedAttribute = (typeof OBSERVED_ATTRIBUTES)[number];

const REVISION_MODES: readonly RevisionViewMode[] = ['final', 'all-markup', 'original'];
const UPGRADE_PROPS = [
  'src',
  'mode',
  'theme',
  'contrast',
  'lang',
  'locale',
  'dir',
  'a11y',
  'i18n',
  'fonts',
  'pdfA11yOptions',
] as const;

export interface RenderBytesToHtmlOptions {
  readonly mode?: ElementRenderMode | OdvViewMode;
  readonly theme?: ElementTheme | OdvTheme;
  readonly lang?: string;
}

export interface OdvLoadEventDetail {
  readonly doc: OfficeDocumentIR;
  readonly integrity: ReturnType<typeof computeDocumentIntegrity>;
  readonly fontReport?: FontResolutionReport;
}

export interface OdvFontsResolvedEventDetail {
  readonly report: FontResolutionReport;
}

export interface OdvA11yChangeEventDetail {
  readonly state: ResolvedA11yState;
}

export interface OdvLocaleChangeEventDetail {
  readonly state: ResolvedI18nState;
}

export interface OdvErrorEventDetail {
  readonly error: unknown;
}

export interface OdvPageChangeEventDetail {
  readonly page: number;
  readonly pageCount: number;
}

export type OdvLoadEvent = CustomEvent<OdvLoadEventDetail>;
export type OdvFontsResolvedEvent = CustomEvent<OdvFontsResolvedEventDetail>;
export type OdvA11yChangeEvent = CustomEvent<OdvA11yChangeEventDetail>;
export type OdvLocaleChangeEvent = CustomEvent<OdvLocaleChangeEventDetail>;
export type OdvErrorEvent = CustomEvent<OdvErrorEventDetail>;
export type OdvPageChangeEvent = CustomEvent<OdvPageChangeEventDetail>;

export interface OdvElementEventMap {
  'odv-load': OdvLoadEvent;
  'odv-fonts-resolved': OdvFontsResolvedEvent;
  'odv-page-change': OdvPageChangeEvent;
  'odv-a11y-change': OdvA11yChangeEvent;
  'odv-locale-change': OdvLocaleChangeEvent;
  'odv-error': OdvErrorEvent;
}

function isTruthyAttr(value: string | null): boolean {
  return value !== null && value !== 'false' && value !== '0';
}

function upgradeProperty(el: HTMLElement, prop: string): void {
  if (Object.prototype.hasOwnProperty.call(el, prop)) {
    const value = (el as unknown as Record<string, unknown>)[prop];
    delete (el as unknown as Record<string, unknown>)[prop];
    (el as unknown as Record<string, unknown>)[prop] = value;
  }
}

function parseRevisionMode(value: string | null): RevisionViewMode | undefined {
  if (value !== null && (REVISION_MODES as readonly string[]).includes(value)) {
    return value as RevisionViewMode;
  }
  return undefined;
}

function parseCredentials(value: string | null): RequestCredentials | undefined {
  if (value === 'include' || value === 'omit' || value === 'same-origin') {
    return value;
  }
  return undefined;
}

function parseUseDocumentFonts(value: string | null): OdvFontConfig['useDocumentFonts'] {
  if (value === null || value === '') {
    return undefined;
  }
  if (value === 'true' || value === '1') {
    return true;
  }
  if (value === 'false' || value === '0') {
    return false;
  }
  const parts = value
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '');
  return parts.length > 0 ? parts : undefined;
}

function toRendererMode(attrMode: string | null, viewMode: OdvViewMode, doc: OfficeDocumentIR): RenderMode {
  if (attrMode === 'page-sheet' || attrMode === 'paginated' || attrMode === 'reflow') {
    return attrMode as RenderMode;
  }
  if (viewMode === 'reader') {
    return 'reflow';
  }
  if (viewMode === 'pages') {
    return doc.kind === 'pdf' ? 'page-sheet' : 'paginated';
  }
  return 'reflow';
}

function paginateFlowIfNeeded(
  doc: OfficeDocumentIR,
  renderMode: RenderMode,
): PaginatedDocumentIR | undefined {
  if (renderMode !== 'paginated' || doc.kind !== 'flow') {
    return undefined;
  }
  return paginateDocument(doc, createHeuristicMeasureAdapter());
}

function hostFontUsageFor(doc: OfficeDocumentIR): readonly HostFontUsage[] {
  const usage = collectDocumentFontUsage(doc);
  return usage.activelyUsed.map((entry) => ({
    family: entry.family,
    weights: [...entry.weights],
    styles: [...entry.styles],
    sampleCodepoints: [...entry.sampleCodepoints],
    declaredOnly: entry.declaredOnly,
  }));
}

function inlineText(nodes: readonly InlineNode[]): string {
  let out = '';
  for (const node of nodes) {
    if (node.kind === 'text') {
      out += node.text;
    } else if (node.kind === 'break') {
      out += ' ';
    } else if ('children' in node && Array.isArray(node.children)) {
      out += inlineText(node.children as readonly InlineNode[]);
    }
  }
  return out.replace(/\s+/g, ' ').trim();
}

function appendStructureBlock(parent: HTMLElement, block: BlockNode, depth: number): void {
  if (block.kind === 'pageBreak') {
    return;
  }
  if (block.kind === 'table') {
    const item = document.createElement('li');
    item.setAttribute('role', 'treeitem');
    item.setAttribute('aria-level', String(Math.min(depth + 1, 6)));
    const name = block.caption ?? block.description ?? 'Table';
    item.textContent = name;
    parent.appendChild(item);
    const group = document.createElement('ul');
    group.setAttribute('role', 'group');
    for (const row of block.rows) {
      for (const cell of row.cells) {
        for (const child of cell.blocks) {
          appendStructureBlock(group, child, depth + 1);
        }
      }
    }
    if (group.childNodes.length > 0) {
      item.appendChild(group);
    }
    return;
  }
  const text = inlineText(block.children);
  const level = block.headingLevel;
  if (level !== undefined) {
    const item = document.createElement('li');
    item.setAttribute('role', 'treeitem');
    item.setAttribute('aria-level', String(Math.min(level, 6)));
    item.textContent = text !== '' ? text : `Heading ${level}`;
    parent.appendChild(item);
    return;
  }
  if (block.list !== undefined) {
    const item = document.createElement('li');
    item.setAttribute('role', 'treeitem');
    item.setAttribute('aria-level', String(Math.min(depth + 1, 6)));
    item.textContent = text !== '' ? text : 'List item';
    parent.appendChild(item);
    return;
  }
  if (text !== '') {
    const item = document.createElement('li');
    item.setAttribute('role', 'treeitem');
    item.setAttribute('aria-level', String(Math.min(depth + 1, 6)));
    item.textContent = text.length > 120 ? `${text.slice(0, 117)}…` : text;
    parent.appendChild(item);
  }
}

function renderStructureTree(doc: OfficeDocumentIR, host: HTMLElement, title: string | undefined): void {
  host.replaceChildren();
  const nav = document.createElement('nav');
  nav.className = 'odv-structure-tree';
  nav.setAttribute('aria-label', title ?? 'Document structure');
  const tree = document.createElement('ul');
  tree.setAttribute('role', 'tree');
  if (doc.kind === 'flow') {
    for (const section of doc.sections) {
      for (const block of section.blocks) {
        appendStructureBlock(tree, block, 0);
      }
    }
  } else if (doc.kind === 'presentation') {
    const pres = doc as PresentationIR;
    let slideNum = 0;
    for (const slide of pres.slides) {
      slideNum += 1;
      const item = document.createElement('li');
      item.setAttribute('role', 'treeitem');
      item.setAttribute('aria-level', '1');
      item.textContent = slide.title ?? `Slide ${slideNum}`;
      tree.appendChild(item);
    }
  } else if (doc.kind === 'pdf') {
    for (const page of doc.pages) {
      const pageItem = document.createElement('li');
      pageItem.setAttribute('role', 'treeitem');
      pageItem.setAttribute('aria-level', '1');
      pageItem.textContent = page.label ?? `Page ${page.pageNumber}`;
      const group = document.createElement('ul');
      group.setAttribute('role', 'group');
      for (const sem of page.pageSemantics ?? []) {
        const child = document.createElement('li');
        child.setAttribute('role', 'treeitem');
        child.setAttribute('aria-level', '2');
        if (sem.kind === 'heading' && sem.level !== undefined) {
          child.textContent = `Heading ${sem.level}`;
        } else {
          child.textContent = sem.kind;
        }
        group.appendChild(child);
      }
      if (group.childNodes.length > 0) {
        pageItem.appendChild(group);
      }
      tree.appendChild(pageItem);
    }
  }
  nav.appendChild(tree);
  host.appendChild(nav);
}

const HOST_CHROME_CSS = `
:host {
  display: block;
  contain: content;
  --odv-text-scale: 1;
  --odv-line-spacing: 1;
}
.odv-wc-region {
  display: flex;
  flex-direction: column;
  min-height: 12rem;
  background: var(--odv-surface-bg, #f4f2ee);
  color: var(--odv-text-color, #1a1a1a);
}
.odv-wc-viewport {
  flex: 1 1 auto;
  overflow: auto;
  position: relative;
}
.odv-wc-host {
  min-height: 8rem;
}
.odv-wc-status {
  font-size: 0.875rem;
  padding: 0.25rem 0.5rem;
}
.odv-visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.odv-wc-error {
  padding: 1rem;
  color: #b42318;
}
:host([data-focus-ring='always']) :focus-visible,
:host([data-focus-ring='high-contrast']) :focus-visible {
  outline: 2px solid var(--odv-focus-ring-color, #1a56db);
  outline-offset: 2px;
}
.odv-structure-tree {
  padding: 0.75rem 1rem;
  font-size: calc(1rem * var(--odv-text-scale, 1));
  line-height: var(--odv-line-spacing, 1);
}
.odv-structure-tree ul {
  list-style: none;
  margin: 0;
  padding-left: 1rem;
}
.odv-structure-tree > ul {
  padding-left: 0;
}
`;

export class OfficeDocumentViewerElement extends BaseElement {
  static readonly observedAttributes = OBSERVED_ATTRIBUTES;

  private handle: RenderHandle | null = null;
  private doc: OfficeDocumentIR | undefined;
  private loadSeq = 0;
  private currentPage = 1;
  private pageCount = 0;
  private fileName: string | undefined;
  private ownedSrcBlobUrl: string | null = null;
  private lastFontReport: FontResolutionReport | undefined;
  private srcCredentials: RequestCredentials = 'same-origin';

  private styleEl: HTMLStyleElement | null = null;
  private regionEl: HTMLElement | null = null;
  private toolbarEl: HTMLElement | null = null;
  private viewportEl: HTMLElement | null = null;
  private structureEl: HTMLElement | null = null;
  private statusEl: HTMLElement | null = null;
  private hostEl: HTMLElement | null = null;
  private emptyEl: HTMLElement | null = null;
  private errorEl: HTMLElement | null = null;

  private a11yPatch: OdvA11yConfig = {};
  private i18nPatch: OdvI18nConfig = {};
  private fontsValue: OdvFontConfig | null = null;
  private pdfA11yOptionsValue: Readonly<Record<string, unknown>> | undefined;

  private i18nController: ElementI18nController | null = null;
  private a11yWatcherDispose: (() => void) | null = null;
  private resolvedA11y: ResolvedA11yState = resolveA11yState();

  private batchScheduled = false;
  private keyboardListener: ((event: KeyboardEvent) => void) | null = null;
  private hashClickListener: ((event: Event) => void) | null = null;

  constructor() {
    super();
    if (typeof this.attachShadow === 'function') {
      const shadow = this.attachShadow({ mode: 'open' });
      const style = document.createElement('style');
      const region = document.createElement('div');
      region.className = 'odv-wc-region';
      region.setAttribute('part', 'region');
      const toolbar = document.createElement('div');
      toolbar.className = 'odv-wc-toolbar';
      toolbar.setAttribute('part', 'toolbar');
      toolbar.hidden = true;
      const viewport = document.createElement('div');
      viewport.className = 'odv-wc-viewport';
      viewport.setAttribute('part', 'viewport');
      const host = document.createElement('div');
      host.className = 'odv-wc-host odv-root';
      host.setAttribute('part', 'page');
      const structure = document.createElement('div');
      structure.className = 'odv-wc-structure';
      structure.setAttribute('part', 'structure');
      structure.hidden = true;
      const status = document.createElement('div');
      status.className = 'odv-wc-status odv-visually-hidden';
      status.setAttribute('part', 'status');
      status.setAttribute('aria-live', 'polite');
      status.setAttribute('aria-atomic', 'true');
      const empty = document.createElement('div');
      empty.className = 'odv-wc-empty';
      empty.setAttribute('part', 'empty');
      const err = document.createElement('div');
      err.className = 'odv-wc-error';
      err.setAttribute('part', 'error');
      err.setAttribute('role', 'alert');
      err.hidden = true;

      viewport.appendChild(host);
      viewport.appendChild(structure);
      region.appendChild(toolbar);
      region.appendChild(viewport);
      region.appendChild(status);
      shadow.appendChild(style);
      shadow.appendChild(region);
      shadow.appendChild(empty);
      shadow.appendChild(err);

      this.styleEl = style;
      this.regionEl = region;
      this.toolbarEl = toolbar;
      this.viewportEl = viewport;
      this.hostEl = host;
      this.structureEl = structure;
      this.statusEl = status;
      this.emptyEl = empty;
      this.errorEl = err;

      this.i18nController = new ElementI18nController({
        host: this,
        onChange: (state) => {
          this.applyChromeI18n(state);
          this.dispatchEvent(
            new CustomEvent('odv-locale-change', {
              detail: { state },
              bubbles: true,
              composed: true,
            }),
          );
        },
      });
    }
  }

  connectedCallback(): void {
    for (const prop of UPGRADE_PROPS) {
      upgradeProperty(this, prop);
    }
    this.applyPresentation();
    this.bindInteractionHandlers();
    void this.i18nController?.setHost(this).then(() => this.applyPresentation());
    this.startA11yWatcher();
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
    this.unbindInteractionHandlers();
    this.a11yWatcherDispose?.();
    this.a11yWatcherDispose = null;
    this.i18nController?.dispose();
    this.i18nController = null;
  }

  attributeChangedCallback(
    name: ObservedAttribute,
    oldValue: string | null,
    newValue: string | null,
  ): void {
    if (oldValue === newValue) {
      return;
    }
    if (name === 'src') {
      if (newValue !== null && newValue !== '') {
        void this.loadUrl(newValue);
      }
      return;
    }
    if (name === 'src-credentials') {
      this.srcCredentials = parseCredentials(newValue) ?? 'same-origin';
      return;
    }
    if (name === 'locale' || name === 'lang' || name === 'dir') {
      void this.scheduleConfigBatch();
      return;
    }
    if (name === 'font-manifest' || name === 'font-credentials' || name === 'use-document-fonts') {
      void this.scheduleConfigBatch();
      if (this.doc !== undefined) {
        this.renderDocument(this.doc);
      }
      return;
    }
    if (
      name === 'mode' ||
      name === 'theme' ||
      name === 'contrast' ||
      name === 'dyslexia-font' ||
      name === 'reduced-motion' ||
      name === 'text-scale' ||
      name === 'line-spacing' ||
      name === 'reading-width' ||
      name === 'pdf-a11y' ||
      name === 'focus-ring' ||
      name === 'keyboard-shortcuts' ||
      name === 'announce-page-changes' ||
      name === 'initial-focus' ||
      name === 'aria-label'
    ) {
      this.commitA11y();
    } else {
      this.applyPresentation();
    }
    if (
      this.doc !== undefined &&
      (name === 'mode' ||
        name === 'theme' ||
        name === 'contrast' ||
        name === 'dyslexia-font' ||
        name === 'revision-mode' ||
        name === 'pdf-a11y')
    ) {
      this.renderDocument(this.doc);
    }
  }

  get src(): string {
    return this.getAttribute('src') ?? '';
  }
  set src(value: string) {
    if (value === '') this.removeAttribute('src');
    else this.setAttribute('src', value);
  }

  get mode(): string {
    return this.getAttribute('mode') ?? 'pages';
  }
  set mode(value: string) {
    this.setAttribute('mode', value);
  }

  get theme(): string {
    return this.getAttribute('theme') ?? 'system';
  }
  set theme(value: string) {
    this.setAttribute('theme', value);
  }

  get contrast(): string {
    return this.getAttribute('contrast') ?? 'system';
  }
  set contrast(value: string) {
    this.setAttribute('contrast', value);
  }

  get dyslexiaFont(): boolean {
    return isTruthyAttr(this.getAttribute('dyslexia-font'));
  }
  set dyslexiaFont(value: boolean) {
    if (value) this.setAttribute('dyslexia-font', '');
    else this.removeAttribute('dyslexia-font');
  }

  get locale(): string {
    return this.getAttribute('locale') ?? 'auto';
  }
  set locale(value: string) {
    this.setAttribute('locale', value);
  }

  get pdfA11yOptions(): Readonly<Record<string, unknown>> | undefined {
    return this.pdfA11yOptionsValue;
  }
  set pdfA11yOptions(value: Readonly<Record<string, unknown>> | undefined) {
    this.pdfA11yOptionsValue = value;
    if (this.doc !== undefined) {
      void this.reloadDocumentBytes();
    }
  }

  get fonts(): OdvFontConfig | null {
    return this.buildFontsConfig();
  }
  set fonts(value: OdvFontConfig | null) {
    this.fontsValue = value;
    void this.scheduleConfigBatch();
    if (this.doc !== undefined) {
      this.renderDocument(this.doc);
    }
  }

  get a11y(): ResolvedA11yState {
    return this.resolvedA11y;
  }
  set a11y(patch: OdvA11yConfig) {
    this.a11yPatch = { ...this.a11yPatch, ...patch };
    void this.scheduleConfigBatch();
  }

  get i18n(): ResolvedI18nState {
    return this.i18nController?.state ?? ({} as ResolvedI18nState);
  }
  set i18n(patch: OdvI18nConfig) {
    this.i18nPatch = { ...this.i18nPatch, ...patch };
    void this.scheduleConfigBatch();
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
    const behavior = this.resolvedA11y.reducedMotion ? ('auto' as const) : ('smooth' as const);
    if (host !== null && typeof host.querySelector === 'function') {
      const target =
        host.querySelector<HTMLElement>(`[data-page-number="${clamped}"]`) ??
        host.querySelectorAll<HTMLElement>('.odv-page')[clamped - 1];
      if (target !== null && target !== undefined && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ block: 'start', behavior });
      }
    }
    const i18n = this.i18nController;
    const statusText =
      i18n !== null
        ? i18n.t('status.pageOf', { current: clamped, total })
        : `Page ${clamped} of ${total}`;
  if (this.resolvedA11y.announcePageChanges !== 'off') {
      this.setStatus(statusText, this.resolvedA11y.announcePageChanges);
    }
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
      this.applyPresentation();
    }
    try {
      const doc = await this.parseBytes(bytes);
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
      const response = await fetch(url, { credentials: this.srcCredentials });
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

  private async parseBytes(bytes: Uint8Array): Promise<OfficeDocumentIR> {
    const a11y = this.resolvedA11y;
    const pdfA11y = a11y.pdfA11y;
    return parseDocumentAsync(bytes, {
      pdfA11y,
      ...(this.pdfA11yOptionsValue !== undefined ? { pdfA11yOptions: this.pdfA11yOptionsValue } : {}),
    });
  }

  private async reloadDocumentBytes(): Promise<void> {
    // No byte cache today; hosts should call loadBytes again when pdfA11y options change.
  }

  private readA11yConfig(): OdvA11yConfig {
    const mode =
      this.getAttribute('mode') ?? this.a11yPatch.mode ?? this.a11yPatch.viewMode;
    return {
      ...this.a11yPatch,
      ...(mode !== null && mode !== '' ? { mode: mode as NonNullable<OdvA11yConfig['mode']> } : {}),
      ...(this.getAttribute('theme') !== null
        ? { theme: this.getAttribute('theme') as NonNullable<OdvA11yConfig['theme']> }
        : {}),
      ...(this.getAttribute('contrast') !== null
        ? { contrast: this.getAttribute('contrast') as NonNullable<OdvA11yConfig['contrast']> }
        : {}),
      ...(isTruthyAttr(this.getAttribute('dyslexia-font')) ? { dyslexiaFont: true } : {}),
      ...(this.getAttribute('reduced-motion') !== null
        ? {
            reducedMotion: this.getAttribute('reduced-motion') as NonNullable<
              OdvA11yConfig['reducedMotion']
            >,
          }
        : {}),
      ...(this.getAttribute('text-scale') !== null
        ? { textScale: this.getAttribute('text-scale')! }
        : {}),
      ...(this.getAttribute('line-spacing') !== null
        ? { lineSpacing: this.getAttribute('line-spacing')! }
        : {}),
      ...(this.getAttribute('reading-width') !== null
        ? {
            readingWidth: this.getAttribute('reading-width') as NonNullable<
              OdvA11yConfig['readingWidth']
            >,
          }
        : {}),
      ...(this.getAttribute('pdf-a11y') !== null
        ? { pdfA11y: this.getAttribute('pdf-a11y') as NonNullable<OdvA11yConfig['pdfA11y']> }
        : {}),
      ...(this.getAttribute('announce-page-changes') !== null
        ? {
            announcePageChanges: this.getAttribute('announce-page-changes') as NonNullable<
              OdvA11yConfig['announcePageChanges']
            >,
          }
        : {}),
      ...(this.getAttribute('keyboard-shortcuts') !== null
        ? {
            keyboardShortcuts: this.getAttribute('keyboard-shortcuts') as NonNullable<
              OdvA11yConfig['keyboardShortcuts']
            >,
          }
        : {}),
      ...(this.getAttribute('focus-ring') !== null
        ? { focusRing: this.getAttribute('focus-ring') as NonNullable<OdvA11yConfig['focusRing']> }
        : {}),
      ...(this.getAttribute('initial-focus') !== null
        ? {
            initialFocus: this.getAttribute('initial-focus') as NonNullable<
              OdvA11yConfig['initialFocus']
            >,
          }
        : {}),
      ...(this.hasAttribute('aria-label') ? { ariaLabel: this.getAttribute('aria-label') } : {}),
    };
  }

  private readI18nConfig(): OdvI18nConfig {
    const localeAttr = this.getAttribute('locale');
    const langAttr = this.getAttribute('lang');
    const locale = (localeAttr ?? langAttr ?? this.i18nPatch.locale) as OdvI18nConfig['locale'];
    const dir = (this.getAttribute('dir') ?? this.i18nPatch.dir) as OdvI18nConfig['dir'];
    const cfg: OdvI18nConfig = { ...this.i18nPatch };
    if (locale !== undefined) {
      cfg.locale = locale;
    }
    if (dir !== undefined) {
      cfg.dir = dir;
    }
    return cfg;
  }

  private buildFontsConfig(): OdvFontConfig | null {
    const manifest = this.getAttribute('font-manifest');
    const creds = parseCredentials(this.getAttribute('font-credentials'));
    const useDoc = parseUseDocumentFonts(this.getAttribute('use-document-fonts'));
    const base = this.fontsValue ?? {};
    if (manifest === null && creds === undefined && useDoc === undefined && Object.keys(base).length === 0) {
      return null;
    }
    return {
      ...base,
      ...(manifest !== null && manifest !== '' ? { manifestUrl: manifest } : {}),
      ...(creds !== undefined ? { credentials: creds } : {}),
      ...(useDoc !== undefined ? { useDocumentFonts: useDoc } : {}),
    };
  }

  private startA11yWatcher(): void {
    this.a11yWatcherDispose?.();
    const watcher = createA11yMediaWatcher(globalThis, () => {
      this.commitA11y(watcher.snapshot());
    });
    this.a11yWatcherDispose = () => watcher.dispose();
    this.commitA11y(watcher.snapshot());
  }

  private commitA11y(media = createA11yMediaWatcher(globalThis, () => {}).snapshot()): void {
    const next = resolveA11yState(this.readA11yConfig(), media);
    const prev = this.resolvedA11y;
    this.resolvedA11y = next;
    this.applyPresentation();
    if (
      prev.palette !== next.palette ||
      prev.reducedMotion !== next.reducedMotion ||
      prev.dyslexiaFont !== next.dyslexiaFont ||
      prev.textScale !== next.textScale ||
      prev.lineSpacing !== next.lineSpacing
    ) {
      this.dispatchEvent(
        new CustomEvent('odv-a11y-change', {
          detail: { state: next },
          bubbles: true,
          composed: true,
        }),
      );
    }
  }

  private async scheduleConfigBatch(): Promise<void> {
    if (this.batchScheduled) {
      return;
    }
    this.batchScheduled = true;
    await Promise.resolve();
    this.batchScheduled = false;
    this.commitA11y();
    const i18nCfg = this.readI18nConfig();
    await this.i18nController?.setConfig(i18nCfg);
    this.applyPresentation();
  }

  private applyChromeI18n(state: ResolvedI18nState): void {
    if (this.regionEl !== null) {
      this.regionEl.setAttribute('lang', state.locale);
      this.regionEl.setAttribute('dir', state.dir);
    }
  }

  private applyPresentation(): void {
    const a11y = this.resolvedA11y;
    const palette = a11y.palette as OdvTheme;
    const css = `${getBaseStylesheet(palette)}${HOST_CHROME_CSS}`;
    const nonce = this.getAttribute('csp-nonce');
    const shadow = this.shadowRoot;
    if (shadow !== null && 'adoptedStyleSheets' in shadow && typeof CSSStyleSheet !== 'undefined') {
      let sheet = shadow.adoptedStyleSheets?.[0];
      if (!(sheet instanceof CSSStyleSheet)) {
        sheet = new CSSStyleSheet();
        shadow.adoptedStyleSheets = [sheet];
      }
      void sheet.replace(css);
      if (this.styleEl !== null) {
        this.styleEl.textContent = '';
      }
    } else if (this.styleEl !== null) {
      if (nonce !== null && nonce !== '') {
        this.styleEl.setAttribute('nonce', nonce);
      }
      this.styleEl.textContent = css;
    }

    if (this.isConnected !== false) {
      this.style.setProperty('--odv-text-scale', String(a11y.textScale));
      this.style.setProperty('--odv-line-spacing', String(a11y.lineSpacing));
      this.dataset.focusRing = a11y.focusRing;
      this.dataset.dyslexiaFont = a11y.dyslexiaFont ? 'true' : 'false';
      this.dataset.readingWidth = a11y.readingWidth;
    }

    const hostAria = this.getAttribute('aria-label');
    if (this.regionEl !== null) {
      if (hostAria !== null && hostAria.trim() !== '') {
        this.regionEl.removeAttribute('role');
        this.regionEl.removeAttribute('aria-label');
      } else {
        this.regionEl.setAttribute('role', 'region');
        const title =
          this.getAttribute('document-title') ??
          (this.fileName !== undefined ? `Office document: ${this.fileName}` : undefined);
        if (title !== null && title !== undefined) {
          this.regionEl.setAttribute('aria-label', title);
        }
      }
    }

    if (this.statusEl !== null && a11y.announcePageChanges !== 'off') {
      this.statusEl.setAttribute('aria-live', a11y.announcePageChanges);
    }

    const i18n = this.i18nController?.state;
    if (i18n !== undefined) {
      this.applyChromeI18n(i18n);
    }
  }

  private renderDocument(doc: OfficeDocumentIR): void {
    this.clearError();
    this.doc = doc;
    this.disposeHandle();
    this.lastFontReport = undefined;

    const host = this.hostEl;
    const structure = this.structureEl;
    if (host === null || structure === null) {
      return;
    }

    const viewMode = this.resolvedA11y.viewMode;
    const isStructure = viewMode === 'structure';

    host.hidden = isStructure;
    structure.hidden = !isStructure;
    if (this.emptyEl !== null) {
      this.emptyEl.hidden = true;
    }

    if (isStructure) {
      const title = this.getAttribute('document-title') ?? this.fileName;
      renderStructureTree(doc, structure, title ?? undefined);
      const integrity = computeDocumentIntegrity(doc);
      this.setStatus(this.i18nController?.t('status.ready') ?? 'Document loaded');
      this.dispatchEvent(
        new CustomEvent('odv-load', {
          detail: { doc, integrity },
          bubbles: true,
          composed: true,
        }),
      );
      return;
    }

    const attrMode = this.getAttribute('mode');
    const renderMode = toRendererMode(attrMode, viewMode, doc);
    const theme = this.resolvedA11y.palette as OdvTheme;
    const paginated = paginateFlowIfNeeded(doc, renderMode);
    const revisionMode = parseRevisionMode(this.getAttribute('revision-mode'));
    const fonts = this.buildFontsConfig();

    const contentLang = doc.metadata.language;

    this.handle = mountDocument(host, doc, {
      mode: renderMode,
      theme,
      injectStyles: 'none',
      dyslexia: this.resolvedA11y.dyslexiaFont,
      ...(paginated !== undefined ? { paginated } : {}),
      ...(revisionMode !== undefined ? { revisionMode } : {}),
      ...(fonts !== null ? { hostFonts: fonts } : {}),
      hostFontUsage: hostFontUsageFor(doc),
      onFontsResolved: (report) => {
        this.lastFontReport = report;
        this.dispatchEvent(
          new CustomEvent('odv-fonts-resolved', {
            detail: { report },
            bubbles: true,
            composed: true,
          }),
        );
      },
    });

    if (typeof contentLang === 'string' && contentLang !== '') {
      host.setAttribute('lang', contentLang);
      host.setAttribute('dir', isRtlLocale(contentLang) ? 'rtl' : 'ltr');
    } else {
      host.removeAttribute('lang');
      host.removeAttribute('dir');
    }

    this.refreshPageMetrics(host);
    const integrity = computeDocumentIntegrity(doc);
    const ready = this.i18nController?.t('status.ready') ?? 'Document loaded';
    this.setStatus(ready);
    this.dispatchEvent(
      new CustomEvent('odv-load', {
        detail: { doc, integrity, fontReport: this.lastFontReport },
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

  private setStatus(message: string, politeness: 'polite' | 'assertive' = 'polite'): void {
    if (this.statusEl !== null) {
      if (this.statusEl.getAttribute('aria-live') !== politeness) {
        this.statusEl.setAttribute('aria-live', politeness);
      }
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
    const message =
      error instanceof Error
        ? error.message
        : this.i18nController?.t('error.generic') ?? 'The document could not be loaded or parsed.';
    if (this.hostEl !== null) {
      this.hostEl.replaceChildren();
      this.hostEl.hidden = false;
    }
    if (this.structureEl !== null) {
      this.structureEl.hidden = true;
      this.structureEl.replaceChildren();
    }
    if (this.errorEl !== null) {
      this.errorEl.hidden = false;
      this.errorEl.textContent = message;
    }
    this.setStatus(message, 'assertive');
  }

  private clearError(): void {
    if (this.errorEl !== null) {
      this.errorEl.hidden = true;
      this.errorEl.textContent = '';
    }
  }

  private bindInteractionHandlers(): void {
    this.unbindInteractionHandlers();
    this.keyboardListener = (event: KeyboardEvent) => this.onKeyDown(event);
    const hashListener = (event: Event) => this.onHashClick(event);
    this.hashClickListener = hashListener;
    this.addEventListener('keydown', this.keyboardListener);
    this.shadowRoot?.addEventListener('click', hashListener);
  }

  private unbindInteractionHandlers(): void {
    if (this.keyboardListener !== null) {
      this.removeEventListener('keydown', this.keyboardListener);
      this.keyboardListener = null;
    }
    const root = this.shadowRoot;
    if (this.hashClickListener !== null && root !== null) {
      root.removeEventListener('click', this.hashClickListener);
      this.hashClickListener = null;
    }
  }

  private onKeyDown(event: KeyboardEvent): void {
    const scope = this.resolvedA11y.keyboardShortcuts;
    if (scope === 'none') {
      return;
    }
    if (scope === 'element' && !this.contains(event.target as Node)) {
      return;
    }
    switch (event.key) {
      case 'PageDown':
        event.preventDefault();
        this.goToPage(this.currentPage + 1);
        break;
      case 'PageUp':
        event.preventDefault();
        this.goToPage(this.currentPage - 1);
        break;
      case '+':
      case '=':
        event.preventDefault();
        this.setAttribute('text-scale', String(Math.min(3, this.resolvedA11y.textScale + 0.1)));
        break;
      case '-':
      case '_':
        event.preventDefault();
        this.setAttribute('text-scale', String(Math.max(0.5, this.resolvedA11y.textScale - 0.1)));
        break;
      case '1':
        event.preventDefault();
        this.setAttribute('mode', 'pages');
        break;
      case '2':
        event.preventDefault();
        this.setAttribute('mode', 'reader');
        break;
      case '3':
        event.preventDefault();
        this.setAttribute('mode', 'structure');
        break;
      default:
        break;
    }
  }

  private onHashClick(event: Event): void {
    const target = event.target as { closest?: (sel: string) => Element | null } | null;
    if (target === null || typeof target.closest !== 'function') {
      return;
    }
    const anchor = target.closest('a');
    if (anchor === null) {
      return;
    }
    const href = anchor.getAttribute('href');
    if (href === null || !href.startsWith('#')) {
      return;
    }
    const id = decodeURIComponent(href.slice(1));
    const root = this.shadowRoot;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id;
    const el =
      root?.getElementById(id) ??
      (this.hostEl?.querySelector(`#${escaped}`) as HTMLElement | null);
    if (el !== null && typeof el.scrollIntoView === 'function') {
      event.preventDefault();
      const behavior = this.resolvedA11y.reducedMotion ? ('auto' as const) : ('smooth' as const);
      el.scrollIntoView({ block: 'nearest', behavior });
    }
  }
}

export async function renderBytesToHtml(
  bytes: Uint8Array,
  options: RenderBytesToHtmlOptions = {},
): Promise<string> {
  const modeAttr = options.mode ?? 'paginated';
  const viewMode = normalizeViewMode(modeAttr);
  const theme = (options.theme ?? 'light') as OdvTheme;
  const doc = await parseDocumentAsync(bytes);
  const renderMode: RenderMode =
    viewMode === 'reader' ? 'reflow' : doc.kind === 'pdf' ? 'page-sheet' : 'paginated';
  const paginated = paginateFlowIfNeeded(doc, renderMode);
  const { html } = renderDocumentToHtml(doc, {
    mode: renderMode,
    theme,
    ...(paginated !== undefined ? { paginated } : {}),
  });
  const css = getBaseStylesheet(theme);
  const langAttr = options.lang !== undefined && options.lang !== '' ? ` lang="${options.lang}"` : '';
  return `<style>${css}</style><div class="odv-root odv-mode-${renderMode}" data-theme="${theme}"${langAttr}>${html}</div>`;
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

export type {
  FontManifest,
  FontResolutionReport,
  OdvFontConfig,
} from '@office-document-viewer/renderer';