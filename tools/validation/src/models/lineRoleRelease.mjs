/**
 * Shared, zero-dependency helpers for distributing the PDF line-role GBDT model
 * (`odv-gbdt-v1` JSON) through GitHub Releases instead of git.
 *
 * The repo only carries the pointer file `tools/validation/ml/model-release.json`;
 * the weights live in a release asset and are verified by sha256 on every fetch.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '../../../..');
export const POINTER_PATH = join(REPO_ROOT, 'tools/validation/ml/model-release.json');
export const CACHE_DIR = join(REPO_ROOT, 'tools/validation/.cache/models');
export const DEFAULT_SITE_DIR = join(REPO_ROOT, 'apps/viewer/public/models');
export const DEFAULT_REPOSITORY = 'aaronshaf/office-document-viewer';

export const MODEL_FORMAT = 'odv-gbdt-v1';
/** Hard cap on the model JSON the repo's tooling will publish or fetch. */
export const MODEL_MAX_BYTES = 1_000_000;
export const SUPPORTED_SCHEMA_VERSIONS = [2, 3, 4];
export const TAG_RE = /^model-line-role-v\d+$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** `<UTC day of trainedAt>-<first 8 hex of sha256>`, matching `model_status.model_version_from`. */
export function modelVersionOf(trainedAt, sha256) {
  return `${String(trainedAt).slice(0, 10)}-${sha256.slice(0, 8)}`;
}

/** Published site path (relative to the Pages root) for a model version. */
export function siteAssetName(modelVersion) {
  return `line-role-${modelVersion}.json`;
}

/**
 * Validates the exported model bytes (+ optional trainer metrics.json) and returns the
 * facts the pointer needs. Throws `Error` with an actionable message on any problem.
 */
export function validateModelBytes(bytes, metrics) {
  if (bytes.length === 0) throw new Error('model file is empty');
  if (bytes.length >= MODEL_MAX_BYTES) {
    throw new Error(`model is ${bytes.length} bytes; cap is < ${MODEL_MAX_BYTES} (re-export with fewer iterations)`);
  }
  let model;
  try {
    model = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new Error(`model is not valid JSON: ${error.message}`);
  }
  if (model === null || typeof model !== 'object') throw new Error('model must be a JSON object');
  if (model.format !== MODEL_FORMAT) {
    throw new Error(`format must be "${MODEL_FORMAT}", got ${JSON.stringify(model.format)}`);
  }
  const meta = model.meta;
  if (meta === null || typeof meta !== 'object') throw new Error('meta missing');
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(meta.schemaVersion)) {
    throw new Error(
      `meta.schemaVersion must be one of ${SUPPORTED_SCHEMA_VERSIONS.join(', ')}, got ${JSON.stringify(meta.schemaVersion)}`,
    );
  }
  if (typeof meta.trainedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(meta.trainedAt)) {
    throw new Error('meta.trainedAt must be an ISO timestamp');
  }
  if (!Array.isArray(model.trees) || meta.numTrees !== model.trees.length) {
    throw new Error('meta.numTrees must equal trees.length');
  }
  if (!Array.isArray(model.featureNames) || !Array.isArray(model.classes)) {
    throw new Error('featureNames and classes must be arrays');
  }
  if (!meta.metrics || typeof meta.metrics.macroF1 !== 'number') {
    throw new Error('meta.metrics.macroF1 missing (not a trainer export)');
  }
  if (!metrics || typeof metrics !== 'object') {
    throw new Error('parity metadata missing: pass the trainer metrics.json (sibling of the export, or --metrics)');
  }
  const parity = metrics.parity;
  if (!parity || parity.ok !== true || typeof parity.maxAbsDiff !== 'number' || typeof parity.nRows !== 'number') {
    throw new Error('metrics.json parity must be {ok: true, maxAbsDiff, nRows}; refusing to publish an unverified export');
  }
  if (!Number.isInteger(metrics.splitVersion)) throw new Error('metrics.json splitVersion missing');
  if (metrics.trainedAt !== undefined && metrics.trainedAt !== meta.trainedAt) {
    throw new Error('metrics.json trainedAt does not match the export (wrong metrics file?)');
  }
  const sha256 = sha256Hex(bytes);
  return {
    model,
    sha256,
    sizeBytes: bytes.length,
    schemaVersion: meta.schemaVersion,
    splitVersion: metrics.splitVersion,
    modelVersion: modelVersionOf(meta.trainedAt, sha256),
    trainedAt: meta.trainedAt,
    parity: { maxAbsDiff: parity.maxAbsDiff, rows: parity.nRows },
    metrics: {
      macroF1: meta.metrics.macroF1,
      hybridMacroF1: typeof meta.metrics.hybridMacroF1 === 'number' ? meta.metrics.hybridMacroF1 : null,
    },
  };
}

