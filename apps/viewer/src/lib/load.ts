import {
  DocumentParseError,
  upgradeLegacyMediaAssets,
  type OfficeDocumentIR,
  type ParseProgressEvent,
} from '@office-document-viewer/core';
import i18n from '../i18n';
import {
  loadCoreParseModule,
  needsEagerWasmMediaWarm,
  sniffDocumentFamily,
  type ParseWorkerProgressMessage,
  type ParseWorkerRequest,
  type ParseWorkerResponse,
} from './parseWorker';
import { ensureLineRoleModels, lineRoleModelMode, type LineRoleModelMode } from './lineRoleModelLoader';

export { needsEagerWasmMediaWarm, sniffDocumentFamily } from './parseWorker';

export type { ParseProgressEvent };

/**
 * Where a document comes from. Local files are read in place; URLs are fetched
 * directly by the browser. There is deliberately no proxy and no fallback document:
 * a failed load always surfaces as a visible error.
 */
export type DocumentSource =
  | { readonly kind: 'file'; readonly file: File }
  | { readonly kind: 'url'; readonly raw: string };

/**
 * Retains the raw PDF bytes weakly keyed by parsed `OfficeDocumentIR` so filled AcroForm fields can be
 * saved losslessly via an ISO 32000-1 incremental update without re-fetching or leaking memory on close.
 */
const pdfRawBytesByDoc = new WeakMap<OfficeDocumentIR, Uint8Array>();

export function getRawPdfBytes(doc: OfficeDocumentIR): Uint8Array | undefined {
  return pdfRawBytesByDoc.get(doc);
}

export interface LoadedDocument {
  readonly doc: OfficeDocumentIR;
  readonly title: string;
}

/** An error whose message is safe and meaningful to show to the user. */
export class FriendlyLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FriendlyLoadError';
  }
}

/**
 * Thrown when a document is password-protected. It carries the raw bytes so the password dialog can retry
 * decryption locally without fetching or re-reading the file.
 */
export class EncryptedDocumentError extends Error {
  readonly bytes: Uint8Array;
  readonly fileName: string;
  constructor(bytes: Uint8Array, fileName: string) {
    super(`"${fileName}" is password-protected.`);
    this.name = 'EncryptedDocumentError';
    this.bytes = bytes;
    this.fileName = fileName;
  }
}

/**
 * Decrypts and parses a password-protected document entirely on this device (the crypto WASM loads lazily,
 * only here). Unencrypted input never loads WASM.
 */
export function unlockDocument(bytes: Uint8Array, password: string): Promise<OfficeDocumentIR> {
  return loadCoreParseModule().then(({ parseDocumentAsync }) =>
    parseDocumentAsync(bytes, { password }),
  );
}

export function describeSource(source: DocumentSource): string {
  if (source.kind === 'file') {
    return source.file.name;
  }
  try {
    return fileNameFromUrl(resolveRemoteUrl(source.raw));
  } catch {
    return source.raw;
  }
}

/**
 * Resolves a `?file=` value or typed address to an absolute http(s) URL.
 * Paths such as `/test-documents/english-en.docx` resolve against the current origin.
 */
export function resolveRemoteUrl(raw: string): URL {
  const value = raw.trim();
  if (value === '') {
    throw new FriendlyLoadError(i18n.t('errors.load.emptyPath'));
  }

  const base = import.meta.env.BASE_URL ?? '/';
  const normalized =
    base !== '/' && value.startsWith('/') && !value.startsWith('//') && !value.startsWith(base)
      ? `${base.replace(/\/$/, '')}${value}`
      : value;

  let url: URL;
  try {
    url = new URL(normalized, window.location.href);
  } catch {
    throw new FriendlyLoadError(i18n.t('errors.load.invalidUrl', { value }));
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FriendlyLoadError(i18n.t('errors.load.unsupportedProtocol'));
  }
  return url;
}

export async function loadDocument(
  source: DocumentSource,
  signal: AbortSignal,
  onProgress?: (event: ParseProgressEvent) => void,
): Promise<LoadedDocument> {
  if (source.kind === 'file') {
    const bytes = new Uint8Array(await source.file.arrayBuffer());
    const doc = await decode(bytes, source.file.name, signal, onProgress);
    if (doc.kind === 'pdf' && doc.encryption === undefined) {
      pdfRawBytesByDoc.set(doc, bytes);
    }
    return {
      doc,
      title: source.file.name,
    };
  }

  const url = resolveRemoteUrl(source.raw);
  const bytes = await fetchBytes(url, signal, onProgress);
  const title = fileNameFromUrl(url);
  const doc = await decode(bytes, title, signal, onProgress);
  if (doc.kind === 'pdf' && doc.encryption === undefined) {
    pdfRawBytesByDoc.set(doc, bytes);
  }
  return { doc, title };
}

