import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OfficeDocumentIR } from '@office-document-viewer/core';
import {
  disposeWarmParseWorker,
  parseDocumentInWorker,
  readResponseBytes,
} from '../load';
import { collectDocumentTransferables, shouldEmitProgress } from '../parseWorker';

const MINIMAL_DOC: OfficeDocumentIR = {
  kind: 'flow',
  format: 'docx',
  metadata: {},
  fonts: [],
  detectedScripts: [],
  assets: {},
  diagnostics: [],
  sections: [],
  footnotes: {},
};

function bytesFrom(text: string, offset = 0): Uint8Array {
  const encoded = new TextEncoder().encode(text);
  if (offset === 0) return encoded;
  const buf = new ArrayBuffer(offset + encoded.byteLength);
  const view = new Uint8Array(buf, offset, encoded.byteLength);
  view.set(encoded);
  return view;
}

afterEach(() => {
  disposeWarmParseWorker();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('zero-copy transferable collection', () => {
  it('lists each backing ArrayBuffer once even when assets share or slice it', () => {
    const shared = new ArrayBuffer(64);
    const a = new Uint8Array(shared, 0, 16);
    const b = new Uint8Array(shared, 16, 16);
    const unique = new Uint8Array([1, 2, 3, 4]);
    const sliced = bytesFrom('font', 8);

    const doc: OfficeDocumentIR = {
      ...MINIMAL_DOC,
      assets: {
        img1: { id: 'img1', mimeType: 'image/png', bytes: a },
        img2: { id: 'img2', mimeType: 'image/png', bytes: b },
        img3: { id: 'img3', mimeType: 'image/png', bytes: unique },
      },
      fonts: [{ name: 'Embedded', embeddedBytes: sliced } as OfficeDocumentIR['fonts'][number]],
    };

    const buffers = collectDocumentTransferables(doc);
    expect(buffers).toHaveLength(3);
    expect(buffers.filter((buf) => buf === shared)).toHaveLength(1);
    expect(buffers).toContain(unique.buffer);
    expect(buffers).toContain(sliced.buffer);
    expect(new Set(buffers).size).toBe(buffers.length);
  });

  it('does not treat SharedArrayBuffer views as transferable', () => {
    if (typeof SharedArrayBuffer === 'undefined') {
      return;
    }
    const sab = new SharedArrayBuffer(8);
    const view = new Uint8Array(sab);
    const doc: OfficeDocumentIR = {
      ...MINIMAL_DOC,
      assets: { sab: { id: 'sab', mimeType: 'application/octet-stream', bytes: view } },
    };
    expect(collectDocumentTransferables(doc)).toEqual([]);
  });
});

describe('parse worker progress throttle', () => {
  it('always emits phase changes and fraction === 1, skipping duplicate same-phase bursts', () => {
    expect(shouldEmitProgress('unzip', 0.1, undefined, 0)).toBe(true);
    expect(shouldEmitProgress('unzip', 0.2, 'unzip', 8)).toBe(false);
    expect(shouldEmitProgress('unzip', 0.2, 'unzip', 16)).toBe(true);
    expect(shouldEmitProgress('detect', 0.3, 'unzip', 1)).toBe(true);
    expect(shouldEmitProgress('parse', 1, 'parse', 0)).toBe(true);
  });
});

describe('warm parse Worker reuse', () => {
  it('reuses one Worker across successful loads and terminates only on abort', async () => {
    const constructed: FakeWorker[] = [];

    class FakeWorker {
      readonly listeners = new Map<string, Set<(event: MessageEvent) => void>>();
      terminated = false;
      lastTransfer: Transferable[] | undefined;

      constructor() {
        constructed.push(this);
      }

      addEventListener(type: string, listener: (event: MessageEvent) => void): void {
        let set = this.listeners.get(type);
        if (set === undefined) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(listener);
      }

      removeEventListener(type: string, listener: (event: MessageEvent) => void): void {
        this.listeners.get(type)?.delete(listener);
      }

      postMessage(message: { readonly id: number }, transfer?: Transferable[]): void {
        this.lastTransfer = transfer;
        queueMicrotask(() => {
          for (const listener of this.listeners.get('message') ?? []) {
            listener({ data: { id: message.id, ok: true, doc: MINIMAL_DOC } } as MessageEvent);
          }
        });
      }

      terminate(): void {
        this.terminated = true;
      }
    }

    vi.stubGlobal('Worker', FakeWorker);

    const first = await parseDocumentInWorker(new Uint8Array([1, 2, 3, 4]), new AbortController().signal);
    const second = await parseDocumentInWorker(new Uint8Array([5, 6, 7, 8]), new AbortController().signal);
    expect(first).toEqual(MINIMAL_DOC);
    expect(second).toEqual(MINIMAL_DOC);
    expect(constructed).toHaveLength(1);
    expect(constructed[0]!.terminated).toBe(false);
    expect(constructed[0]!.lastTransfer).toHaveLength(1);

    const controller = new AbortController();
    const pending = parseDocumentInWorker(new Uint8Array([9]), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(constructed[0]!.terminated).toBe(true);

    await parseDocumentInWorker(new Uint8Array([10]), new AbortController().signal);
    expect(constructed).toHaveLength(2);
  });
});

describe('streaming fetch progress', () => {
  it('reports download progress from Content-Length without copying a single-chunk body', async () => {
    const payload = new Uint8Array(1024).fill(7);
    const events: Array<{ phase: string; fraction: number; detail?: string }> = [];

    const response = {
      headers: new Headers({ 'content-length': String(payload.byteLength) }),
      body: {
        getReader() {
          let done = false;
          return {
            async read() {
              if (done) return { done: true, value: undefined };
              done = true;
              return { done: false, value: payload };
            },
          };
        },
      },
    } as unknown as Response;

    const t0 = performance.now();
    const bytes = await readResponseBytes(response, (event) => events.push(event));
    const streamedMs = performance.now() - t0;

    expect(bytes).toBe(payload);
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.phase === 'unzip')).toBe(true);
    expect(events.at(-1)?.detail).toBe('Downloading');
    expect(events.at(-1)?.fraction).toBeCloseTo(0.2, 5);

    const copiedResponse = {
      headers: new Headers({ 'content-length': '8' }),
      body: null,
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer,
    } as unknown as Response;
    const t1 = performance.now();
    const copied = await readResponseBytes(copiedResponse);
    const copyMs = performance.now() - t1;
    expect(Array.from(copied)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    // eslint-disable-next-line no-console
    console.log(
      `readResponseBytes: streamed single-chunk ${streamedMs.toFixed(3)}ms, arrayBuffer fallback ${copyMs.toFixed(3)}ms`,
    );
  });

  it('concatenates multi-chunk bodies and keeps fraction monotonic in [0, 0.2]', async () => {
    const chunks = [new Uint8Array([1, 2]), new Uint8Array([3, 4, 5]), new Uint8Array([6])];
    let index = 0;
    const fractions: number[] = [];
    const response = {
      headers: new Headers({ 'content-length': '6' }),
      body: {
        getReader() {
          return {
            async read() {
              if (index >= chunks.length) return { done: true, value: undefined };
              const value = chunks[index]!;
              index++;
              return { done: false, value };
            },
          };
        },
      },
    } as unknown as Response;

    const bytes = await readResponseBytes(response, (event) => fractions.push(event.fraction));
    expect(Array.from(bytes)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(fractions.length).toBe(3);
    for (let i = 1; i < fractions.length; i++) {
      expect(fractions[i]!).toBeGreaterThanOrEqual(fractions[i - 1]!);
    }
    expect(fractions.at(-1)).toBeCloseTo(0.2, 5);
  });
});
