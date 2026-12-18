#!/usr/bin/env node
/**
 * Fetch the published line-role model named by `tools/validation/ml/model-release.json`,
 * verify its sha256, and place it under the site's `models/` directory so Pages serves it
 * same-origin (release-asset downloads are not CORS-friendly for browsers).
 *
 *   node tools/validation/src/models/fetchLineRoleModel.mjs [--dest apps/viewer/public/models] [--check]
 *
 * - No pointer file, or the release asset 404s  -> warn and exit 0 (heuristic fallback; runtimeActive stays false).
 * - sha256 / size mismatch                      -> exit 1 (fails the build).
 * - Downloads are cached in tools/validation/.cache/models/ (gitignored) and re-verified on every run.
 * Env: ODV_MODEL_FILE (local file instead of a download, still hash-verified).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CACHE_DIR,
  DEFAULT_SITE_DIR,
  POINTER_PATH,
  readPointer,
  releaseAssetUrl,
  sha256Hex,
  siteAssetName,
  verifyAgainstPointer,
} from './lineRoleRelease.mjs';

/** Outcome: {status:'skipped', reason} | {status:'ok', path, ...}. Throws on integrity failure. */
export async function fetchLineRoleModel({
  pointerPath = POINTER_PATH,
  cacheDir = CACHE_DIR,
  destDir = DEFAULT_SITE_DIR,
  fetchImpl = fetch,
  localFile = process.env.ODV_MODEL_FILE,
} = {}) {
  const pointer = readPointer(pointerPath);
  if (pointer === null) return { status: 'skipped', reason: 'no model-release.json pointer (no model published yet)' };

  const cached = join(cacheDir, pointer.assetName);
  let bytes = null;
  if (localFile) {
    bytes = readFileSync(localFile);
  } else if (existsSync(cached)) {
    const candidate = readFileSync(cached);
    if (sha256Hex(candidate) === pointer.sha256) bytes = candidate;
  }
  if (bytes === null) {
    const res = await fetchImpl(releaseAssetUrl(pointer), { redirect: 'follow' });
    if (res.status === 404) return { status: 'skipped', reason: `release asset not found (${pointer.releaseTag}/${pointer.assetName})` };
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${releaseAssetUrl(pointer)}`);
    bytes = Buffer.from(await res.arrayBuffer());
  }
  verifyAgainstPointer(bytes, pointer); // throws on mismatch; never caches or deploys unverified bytes

  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(cached, bytes);
  mkdirSync(destDir, { recursive: true });
  const name = siteAssetName(pointer.modelVersion);
  writeFileSync(join(destDir, name), bytes);
  const manifest = {
    modelVersion: pointer.modelVersion,
    url: name,
    sha256: pointer.sha256,
    sizeBytes: pointer.sizeBytes,
    schemaVersion: pointer.schemaVersion,
    releaseTag: pointer.releaseTag,
  };
  writeFileSync(join(destDir, 'line-role.manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { status: 'ok', path: join(destDir, name), manifest };
}

async function main() {
  const argv = process.argv.slice(2);
  const destIdx = argv.indexOf('--dest');
  const destDir = destIdx >= 0 ? resolve(argv[destIdx + 1]) : DEFAULT_SITE_DIR;
  const result = await fetchLineRoleModel({ destDir });
  if (result.status === 'skipped') {
    console.warn(`line-role model: skipped — ${result.reason}. Heuristics stay active (runtimeActive=false).`);
    return;
  }
  console.log(`line-role model ${result.manifest.modelVersion} verified (sha256 ${result.manifest.sha256.slice(0, 12)}…) -> ${result.path}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`line-role model: FAILED — ${error.message}`);
    process.exit(1);
  });
}
