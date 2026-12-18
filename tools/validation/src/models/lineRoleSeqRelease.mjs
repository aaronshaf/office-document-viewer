/**
 * Shared helpers for distributing the PDF line-role SEQUENCE model (`odv-seq-v1`, BiGRU + char-CNN, int8) through
 * GitHub Releases, as a second asset family next to the GBDT (`lineRoleRelease.mjs`).
 *
 * The repo carries only the pointer `tools/validation/ml/model-release-seq.json`; weights live in a release asset
 * (`model-line-role-seq-vN`) and are verified by sha256 on every fetch. Asset layout (see packages/pdf-a11y/src/model/seqNet.ts):
 *   `ODVSEQ1\0` | u32le manifestLength | manifest JSON | weight bytes (offsets in the manifest are relative to them)
 */
import { dirname, join, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MODEL_MAX_BYTES, REPO_ROOT, DEFAULT_REPOSITORY, SHA256_RE, sha256Hex, CACHE_DIR } from './lineRoleRelease.mjs';

export { MODEL_MAX_BYTES, DEFAULT_REPOSITORY, SHA256_RE, sha256Hex, CACHE_DIR };
export const SEQ_POINTER_PATH = join(REPO_ROOT, 'tools/validation/ml/model-release-seq.json');
export const SEQ_FIXTURE_PATH = join(REPO_ROOT, 'tools/validation/ml/seq/fixtures/seq-runtime-fixture.json');
export const SEQ_SITE_DIR = join(REPO_ROOT, 'apps/viewer/public/models');
export const SEQ_FORMAT = 'odv-seq-v1';
export const SEQ_MAGIC = Buffer.from('ODVSEQ1\0', 'latin1');
export const SEQ_TAG_RE = /^model-line-role-seq-v\d+$/;
export const SEQ_CLASSES = [
  'body', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'list_item', 'caption', 'footnote', 'artifact', 'table_cell', 'formula', 'other', 'code',
];

export function seqModelVersionOf(trainedAt, sha256) {
  return `${String(trainedAt).slice(0, 10)}-${sha256.slice(0, 8)}`;
}
export function seqSiteAssetName(modelVersion) {
  return `line-role-seq-${modelVersion}.bin`;
}

/** Packs an exporter manifest + int8 weight blob into the single-file container. */
export function packContainer(manifest, weights) {
  const m = Buffer.from(JSON.stringify(manifest), 'utf8');
  const head = Buffer.alloc(12);
  SEQ_MAGIC.copy(head, 0);
  head.writeUInt32LE(m.length, 8);
  return Buffer.concat([head, m, weights]);
}

export function unpackContainer(bytes) {
  if (bytes.length < 12 || !bytes.subarray(0, 8).equals(SEQ_MAGIC)) throw new Error('not an odv-seq-v1 container (bad magic)');
  const mlen = bytes.readUInt32LE(8);
  if (mlen === 0 || 12 + mlen > bytes.length) throw new Error('manifest length out of range');
  return { manifest: JSON.parse(bytes.subarray(12, 12 + mlen).toString('utf8')), weights: bytes.subarray(12 + mlen) };
}

/** Validates a finished container (used by publish + tests). Returns the facts the pointer needs. Throws on any problem. */
export function validateSeqContainer(bytes, metrics) {
  if (bytes.length === 0) throw new Error('model file is empty');
  if (bytes.length >= MODEL_MAX_BYTES) throw new Error(`model is ${bytes.length} bytes; cap is < ${MODEL_MAX_BYTES}`);
  const { manifest, weights } = unpackContainer(bytes);
  const bad = (why) => {
    throw new Error(`seq model: ${why}`);
  };
  if (manifest.format !== SEQ_FORMAT) bad(`format must be ${SEQ_FORMAT}`);
  if (manifest.cfg?.arch !== 'gru') bad('only arch gru is supported');
  const n = manifest.norm?.featureNames;
  if (!Array.isArray(n) || n.length === 0) bad('norm.featureNames missing');
  if (n.some((x) => /^outline_/.test(x))) bad('outline_* features must not be inputs');
  if (JSON.stringify(n) !== JSON.stringify([...n].sort())) bad('feature names must be sorted (the training order)');
  if (manifest.nFeat !== n.length + manifest.norm.missCols.length + 2) bad('nFeat != features + miss flags + 2 page flags');
  if (JSON.stringify(manifest.classes) !== JSON.stringify(SEQ_CLASSES)) bad('classes differ from the runtime label order');
  for (const [k, t] of Object.entries(manifest.tensors)) {
    if (t.offset + t.bytes > weights.length) bad(`tensor ${k} exceeds the weight blob`);
    if (t.dtype === 'i8' && (t.scaleOffset === undefined || t.scaleOffset + t.scaleBytes > weights.length)) bad(`tensor ${k} scales out of range`);
  }
  const meta = manifest.meta;
  if (!meta || typeof meta.trainedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(meta.trainedAt)) bad('meta.trainedAt missing');
  if (!metrics || typeof metrics.macroF1 !== 'number' || typeof metrics.headingF1 !== 'number') bad('metrics (macroF1, headingF1) missing');
  if (!Number.isInteger(metrics.splitVersion)) bad('metrics.splitVersion missing');
  const p = metrics.parity;
  if (!p || p.ok !== true || typeof p.maxAbsDiff !== 'number' || typeof p.rows !== 'number') {
    bad('metrics.parity must be {ok: true, maxAbsDiff, rows}; refusing to publish an unverified runtime port');
  }
  const sha256 = sha256Hex(bytes);
  return {
    manifest,
    sha256,
    sizeBytes: bytes.length,
    splitVersion: metrics.splitVersion,
    modelVersion: seqModelVersionOf(meta.trainedAt, sha256),
    trainedAt: meta.trainedAt,
    parity: { maxAbsDiff: p.maxAbsDiff, rows: p.rows },
    metrics,
  };
}

