import {
  DocumentParseError,
  parseDocumentWithProgress,
  type DocumentParseErrorCode,
  type OfficeDocumentIR,
  type ParseProgressEvent,
} from '@office-document-viewer/core';

export interface ParseWorkerRequest {
  readonly id: number;
  readonly bytes: ArrayBuffer;
}

export type ParseWorkerProgressMessage = {
  readonly type: 'progress';
  readonly id: number;
  readonly phase: ParseProgressEvent['phase'];
  readonly fraction: number;
  readonly detail?: string;
};

export type ParseWorkerResponse =
  | { readonly id: number; readonly ok: true; readonly doc: OfficeDocumentIR }
  | {
      readonly id: number;
      readonly ok: false;
      readonly code: DocumentParseErrorCode | null;
      readonly message: string;
    };

type OutboundMessage = ParseWorkerResponse | ParseWorkerProgressMessage;

interface WorkerGlobalScopeLike {
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<ParseWorkerRequest>) => void,
  ): void;
  postMessage(message: OutboundMessage, transfer?: Transferable[]): void;
}

const workerScope = (
  typeof globalThis !== 'undefined' ? globalThis : ({} as object)
) as unknown as WorkerGlobalScopeLike;

const PROGRESS_THROTTLE_MS = 16;

export function shouldEmitProgress(
  phase: string,
  fraction: number,
  lastPhase: string | undefined,
  elapsedMs: number,
  intervalMs: number = PROGRESS_THROTTLE_MS,
): boolean {
  if (fraction === 1) return true;
  if (phase !== lastPhase) return true;
  return elapsedMs >= intervalMs;
}

function arrayBufferOf(bytes: Uint8Array | undefined): ArrayBuffer | undefined {
  if (bytes === undefined) return undefined;
  const buf = bytes.buffer;
  return buf instanceof ArrayBuffer ? buf : undefined;
}

/**
 * Unique transferable `ArrayBuffer`s backing IR binary payloads. Shared or sliced views of the
 * same buffer are listed once so `postMessage(..., transfer)` cannot detach a buffer twice.
 */
export function collectDocumentTransferables(doc: OfficeDocumentIR): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const out: ArrayBuffer[] = [];

  const add = (bytes: Uint8Array | undefined): void => {
    const buf = arrayBufferOf(bytes);
    if (buf === undefined || seen.has(buf)) return;
    seen.add(buf);
    out.push(buf);
  };

  for (const asset of Object.values(doc.assets)) {
    add(asset.bytes);
  }
  for (const font of doc.fonts) {
    const extra = font as { readonly embeddedBytes?: Uint8Array };
    add(extra.embeddedBytes);
  }
  return out;
}

function post(message: OutboundMessage, transfer?: ArrayBuffer[]): void {
  if (transfer !== undefined && transfer.length > 0) {
    try {
      workerScope.postMessage(message, transfer);
      return;
    } catch {
      // Structured clone without transfer still delivers a usable document.
    }
  }
  workerScope.postMessage(message);
}

let wasmWarmPromise: Promise<void> | undefined;

function warmWasmMedia(): Promise<void> {
  if (wasmWarmPromise === undefined) {
    wasmWarmPromise = (async () => {
      try {
        // @ts-ignore -- resolved by Vite/Vitest alias; @office-document-viewer/wasm-media is a workspace dependency of core
        const mod = (await import('@office-document-viewer/wasm-media')) as {
          readonly loadWasmMedia?: () => Promise<unknown>;
        };
        if (typeof mod.loadWasmMedia === 'function') {
          await mod.loadWasmMedia();
        }
      } catch {
        // Non-fatal: PDF parsing falls back gracefully if WASM cannot load.
      }
    })();
  }
  return wasmWarmPromise;
}

async function onParseWorkerMessage(event: MessageEvent<ParseWorkerRequest>): Promise<void> {
  const { id, bytes } = event.data;
  await warmWasmMedia();
  let lastPhase: string | undefined;
  let lastTs = Number.NEGATIVE_INFINITY;
  try {
    const doc = parseDocumentWithProgress(new Uint8Array(bytes), {}, (ev) => {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (!shouldEmitProgress(ev.phase, ev.fraction, lastPhase, now - lastTs)) {
        return;
      }
      lastPhase = ev.phase;
      lastTs = now;
      const message: ParseWorkerProgressMessage = {
        type: 'progress',
        id,
        phase: ev.phase,
        fraction: ev.fraction,
        ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
      };
      post(message);
    });
    post({ id, ok: true, doc }, collectDocumentTransferables(doc));
  } catch (error: unknown) {
    if (error instanceof DocumentParseError) {
      post({
        id,
        ok: false,
        code: error.code,
        message: error.message,
      });
    } else {
      post({
        id,
        ok: false,
        code: null,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

try {
  workerScope.addEventListener('message', onParseWorkerMessage);
  void warmWasmMedia();
} catch {
  // Loaded outside a worker (unit tests) — helpers remain usable.
}
