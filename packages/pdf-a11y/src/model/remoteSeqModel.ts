/**
 * Loads an `odv-seq-v1` sequence model (see `seqNet.ts`) from a URL with an integrity check. Same distribution scheme
 * as `remoteModel.ts`: the asset is a GitHub Release file copied same-origin into the Pages site at build time
 * (`pnpm models:fetch:seq` -> `models/line-role-seq.manifest.json` + `models/line-role-seq-<version>.bin`).
 * Opt-in only (`?lineRoleModel=seq`); the GBDT stays the default.
 */
import {
  defaultFetch,
  defaultSha256,
  REMOTE_MODEL_MAX_BYTES,
  resolveSibling,
  SHA256_RE,
  type LoadRemoteModelOptions,
} from './remoteModel.js';
import { loadSeqModel, parseSeqContainer, type SeqModel } from './seqNet.js';

/** What `models/line-role-seq.manifest.json` carries. */
export interface SeqModelManifest {
  readonly modelVersion: string;
  /** Asset URL, relative to the manifest (or absolute). */
  readonly url: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly releaseTag?: string;
}

export function parseSeqModelManifest(raw: unknown): SeqModelManifest {
  const m = raw as Partial<Record<keyof SeqModelManifest, unknown>> | null;
  if (
    !m ||
    typeof m.modelVersion !== 'string' ||
    typeof m.url !== 'string' ||
    typeof m.sha256 !== 'string' ||
    !SHA256_RE.test(m.sha256) ||
    typeof m.sizeBytes !== 'number'
  ) {
    throw new Error('invalid sequence model manifest');
  }
  return m as unknown as SeqModelManifest;
}

/** Fetches `url`, verifies size and sha256, then parses + validates the model. Rejects on any mismatch. */
export async function loadSeqModelFromUrl(
  url: string,
  expected: { readonly sha256: string; readonly sizeBytes?: number; readonly modelVersion?: string },
  options: LoadRemoteModelOptions = {},
): Promise<SeqModel> {
  if (!SHA256_RE.test(expected.sha256)) throw new Error('expected sha256 must be 64 lowercase hex characters');
  const res = await (options.fetchImpl ?? defaultFetch())(url);
  if (!res.ok) throw new Error(`sequence model download failed: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length === 0 || bytes.length >= REMOTE_MODEL_MAX_BYTES) {
    throw new Error(`sequence model size ${bytes.length} outside (0, ${REMOTE_MODEL_MAX_BYTES})`);
  }
  if (expected.sizeBytes !== undefined && bytes.length !== expected.sizeBytes) {
    throw new Error(`sequence model size mismatch: expected ${expected.sizeBytes}, got ${bytes.length}`);
  }
  const actual = await (options.sha256 ?? defaultSha256)(bytes);
  if (actual !== expected.sha256) throw new Error(`sequence model sha256 mismatch: expected ${expected.sha256}, got ${actual}`);
  if (expected.modelVersion !== undefined && !expected.modelVersion.endsWith(expected.sha256.slice(0, 8))) {
    throw new Error('modelVersion does not match sha256');
  }
  const { manifest, weights } = parseSeqContainer(bytes);
  return loadSeqModel(manifest, weights);
}

/** Loads the sequence model the deployed site advertises via its manifest. */
export async function loadSeqModelFromManifest(
  manifestUrl: string,
  options: LoadRemoteModelOptions = {},
): Promise<{ readonly model: SeqModel; readonly manifest: SeqModelManifest }> {
  const res = await (options.fetchImpl ?? defaultFetch())(manifestUrl);
  if (!res.ok) throw new Error(`sequence manifest download failed: HTTP ${res.status}`);
  const manifest = parseSeqModelManifest(JSON.parse(new TextDecoder().decode(new Uint8Array(await res.arrayBuffer()))));
  const model = await loadSeqModelFromUrl(
    resolveSibling(manifestUrl, manifest.url),
    { sha256: manifest.sha256, sizeBytes: manifest.sizeBytes, modelVersion: manifest.modelVersion },
    options,
  );
  return { model, manifest };
}