export function nextSeqReleaseTag(existingTags) {
  let max = 0;
  for (const tag of existingTags) {
    const m = /^model-line-role-seq-v(\d+)$/.exec(tag);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `model-line-role-seq-v${max + 1}`;
}

export function buildSeqPointer({ info, releaseTag, assetName, repository = DEFAULT_REPOSITORY }) {
  return {
    format: 'odv-seq-release-v1',
    repository,
    modelVersion: info.modelVersion,
    releaseTag,
    assetName,
    sha256: info.sha256,
    sizeBytes: info.sizeBytes,
    splitVersion: info.splitVersion,
    trainedAt: info.trainedAt,
    d: info.manifest.cfg.d,
    layers: info.manifest.cfg.layers,
    parity: info.parity,
    metrics: info.metrics,
  };
}

export function parseSeqPointer(text) {
  const p = JSON.parse(text);
  const bad = (why) => {
    throw new Error(`model-release-seq.json: ${why}`);
  };
  if (p === null || typeof p !== 'object') bad('must be an object');
  if (p.format !== 'odv-seq-release-v1') bad('format must be "odv-seq-release-v1"');
  if (typeof p.repository !== 'string' || !/^[\w.-]+\/[\w.-]+$/.test(p.repository)) bad('repository must be owner/name');
  if (typeof p.modelVersion !== 'string' || !/^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/.test(p.modelVersion)) bad('bad modelVersion');
  if (typeof p.releaseTag !== 'string' || !SEQ_TAG_RE.test(p.releaseTag)) bad('releaseTag must look like model-line-role-seq-vN');
  if (typeof p.assetName !== 'string' || !/^[\w.-]+$/.test(p.assetName)) bad('bad assetName');
  if (typeof p.sha256 !== 'string' || !SHA256_RE.test(p.sha256)) bad('sha256 must be 64 lowercase hex chars');
  if (!p.modelVersion.endsWith(p.sha256.slice(0, 8))) bad('modelVersion suffix must equal sha256[0:8]');
  if (!Number.isInteger(p.sizeBytes) || p.sizeBytes <= 0 || p.sizeBytes >= MODEL_MAX_BYTES) bad('sizeBytes out of range');
  if (!Number.isInteger(p.splitVersion)) bad('splitVersion missing');
  return p;
}

export function readSeqPointer(path = SEQ_POINTER_PATH) {
  if (!existsSync(path)) return null;
  return parseSeqPointer(readFileSync(path, 'utf8'));
}

export function seqReleaseAssetUrl(pointer) {
  return `https://github.com/${pointer.repository}/releases/download/${pointer.releaseTag}/${pointer.assetName}`;
}

export function verifySeqAgainstPointer(bytes, pointer) {
  if (bytes.length >= MODEL_MAX_BYTES) throw new Error(`downloaded model exceeds ${MODEL_MAX_BYTES} bytes`);
  if (bytes.length !== pointer.sizeBytes) throw new Error(`size mismatch: expected ${pointer.sizeBytes} bytes, got ${bytes.length}`);
  const actual = sha256Hex(bytes);
  if (actual !== pointer.sha256) throw new Error(`sha256 mismatch: expected ${pointer.sha256}, got ${actual}`);
}

export const HERE = dirname(fileURLToPath(import.meta.url));
export { resolve };