/** Next `model-line-role-vN` tag given the tags that already exist. */
export function nextReleaseTag(existingTags) {
  let max = 0;
  for (const tag of existingTags) {
    const m = /^model-line-role-v(\d+)$/.exec(tag);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `model-line-role-v${max + 1}`;
}

export function buildPointer({ info, releaseTag, assetName, repository = DEFAULT_REPOSITORY }) {
  return {
    format: 'odv-model-release-v1',
    repository,
    modelVersion: info.modelVersion,
    releaseTag,
    assetName,
    sha256: info.sha256,
    sizeBytes: info.sizeBytes,
    schemaVersion: info.schemaVersion,
    splitVersion: info.splitVersion,
    trainedAt: info.trainedAt,
    parity: info.parity,
    metrics: info.metrics,
  };
}

/** Parses + validates pointer JSON text. Throws on malformed content. */
export function parsePointer(text) {
  const p = JSON.parse(text);
  const bad = (why) => {
    throw new Error(`model-release.json: ${why}`);
  };
  if (p === null || typeof p !== 'object') bad('must be an object');
  if (p.format !== 'odv-model-release-v1') bad('format must be "odv-model-release-v1"');
  if (typeof p.repository !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(p.repository)) bad('repository must be owner/name');
  if (typeof p.modelVersion !== 'string' || !/^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/.test(p.modelVersion)) bad('bad modelVersion');
  if (typeof p.releaseTag !== 'string' || !TAG_RE.test(p.releaseTag)) bad('releaseTag must look like model-line-role-vN');
  if (typeof p.assetName !== 'string' || !/^[\w.-]+$/.test(p.assetName)) bad('bad assetName');
  if (typeof p.sha256 !== 'string' || !SHA256_RE.test(p.sha256)) bad('sha256 must be 64 lowercase hex chars');
  if (!p.modelVersion.endsWith(p.sha256.slice(0, 8))) bad('modelVersion suffix must equal sha256[0:8]');
  if (!Number.isInteger(p.sizeBytes) || p.sizeBytes <= 0 || p.sizeBytes >= MODEL_MAX_BYTES) bad('sizeBytes out of range');
  if (!Number.isInteger(p.schemaVersion)) bad('schemaVersion missing');
  if (!Number.isInteger(p.splitVersion)) bad('splitVersion missing');
  return p;
}

/** Reads the pointer, or returns null when the file does not exist (no model published yet). */
export function readPointer(path = POINTER_PATH) {
  if (!existsSync(path)) return null;
  return parsePointer(readFileSync(path, 'utf8'));
}

export function releaseAssetUrl(pointer) {
  return `https://github.com/${pointer.repository}/releases/download/${pointer.releaseTag}/${pointer.assetName}`;
}

/** Checks downloaded bytes against the pointer (size cap, size, sha256). Throws on mismatch. */
export function verifyAgainstPointer(bytes, pointer) {
  if (bytes.length >= MODEL_MAX_BYTES) throw new Error(`downloaded model exceeds ${MODEL_MAX_BYTES} bytes`);
  if (bytes.length !== pointer.sizeBytes) {
    throw new Error(`size mismatch: expected ${pointer.sizeBytes} bytes, got ${bytes.length}`);
  }
  const actual = sha256Hex(bytes);
  if (actual !== pointer.sha256) {
    throw new Error(`sha256 mismatch: expected ${pointer.sha256}, got ${actual}`);
  }
}
