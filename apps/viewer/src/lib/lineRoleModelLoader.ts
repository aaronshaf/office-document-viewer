/**
 * Loading of the released PDF line-role GBDT model. The Pages build copies it same-origin from a GitHub Release
 * asset (`models/line-role.manifest.json`, sha256-verified at build time AND again here against the manifest).
 *
 * ON by default. Anything that goes wrong (404, offline, timeout, sha/size/schema mismatch, incompatible feature
 * set) resolves to `unavailable` and the heuristic structure inference simply runs alone.
 * Kill switch: `?lineRoleModel=0` (or `false`) in the page URL, or `VITE_LINE_ROLE_MODEL=0` at build time.
 *
 * Opt-in second model: `?lineRoleModel=seq` (or `VITE_LINE_ROLE_MODEL=seq`) additionally loads the sequence
 * (BiGRU + text) model from `models/line-role-seq.manifest.json`. The GBDT is still loaded as its fallback, so a
 * 404 / hash mismatch / runtime failure of the sequence model degrades to the default GBDT, then to the heuristics.
 */
import type { LineRoleModelManifest } from '@office-document-viewer/pdf-a11y';

// Core and pdf-a11y are lazy islands: import them dynamically so merely importing this module is free.
const lazyCore = () => import('@office-document-viewer/core');
const lazyA11y = () => import('@office-document-viewer/pdf-a11y');

const OFF = new Set(['0', 'false', 'off']);

/** Query beats env; default is ON. */
export function isLineRoleModelEnabled(search: string, envFlag?: string): boolean {
  const q = new URLSearchParams(search).get('lineRoleModel');
  if (q !== null) return !OFF.has(q.toLowerCase());
  if (envFlag !== undefined && OFF.has(envFlag.toLowerCase())) return false;
  return true;
}

export type LineRoleModelMode = 'off' | 'gbdt' | 'seq';

/** `?lineRoleModel=` beats the build env: 0/false/off -> off, seq -> sequence model (opt-in), anything else -> GBDT. */
export function lineRoleModelMode(search: string, envFlag?: string): LineRoleModelMode {
  const q = new URLSearchParams(search).get('lineRoleModel');
  const v = (q ?? envFlag)?.toLowerCase();
  if (v === undefined) return 'gbdt';
  if (OFF.has(v)) return 'off';
  return v === 'seq' || v === 'sequence' ? 'seq' : 'gbdt';
}

/** Mode requested by this page load (`?lineRoleModel=` beats `VITE_LINE_ROLE_MODEL`). */
export function requestedLineRoleModelMode(): LineRoleModelMode {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env;
  return lineRoleModelMode(typeof location !== 'undefined' ? location.search : '', env?.['VITE_LINE_ROLE_MODEL']);
}

export type LineRoleModelLoadState =
  | { readonly state: 'active'; readonly manifest: LineRoleModelManifest }
  | { readonly state: 'disabled' }
  | { readonly state: 'unavailable'; readonly reason: string };

export type FetchFn = (url: string) => Promise<Response>;

const FETCH_TIMEOUT_MS = 8000;
const RETRY_AFTER_FAILURE_MS = 30_000;

