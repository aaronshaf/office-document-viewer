import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowDocumentIR, OfficeDocumentIR, ParagraphBlock } from '@office-document-viewer/core';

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

function flowDoc(text: string): FlowDocumentIR {
  const para: ParagraphBlock = {
    kind: 'paragraph',
    style: {},
    pagination: {},
    children: [{ kind: 'text', text, style: {} }],
  };
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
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
      className = '';
      textContent = '';
      innerHTML = '';
      hidden = false;
      private readonly attrs = new Map<string, string>();
      private readonly childNodes: DivNode[] = [];
      readonly classList = { add: vi.fn(), remove: vi.fn() };
      scrollIntoView = vi.fn();
      replaceChildren(): void {
        this.childNodes.length = 0;
        this.innerHTML = '';
        this.textContent = '';
      }
      appendChild(node: DivNode): DivNode {
        this.childNodes.push(node);
        if (node.textContent) {
          this.textContent += node.textContent;
        }
        return node;
      }
      querySelector(selector: string): DivNode | null {
        if (selector === '.odv-wc-error') {
          return this.childNodes.find((c) => c.className === 'odv-wc-error') ?? null;
        }
        if (selector.startsWith('[data-page-number=')) {
          return this.childNodes.find((c) => c.getAttribute('data-page-number') === selector.match(/\d+/)?.[0]) ?? null;
        }
        if (selector === '[data-total-pages]') {
          return this.childNodes.find((c) => c.hasAttribute('data-total-pages')) ?? null;
        }
        return null;
      }
      querySelectorAll(selector: string): DivNode[] {
        if (selector === '.odv-page' || selector === '[data-page-number]') {
          return this.childNodes.filter((c) => c.className.includes('odv-page') || c.hasAttribute('data-page-number'));
        }
        return [];
      }
      hasAttribute(name: string): boolean {
        return this.attrs.has(name);
      }
      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
      }
      setAttribute(name: string, value: string): void {
        this.attrs.set(name, value);
      }
      remove(): void {}
      removeAttribute(name: string): void {
        this.attrs.delete(name);
      }
    }

    class SimpleShadow {
      private readonly children: (DivNode | StyleNode)[] = [];
      appendChild(node: DivNode | StyleNode): DivNode | StyleNode {
        this.children.push(node);
        return node;
      }
      querySelector(selector: string): DivNode | null {
        if (selector === '.odv-wc-host') {
          return this.children.find((c) => c instanceof DivNode && c.className === 'odv-wc-host') ?? null;
        }
        return null;
      }
    }

    class StyleNode {
      textContent = '';
    }

    class BrowserElement extends EventTarget {
      shadowRoot: SimpleShadow | null = null;
      private readonly attrs = new Map<string, string>();

      attachShadow(_init: ShadowRootInit): SimpleShadow {
        if (this.shadowRoot === null) {
          this.shadowRoot = new SimpleShadow();
        }
        return this.shadowRoot;
      }

      getAttribute(name: string): string | null {
        return this.attrs.has(name) ? (this.attrs.get(name) ?? null) : null;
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
      createElement: (tag: string) => (tag === 'style' ? new StyleNode() : new DivNode()),
    };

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
    const page = {
      className: 'odv-page',
      attrs: new Map<string, string>([
        ['data-page-number', '1'],
        ['data-total-pages', '3'],
      ]),
      scrollIntoView,
      setAttribute(name: string, value: string): void {
        this.attrs.set(name, value);
      },
      getAttribute(name: string): string | null {
        return this.attrs.get(name) ?? null;
      },
      hasAttribute(name: string): boolean {
        return this.attrs.has(name);
      },
    };
    host?.appendChild(page);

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
    const region = el.shadowRoot?.children[1] as DivNode | undefined;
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