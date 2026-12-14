#!/usr/bin/env bun
/**
 * Syncs the vendored CC0 snapshot of `aaronshaf/office-format-facts` into
 * `tools/validation/vendor/office-format-facts/`.
 *
 * Usage:
 *   bun tools/validation/src/facts/syncFacts.ts [--from <path>] [--check]
 *
 * Default `--from` resolves sibling `../office-format-facts` relative to this repo root.
 * `--check` verifies the vendored files match `UPSTREAM.json` SHA-256 checksums without
 * requiring the upstream checkout on disk (suitable for CI / offline runs).
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
export const VALIDATION_ROOT = resolve(here, '../..');
export const REPO_ROOT = resolve(VALIDATION_ROOT, '../..');
export const VENDOR_DIR = join(VALIDATION_ROOT, 'vendor/office-format-facts');
export const UPSTREAM_MANIFEST_PATH = join(VENDOR_DIR, 'UPSTREAM.json');

export interface UpstreamManifest {
  readonly repository: string;
  readonly license: string;
  readonly commit: string;
  readonly conformanceSuites: readonly string[];
  readonly corpusDocx: readonly string[];
  readonly corpusOdt: readonly string[];
  readonly sha256: Readonly<Record<string, string>>;
}

function sha256Of(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function gitHead(dir: string): string {
  const res = spawnSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (res.status !== 0) return 'unknown';
  return res.stdout.trim();
}

function sortedFiles(dir: string, suffix: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.toLowerCase().endsWith(suffix))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function checkVendoredFacts(vendorDir: string = VENDOR_DIR): { ok: boolean; errors: string[] } {
  const manifestPath = join(vendorDir, 'UPSTREAM.json');
  const errors: string[] = [];
  if (!existsSync(manifestPath)) {
    return { ok: false, errors: [`Missing manifest: ${manifestPath}`] };
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as UpstreamManifest;
  for (const [rel, expectedHash] of Object.entries(manifest.sha256)) {
    const full = join(vendorDir, rel);
    if (!existsSync(full)) {
      errors.push(`Missing vendored file: ${rel}`);
      continue;
    }
    const actual = sha256Of(full);
    if (actual !== expectedHash) {
      errors.push(`Checksum mismatch for ${rel}: expected ${expectedHash}, got ${actual}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function syncFromCheckout(sourceDir: string, vendorDir: string = VENDOR_DIR): UpstreamManifest {
  const conformanceSrc = join(sourceDir, 'conformance');
  const docxSrc = join(sourceDir, 'corpus/docx');
  const odtSrc = join(sourceDir, 'corpus/odt');
  const licenseSrc = join(sourceDir, 'LICENSE');

  if (!existsSync(conformanceSrc) || !existsSync(docxSrc) || !existsSync(odtSrc)) {
    throw new Error(`Invalid office-format-facts checkout at ${sourceDir}`);
  }

  const suites = sortedFiles(conformanceSrc, '.json');
  const docxFiles = sortedFiles(docxSrc, '.docx');
  const odtFiles = sortedFiles(odtSrc, '.odt');

  rmSync(vendorDir, { recursive: true, force: true });
  mkdirSync(join(vendorDir, 'conformance'), { recursive: true });
  mkdirSync(join(vendorDir, 'corpus/docx'), { recursive: true });
  mkdirSync(join(vendorDir, 'corpus/odt'), { recursive: true });

  const sha256: Record<string, string> = {};

  if (existsSync(licenseSrc)) {
    const dst = join(vendorDir, 'LICENSE');
    copyFileSync(licenseSrc, dst);
    sha256['LICENSE'] = sha256Of(dst);
  }

  for (const file of suites) {
    const dst = join(vendorDir, 'conformance', file);
    copyFileSync(join(conformanceSrc, file), dst);
    sha256[`conformance/${file}`] = sha256Of(dst);
  }
  for (const file of docxFiles) {
    const dst = join(vendorDir, 'corpus/docx', file);
    copyFileSync(join(docxSrc, file), dst);
    sha256[`corpus/docx/${file}`] = sha256Of(dst);
  }
  for (const file of odtFiles) {
    const dst = join(vendorDir, 'corpus/odt', file);
    copyFileSync(join(odtSrc, file), dst);
    sha256[`corpus/odt/${file}`] = sha256Of(dst);
  }

  const manifest: UpstreamManifest = {
    repository: 'https://github.com/aaronshaf/office-format-facts',
    license: 'CC0-1.0',
    commit: gitHead(sourceDir),
    conformanceSuites: suites,
    corpusDocx: docxFiles,
    corpusOdt: odtFiles,
    sha256,
  };

  writeFileSync(join(vendorDir, 'UPSTREAM.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function main(argv: readonly string[]): number {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      from: { type: 'string' },
      check: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });

  if (values.check) {
    const result = checkVendoredFacts();
    if (!result.ok) {
      for (const err of result.errors) console.error(`FAIL ${err}`);
      return 1;
    }
    console.log(`OK: vendored office-format-facts matches UPSTREAM.json`);
    return 0;
  }

  const sourceDir = resolve(values.from ?? join(REPO_ROOT, '../office-format-facts'));
  const manifest = syncFromCheckout(sourceDir);
  console.log(
    `Synced office-format-facts @ ${manifest.commit.slice(0, 12)}: ${manifest.conformanceSuites.length} conformance suites, ${manifest.corpusDocx.length} DOCX + ${manifest.corpusOdt.length} ODT fixtures`,
  );
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('syncFacts.ts')) {
  process.exit(main(process.argv.slice(2)));
}