async function fetchBytes(
  url: URL,
  signal: AbortSignal,
  onProgress?: (event: ParseProgressEvent) => void,
): Promise<Uint8Array> {
  const sameOrigin = url.origin === window.location.origin;

  let response: Response;
  try {
    response = await fetch(url.href, {
      signal,
      credentials: sameOrigin ? 'same-origin' : 'omit',
    });
  } catch (error: unknown) {
    if (signal.aborted) {
      throw error;
    }
    throw new FriendlyLoadError(
      sameOrigin
        ? i18n.t('errors.load.unreachableSameSite', { path: url.pathname })
        : i18n.t('errors.load.unreachableCrossOrigin', { host: url.host }),
    );
  }

  if (!response.ok) {
    if (response.status === 404) {
      throw new FriendlyLoadError(i18n.t('errors.load.notFound', { url: url.href }));
    }
    throw new FriendlyLoadError(
      i18n.t('errors.load.httpStatus', { status: response.status, url: url.href }),
    );
  }

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('text/html')) {
    throw new FriendlyLoadError(i18n.t('errors.load.htmlResponse', { url: url.href }));
  }

  return readResponseBytes(response, onProgress);
}

/**
 * Streams the body when `Content-Length` is known so download progress can be reported without
 * buffering an extra copy of a single-chunk body.
 */
export async function readResponseBytes(
  response: Response,
  onProgress?: (event: ParseProgressEvent) => void,
): Promise<Uint8Array> {
  const lengthHeader = response.headers.get('content-length');
  const total = lengthHeader !== null ? Number(lengthHeader) : Number.NaN;
  const body = response.body;
  if (
    onProgress !== undefined &&
    body !== null &&
    typeof body.getReader === 'function' &&
    Number.isFinite(total) &&
    total > 0
  ) {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      chunks.push(value);
      received += value.byteLength;
      onProgress({
        phase: 'unzip',
        fraction: Math.min(0.2, (received / total) * 0.2),
        detail: 'Downloading',
      });
    }
    if (chunks.length === 1) {
      const only = chunks[0]!;
      return only.byteOffset === 0 && only.byteLength === only.buffer.byteLength
        ? only
        : new Uint8Array(only);
    }
    const out = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }

  return new Uint8Array(await response.arrayBuffer());
}

let nextWorkerRequestId = 1;
let warmWorker: Worker | null = null;

function createAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

/** Line-role model settings for this page load (query kill switch beats build env). */
export function currentLineRoleModelSettings(): { readonly enabled: boolean; readonly mode: LineRoleModelMode; readonly baseUrl: string } {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env;
  const search = typeof location !== 'undefined' ? location.search : '';
  const mode = lineRoleModelMode(search, env?.['VITE_LINE_ROLE_MODEL']);
  return {
    enabled: mode !== 'off',
    mode,
    baseUrl: env?.['BASE_URL'] ?? '/',
  };
}

async function parseOnMainThread(
  bytes: Uint8Array,
  onProgress?: (event: ParseProgressEvent) => void,
): Promise<OfficeDocumentIR> {
  if (sniffDocumentFamily(bytes) === 'pdf') {
    const m = currentLineRoleModelSettings();
    await ensureLineRoleModels(m.mode, m.baseUrl);
  }
  const { parseDocument, parseDocumentWithProgress } = await loadCoreParseModule();
  return onProgress === undefined
    ? parseDocument(bytes)
    : parseDocumentWithProgress(bytes, {}, onProgress);
}

/** Mirrors worker-side PDF wasm pre-warm when parsing falls back to the main thread. */
async function warmWasmMediaForPdf(bytes: Uint8Array): Promise<void> {
  if (!needsEagerWasmMediaWarm(bytes)) return;
  try {
    const mod = (await import('@office-document-viewer/wasm-media')) as {
      readonly loadWasmMedia?: () => Promise<unknown>;
    };
    if (typeof mod.loadWasmMedia === 'function') {
      await mod.loadWasmMedia();
    }
  } catch {
    // Non-fatal; PDF parsing degrades gracefully when WASM cannot load.
  }
}

