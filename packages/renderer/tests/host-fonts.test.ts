import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowDocumentIR, PageSetup, PdfDocumentIR } from '@office-document-viewer/core';
import {
  HostFontManager,
  detectFontMagic,
  extractTtcFaceAsSfnt,
  getBaseStylesheet,
  loadEmbeddedFontsWithReady,
  mountDocument,
  parseFontManifest,
  redactFontUrl,
  renderDocumentToHtml,
  resolveFontStack,
  scopedHostFamilyName,
  unicodeRangeMatchesCodepoints,
  type FontFaceFactory,
} from '../src/index.js';

const pageSetup = (): PageSetup => ({
  widthPt: 612,
  heightPt: 792,
  orientation: 'portrait',
  marginsPt: { top: 72, right: 72, bottom: 72, left: 72 },
  headerDistancePt: 36,
  footerDistancePt: 36,
  columns: 1,
  differentFirstPage: false,
  evenAndOddHeaders: false,
});

function flowDoc(overrides: Partial<FlowDocumentIR> = {}): FlowDocumentIR {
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
        id: 'main',
        pageSetup: pageSetup(),
        blocks: [{ kind: 'paragraph', style: {}, pagination: {}, children: [{ kind: 'text', text: 'Hi', style: {} }] }],
      },
    ],
    ...overrides,
  };
}

function ttfBytes(payload = new Uint8Array([1, 2, 3, 4])): Uint8Array {
  const headerSize = 12 + 16;
  const buf = new Uint8Array(headerSize + payload.length);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x0001_0000);
  dv.setUint16(4, 1);
  dv.setUint16(6, 16);
  dv.setUint16(8, 0);
  dv.setUint16(10, 0);
  dv.setUint32(12, 0x6865_6164);
  dv.setUint32(16, 0);
  dv.setUint32(20, headerSize);
  dv.setUint32(24, payload.length);
  buf.set(payload, headerSize);
  return buf;
}

function buildTtc(faces: Uint8Array[]): Uint8Array {
  const numFonts = faces.length;
  const offsetTableSize = 12 + 4 * numFonts;
  let offset = offsetTableSize;
  const offsets: number[] = [];
  const rewritten: Uint8Array[] = [];
  for (const face of faces) {
    const pad = (4 - (offset % 4)) % 4;
    offset += pad;
    offsets.push(offset);
    const copy = new Uint8Array(face);
    const dv = new DataView(copy.buffer);
    const numTables = dv.getUint16(4);
    for (let i = 0; i < numTables; i += 1) {
      const rec = 12 + i * 16;
      dv.setUint32(rec + 8, dv.getUint32(rec + 8) + offset);
    }
    rewritten.push(copy);
    offset += copy.length;
  }
  const buf = new Uint8Array(offset);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x7474_6366);
  dv.setUint32(4, 0x0001_0000);
  dv.setUint32(8, numFonts);
  for (let i = 0; i < numFonts; i += 1) {
    dv.setUint32(12 + 4 * i, offsets[i]!);
    buf.set(rewritten[i]!, offsets[i]!);
  }
  return buf;
}

class FakeFontFace {
  family: string;
  source: string | BufferSource;
  descriptors?: FontFaceDescriptors;
  status = 'unloaded';
  constructor(family: string, source: string | BufferSource, descriptors?: FontFaceDescriptors) {
    this.family = family;
    this.source = source;
    this.descriptors = descriptors;
  }
  load(): Promise<FontFace> {
    this.status = 'loaded';
    return Promise.resolve(this as unknown as FontFace);
  }
}

