import { describe, expect, it, vi } from 'vitest';
import type { FlowDocumentIR, PageSetup, ParagraphBlock } from '@office-document-viewer/core';
import {
  buildEmbeddedFontFaceCss,
  loadEmbeddedFontsWithReady,
  mountDocument,
  renderDocumentToHtml,
} from '../src/index.js';
import type { FontFaceFactory } from '../src/index.js';

const pageSetup = (overrides: Partial<PageSetup> = {}): PageSetup => ({
  widthPt: 612,
  heightPt: 792,
  orientation: 'portrait',
  marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
  headerDistancePt: 36,
  footerDistancePt: 36,
  columns: 1,
  differentFirstPage: false,
  evenAndOddHeaders: false,
  ...overrides,
});

const emptyStyle = {} as const;

const para = (text: string): ParagraphBlock => ({
  kind: 'paragraph',
  style: {},
  pagination: {},
  children: [{ kind: 'text', text, style: emptyStyle }],
});

function minimalFlowDoc(overrides: Partial<FlowDocumentIR> = {}): FlowDocumentIR {
  return {
    kind: 'flow',
    format: 'docx',
    metadata: {},
    fonts: [],
    detectedScripts: [],
    assets: {},
    diagnostics: [],
    footnotes: {},
    sections: [{ id: 'main', pageSetup: pageSetup(), blocks: [para('Hello')] }],
    ...overrides,
  };
}