function withTimeout(fetchImpl: FetchFn): FetchFn {
  return (url) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout fetching ${url}`)), FETCH_TIMEOUT_MS);
      fetchImpl(url).then(
        (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        (e: unknown) => {
          clearTimeout(timer);
          reject(e instanceof Error ? e : new Error(String(e)));
        },
      );
    });
}

/** Fetches + verifies + validates the model and registers it with core. Never throws. */
export async function loadAndRegisterLineRoleModel(
  baseUrl: string,
  fetchImpl: FetchFn = (url) => fetch(url, { cache: 'no-cache' }),
): Promise<LineRoleModelLoadState> {
  const core = await lazyCore();
  try {
    const { assertUsableLineRoleModel, loadGbdtModelFromManifest } = await lazyA11y();
    const { model, manifest } = await loadGbdtModelFromManifest(`${baseUrl}models/line-role.manifest.json`, {
      fetchImpl: withTimeout(fetchImpl),
    });
    const usable = assertUsableLineRoleModel(model);
    core.setPdfLineRoleModel(usable, {
      modelVersion: manifest.modelVersion,
      ...(manifest.releaseTag !== undefined ? { releaseTag: manifest.releaseTag } : {}),
      sha256: manifest.sha256,
    });
    return { state: 'active', manifest };
  } catch (error) {
    core.setPdfLineRoleModel(null);
    return { state: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  }
}

let cached: { readonly key: string; readonly at: number; readonly promise: Promise<LineRoleModelLoadState> } | undefined;

/**
 * Memoised per `baseUrl`: concurrent/later calls share one load. A failure is retried after 30 s so a transient
 * offline blip does not disable the model for the whole session. When `enabled` is false the registered model is
 * cleared (kill switch) and no network request is made.
 */
export function ensureLineRoleModel(
  enabled: boolean,
  baseUrl: string,
  fetchImpl?: FetchFn,
): Promise<LineRoleModelLoadState> {
  if (!enabled) {
    cached = undefined;
    return lazyCore().then(
      (core) => {
        core.setPdfLineRoleModel(null);
        return { state: 'disabled' } as const;
      },
      () => ({ state: 'disabled' }) as const,
    );
  }
  const now = Date.now();
  if (cached !== undefined && cached.key === baseUrl) {
    const settledOk = cached.at === 0; // 0 = still loading or succeeded (set below)
    if (settledOk) return cached.promise;
    if (now - cached.at < RETRY_AFTER_FAILURE_MS) return cached.promise;
  }
  const entry = { key: baseUrl, at: 0, promise: undefined as unknown as Promise<LineRoleModelLoadState> };
  entry.promise = loadAndRegisterLineRoleModel(baseUrl, fetchImpl).then((s) => {
    if (s.state !== 'active') entry.at = Date.now();
    return s;
  });
  cached = entry;
  return entry.promise;
}

/** Test hook: forget the memoised load. */
export function resetLineRoleModelCache(): void {
  cached = undefined;
}

/**
 * Verifies what the deployed site serves (manifest, size, sha256, schema, feature compatibility) WITHOUT
 * registering the model. Used by the /status card for a live check. Never throws.
 */
export async function probeLineRoleModel(
  baseUrl: string,
  fetchImpl: FetchFn = (url) => fetch(url, { cache: 'no-cache' }),
): Promise<LineRoleModelLoadState> {
  try {
    const { assertUsableLineRoleModel, loadGbdtModelFromManifest } = await lazyA11y();
    const { model, manifest } = await loadGbdtModelFromManifest(`${baseUrl}models/line-role.manifest.json`, {
      fetchImpl: withTimeout(fetchImpl),
    });
    assertUsableLineRoleModel(model);
    return { state: 'active', manifest };
  } catch (error) {
    return { state: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  }
}

// ------------------------------------------------------------------------------------------------ sequence model

export type SeqLoadState =
  | { readonly state: 'active'; readonly manifest: import('@office-document-viewer/pdf-a11y').SeqModelManifest }
  | { readonly state: 'disabled' }
  | { readonly state: 'unavailable'; readonly reason: string };

export async function loadAndRegisterSeqLineRoleModel(
  baseUrl: string,
  fetchImpl: FetchFn = (url) => fetch(url, { cache: 'no-cache' }),
): Promise<SeqLoadState> {
  const core = await lazyCore();
  try {
    const { assertUsableSeqModel, loadSeqModelFromManifest } = await lazyA11y();
    const { model, manifest } = await loadSeqModelFromManifest(`${baseUrl}models/line-role-seq.manifest.json`, {
      fetchImpl: withTimeout(fetchImpl),
    });
    const usable = assertUsableSeqModel(model);
    core.setPdfSeqLineRoleModel(usable, {
      modelVersion: manifest.modelVersion,
      ...(manifest.releaseTag !== undefined ? { releaseTag: manifest.releaseTag } : {}),
      sha256: manifest.sha256,
    });
    return { state: 'active', manifest };
  } catch (error) {
    core.setPdfSeqLineRoleModel(null);
    return { state: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  }
}

let cachedSeq: { readonly key: string; at: number; readonly promise: Promise<SeqLoadState> } | undefined;

/** Memoised like {@link ensureLineRoleModel}; `enabled: false` clears the registered sequence model. */
export function ensureSeqLineRoleModel(enabled: boolean, baseUrl: string, fetchImpl?: FetchFn): Promise<SeqLoadState> {
  if (!enabled) {
    cachedSeq = undefined;
    return lazyCore().then(
      (core) => {
        core.setPdfSeqLineRoleModel(null);
        return { state: 'disabled' } as const;
      },
      () => ({ state: 'disabled' }) as const,
    );
  }
  if (cachedSeq !== undefined && cachedSeq.key === baseUrl && (cachedSeq.at === 0 || Date.now() - cachedSeq.at < RETRY_AFTER_FAILURE_MS)) {
    return cachedSeq.promise;
  }
  const entry = { key: baseUrl, at: 0, promise: undefined as unknown as Promise<SeqLoadState> };
  entry.promise = loadAndRegisterSeqLineRoleModel(baseUrl, fetchImpl).then((s) => {
    if (s.state !== 'active') entry.at = Date.now();
    return s;
  });
  cachedSeq = entry;
  return entry.promise;
}

export function resetSeqLineRoleModelCache(): void {
  cachedSeq = undefined;
}

/**
 * Applies a mode: `off` clears both models, `gbdt` loads the default model only, `seq` loads the sequence model AND the
 * GBDT (its fallback). Never throws.
 */
export async function ensureLineRoleModels(
  mode: LineRoleModelMode,
  baseUrl: string,
  fetchImpl?: FetchFn,
): Promise<{ readonly gbdt: LineRoleModelLoadState; readonly seq: SeqLoadState }> {
  const [gbdt, seq] = await Promise.all([
    ensureLineRoleModel(mode !== 'off', baseUrl, fetchImpl),
    ensureSeqLineRoleModel(mode === 'seq', baseUrl, fetchImpl),
  ]);
  return { gbdt, seq };
}

/** Verifies what the site serves for the sequence model WITHOUT registering it (the /status live check). Never throws. */
export async function probeSeqLineRoleModel(
  baseUrl: string,
  fetchImpl: FetchFn = (url) => fetch(url, { cache: 'no-cache' }),
): Promise<SeqLoadState> {
  try {
    const { assertUsableSeqModel, loadSeqModelFromManifest } = await lazyA11y();
    const { model, manifest } = await loadSeqModelFromManifest(`${baseUrl}models/line-role-seq.manifest.json`, {
      fetchImpl: withTimeout(fetchImpl),
    });
    assertUsableSeqModel(model);
    return { state: 'active', manifest };
  } catch (error) {
    return { state: 'unavailable', reason: error instanceof Error ? error.message : String(error) };
  }
}
