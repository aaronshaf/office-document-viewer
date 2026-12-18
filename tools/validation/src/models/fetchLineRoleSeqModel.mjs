#!/usr/bin/env node
/**
 * Fetch the published line-role SEQUENCE model named by `tools/validation/ml/model-release-seq.json`, verify its sha256,
 * and place it under the site's `models/` directory (+ `line-role-seq.manifest.json`). Same rules as fetchLineRoleModel.mjs:
 * no pointer / 404 -> warn + exit 0 (the opt-in flag then falls back to the GBDT/heuristics); size/sha mismatch -> exit 1.
 * Env: ODV_SEQ_MODEL_FILE (local file instead of a download, still hash-verified).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CACHE_DIR,
  SEQ_POINTER_PATH,
  SEQ_SITE_DIR,
  readSeqPointer,
  seqReleaseAssetUrl,
  sha256Hex,
  verifySeqAgainstPointer,
} from './lineRoleSeqRelease.mjs';

export async function fetchLineRoleSeqModel({
  pointerPath = SEQ_POINTER_PATH,
  cacheDir = CACHE_DIR,
  destDir = SEQ_SITE_DIR,
  fetchImpl = fetch,
  localFile = process.env.ODV_SEQ_MODEL_FILE,
} = {}) {
  const pointer = readSeqPointer(pointerPath);
  if (pointer === null) return { status: 'skipped', reason: 'no model-release-seq.json pointer (no sequence model published yet)' };
  const cached = join(cacheDir, pointer.assetName);
  let bytes = null;
  if (localFile) bytes = readFileSync(localFile);
  else if (existsSync(cached)) {
    const candidate = readFileSync(cached);
    if (sha256Hex(candidate) === pointer.sha256) bytes = candidate;
  }
  if (bytes === null) {
    const res = await fetchImpl(seqReleaseAssetUrl(pointer), { redirect: 'follow' });
    if (res.status === 404) return { status: 'skipped', reason: `release asset not found (${pointer.releaseTag}/${pointer.assetName})` };
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${seqReleaseAssetUrl(pointer)}`);
    bytes = Buffer.from(await res.arrayBuffer());
  }
  verifySeqAgainstPointer(bytes, pointer);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(cached, bytes);
  mkdirSync(destDir, { recursive: true });
  const name = `line-role-seq-${pointer.modelVersion}.bin`;
  writeFileSync(join(destDir, name), bytes);
  const manifest = {
    modelVersion: pointer.modelVersion,
    url: name,
    sha256: pointer.sha256,
    sizeBytes: pointer.sizeBytes,
    releaseTag: pointer.releaseTag,
  };
  writeFileSync(join(destDir, 'line-role-seq.manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { status: 'ok', path: join(destDir, name), manifest };
}

async function main() {
  const argv = process.argv.slice(2);
  const destIdx = argv.indexOf('--dest');
  const destDir = destIdx >= 0 ? resolve(argv[destIdx + 1]) : SEQ_SITE_DIR;
  const result = await fetchLineRoleSeqModel({ destDir });
  if (result.status === 'skipped') {
    console.warn(`line-role seq model: skipped — ${result.reason}. ?lineRoleModel=seq falls back to the GBDT/heuristics.`);
    return;
  }
  console.log(`line-role seq model ${result.manifest.modelVersion} verified (sha256 ${result.manifest.sha256.slice(0, 12)}…) -> ${result.path}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`line-role seq model: FAILED — ${error.message}`);
    process.exit(1);
  });
}
