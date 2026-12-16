#!/usr/bin/env node
/**
 * Zero-dependency external corpus fixture fetcher & SHA-256 verifier.
 *
 * Materializes all document binaries listed in `tools/validation/corpus/fixtures-manifest.json`
 * from the pinned, SHA-256-verified GitHub Release archive (`odv-corpus-v1.tar.gz`) into
 * `tools/validation/corpus/` and `apps/viewer/public/test-documents/`.
 *
 * Usage:
 *   node tools/validation/src/corpus/fetchFixtures.mjs           # ensure all fixtures exist (fast-path if present)
 *   node tools/validation/src/corpus/fetchFixtures.mjs --check   # verify SHA-256 of every materialized file
 *   node tools/validation/src/corpus/fetchFixtures.mjs --force   # re-extract all files from verified archive
 *
 * Environment overrides:
 *   ODV_CORPUS_ARCHIVE  Path to a local `odv-corpus-v1.tar.gz` archive (skips network download)
 *   ODV_CORPUS_URL      Alternate HTTPS URL for the archive
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../../..');
const MANIFEST_PATH = join(REPO_ROOT, 'tools/validation/corpus/fixtures-manifest.json');
const CACHE_DIR = join(REPO_ROOT, 'tools/validation/.cache/fixtures');

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function loadManifest() {
  return JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
}

function checkMaterialized(manifest, verifyHashes) {
  const missing = [];
  const mismatched = [];
  for (const entry of manifest.files) {
    const dest = join(REPO_ROOT, entry.path);
    if (!existsSync(dest)) {
      missing.push(entry.path);
      continue;
    }
    const sz = statSync(dest).size;
    if (sz !== entry.bytes) {
      mismatched.push(`${entry.path} (size ${sz} != ${entry.bytes})`);
      continue;
    }
    if (verifyHashes) {
      const actual = sha256File(dest);
      if (actual !== entry.sha256) {
        mismatched.push(`${entry.path} (sha256 ${actual.slice(0, 12)} != ${entry.sha256.slice(0, 12)})`);
      }
    }
  }
  return { missing, mismatched };
}

async function ensureArchive(manifest) {
  const overridePath = process.env.ODV_CORPUS_ARCHIVE;
  if (overridePath && existsSync(overridePath)) {
    const actual = sha256File(overridePath);
    if (actual !== manifest.archiveSha256) {
      throw new Error(
        `ODV_CORPUS_ARCHIVE SHA-256 mismatch: expected ${manifest.archiveSha256}, got ${actual}`,
      );
    }
    return overridePath;
  }

  mkdirSync(CACHE_DIR, { recursive: true });
  const cachedPath = join(CACHE_DIR, manifest.archiveName);
  if (existsSync(cachedPath)) {
    const actual = sha256File(cachedPath);
    if (actual === manifest.archiveSha256) {
      return cachedPath;
    }
    console.warn(`[corpus] cached archive hash mismatch (${actual.slice(0, 12)}); re-downloading…`);
  }

  const url = process.env.ODV_CORPUS_URL || manifest.archiveUrl;
  console.log(`[corpus] downloading ${manifest.archiveName} (${(manifest.archiveBytes / 1048576).toFixed(2)} MiB) from ${url}`);
  const headers = { 'User-Agent': 'office-document-viewer-corpus-fetcher/1.0' };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`Failed to download ${url}: HTTP ${res.status} ${res.statusText}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const actual = createHash('sha256').update(buf).digest('hex');
  if (actual !== manifest.archiveSha256) {
    throw new Error(
      `Downloaded ${manifest.archiveName} SHA-256 mismatch: expected ${manifest.archiveSha256}, got ${actual}`,
    );
  }
  writeFileSync(cachedPath, buf);
  return cachedPath;
}

function extractArchive(archivePath, manifest) {
  const stageDir = mkdtempSync(join(tmpdir(), 'odv-corpus-'));
  try {
    execFileSync('tar', ['-xzf', archivePath, '-C', stageDir], { stdio: 'inherit' });
    let written = 0;
    for (const entry of manifest.files) {
      const src = join(stageDir, 'blobs', entry.sha256);
      if (!existsSync(src)) {
        throw new Error(`Archive missing blob ${entry.sha256} for ${entry.path}`);
      }
      const dest = join(REPO_ROOT, entry.path);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(src, dest);
      written += 1;
    }
    return written;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has('--check');
  const force = args.has('--force');

  const manifest = loadManifest();

  if (checkOnly) {
    const { missing, mismatched } = checkMaterialized(manifest, true);
    if (missing.length === 0 && mismatched.length === 0) {
      console.log(`OK: all ${manifest.totalFileCount} external corpus fixtures verified (${manifest.releaseTag})`);
      return;
    }
    console.error(`FAIL: ${missing.length} missing, ${mismatched.length} mismatched fixtures.`);
    for (const m of missing.slice(0, 10)) console.error(`  missing: ${m}`);
    for (const m of mismatched.slice(0, 10)) console.error(`  mismatch: ${m}`);
    process.exit(1);
  }

  if (!force) {
    const fast = checkMaterialized(manifest, false);
    if (fast.missing.length === 0 && fast.mismatched.length === 0) {
      console.log(`OK: ${manifest.totalFileCount} fixtures already materialized (${manifest.releaseTag})`);
      return;
    }
  }

  const archivePath = await ensureArchive(manifest);
  const count = extractArchive(archivePath, manifest);
  const verified = checkMaterialized(manifest, true);
  if (verified.missing.length > 0 || verified.mismatched.length > 0) {
    throw new Error(
      `Post-extract verification failed: ${verified.missing.length} missing, ${verified.mismatched.length} mismatched`,
    );
  }
  console.log(`Materialized & verified ${count} external corpus fixtures from ${manifest.archiveName}`);
}

main().catch((err) => {
  console.error(`[corpus] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
