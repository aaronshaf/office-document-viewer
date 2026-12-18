/**
 * Loads an `odv-gbdt-v1` model from a URL with an integrity check. The weights are NOT in git: they are
 * published as a GitHub Release asset and copied same-origin into the Pages site at build time
 * (`pnpm models:fetch`, which writes `models/line-role.manifest.json` + `models/line-role-<version>.json`).
 *
 * Nothing in the default inference path calls this; the viewer gates it behind an opt-in flag
 * (default OFF) and the heuristic stays the default (`runtimeActive: false`).
 */
import { loadGbdtModel, type GbdtModel } from './gbdt.js';

/** Must match `MODEL_MAX_BYTES` in tools/validation/src/models/lineRoleRelease.mjs. */
export const REMOTE_MODEL_MAX_BYTES = 1_000_000;

/** What `models/line-role.manifest.json` carries. */
export interface LineRoleModelManifest {
  readonly modelVersion: string;
  /** Model file URL, relative to the manifest (or absolute). */
  readonly url: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly schemaVersion: number;
  readonly releaseTag?: string;
}

interface FetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}
export type FetchLike = (url: string) => Promise<FetchResponseLike>;
export type DigestLike = (data: Uint8Array) => Promise<string>;

export interface LoadRemoteModelOptions {
  readonly fetchImpl?: FetchLike;
  /** Returns lowercase hex sha256. Defaults to WebCrypto `crypto.subtle`. */
  readonly sha256?: DigestLike;
  /** Required model schema (`meta.schemaVersion`); mismatch rejects. */
  readonly expectedSchemaVersion?: number;
}

export const SHA256_RE = /^[0-9a-f]{64}$/;

export async function defaultSha256(data: Uint8Array): Promise<string> {
  const subtle = (globalThis as { crypto?: { subtle?: { digest(a: string, d: Uint8Array): Promise<ArrayBuffer> } } })
    .crypto?.subtle;
  if (!subtle) throw new Error('WebCrypto unavailable; cannot verify model sha256');
  const digest = new Uint8Array(await subtle.digest('SHA-256', data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function defaultFetch(): FetchLike {
  const f = (globalThis as { fetch?: FetchLike }).fetch;
  if (!f) throw new Error('fetch unavailable');
  return f.bind(globalThis);
}

/**
 * Fetches `url`, verifies size and sha256 against `expected`, then validates and compiles the model.
 * Rejects (never returns an unverified model) on any mismatch.
 */
export async function loadGbdtModelFromUrl(
  url: string,
  expected: { readonly sha256: string; readonly sizeBytes?: number; readonly modelVersion?: string },
  options: LoadRemoteModelOptions = {},
): Promise<GbdtModel> {
  if (!SHA256_RE.test(expected.sha256)) throw new Error('expected sha256 must be 64 lowercase hex characters');
  const res = await (options.fetchImpl ?? defaultFetch())(url);
  if (!res.ok) throw new Error(`model download failed: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length === 0 || bytes.length >= REMOTE_MODEL_MAX_BYTES) {
    throw new Error(`model size ${bytes.length} outside (0, ${REMOTE_MODEL_MAX_BYTES})`);
  }
  if (expected.sizeBytes !== undefined && bytes.length !== expected.sizeBytes) {
    throw new Error(`model size mismatch: expected ${expected.sizeBytes}, got ${bytes.length}`);
  }
  const actual = await (options.sha256 ?? defaultSha256)(bytes);
  if (actual !== expected.sha256) {
    throw new Error(`model sha256 mismatch: expected ${expected.sha256}, got ${actual}`);
  }
  const model = loadGbdtModel(JSON.parse(new TextDecoder().decode(bytes)));
  if (options.expectedSchemaVersion !== undefined && model.meta.schemaVersion !== options.expectedSchemaVersion) {
    throw new Error(
      `model schemaVersion ${String(model.meta.schemaVersion)} != expected ${options.expectedSchemaVersion}`,
    );
  }
  if (expected.modelVersion !== undefined && !expected.modelVersion.endsWith(expected.sha256.slice(0, 8))) {
    throw new Error('modelVersion does not match sha256');
  }
  return model;
}

export function parseLineRoleModelManifest(raw: unknown): LineRoleModelManifest {
  const m = raw as Partial<Record<keyof LineRoleModelManifest, unknown>> | null;
  if (
    !m ||
    typeof m.modelVersion !== 'string' ||
    typeof m.url !== 'string' ||
    typeof m.sha256 !== 'string' ||
    !SHA256_RE.test(m.sha256) ||
    typeof m.sizeBytes !== 'number' ||
    typeof m.schemaVersion !== 'number'
  ) {
    throw new Error('invalid line-role model manifest');
  }
  return m as unknown as LineRoleModelManifest;
}

/** Resolves `url` against the manifest location without relying on DOM `URL` typings. */
export function resolveSibling(manifestUrl: string, url: string): string {
  if (/^[a-z][a-z0-9+.-]*:|^\//i.test(url)) return url;
  const slash = manifestUrl.lastIndexOf('/');
  return slash < 0 ? url : manifestUrl.slice(0, slash + 1) + url;
}

/** Loads the model the deployed site advertises via its manifest (e.g. `${BASE_URL}models/line-role.manifest.json`). */
export async function loadGbdtModelFromManifest(
  manifestUrl: string,
  options: LoadRemoteModelOptions = {},
): Promise<{ readonly model: GbdtModel; readonly manifest: LineRoleModelManifest }> {
  const res = await (options.fetchImpl ?? defaultFetch())(manifestUrl);
  if (!res.ok) throw new Error(`manifest download failed: HTTP ${res.status}`);
  const manifest = parseLineRoleModelManifest(JSON.parse(new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()))));
  const model = await loadGbdtModelFromUrl(
    resolveSibling(manifestUrl, manifest.url),
    { sha256: manifest.sha256, sizeBytes: manifest.sizeBytes, modelVersion: manifest.modelVersion },
    { ...options, expectedSchemaVersion: options.expectedSchemaVersion ?? manifest.schemaVersion },
  );
  return { model, manifest };
}