function fakeFontFaceSet(): {
  add: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
  load: ReturnType<typeof vi.fn>;
  faces: Set<FontFace>;
} {
  const faces = new Set<FontFace>();
  return {
    faces,
    add: vi.fn((face: FontFace) => {
      faces.add(face);
    }),
    delete: vi.fn((face: FontFace) => faces.delete(face)),
    load: vi.fn(async () => []),
    [Symbol.iterator]() {
      return faces[Symbol.iterator]();
    },
  } as unknown as {
    add: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    load: ReturnType<typeof vi.fn>;
    faces: Set<FontFace>;
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('font manifest parsing & URL helpers', () => {
  it('parses array manifests and resolves relative URLs against baseUrl', () => {
    const manifest = parseFontManifest(
      {
        schemaVersion: 1,
        baseUrl: 'https://cdn.example/fonts/',
        families: [
          {
            family: 'Calibri',
            aliases: ['Calibri-Regular'],
            faces: [{ url: 'calibri.woff2', weight: 400 }],
          },
        ],
      },
      'https://ignored.example/',
    );
    expect(manifest.schemaVersion).toBe(1);
    const families = manifest.families as readonly { family: string; faces: readonly { url?: string }[] }[];
    expect(families[0]?.family).toBe('Calibri');
    expect(families[0]?.faces[0]?.url).toBe('https://cdn.example/fonts/calibri.woff2');
  });

  it('parses shorthand family maps and family objects', () => {
    const manifest = parseFontManifest({
      schemaVersion: 1,
      families: {
        Calibri: [{ url: 'https://cdn.example/Calibri.ttf', weight: 400 }],
        Cambria: {
          aliases: ['Cambria-Regular'],
          replaces: ['Georgia'],
          faces: [{ url: 'https://cdn.example/Cambria.ttf', weight: 400, style: 'normal' }],
        },
      },
    });
    const families = manifest.families as readonly { family: string; aliases?: readonly string[] }[];
    expect(families.map((f) => f.family).sort()).toEqual(['Calibri', 'Cambria']);
    expect(families.find((f) => f.family === 'Cambria')?.aliases).toEqual(['Cambria-Regular']);
  });

  it('rejects unsafe javascript: face URLs', () => {
    const manifest = parseFontManifest({
      schemaVersion: 1,
      families: { Evil: [{ url: 'javascript:alert(1)' }] },
    });
    const families = manifest.families as readonly { faces: readonly unknown[] }[];
    expect(families[0]?.faces).toEqual([]);
  });

  it('redacts query strings and fragments on signed URLs', () => {
    expect(redactFontUrl('https://cdn.example/Calibri.woff2?X-Amz-Signature=secret')).toBe(
      'https://cdn.example/Calibri.woff2?[REDACTED]',
    );
    expect(redactFontUrl('https://cdn.example/Calibri.woff2#token')).toBe(
      'https://cdn.example/Calibri.woff2?[REDACTED]',
    );
    expect(redactFontUrl('https://cdn.example/Calibri.woff2')).toBe('https://cdn.example/Calibri.woff2');
  });
});

describe('font magic bytes and TTC unpacking', () => {
  it('detects ttf, otf, ttc, woff, and woff2 magic', () => {
    expect(detectFontMagic(new Uint8Array([0x00, 0x01, 0x00, 0x00]))).toBe('ttf');
    expect(detectFontMagic(new Uint8Array([0x74, 0x72, 0x75, 0x65]))).toBe('ttf');
    expect(detectFontMagic(new Uint8Array([0x4f, 0x54, 0x54, 0x4f]))).toBe('otf');
    expect(detectFontMagic(new Uint8Array([0x74, 0x74, 0x63, 0x66]))).toBe('ttc');
    expect(detectFontMagic(new Uint8Array([0x77, 0x4f, 0x46, 0x46]))).toBe('woff');
    expect(detectFontMagic(new Uint8Array([0x77, 0x4f, 0x46, 0x32]))).toBe('woff2');
    expect(detectFontMagic(new Uint8Array([0x00]))).toBeUndefined();
  });

  it('unpacks a single TTC face into a standalone SFNT', () => {
    const face0 = ttfBytes(new Uint8Array([0xaa, 0xbb]));
    const face1 = ttfBytes(new Uint8Array([0xcc, 0xdd, 0xee]));
    const ttc = buildTtc([face0, face1]);
    expect(detectFontMagic(ttc)).toBe('ttc');
    const unpacked = extractTtcFaceAsSfnt(ttc, 1);
    expect(detectFontMagic(unpacked)).toBe('ttf');
    const dv = new DataView(unpacked.buffer, unpacked.byteOffset, unpacked.byteLength);
    expect(dv.getUint16(4)).toBe(1);
    const tableOff = dv.getUint32(12 + 8);
    const tableLen = dv.getUint32(12 + 12);
    expect(Array.from(unpacked.subarray(tableOff, tableOff + tableLen))).toEqual([0xcc, 0xdd, 0xee]);
  });

  it('throws on out-of-range TTC face indexes', () => {
    expect(() => extractTtcFaceAsSfnt(buildTtc([ttfBytes()]), 3)).toThrow(/faceIndex/);
    expect(() => extractTtcFaceAsSfnt(ttfBytes(), 0)).toThrow(/Not a TTC/);
  });
});

describe('unicode-range matching', () => {
  it('matches single codepoints, ranges, and wildcards', () => {
    expect(unicodeRangeMatchesCodepoints('U+0041', [0x41])).toBe(true);
    expect(unicodeRangeMatchesCodepoints('U+0041-005A', [0x42])).toBe(true);
    expect(unicodeRangeMatchesCodepoints('U+0041-005A', [0x61])).toBe(false);
    expect(unicodeRangeMatchesCodepoints('U+0041, U+0061-007A', [0x62])).toBe(true);
    expect(unicodeRangeMatchesCodepoints('U+004?', [0x41])).toBe(true);
    expect(unicodeRangeMatchesCodepoints(undefined, [0x41])).toBe(true);
    expect(unicodeRangeMatchesCodepoints('U+0000-00FF', [])).toBe(true);
  });
});

describe('5-tier font waterfall', () => {
  it('places host exact names ahead of embedded / twin / generic', () => {
    const stack = resolveFontStack(
      'Calibri',
      undefined,
      undefined,
      undefined,
      undefined,
      { exactCssNames: ['__odv_host_abc_Calibri', 'Calibri'] },
    );
    expect(stack.startsWith("'__odv_host_abc_Calibri', 'Calibri'")).toBe(true);
    expect(stack).toContain("'Carlito'");
  });

  it('inserts host substitutes after the requested family and before the open twin', () => {
    const stack = resolveFontStack(
      'Helvetica',
      undefined,
      undefined,
      undefined,
      undefined,
      { substituteCssNames: ['Neue Haas Grotesk'] },
    );
    expect(stack.indexOf("'Helvetica'")).toBeLessThan(stack.indexOf("'Neue Haas Grotesk'"));
    expect(stack.indexOf("'Neue Haas Grotesk'")).toBeLessThan(stack.indexOf("'Arimo'"));
  });

  it('omits metric twins when skipMetricTwin is set (strict / covered host exact)', () => {
    const stack = resolveFontStack(
      'Calibri',
      undefined,
      undefined,
      undefined,
      undefined,
      { exactCssNames: ['__odv_host_x_Calibri'], skipMetricTwin: true },
    );
    expect(stack).not.toContain('Carlito');
    expect(stack).toContain('sans-serif');
  });
});

describe('HostFontManager', () => {
  it('loads only families referenced by usage, not declaredOnly or unused manifest entries', async () => {
    const fetched: string[] = [];
    const manager = new HostFontManager({
      families: {
        Calibri: [{ url: 'https://cdn.example/Calibri.ttf', weight: 400 }],
        Cambria: [{ url: 'https://cdn.example/Cambria.ttf', weight: 400 }],
        Meiryo: [{ url: 'https://cdn.example/Meiryo.ttc', weight: 400 }],
      },
      fetchFont: async (ctx) => {
        fetched.push(ctx.url);
        return ttfBytes();
      },
    });
    const report = await manager.loadForUsage([
      { family: 'Calibri', weights: [400], styles: ['normal'] },
      { family: 'Cambria', declaredOnly: true },
    ]);
    expect(fetched).toEqual(['https://cdn.example/Calibri.ttf']);
    expect(report.unusedDeclaredFamilies).toEqual(['Cambria']);
    expect(report.entries.find((e) => e.requestedFamily === 'Calibri')?.tier).toBe('host-exact');
    manager.dispose();
  });

  it('applies aliases as host-exact and replaces as host-substitute', async () => {
    const manager = new HostFontManager({
      families: [
        {
          family: 'Calibri',
          aliases: ['Calibri-Regular'],
          faces: [{ url: 'https://cdn.example/Calibri.ttf', weight: 400 }],
        },
        {
          family: 'Neue Haas Grotesk',
          replaces: ['Helvetica'],
          faces: [{ url: 'https://cdn.example/NHG.ttf', weight: 400 }],
        },
      ],
      fetchFont: async () => ttfBytes(),
    });
    const report = await manager.loadForUsage([
      { family: 'Calibri-Regular', weights: [400], styles: ['normal'] },
      { family: 'Helvetica', weights: [400], styles: ['normal'] },
    ]);
    expect(report.entries.find((e) => e.requestedFamily === 'Calibri-Regular')?.tier).toBe('host-exact');
    expect(report.entries.find((e) => e.requestedFamily === 'Helvetica')?.tier).toBe('host-substitute');
    expect(report.entries.find((e) => e.requestedFamily === 'Helvetica')?.matchedHostFamily).toBe(
      'Neue Haas Grotesk',
    );
    manager.dispose();
  });

  it('records missingVariantPolicy for uncovered italic/bold pairs', async () => {
    const manager = new HostFontManager({
      families: [
        {
          family: 'Calibri',
          missingVariantPolicy: 'fallback-to-twin',
          faces: [{ url: 'https://cdn.example/Calibri.ttf', weight: 400, style: 'normal' }],
        },
      ],
      fetchFont: async () => ttfBytes(),
    });
    const report = await manager.loadForUsage([
      { family: 'Calibri', weights: [400, 700], styles: ['normal', 'italic'] },
    ]);
    const missing = report.entries[0]?.missingVariants ?? [];
    expect(missing.some((v) => v.weight === 700 && v.style === 'italic')).toBe(true);
    expect(missing.every((v) => v.policyApplied === 'fallback-to-twin')).toBe(true);
    const override = manager.stackOverrideFor('Calibri');
    expect(override?.exactCssNames).toBeUndefined();
    manager.dispose();
  });

  it('falls back gracefully on auth, timeout, and network failures without throwing', async () => {
    const manager = new HostFontManager({
      fetchTimeoutMs: 20,
      families: {
        Calibri: [{ url: 'https://cdn.example/Calibri.ttf?token=secret', weight: 400 }],
      },
      fetchFont: async ({ signal }) => {
        await new Promise<void>((_, reject) => {
          const fail = (): void => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (signal.aborted) {
            fail();
            return;
          }
          signal.addEventListener('abort', fail, { once: true });
        });
        return ttfBytes();
      },
    });
    const report = await manager.loadForUsage([{ family: 'Calibri', weights: [400], styles: ['normal'] }]);
    expect(report.entries[0]?.failures[0]?.kind).toBe('timeout');
    expect(report.entries[0]?.failures[0]?.redactedUrl).toBe('https://cdn.example/Calibri.ttf?[REDACTED]');
    expect(report.entries[0]?.tier).toBe('generic-fallback');
    manager.dispose();
  });

  it('classifies HTTP 401 as auth failure', async () => {
    const manager = new HostFontManager({
      families: { Calibri: [{ url: 'https://cdn.example/Calibri.ttf', weight: 400 }] },
      fetchFont: async () => {
        const err = new Error('Font fetch failed: 401');
        (err as { status?: number }).status = 401;
        throw err;
      },
    });
    const report = await manager.loadForUsage([{ family: 'Calibri', weights: [400], styles: ['normal'] }]);
    expect(report.entries[0]?.failures[0]?.kind).toBe('auth');
    manager.dispose();
  });

  it('inspects ownerDocument.fonts directly for useDocumentFonts (never fonts.check)', async () => {
    const check = vi.fn();
    const existing = { family: 'Calibri', status: 'loaded' } as unknown as FontFace;
    const fonts = {
      add: vi.fn(),
      delete: vi.fn(),
      check,
      load: vi.fn(async () => [existing]),
      [Symbol.iterator]: () => [existing][Symbol.iterator](),
    };
    const ownerDocument = { fonts } as unknown as Document;
    const manager = new HostFontManager(
      { useDocumentFonts: ['Calibri'] },
      { ownerDocument },
    );
    const report = await manager.loadForUsage([{ family: 'Calibri', weights: [400], styles: ['normal'] }]);
    expect(check).not.toHaveBeenCalled();
    expect(report.entries[0]?.tier).toBe('document-css');
    expect(fonts.load).toHaveBeenCalled();
    manager.dispose();
  });

  it('registers binary FontFace on ownerDocument.fonts and ref-counts dispose', async () => {
    vi.stubGlobal('FontFace', FakeFontFace);
    const fonts = fakeFontFaceSet();
    const ownerDocument = { fonts } as unknown as Document;
    const bytes = ttfBytes();
    const config = {
      families: { Calibri: [{ url: 'https://cdn.example/Calibri.ttf', weight: 400 }] },
      fetchFont: async () => bytes,
    };
    const a = new HostFontManager(config, { ownerDocument });
    const b = new HostFontManager(config, { ownerDocument });
    await a.loadForUsage([{ family: 'Calibri', weights: [400], styles: ['normal'] }]);
    await b.loadForUsage([{ family: 'Calibri', weights: [400], styles: ['normal'] }]);
    expect(fonts.add).toHaveBeenCalled();
    const added = fonts.add.mock.calls[0]?.[0] as FakeFontFace;
    expect(added.source).toBeInstanceOf(Uint8Array);
    expect(typeof added.source === 'string' && added.source.startsWith('blob:')).toBe(false);
    a.dispose();
    expect(fonts.delete).not.toHaveBeenCalled();
    b.dispose();
    expect(fonts.delete).toHaveBeenCalled();
  });

  it('unpacks TTC faces before FontFace registration and keeps raw SFNT bytes for the shaper', async () => {
    vi.stubGlobal('FontFace', FakeFontFace);
    const fonts = fakeFontFaceSet();
    const ownerDocument = { fonts } as unknown as Document;
    const ttc = buildTtc([ttfBytes(new Uint8Array([9, 9])), ttfBytes(new Uint8Array([8, 8, 8]))]);
    const manager = new HostFontManager(
      {
        families: {
          Meiryo: [{ url: 'https://cdn.example/Meiryo.ttc', format: 'ttc', faceIndex: 1, weight: 400 }],
        },
        fetchFont: async () => ttc,
      },
      { ownerDocument },
    );
    const report = await manager.loadForUsage([{ family: 'Meiryo', weights: [400], styles: ['normal'] }]);
    const added = fonts.add.mock.calls[0]?.[0] as FakeFontFace;
    expect(detectFontMagic(added.source as Uint8Array)).toBe('ttf');
    const shaper = report.sfntBytes.get('Meiryo|400|normal');
    expect(shaper).toBeDefined();
    expect(detectFontMagic(shaper!)).toBe('ttc');
    manager.dispose();
  });

  it('honors resolveFont bytes and cachePolicy memory-only fetch options', async () => {
    const fetchSpy = vi.fn(async () => new Response(ttfBytes()));
    vi.stubGlobal('fetch', fetchSpy);
    const manager = new HostFontManager({
      cachePolicy: 'memory-only',
      families: { Calibri: [{ url: 'https://cdn.example/Calibri.ttf', weight: 400 }] },
      resolveFont: () => ({ kind: 'bytes', bytes: ttfBytes() }),
    });
    const report = await manager.loadForUsage([{ family: 'Calibri', weights: [400], styles: ['normal'] }]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(report.sfntBytes.size).toBe(1);
    manager.dispose();
  });
});

describe('embedded FontFace binary registration', () => {
  it('passes Uint8Array to FontFace instead of blob: URLs', async () => {
    const sources: Array<string | BufferSource> = [];
    const factory: FontFaceFactory = {
      create(family, source, descriptors) {
        sources.push(source);
        return {
          family,
          descriptors,
          load: () => Promise.resolve({} as FontFace),
        } as unknown as FontFace;
      },
    };
    vi.stubGlobal('document', { fonts: { add: vi.fn(), delete: vi.fn() } });
    const doc = flowDoc({
      fonts: [{ name: 'EmbedMe', embedded: { regularAssetId: 'f1' } }],
      assets: { f1: { id: 'f1', mimeType: 'font/ttf', bytes: new Uint8Array([1, 2, 3]) } },
    });
    const { ready, cleanup } = loadEmbeddedFontsWithReady(doc, factory);
    await expect(ready).resolves.toBe(true);
    expect(sources[0]).toBeInstanceOf(Uint8Array);
    expect(typeof sources[0] === 'string' && (sources[0] as string).includes('blob:')).toBe(false);
    cleanup();
  });
});

describe('Shadow DOM CSS, dyslexia, and form events', () => {
  it('emits :host and .odv-root dyslexia selectors', () => {
    const css = getBaseStylesheet('light');
    expect(css).toContain(":host([data-dyslexia='true']) .odv-root");
    expect(css).toContain(".odv-root[data-dyslexia='true']");
    expect(css).toContain(":root[data-dyslexia='true'] .odv-root");
  });

  it('lets host CSS custom properties cascade in light/dark and locks high-contrast unless overridden', () => {
    const light = getBaseStylesheet('light');
    expect(light).toContain(':where(:root, :host)');
    expect(light).toContain('--odv-page-bg: #ffffff');
    expect(light).toContain('--odv-focus-ring-color:');
    expect(light).toContain('--odv-allow-hc-override');
    expect(light).toContain('forced-colors: active');
    const hc = getBaseStylesheet('high-contrast-dark');
    expect(hc).toContain(".odv-root[data-theme='high-contrast-dark']");
    expect(hc).toContain('--odv-text-color: #ffffff');
  });

  it('passes options.dyslexia onto rendered .odv-root', () => {
    const pdf: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      metadata: {},
      pdfVersion: '1.7',
      fonts: [],
      assets: {},
      diagnostics: [],
      detectedScripts: ['Latin'],
      pages: [
        {
          pageNumber: 1,
          widthPt: 612,
          heightPt: 792,
          paths: [],
          images: [],
          textSpans: [{ text: 'Hi', xPt: 72, yPt: 100, fontSizePt: 12 }],
          annotations: [],
          blocks: [],
        },
      ],
    };
    const enabled = renderDocumentToHtml(pdf, { dyslexia: true } as Parameters<typeof renderDocumentToHtml>[1]);
    expect(enabled.html).toContain('data-dyslexia="true"');
    const disabled = renderDocumentToHtml(pdf);
    expect(disabled.html).toContain('data-dyslexia="false"');
  });

  it('never overlays host fonts onto odv-pdf-sym-* symbolic subsets', () => {
    const pdf: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      metadata: {},
      pdfVersion: '1.7',
      fonts: [{ name: 'odv-pdf-sym-0', genericFamily: 'sans-serif' }],
      assets: {},
      diagnostics: [],
      detectedScripts: ['Latin'],
      pages: [
        {
          pageNumber: 1,
          widthPt: 612,
          heightPt: 792,
          paths: [],
          images: [],
          textSpans: [
            { text: 'A', xPt: 72, yPt: 100, fontSizePt: 12, fontFamily: 'odv-pdf-sym-0' },
            { text: 'B', xPt: 90, yPt: 100, fontSizePt: 12, fontFamily: 'Calibri' },
          ],
          annotations: [],
          blocks: [],
        },
      ],
    };
    const html = renderDocumentToHtml(pdf, {
      mode: 'page-sheet',
      hostFontStack: () => ({ exactCssNames: ['__odv_host_x_Calibri'] }),
    } as Parameters<typeof renderDocumentToHtml>[1]).html;
    expect(html).toMatch(/odv-pdf-sym-0/);
    expect(html).not.toMatch(/odv-pdf-sym-0[^"]*__odv_host/);
    expect(html).toContain('__odv_host_x_Calibri');
  });

  it('skips document.head style injection inside a ShadowRoot', () => {
    class FakeShadowRoot {}
    vi.stubGlobal('ShadowRoot', FakeShadowRoot);
    const appendChild = vi.fn();
    vi.stubGlobal('document', {
      querySelector: vi.fn(() => null),
      createElement: vi.fn(() => ({ setAttribute: vi.fn(), textContent: '' })),
      head: { appendChild },
      fonts: { add: vi.fn(), delete: vi.fn() },
    });
    const container = {
      classList: { add: vi.fn(), remove: vi.fn() },
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      getRootNode: () => new FakeShadowRoot(),
      innerHTML: '',
      replaceChildren: vi.fn(),
    };
    const handle = mountDocument(container as unknown as HTMLElement, flowDoc());
    expect(appendChild).not.toHaveBeenCalled();
    handle.dispose();
  });

  it('dispatches odv-form-change with composed: true', () => {
    class FakeHTMLElement {}
    vi.stubGlobal('HTMLElement', FakeHTMLElement);
    const constructed: Array<{ type: string; init: CustomEventInit }> = [];
    vi.stubGlobal(
      'CustomEvent',
      class {
        type: string;
        bubbles?: boolean;
        composed?: boolean;
        detail: unknown;
        constructor(type: string, init: CustomEventInit) {
          this.type = type;
          this.bubbles = init.bubbles;
          this.composed = init.composed;
          this.detail = init.detail;
          constructed.push({ type, init });
        }
      },
    );
    vi.stubGlobal('document', {
      querySelector: vi.fn(() => ({ textContent: '' })),
      createElement: vi.fn(() => ({ setAttribute: vi.fn(), textContent: '' })),
      head: { appendChild: vi.fn() },
      fonts: { add: vi.fn(), delete: vi.fn(), ready: Promise.resolve() },
    });
    const listeners: Record<string, (event: Event) => void> = {};
    const checkbox = Object.assign(new FakeHTMLElement(), {
      dataset: { fieldKey: 'Agree', fieldName: 'Agree', fieldType: 'checkbox', fieldOnValue: 'Yes' },
      getAttribute: (name: string) => (name === 'role' ? 'checkbox' : name === 'aria-checked' ? 'false' : null),
      setAttribute: vi.fn(),
      textContent: '',
      closest() {
        return checkbox;
      },
    });
    const ownerDocument = {
      defaultView: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        getSelection: () => null,
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    const container = {
      classList: { add: vi.fn(), remove: vi.fn() },
      setAttribute: vi.fn(),
      removeAttribute: vi.fn(),
      getRootNode: () => globalThis,
      ownerDocument,
      innerHTML: '',
      replaceChildren: vi.fn(),
      querySelectorAll: () => [],
      contains: () => true,
      addEventListener: (type: string, handler: (event: Event) => void) => {
        listeners[type] = handler;
      },
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
    const pdf: PdfDocumentIR = {
      kind: 'pdf',
      format: 'pdf',
      metadata: {},
      pdfVersion: '1.7',
      fonts: [],
      assets: {},
      diagnostics: [],
      detectedScripts: ['Latin'],
      pages: [
        {
          pageNumber: 1,
          widthPt: 612,
          heightPt: 792,
          paths: [],
          images: [],
          textSpans: [],
          annotations: [
            {
              kind: 'widget',
              rect: { x0: 72, y0: 700, x1: 90, y1: 718 },
              fieldName: 'Agree',
              fieldType: 'checkbox',
              fieldValue: 'Off',
              onValue: 'Yes',
            },
          ],
          blocks: [],
        },
      ],
    };
    const handle = mountDocument(container as unknown as HTMLElement, pdf, { mode: 'page-sheet' });
    listeners.click?.({
      target: checkbox,
    } as unknown as MouseEvent);
    const formEvent = constructed.find((c) => c.type === 'odv-form-change');
    expect(formEvent?.init.bubbles).toBe(true);
    expect(formEvent?.init.composed).toBe(true);
    handle.dispose();
  });

  it('scoped host family names are stable and CSS-safe', () => {
    const name = scopedHostFamilyName('Meiryo UI');
    expect(name.startsWith('__odv_host_')).toBe(true);
    expect(name).toContain('Meiryo');
    expect(name).not.toContain(' ');
  });
});
