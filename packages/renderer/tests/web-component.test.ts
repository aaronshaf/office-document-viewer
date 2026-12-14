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

type WcModule = typeof import('../src/web-component.js');

describe('OfficeDocumentViewerElement (SSR)', () => {
  it('imports without browser globals and register is a no-op', async () => {
    vi.resetModules();
    const mod = await import('../src/web-component.js');
    expect(mod.OfficeDocumentViewerElement).toBeDefined();
    expect(() => mod.registerOfficeDocumentViewer()).not.toThrow();
  });
});

describe('OfficeDocumentViewerElement (DOM)', () => {
  let wc: WcModule;
  let registry: Map<string, CustomElementConstructor>;
  let mountSpy: ReturnType<typeof vi.spyOn>;
  const dispose = vi.fn();
  let htmlRoot: { dataset: Record<string, string> };

  const originals = {
    HTMLElement: globalThis.HTMLElement,
    document: globalThis.document,
    customElements: globalThis.customElements,
    fetch: globalThis.fetch,
  };

  beforeEach(async () => {
    vi.resetModules();
    dispose.mockReset();
    registry = new Map();

    class DivNode {
      className = '';
      textContent = '';
      innerHTML = '';
      private readonly childNodes: DivNode[] = [];
      readonly classList = { add: vi.fn(), remove: vi.fn() };
      replaceChildren(): void {
        this.childNodes.length = 0;
        this.innerHTML = '';
        this.textContent = '';
      }
      appendChild(node: DivNode): DivNode {
        this.childNodes.push(node);
        if (node.textContent) {
          this.textContent += node.textContent;
          this.innerHTML += node.textContent;
        }
        return node;
      }
      querySelector(selector: string): DivNode | null {
        if (selector === '.odv-wc-error') {
          return this.childNodes.find((c) => c.className === 'odv-wc-error') ?? null;
        }
        return null;
      }
      remove(): void {
        // no-op for stub error nodes
      }
      setAttribute(_name: string, _value: string): void {}
    }

    class SimpleShadow {
      private readonly children: DivNode[] = [];
      appendChild(node: DivNode): DivNode {
        this.children.push(node);
        return node;
      }
      querySelector(selector: string): DivNode | null {
        if (selector === '.odv-wc-host') {
          return this.children.find((c) => c.className === 'odv-wc-host') ?? null;
        }
        return null;
      }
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
        const el = this as unknown as InstanceType<WcModule['OfficeDocumentViewerElement']>;
        el.attributeChangedCallback?.(name, old, value);
      }

      connectedCallback(): void {
        const el = this as unknown as InstanceType<WcModule['OfficeDocumentViewerElement']>;
        el.connectedCallback();
      }

      disconnectedCallback(): void {
        const el = this as unknown as InstanceType<WcModule['OfficeDocumentViewerElement']>;
        el.disconnectedCallback();
      }

      dispatchEvent(event: Event): boolean {
        return EventTarget.prototype.dispatchEvent.call(this, event);
      }
    }

    htmlRoot = { dataset: {} };

    let styleEl: DivNode | null = null;
    const docStub = {
      documentElement: htmlRoot,
      body: new DivNode(),
      head: new DivNode(),
      createElement: (_tag: string) => new DivNode(),
      querySelector: (sel: string) => {
        if (sel.startsWith('style[data-odv-styles]')) {
          return styleEl;
        }
        return null;
      },
    };

    globalThis.HTMLElement = BrowserElement as unknown as typeof HTMLElement;
    globalThis.document = docStub as unknown as Document;
    globalThis.customElements = {
      get: (name: string) => registry.get(name),
      define: (name: string, ctor: CustomElementConstructor) => registry.set(name, ctor),
    } as CustomElementRegistry;

    const renderer = await import('../src/index.js');
    mountSpy = vi.spyOn(renderer, 'mountDocument').mockReturnValue({ outline: [], dispose });
    wc = await import('../src/web-component.js');
  });

  afterEach(() => {
    globalThis.HTMLElement = originals.HTMLElement;
    globalThis.document = originals.document;
    globalThis.customElements = originals.customElements;
    globalThis.fetch = originals.fetch;
    mountSpy?.mockRestore();
    vi.restoreAllMocks();
  });

  function createViewer(): InstanceType<WcModule['OfficeDocumentViewerElement']> {
    const el = new wc.OfficeDocumentViewerElement();
    el.connectedCallback();
    return el;
  }

  it('loadDocument mounts, dispatches odv-load, and disposes prior handle', () => {
    const el = createViewer();
    const doc = flowDoc('Hello WC');
    const loads: CustomEvent[] = [];
    el.addEventListener('odv-load', (e) => loads.push(e as CustomEvent));

    el.loadDocument(doc);
    el.loadDocument(doc);

    expect(mountSpy).toHaveBeenCalledTimes(2);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(loads).toHaveLength(2);
    expect(loads[0]?.detail.integrity.grade).toBeDefined();
  });

  it('loadBytes parses DOCX and invalid bytes dispatch odv-error', async () => {
    const el = createViewer();
    const errors: CustomEvent[] = [];
    el.addEventListener('odv-error', (e) => errors.push(e as CustomEvent));

    await el.loadBytes(SAMPLE_DOCX);
    expect(mountSpy).toHaveBeenCalledTimes(1);

    await el.loadBytes(new Uint8Array([0, 1, 2]));
    expect(errors).toHaveLength(1);
  });

  it('attribute changes re-render with updated mode, theme, and show-markup', () => {
    const el = createViewer();
    el.loadDocument(flowDoc('Attr test'));

    const beforeAttrs = mountSpy.mock.calls.length;
    el.setAttribute('mode', 'page-sheet');
    el.setAttribute('theme', 'dark');
    el.setAttribute('show-markup', 'true');

    expect(mountSpy.mock.calls.length).toBe(beforeAttrs + 3);
    const lastOpts = mountSpy.mock.calls.at(-1)?.[2];
    expect(lastOpts?.mode).toBe('page-sheet');
    expect(lastOpts?.theme).toBe('dark');
    expect(lastOpts?.showMarkup).toBe(true);
    expect(htmlRoot.dataset.theme).toBe('dark');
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

  it('disconnectedCallback disposes the active render handle', () => {
    const el = createViewer();
    el.loadDocument(flowDoc('Dispose me'));
    el.disconnectedCallback();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('registerOfficeDocumentViewer is idempotent', () => {
    wc.registerOfficeDocumentViewer('office-document-viewer-test');
    const first = registry.get('office-document-viewer-test');
    wc.registerOfficeDocumentViewer('office-document-viewer-test');
    expect(registry.get('office-document-viewer-test')).toBe(first);
  });
});