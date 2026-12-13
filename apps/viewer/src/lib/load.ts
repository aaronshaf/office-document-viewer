import {
  DocumentParseError,
  parseDocument,
  type OfficeDocumentIR,
} from '@office-document-viewer/core';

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
    return { doc: decode(bytes, source.file.name), title: source.file.name };
  }

  const url = resolveRemoteUrl(source.raw);
  const bytes = await fetchBytes(url, signal);
  const title = fileNameFromUrl(url);
  return { doc: decode(bytes, title), title };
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

function decode(bytes: Uint8Array, name: string): OfficeDocumentIR {
  try {
    return parseDocument(bytes);
  } catch (error: unknown) {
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