describe('Wave 16 DOM fonts and tabs', () => {
  it('loadEmbeddedFontsWithReady resolves false when no embedded fonts', async () => {
    const doc = minimalFlowDoc();
    vi.stubGlobal('document', { fonts: { add: vi.fn(), delete: vi.fn() } });
    try {
      const { ready, cleanup } = loadEmbeddedFontsWithReady(doc);
      await expect(ready).resolves.toBe(false);
      cleanup();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('loadEmbeddedFontsWithReady resolves true when faces load and cleanup removes them', async () => {
    const faces: Array<{ load: () => Promise<unknown> }> = [];
    const factory: FontFaceFactory = {
      create(family, source, descriptors) {
        const face = {
          family,
          source,
          descriptors,
          load: vi.fn(() => Promise.resolve(face)),
        };
        faces.push(face);
        return face as unknown as FontFace;
      },
    };
    const add = vi.fn();
    const del = vi.fn();
    vi.stubGlobal('document', { fonts: { add, delete: del } });
    const doc = minimalFlowDoc({
      fonts: [
        {
          name: 'Wave16Font',
          embedded: { regularAssetId: 'font-reg' },
        },
      ],
      assets: {
        'font-reg': { id: 'font-reg', mimeType: 'font/ttf', bytes: new Uint8Array([1, 2, 3]) },
      },
    });
    try {
      const { ready, cleanup } = loadEmbeddedFontsWithReady(doc, factory);
      await expect(ready).resolves.toBe(true);
      expect(add).toHaveBeenCalled();
      cleanup();
      expect(del).toHaveBeenCalledTimes(faces.length);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('buildEmbeddedFontFaceCss emits variants, escapes names, and skips unsafe URLs', () => {
    const doc = minimalFlowDoc({
      fonts: [
        {
          name: "O'DV\" Font",
          embedded: {
            regularAssetId: 'f-reg',
            boldAssetId: 'f-bold',
            italicAssetId: 'f-italic',
            boldItalicAssetId: 'f-bi',
          },
        },
      ],
    });
    const assetUrls = new Map<string, string>([
      ['f-reg', 'https://cdn.example/fonts/reg.ttf'],
      ['f-bold', 'https://cdn.example/fonts/bold.ttf'],
      ['f-italic', 'https://cdn.example/fonts/italic.ttf'],
      ['f-bi', 'https://cdn.example/fonts/bi.ttf'],
      ['f-missing', 'javascript:alert(1)'],
    ]);
    const css = buildEmbeddedFontFaceCss(doc, assetUrls);
    expect(css).toContain("font-family: 'O\\'DV\" Font'");
    expect(css).toContain('font-weight: bold');
    expect(css).toContain('font-style: italic');
    expect(css).toContain('font-display: swap');
    expect(css.match(/@font-face/g)?.length).toBe(4);
    expect(css).not.toContain('javascript:');
    expect(css).not.toContain('f-missing');
  });

  it('renderDocumentToHtml prepends embedded font styles and default tab stop CSS variable', () => {
    const doc = minimalFlowDoc({
      sections: [
        {
          id: 'main',
          pageSetup: pageSetup({ defaultTabStopPt: 36 }),
          blocks: [para('Tab\u0009here')],
        },
      ],
      fonts: [
        {
          name: 'EmbedMe',
          embedded: { regularAssetId: 'emb-1' },
        },
      ],
    });
    const assetUrls = new Map([['emb-1', 'blob:https://example/emb-1']]);
    const { html } = renderDocumentToHtml(doc, { mode: 'page-sheet', assetUrls });
    expect(html).toMatch(/^<style data-odv-fonts="true">/);
    expect(html).toContain('@font-face');
    expect(html).toContain('--odv-tab-size: 36pt');
  });

  it('mountDocument with measureMode heuristic and auto disposes without throwing', () => {
    const styleEl = {
      setAttribute: vi.fn(),
      textContent: '',
    };
    const head = { appendChild: vi.fn() };
    const body = { appendChild: vi.fn(), removeChild: vi.fn() };
    const doc = minimalFlowDoc();
    const createElement = vi.fn((tag: string) => {
      if (tag === 'style') return styleEl;
      return {
        style: {},
        setAttribute: vi.fn(),
        appendChild: vi.fn(),
        textContent: '',
        getBoundingClientRect: () => ({ height: 12, width: 100, top: 0, bottom: 12 }),
        remove: vi.fn(),
      };
    });
    vi.stubGlobal('document', {
      body,
      head,
      querySelector: vi.fn(() => null),
      createElement,
      createTextNode: (t: string) => ({ textContent: t }),
      createRange: () => ({
        selectNodeContents: vi.fn(),
        getClientRects: () => [{ top: 0, bottom: 12, height: 12 }],
      }),
      fonts: { add: vi.fn(), delete: vi.fn() },
    });
    vi.stubGlobal('crypto', { randomUUID: () => '00000000-0000-4000-8000-000000000001' });

    const container = {
      classList: {
        items: new Set<string>(),
        add(...tokens: string[]) {
          for (const t of tokens) this.items.add(t);
        },
        remove(...tokens: string[]) {
          for (const t of tokens) this.items.delete(t);
        },
      },
      innerHTML: '',
      replaceChildren: vi.fn(),
    };

    try {
      for (const measureMode of ['heuristic', 'auto'] as const) {
        const handle = mountDocument(container as unknown as HTMLElement, doc, {
          mode: 'paginated',
          measureMode,
        });
        expect(handle.outline).toBeDefined();
        expect(() => handle.dispose()).not.toThrow();
        expect(container.replaceChildren).toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders threaded Word comment replies nested under parents with Resolved badge', () => {
    const doc = minimalFlowDoc({
      comments: {
        '0': {
          id: '0',
          author: 'Reviewer A',
          text: 'Clarify the proof assumption.',
          resolved: true,
        },
        '1': {
          id: '1',
          author: 'Author B',
          text: 'Updated in Lemma 2.',
          parentId: '0',
        },
      },
    });
    const { html } = renderDocumentToHtml(doc, { mode: 'reflow', showMarkup: true });
    expect(html).toContain('data-resolved="true"');
    expect(html).toContain('<span class="odv-comment-resolved">Resolved</span>');
    expect(html).toContain('<ol class="odv-comment-replies">');
    expect(html).toContain('Updated in Lemma 2.');
    const parentIdx = html.indexOf('id="odv-comment-0"');
    const repliesIdx = html.indexOf('class="odv-comment-replies"');
    const childIdx = html.indexOf('id="odv-comment-1"');
    expect(parentIdx).toBeGreaterThan(-1);
    expect(repliesIdx).toBeGreaterThan(parentIdx);
    expect(childIdx).toBeGreaterThan(repliesIdx);
  });
});