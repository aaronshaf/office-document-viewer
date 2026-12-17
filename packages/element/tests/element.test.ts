import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  collectDocumentFontUsage,
  type FlowDocumentIR,
  type OfficeDocumentIR,
  type ParagraphBlock,
} from '@office-document-viewer/core';

const SAMPLE_DOCX = new Uint8Array(
  readFileSync(
    resolve(fileURLToPath(import.meta.url), '../../../../tools/validation/corpus/english-en.docx'),
  ),
);

const enc = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);

function minimalPdf(): Uint8Array {
  const body = 'BT /F1 12 Tf 72 720 Td (PDF) Tj ET';
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
    `4 0 obj\n<< /Length ${body.length} >>\nstream\n${body}\nendstream\nendobj\n`,
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];
  let pdf = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets: number[] = [0];
  let pos = pdf.length;
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(pos);
    pdf += objects[i]!;
    pos = pdf.length;
  }
  const xrefPos = pos;
  pdf += 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n';
  pdf += `${xrefPos}\n%%EOF\n`;
  return enc(pdf);
}

function flowDoc(text: string, language?: string): FlowDocumentIR {
  const para: ParagraphBlock = {
    kind: 'paragraph',
    style: {},
    pagination: {},
    children: [{ kind: 'text', text, style: {} }],
  };
  return {
    kind: 'flow',
    format: 'docx',
    metadata: language !== undefined ? { language } : {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    footnotes: {},
    sections: [
      {
        id: 's1',
        pageSetup: {
          widthPt: 612,
          heightPt: 792,
          orientation: 'portrait',
          marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
          headerDistancePt: 36,
          footerDistancePt: 36,
          columns: 1,
          differentFirstPage: false,
          evenAndOddHeaders: false,
        },
        blocks: [para],
      },
    ],
  };
}

type ElementModule = typeof import('../src/element.js');
type OdvFontConfig = import('../src/element.js').OdvFontConfig;

describe('renderBytesToHtml', () => {
  it('returns styled HTML for DOCX and PDF buffers', async () => {
    const { renderBytesToHtml } = await import('../src/element.js');
    const docxHtml = await renderBytesToHtml(SAMPLE_DOCX, { mode: 'paginated', theme: 'light' });
    expect(docxHtml).toContain('<style>');
    expect(docxHtml).toContain('odv-root');
    expect(docxHtml).toContain('odv-mode-paginated');

    const pdfHtml = await renderBytesToHtml(minimalPdf(), { mode: 'reflow', theme: 'dark' });
    expect(pdfHtml).toContain('odv-mode-reflow');
    expect(pdfHtml).toContain('data-theme="dark"');
  });
});

describe('OfficeDocumentViewerElement (SSR)', () => {
  it('imports without browser globals and register is a no-op', async () => {
    vi.resetModules();
    const mod = await import('../src/element.js');
    expect(mod.OfficeDocumentViewerElement).toBeDefined();
    expect(() => mod.registerOfficeDocumentViewer()).not.toThrow();
  });
});

describe('OfficeDocumentViewerElement (DOM)', () => {
  let elMod: ElementModule;
  let registry: Map<string, CustomElementConstructor>;
  let mountSpy: ReturnType<typeof vi.spyOn>;
  const dispose = vi.fn();
  let revokeSpy: ReturnType<typeof vi.spyOn>;
  let DivNodeClass: new () => {
    className: string;
    setAttribute: (name: string, value: string) => void;
    appendChild: (n: unknown) => unknown;
    scrollIntoView: ReturnType<typeof vi.fn>;
  };

  const originals = {
    HTMLElement: globalThis.HTMLElement,
    document: globalThis.document,
    customElements: globalThis.customElements,
    fetch: globalThis.fetch,
    URL: globalThis.URL,
  };

  beforeEach(async () => {
    vi.resetModules();
    dispose.mockReset();
    registry = new Map();
    revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    class DivNode {
      tagName = 'DIV';
      className = '';
      textContent = '';
      innerHTML = '';
      hidden = false;
      id = '';
      parentElement: DivNode | BrowserElement | null = null;
      ownerDocument: Document | null = null;
      private readonly attrs = new Map<string, string>();
      private readonly childNodes: DivNode[] = [];
      readonly classList = { add: vi.fn(), remove: vi.fn() };
      scrollIntoView = vi.fn();
      getRootNode(): Node {
        let current: DivNode | BrowserElement | null = this;
        while (current?.parentElement !== null && current?.parentElement !== undefined) {
          current = current.parentElement;
        }
        return (current ?? this) as unknown as Node;
      }
      replaceChildren(): void {
        for (const child of this.childNodes) {
          child.parentElement = null;
        }
        this.childNodes.length = 0;
        this.innerHTML = '';
        this.textContent = '';
      }
      appendChild(node: DivNode): DivNode {
        node.parentElement = this;
        this.childNodes.push(node);
        if (node.textContent) {
          this.textContent += node.textContent;
        }
        return node;
      }
      private walk(selector: string): DivNode | null {
        if (selector.startsWith('#')) {
          const id = selector.slice(1);
          if (this.id === id) return this;
        }
        if (selector.startsWith('.') && this.className.includes(selector.slice(1))) {
          return this;
        }
        if (selector === '.odv-wc-error' && this.className === 'odv-wc-error') {
          return this;
        }
        if (selector.startsWith('[data-page-number=')) {
          const n = selector.match(/\d+/)?.[0];
          if (this.getAttribute('data-page-number') === n) return this;
        }
        if (selector === '[data-total-pages]' && this.hasAttribute('data-total-pages')) {
          return this;
        }
        for (const child of this.childNodes) {
          const hit = child.walk(selector);
          if (hit !== null) return hit;
        }
        return null;
      }
      querySelector(selector: string): DivNode | null {
        return this.walk(selector);
      }
      querySelectorAll(selector: string): DivNode[] {
        const hits: DivNode[] = [];
        const visit = (node: DivNode): void => {
          if (selector === '.odv-page' && node.className.includes('odv-page')) {
            hits.push(node);
          }
          if (selector === '[data-page-number]' && node.hasAttribute('data-page-number')) {
            hits.push(node);
          }
          for (const child of node.childNodes) {
            visit(child);
          }
        };
        visit(this);
        return hits;
      }
      hasAttribute(name: string): boolean {
        return this.attrs.has(name);
      }
      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
      }
      setAttribute(name: string, value: string): void {
        if (name === 'id') {
          this.id = value;
        }
        this.attrs.set(name, value);
      }
      remove(): void {}
      removeAttribute(name: string): void {
        if (name === 'id') {
          this.id = '';
        }
        this.attrs.delete(name);
      }
      closest(selector: string): DivNode | null {
        if (selector === 'a' && this.tagName === 'A') {
          return this;
        }
        return null;
      }
    }

    class SimpleShadow extends EventTarget {
      adoptedStyleSheets: unknown[] = [];
      readonly host: BrowserElement;
      private readonly children: (DivNode | StyleNode)[] = [];
      constructor(host: BrowserElement) {
        super();
        this.host = host;
      }
      appendChild(node: DivNode | StyleNode): DivNode | StyleNode {
        this.children.push(node);
        return node;
      }
      getElementById(id: string): DivNode | null {
        for (const child of this.children) {
          if (child instanceof DivNode) {
            const hit = child.querySelector(`#${id}`);
            if (hit !== null) return hit;
          }
        }
        return null;
      }
      querySelector(selector: string): DivNode | null {
        for (const child of this.children) {
          if (child instanceof DivNode) {
            const hit = child.querySelector(selector);
            if (hit !== null) return hit;
          }
        }
        return null;
      }
    }

    class StyleNode {
      textContent = '';
      setAttribute(): void {}
    }

    class BrowserElement extends EventTarget {
      shadowRoot: SimpleShadow | null = null;
      parentElement: null = null;
      readonly style = { setProperty: vi.fn() };
      dataset: Record<string, string> = {};
      private readonly attrs = new Map<string, string>();

      getRootNode(): Node {
        return this as unknown as Node;
      }

      contains(target: Node | null): boolean {
        return target === (this as unknown as Node);
      }

      attachShadow(_init: ShadowRootInit): SimpleShadow {
        if (this.shadowRoot === null) {
          this.shadowRoot = new SimpleShadow(this);
        }
        return this.shadowRoot;
      }

      getAttribute(name: string): string | null {
        return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null;
      }

      hasAttribute(name: string): boolean {
        return this.attrs.has(name);
      }

      setAttribute(name: string, value: string): void {
        const old = this.getAttribute(name);
        this.attrs.set(name, value);
        const el = this as unknown as InstanceType<ElementModule['OfficeDocumentViewerElement']>;
        el.attributeChangedCallback?.(name, old, value);
      }

      removeAttribute(name: string): void {
        const old = this.getAttribute(name);
        this.attrs.delete(name);
        const el = this as unknown as InstanceType<ElementModule['OfficeDocumentViewerElement']>;
        el.attributeChangedCallback?.(name, old, null);
      }

      connectedCallback(): void {
        const el = this as unknown as InstanceType<ElementModule['OfficeDocumentViewerElement']>;
        el.connectedCallback();
      }

      disconnectedCallback(): void {
        const el = this as unknown as InstanceType<ElementModule['OfficeDocumentViewerElement']>;
        el.disconnectedCallback();
      }

      dispatchEvent(event: Event): boolean {
        return EventTarget.prototype.dispatchEvent.call(this, event);
      }
    }

    const docStub = {
      createElement: (tag: string) => {
        if (tag === 'style') return new StyleNode();
        if (tag === 'nav') {
          const nav = new DivNode();
          nav.className = 'odv-structure-tree';
          return nav;
        }
        const node = new DivNode();
        node.tagName = tag.toUpperCase();
        node.ownerDocument = docStub as never;
        return node;
      },
    };

    globalThis.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }) as typeof matchMedia;

    DivNodeClass = DivNode;

    globalThis.HTMLElement = BrowserElement as unknown as typeof HTMLElement;
    globalThis.document = docStub as unknown as Document;
    globalThis.customElements = {
      get: (name: string) => registry.get(name),
      define: (name: string, ctor: CustomElementConstructor) => registry.set(name, ctor),
    } as CustomElementRegistry;

    const renderer = await import('@office-document-viewer/renderer');
    mountSpy = vi.spyOn(renderer, 'mountDocument').mockReturnValue({ outline: [], dispose });
    elMod = await import('../src/element.js');
  });

  afterEach(() => {
    globalThis.HTMLElement = originals.HTMLElement;
    globalThis.document = originals.document;
    globalThis.customElements = originals.customElements;
    globalThis.fetch = originals.fetch;
    globalThis.URL = originals.URL;
    vi.unstubAllGlobals();
    mountSpy?.mockRestore();
    revokeSpy?.mockRestore();
    vi.restoreAllMocks();
  });

  function createViewer(): InstanceType<ElementModule['OfficeDocumentViewerElement']> {
    const el = new elMod.OfficeDocumentViewerElement();
    el.connectedCallback();
    return el;
  }

  it('loadBytes returns IR, dispatches odv-load, and remounts on attribute changes', async () => {
    const el = createViewer();
    const loads: CustomEvent[] = [];
    el.addEventListener('odv-load', (e) => loads.push(e as CustomEvent));

    const ir = await el.loadBytes(SAMPLE_DOCX, 'sample.docx');
    expect(ir.kind).toBe('flow');
    expect(el.getDocument()).toBe(ir);
    expect(mountSpy).toHaveBeenCalledTimes(1);
    expect(loads).toHaveLength(1);
    expect(loads[0]?.detail.integrity.grade).toBeDefined();

    const before = mountSpy.mock.calls.length;
    el.setAttribute('mode', 'reflow');
    el.setAttribute('theme', 'dark');
    expect(mountSpy.mock.calls.length).toBe(before + 2);
    const lastOpts = mountSpy.mock.calls.at(-1)?.[2];
    expect(lastOpts?.mode).toBe('reflow');
    expect(lastOpts?.theme).toBe('dark');
  });

  it('invalid bytes dispatch odv-error and reject loadBytes', async () => {
    const el = createViewer();
    const errors: CustomEvent[] = [];
    el.addEventListener('odv-error', (e) => errors.push(e as CustomEvent));
    await expect(el.loadBytes(new Uint8Array([0, 1, 2]))).rejects.toBeDefined();
    expect(errors).toHaveLength(1);
  });

  it('goToPage emits odv-page-change and updates status', async () => {
    const el = createViewer();
    await el.loadBytes(SAMPLE_DOCX);

    const host = mountSpy.mock.calls[0]?.[0] as {
      appendChild: (n: unknown) => void;
      querySelectorAll: (sel: string) => unknown[];
    } | undefined;
    const scrollIntoView = vi.fn();
    const page = new DivNodeClass();
    page.className = 'odv-page';
    page.setAttribute('data-page-number', '1');
    page.setAttribute('data-total-pages', '3');
    page.scrollIntoView = scrollIntoView;
    (host as DivNode).appendChild(page);

    const changes: CustomEvent[] = [];
    el.addEventListener('odv-page-change', (e) => changes.push(e as CustomEvent));
    el.goToPage(1);

    expect(changes).toHaveLength(1);
    expect(changes[0]?.detail.page).toBe(1);
    expect(changes[0]?.detail.pageCount).toBeGreaterThan(0);
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it('loadFile revokes blob URL on disconnect', async () => {
    const el = createViewer();
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:odv-test');
    const file = new File([SAMPLE_DOCX], 'english-en.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });

    await el.loadFile(file);
    expect(createSpy).toHaveBeenCalled();
    el.disconnectedCallback();
    expect(revokeSpy).toHaveBeenCalledWith('blob:odv-test');
    createSpy.mockRestore();
  });

  it('lang attribute is reflected on the region and aria-label uses fileName', async () => {
    const el = createViewer();
    el.setAttribute('lang', 'fr');
    await el.loadBytes(SAMPLE_DOCX, 'lettre.docx');
    const region = el.shadowRoot?.querySelector('.odv-wc-region') as DivNode | undefined;
    expect(region?.getAttribute('lang')).toBe('fr');
    expect(region?.getAttribute('aria-label')).toContain('lettre.docx');
  });

  it('disconnectedCallback disposes mount handle', async () => {
    const el = createViewer();
    await el.loadBytes(SAMPLE_DOCX);
    el.disconnectedCallback();
    expect(dispose).toHaveBeenCalled();
  });

  it('registerOfficeDocumentViewer is idempotent', () => {
    elMod.registerOfficeDocumentViewer('office-document-viewer-sdk');
    const first = registry.get('office-document-viewer-sdk');
    elMod.registerOfficeDocumentViewer('office-document-viewer-sdk');
    expect(registry.get('office-document-viewer-sdk')).toBe(first);
  });

  it('pre-upgrade property bags are upgraded in connectedCallback', async () => {
    const el = new elMod.OfficeDocumentViewerElement();
    (el as unknown as { fonts: OdvFontConfig }).fonts = { manifestUrl: '/fonts.json' };
    (el as unknown as { a11y: { dyslexiaFont: boolean } }).a11y = { dyslexiaFont: true };
    el.connectedCallback();
    expect(el.fonts?.manifestUrl).toBe('/fonts.json');
    expect(el.a11y.dyslexiaFont).toBe(true);
  });

  it('wires host fonts and emits odv-fonts-resolved', async () => {
    const el = createViewer();
    el.setAttribute('font-manifest', '/api/fonts.json');
    el.fonts = { credentials: 'include' };
    const fontsResolved: CustomEvent[] = [];
    el.addEventListener('odv-fonts-resolved', (e) => fontsResolved.push(e as CustomEvent));
    const core = await import('@office-document-viewer/core');
    const parseSpy = vi.spyOn(core, 'parseDocumentAsync');
    await el.loadBytes(SAMPLE_DOCX, 'sample.docx');
    expect(parseSpy).toHaveBeenCalled();
    const mountOpts = mountSpy.mock.calls.at(-1)?.[2] as {
      hostFonts?: { manifestUrl?: string; credentials?: string };
      hostFontUsage?: unknown[];
      injectStyles?: string;
      onFontsResolved?: (r: unknown) => void;
    };
    expect(mountOpts?.hostFonts?.manifestUrl).toBe('/api/fonts.json');
    expect(mountOpts?.hostFonts?.credentials).toBe('include');
    expect(mountOpts?.injectStyles).toBe('none');
    const usage = collectDocumentFontUsage(el.getDocument()!);
    expect(mountOpts?.hostFontUsage?.length).toBe(usage.activelyUsed.length);
    mountOpts?.onFontsResolved?.({ families: [], durationMs: 1, partialFailure: false });
    expect(fontsResolved).toHaveLength(1);
    parseSpy.mockRestore();
  });

  it('applies i18n overrides to chrome lang and emits odv-locale-change', async () => {
    const el = createViewer();
    const locales: CustomEvent[] = [];
    el.addEventListener('odv-locale-change', (e) => locales.push(e as CustomEvent));
    el.i18n = { locale: 'de', messages: { 'mode.pages': 'Blätter' } };
    await new Promise((r) => setTimeout(r, 0));
    expect(el.i18n.locale).toBe('de');
    expect(el.i18n.messages['mode.pages']).toBe('Blätter');
    expect(locales.length).toBeGreaterThan(0);
    const region = el.shadowRoot?.querySelector('.odv-wc-region') as DivNodeClass | undefined;
    expect(region?.getAttribute('lang')).toBe('de');
  });

  it('separates RTL chrome from LTR document content on .odv-root', async () => {
    const el = createViewer();
    el.setAttribute('locale', 'ar');
    el.setAttribute('dir', 'auto');
    const core = await import('@office-document-viewer/core');
    vi.spyOn(core, 'parseDocumentAsync').mockResolvedValue(flowDoc('Hello', 'en'));
    await el.loadBytes(SAMPLE_DOCX);
    const region = el.shadowRoot?.querySelector('.odv-wc-region');
    const root = mountSpy.mock.calls.at(-1)?.[0] as InstanceType<typeof DivNodeClass>;
    expect(region?.getAttribute('dir')).toBe('rtl');
    expect(root.getAttribute('dir')).toBe('ltr');
  });

  it('reflects a11y attributes into resolved state and dataset', () => {
    const el = createViewer();
    el.setAttribute('theme', 'dark');
    el.setAttribute('contrast', 'high');
    el.setAttribute('dyslexia-font', 'true');
    el.setAttribute('reduced-motion', 'reduce');
    expect(el.a11y.palette).toBe('high-contrast-dark');
    expect(el.a11y.dyslexiaFont).toBe(true);
    expect(el.a11y.reducedMotion).toBe(true);
    expect(el.dataset.dyslexiaFont).toBe('true');
  });

  it('mode structure renders a tree without calling mountDocument', async () => {
    const el = createViewer();
    el.setAttribute('mode', 'structure');
    const core = await import('@office-document-viewer/core');
    vi.spyOn(core, 'parseDocumentAsync').mockResolvedValue(flowDoc('Title line'));
    await el.loadBytes(SAMPLE_DOCX);
    expect(mountSpy).not.toHaveBeenCalled();
    const structure = el.shadowRoot?.querySelector('.odv-wc-structure');
    expect(structure?.hidden).toBe(false);
    expect(structure?.textContent).toContain('Title line');
  });

  it('passes pdf-a11y=off into parseDocumentAsync', async () => {
    const el = createViewer();
    el.setAttribute('pdf-a11y', 'off');
    const core = await import('@office-document-viewer/core');
    const parseSpy = vi.spyOn(core, 'parseDocumentAsync');
    await el.loadBytes(minimalPdf());
    expect(parseSpy.mock.calls[0]?.[1]).toMatchObject({ pdfA11y: 'off' });
    parseSpy.mockRestore();
  });

  it('keyboard shortcuts change pages and modes when scope is element', async () => {
    const el = createViewer();
    el.setAttribute('keyboard-shortcuts', 'element');
    await el.loadBytes(SAMPLE_DOCX);
    const host = mountSpy.mock.calls.at(-1)?.[0] as InstanceType<typeof DivNodeClass>;
    const page1 = new DivNodeClass();
    page1.className = 'odv-page';
    page1.setAttribute('data-page-number', '1');
    host.appendChild(page1);
    const page2 = new DivNodeClass();
    page2.className = 'odv-page';
    page2.setAttribute('data-page-number', '2');
    host.appendChild(page2);
    el.goToPage(1);
    const changes: CustomEvent[] = [];
    el.addEventListener('odv-page-change', (e) => changes.push(e as CustomEvent));
    const keyEvt = (key: string): Event =>
      Object.assign(new Event('keydown', { bubbles: true }), { key, preventDefault: vi.fn() });
    el.dispatchEvent(keyEvt('PageDown'));
    expect(changes.at(-1)?.detail.page).toBe(2);

    el.dispatchEvent(keyEvt('2'));
    expect(el.getAttribute('mode')).toBe('reader');
    el.dispatchEvent(keyEvt('3'));
    expect(el.getAttribute('mode')).toBe('structure');
  });

  it('intercepts in-shadow #hash links without changing location', async () => {
    const el = createViewer();
    const target = new DivNodeClass();
    target.id = 'odv-fn-1';
    target.scrollIntoView = vi.fn();
    el.shadowRoot?.appendChild(target);
    const link = document.createElement('a') as unknown as InstanceType<typeof DivNodeClass>;
    link.setAttribute('href', '#odv-fn-1');
    let defaultPrevented = false;
    const clicked = {
      target: link,
      preventDefault: () => {
        defaultPrevented = true;
      },
    } as unknown as Event;
    (el as unknown as { onHashClick: (e: Event) => void }).onHashClick(clicked);
    expect(defaultPrevented).toBe(true);
    expect(target.scrollIntoView).toHaveBeenCalled();
  });

  it('odv-a11y-change fires when the a11y property bag updates', async () => {
    const el = createViewer();
    const events: CustomEvent[] = [];
    el.addEventListener('odv-a11y-change', (e) => events.push(e as CustomEvent));
    el.a11y = { textScale: '125%' };
    await new Promise((r) => setTimeout(r, 0));
    expect(events.length).toBeGreaterThan(0);
    expect(events.at(-1)?.detail.state.textScale).toBe(1.25);
  });

  it('host aria-label removes nested region aria to avoid double announcement', async () => {
    const el = createViewer();
    el.setAttribute('aria-label', 'Quarterly report');
    await el.loadBytes(SAMPLE_DOCX);
    const region = el.shadowRoot?.querySelector('.odv-wc-region');
    expect(region?.getAttribute('aria-label')).toBeNull();
    expect(region?.getAttribute('role')).toBeNull();
  });

  it('loadUrl ignores stale fetch results via loadSeq', async () => {
    const el = createViewer();
    let resolveFirst: (v: Response) => void = () => {};
    const first = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    const buf = SAMPLE_DOCX.buffer.slice(
      SAMPLE_DOCX.byteOffset,
      SAMPLE_DOCX.byteOffset + SAMPLE_DOCX.byteLength,
    );
    globalThis.fetch = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: async () => buf,
      }) as typeof fetch;

    const p1 = el.loadUrl('/a.docx');
    void el.loadUrl('/b.docx');
    resolveFirst({ ok: true, arrayBuffer: async () => buf } as Response);
    await p1;
    await new Promise((r) => setTimeout(r, 0));

    expect(mountSpy).toHaveBeenCalledTimes(1);
    const mountedDoc = mountSpy.mock.calls[0]?.[1] as OfficeDocumentIR;
    expect(mountedDoc.kind).toBe('flow');
  });
});