function retireWarmWorker(worker: Worker | null): void {
  if (worker === null) return;
  if (warmWorker === worker) {
    warmWorker = null;
  }
  try {
    worker.terminate();
  } catch {
    // Ignore terminate races after a crash.
  }
}

/** Releases the reused parse Worker. Abort/error paths call this automatically. */
export function disposeWarmParseWorker(): void {
  retireWarmWorker(warmWorker);
}

function acquireParseWorker(): Worker | null {
  if (typeof Worker === 'undefined') {
    return null;
  }
  if (warmWorker !== null) {
    return warmWorker;
  }
  try {
    warmWorker = new Worker(new URL('./parseWorker.ts', import.meta.url), { type: 'module' });
    return warmWorker;
  } catch {
    warmWorker = null;
    return null;
  }
}

/**
 * Parses a document off the main thread in a Web Worker, automatically falling back to
 * main-thread `parseDocument` if Workers are unavailable or fail during startup.
 * The Worker instance is kept warm across successful loads and only terminated on abort or error.
 */
export function parseDocumentInWorker(
  bytes: Uint8Array,
  signal: AbortSignal,
  onProgress?: (event: ParseProgressEvent) => void,
): Promise<OfficeDocumentIR> {
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }

  const worker = acquireParseWorker();
  if (worker === null) {
    const warm =
      sniffDocumentFamily(bytes) === 'pdf' ? warmWasmMediaForPdf(bytes) : Promise.resolve();
    return warm.then(() => parseOnMainThread(bytes, onProgress));
  }

  const id = nextWorkerRequestId++;
  // Copy into a dedicated ArrayBuffer so transferring it leaves `bytes` intact for fallback.
  const buffer = new Uint8Array(bytes).buffer;

  return new Promise<OfficeDocumentIR>((resolve, reject) => {
    let settled = false;

    const detach = () => {
      signal.removeEventListener('abort', onAbort);
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      detach();
      retireWarmWorker(worker);
      reject(createAbortError());
    };

    const onMessage = (
      event: MessageEvent<ParseWorkerResponse | ParseWorkerProgressMessage>,
    ) => {
      if (settled || event.data.id !== id) return;
      if ('type' in event.data && event.data.type === 'progress') {
        const progress = event.data;
        onProgress?.({
          phase: progress.phase,
          fraction: progress.fraction,
          ...(progress.detail !== undefined ? { detail: progress.detail } : {}),
        });
        return;
      }
      settled = true;
      detach();
      const data = event.data as ParseWorkerResponse;
      if (data.ok) {
        resolve(data.doc);
      } else if (data.code !== null) {
        reject(new DocumentParseError(data.code, data.message));
      } else {
        reject(new Error(data.message));
      }
    };

    const onError = () => {
      if (settled) return;
      settled = true;
      detach();
      retireWarmWorker(worker);
      if (signal.aborted) {
        reject(createAbortError());
        return;
      }
      const warm =
        sniffDocumentFamily(bytes) === 'pdf' ? warmWasmMediaForPdf(bytes) : Promise.resolve();
      void warm
        .then(() => parseOnMainThread(bytes, onProgress))
        .then(resolve, reject);
    };

    signal.addEventListener('abort', onAbort, { once: true });
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);

    const request: ParseWorkerRequest = { id, bytes: buffer, lineRoleModel: currentLineRoleModelSettings() };
    try {
      worker.postMessage(request, [buffer]);
    } catch {
      onError();
    }
  });
}

async function decode(
  bytes: Uint8Array,
  name: string,
  signal: AbortSignal,
  onProgress?: (event: ParseProgressEvent) => void,
): Promise<OfficeDocumentIR> {
  try {
    const parsed = await parseDocumentInWorker(bytes, signal, onProgress);
    // Only documents holding TIFF / EMF assets pay for the media WASM; it is a no-op (and never imported) otherwise.
    return await upgradeLegacyMediaAssets(parsed);
  } catch (error: unknown) {
    if (signal.aborted) {
      throw error;
    }
    if (error instanceof DocumentParseError && error.code === 'ENCRYPTED_DOCUMENT') {
      throw new EncryptedDocumentError(bytes, name);
    }
    if (error instanceof DocumentParseError) {
      throw new FriendlyLoadError(
        i18n.t('errors.load.invalidDocument', { name, reason: error.message }),
      );
    }
    throw new FriendlyLoadError(i18n.t('errors.load.corruptDocument', { name }));
  }
}

function fileNameFromUrl(url: URL): string {
  const last = url.pathname.split('/').filter((segment) => segment !== '').pop();
  if (!last) {
    return url.hostname;
  }
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}
