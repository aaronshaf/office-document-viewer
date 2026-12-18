import { ensureLineRoleModels, type LineRoleModelMode } from './lineRoleModelLoader';
import type {
  DocumentParseErrorCode,
  OfficeDocumentIR,
  ParseProgressEvent,
} from '@office-document-viewer/core';

export interface ParseWorkerRequest {
  readonly id: number;
  readonly bytes: ArrayBuffer;
  /** Line-role model settings decided on the main thread (the worker cannot see the page URL's query). */
  readonly lineRoleModel?: { readonly enabled: boolean; readonly baseUrl: string; readonly mode?: LineRoleModelMode };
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

/** PDF files begin with `%PDF-`; only those benefit from pre-warming wasm-media in the worker. */
const PDF_HEADER = Uint8Array.of(0x25, 0x50, 0x44, 0x46, 0x2d);

/** ZIP local-file / empty-archive signatures used to prioritize OOXML/ODF chunk groups. */
const ZIP_PK_LOCAL = Uint8Array.of(0x50, 0x4b, 0x03, 0x04);
const ZIP_PK_EMPTY = Uint8Array.of(0x50, 0x4b, 0x05, 0x06);

export function sniffDocumentFamily(
  bytes: Uint8Array,
): 'pdf' | 'zip' | 'unknown' {
  if (needsEagerWasmMediaWarm(bytes)) {
    return 'pdf';
  }
  if (bytes.length >= 4) {
    const b0 = bytes[0]!;
    const b1 = bytes[1]!;
    const b2 = bytes[2]!;
    const b3 = bytes[3]!;
    const matches = (sig: Uint8Array): boolean =>
      b0 === sig[0] && b1 === sig[1] && b2 === sig[2] && b3 === sig[3];
    if (matches(ZIP_PK_LOCAL) || matches(ZIP_PK_EMPTY)) {
      return 'zip';
    }
  }
  return 'unknown';
}

type CoreParseModule = typeof import('@office-document-viewer/core');

let coreParseModulePromise: Promise<CoreParseModule> | undefined;

/** Lazy-loads the core parser island; format-specific Rollup chunks hydrate on first open. */
export function loadCoreParseModule(): Promise<CoreParseModule> {
  if (coreParseModulePromise === undefined) {
    coreParseModulePromise = import('@office-document-viewer/core');
  }
  return coreParseModulePromise;
}

export function needsEagerWasmMediaWarm(bytes: Uint8Array): boolean {
  if (bytes.length < PDF_HEADER.length) return false;
  for (let i = 0; i < PDF_HEADER.length; i++) {
    if (bytes[i] !== PDF_HEADER[i]) return false;
  }
  return true;
}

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
  const { id, bytes, lineRoleModel } = event.data;
  const view = new Uint8Array(bytes);
  const family = sniffDocumentFamily(view);
  if (family === 'pdf') {
    await warmWasmMedia();
    // Never throws: on any failure the heuristics run alone.
    if (lineRoleModel !== undefined) {
      await ensureLineRoleModels(lineRoleModel.mode ?? (lineRoleModel.enabled ? 'gbdt' : 'off'), lineRoleModel.baseUrl);
    }
  }
  const { DocumentParseError, parseDocumentWithProgress } = await loadCoreParseModule();
  let lastPhase: string | undefined;
  let lastTs = Number.NEGATIVE_INFINITY;
  try {
    const doc = parseDocumentWithProgress(view, {}, (ev) => {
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
} catch {
  // Loaded outside a worker (unit tests) — helpers remain usable.
}
