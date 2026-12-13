import {
  DocumentParseError,
  parseDocument,
  type OfficeDocumentIR,
} from '@office-document-viewer/core';
import type { ParseWorkerRequest, ParseWorkerResponse } from './parseWorker';

/**
 * Where a document comes from. Local files are read in place; URLs are fetched
 * directly by the browser. There is deliberately no proxy and no fallback document:
 * a failed load always surfaces as a visible error.
 */
export type DocumentSource =
  | { readonly kind: 'file'; readonly file: File }
  | { readonly kind: 'url'; readonly raw: string };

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
    throw new FriendlyLoadError('Enter a document path or URL.');
  }

  let url: URL;
  try {
    url = new URL(value, window.location.href);
  } catch {
    throw new FriendlyLoadError(`"${value}" is not a valid URL or path.`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FriendlyLoadError('Only http(s) URLs and paths on this site can be opened.');
  }
  return url;
}

export async function loadDocument(
  source: DocumentSource,
  signal: AbortSignal,
): Promise<LoadedDocument> {
  if (source.kind === 'file') {
    const bytes = new Uint8Array(await source.file.arrayBuffer());
    return { doc: await decode(bytes, source.file.name, signal), title: source.file.name };
  }

  const url = resolveRemoteUrl(source.raw);
  const bytes = await fetchBytes(url, signal);
  const title = fileNameFromUrl(url);
  return { doc: await decode(bytes, title, signal), title };
}

async function fetchBytes(url: URL, signal: AbortSignal): Promise<Uint8Array> {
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
        ? `Could not reach ${url.pathname} on this site. Check that the server is running and try again.`
        : `Your browser could not load ${url.host}. Remote servers must allow cross-origin requests (CORS). Download the file and drop it here instead.`,
    );
  }

  if (!response.ok) {
    if (response.status === 404) {
      throw new FriendlyLoadError(`No document was found at ${url.href}.`);
    }
    throw new FriendlyLoadError(
      `The server responded with HTTP ${response.status} for ${url.href}.`,
    );
  }

  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('text/html')) {
    throw new FriendlyLoadError(
      `No document was found at ${url.href} (the server returned an HTML page instead of a document).`,
    );
  }

  return new Uint8Array(await response.arrayBuffer());
}

let nextWorkerRequestId = 1;

function createAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Parses a document off the main thread in a Web Worker, automatically falling back to
 * main-thread `parseDocument` if Workers are unavailable or fail during startup.
 */
export function parseDocumentInWorker(
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<OfficeDocumentIR> {
  if (signal.aborted) {
    return Promise.reject(createAbortError());
  }

  if (typeof Worker === 'undefined') {
    return Promise.resolve().then(() => parseDocument(bytes));
  }

  let worker: Worker;
  try {
    worker = new Worker(new URL('./parseWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return Promise.resolve().then(() => parseDocument(bytes));
  }

  const id = nextWorkerRequestId++;
  // Copy into a dedicated ArrayBuffer so transferring it leaves `bytes` intact for fallback.
  const buffer = new Uint8Array(bytes).buffer;

  return new Promise<OfficeDocumentIR>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      worker.removeEventListener('message', onMessage);
      worker.removeEventListener('error', onError);
      worker.terminate();
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };

    const onMessage = (event: MessageEvent<ParseWorkerResponse>) => {
      if (settled || event.data.id !== id) return;
      settled = true;
      cleanup();
      if (event.data.ok) {
        resolve(event.data.doc);
      } else if (event.data.code !== null) {
        reject(new DocumentParseError(event.data.code, event.data.message));
      } else {
        reject(new Error(event.data.message));
      }
    };

    const onError = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal.aborted) {
        reject(createAbortError());
        return;
      }
      try {
        resolve(parseDocument(bytes));
      } catch (error: unknown) {
        reject(error);
      }
    };

    signal.addEventListener('abort', onAbort, { once: true });
    worker.addEventListener('message', onMessage);
    worker.addEventListener('error', onError);

    const request: ParseWorkerRequest = { id, bytes: buffer };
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
): Promise<OfficeDocumentIR> {
  try {
    return await parseDocumentInWorker(bytes, signal);
  } catch (error: unknown) {
    if (signal.aborted) {
      throw error;
    }
    if (error instanceof DocumentParseError) {
      throw new FriendlyLoadError(
        `"${name}" could not be opened. It is not a valid or supported Office document (${error.message}).`,
      );
    }
    throw new FriendlyLoadError(`"${name}" could not be opened. The file may be corrupt.`);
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
