#!/usr/bin/env bun
/**
 * Syncs the vendored Apache-2.0 snapshot of `aaronshaf/office-format-facts` into
 * `tools/validation/vendor/office-format-facts/`.
 *
 * Usage:
 *   bun tools/validation/src/facts/syncFacts.ts [--from <path>] [--ref <git-ref>] [--fetch] [--worktree] [--check]
 *                                                [--scaffold-ledger [--write]]
 *
 * - Default `--from` resolves sibling `../office-format-facts` relative to this repo root.
 * - By default, when `--from` is a git repo, reads committed files from `--ref` (default `origin/main`,
 *   falling back to `HEAD`) so active feature branches or uncommitted edits in the facts checkout are
 *   never accidentally vendored. Pass `--worktree` to read directly from the filesystem instead.
 * - Pass `--fetch` to run `git fetch origin --prune` in the facts repo before syncing.
 * - `--check` verifies the vendored files match `UPSTREAM.json` SHA-256 checksums offline (no upstream checkout needed).
 * - `--scaffold-ledger` lists in-scope fact sets that have no `FACT_SET_COVERAGE` row in `factsLedger.ts` and prints
 *   stub rows for them (`unimplemented`, `spec-clause`, `TODO triage`). Add `--write` to insert the stubs at the
 *   `@scaffold-ledger` marker in `factsLedger.ts`. Runs after a sync when combined with it, or alone against the
 *   already-vendored snapshot when no sync option (`--from`/`--ref`/`--fetch`/`--worktree`) is given.
 *
 * Per-wave workflow (see `docs/verification.md`):
 *   1. `bun tools/validation/src/facts/syncFacts.ts --fetch --scaffold-ledger --write`
 *   2. Triage each `TODO triage` row in `factsLedger.ts` (status, owner files, verifiedBy, notes).
 *   3. `bunx vitest run tools/validation/tests/factsLedger.test.ts tools/validation/tests/factsCompliance.test.ts`
 *      (no hardcoded totals to bump: counts derive from the snapshot; lower the ratchet ceilings if you improved them).
 *   4. Commit.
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
  readonly excludedSuites?: readonly string[];
  /** Case counts of the out-of-scope suites (not vendored), so `vendored + excluded` can be reconciled with upstream totals offline. */
  readonly excludedSuiteCases?: Readonly<Record<string, number>>;
  readonly conformanceSuites: readonly string[];
  readonly excludedFactSets?: readonly string[];
  readonly factSets?: readonly string[];
  readonly corpusDocx: readonly string[];
  readonly corpusOdt: readonly string[];
  readonly corpusPptx?: readonly string[];
  readonly corpusOdp?: readonly string[];
  readonly corpusPdf?: readonly string[];
  readonly sha256: Readonly<Record<string, string>>;
}

/** Suites out of scope for ODV (spreadsheets are intentionally excluded). */
export function isExcludedSuite(file: string): boolean {
  return file.startsWith('spreadsheet-') || file === 'formula-semantics.json';
}

/** Structured fact sets out of scope for ODV (schema file and spreadsheets). */
export function isExcludedFactSet(file: string): boolean {
  return (
    file === 'facts.schema.json' ||
    file === 'formula-evaluator-semantics.json' ||
    file === 'dml-spreadsheet-drawings.json' ||
    file.startsWith('sml-') ||
    file.startsWith('odf-spreadsheet-') ||
    file === 'odf-datapilot.json' ||
    file.startsWith('odf-openformula') ||
    file === 'iwork-numbers-tst-tables.json'
  );
}

function sha256OfBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function sha256Of(path: string): string {
  return sha256OfBytes(readFileSync(path));
}

function gitText(dir: string, args: readonly string[]): string | undefined {
  const res = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  return res.status === 0 ? res.stdout.trim() : undefined;
}

function gitBytes(dir: string, args: readonly string[]): Buffer | undefined {
  const res = spawnSync('git', ['-C', dir, ...args]);
  return res.status === 0 ? res.stdout : undefined;
}

/** Number of cases in a conformance suite JSON document (`cases`, or legacy `vectors`). */
export function countSuiteCases(bytes: Uint8Array | string): number {
  const doc = JSON.parse(typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('utf8')) as {
    cases?: unknown[];
    vectors?: unknown[];
  };
  return (doc.cases ?? doc.vectors ?? []).length;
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

export interface SyncOptions {
  readonly ref?: string;
  readonly fetch?: boolean;
  readonly worktree?: boolean;
}

export function syncFromCheckout(
  sourceDir: string,
  vendorDir: string = VENDOR_DIR,
  options: SyncOptions = {},
): UpstreamManifest {
  const isGitRepo = existsSync(join(sourceDir, '.git'));
  if (isGitRepo && options.fetch) {
    const fetched = spawnSync('git', ['-C', sourceDir, 'fetch', 'origin', '--prune'], { encoding: 'utf8' });
    if (fetched.status !== 0) {
      throw new Error(`git fetch failed in ${sourceDir}: ${fetched.stderr.trim()}`);
    }
  }

  if (isGitRepo && !options.worktree) {
    const ref = options.ref ?? (gitText(sourceDir, ['rev-parse', '--verify', 'origin/main']) ? 'origin/main' : 'HEAD');
    const commit = gitText(sourceDir, ['rev-parse', ref]);
    if (!commit) throw new Error(`Could not resolve git ref "${ref}" in ${sourceDir}`);

    const listTree = (prefix: string, suffix: string): string[] => {
      const out = gitText(sourceDir, ['ls-tree', '--name-only', `${commit}:${prefix}`]);
      if (!out) return [];
      return out
        .split('\n')
        .map((s) => s.trim())
        .filter((name) => name.toLowerCase().endsWith(suffix))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    };

    const allSuites = listTree('conformance', '.json');
    const excludedSuites = allSuites.filter(isExcludedSuite);
    const suites = allSuites.filter((f) => !isExcludedSuite(f));
    const allFactSets = listTree('facts', '.json');
    const excludedFactSets = allFactSets.filter(isExcludedFactSet);
    const factSets = allFactSets.filter((f) => !isExcludedFactSet(f));
    const docxFiles = listTree('corpus/docx', '.docx');
    const odtFiles = listTree('corpus/odt', '.odt');
    const pptxFiles = listTree('corpus/pptx', '.pptx');
    const odpFiles = listTree('corpus/odp', '.odp');
    const pdfFiles = listTree('corpus/pdf', '.pdf');
    if (suites.length === 0 || docxFiles.length === 0) {
      throw new Error(`Invalid office-format-facts tree at ${sourceDir}@${ref}`);
    }

    rmSync(vendorDir, { recursive: true, force: true });
    mkdirSync(join(vendorDir, 'conformance'), { recursive: true });
    if (factSets.length > 0) mkdirSync(join(vendorDir, 'facts'), { recursive: true });
    mkdirSync(join(vendorDir, 'corpus/docx'), { recursive: true });
    mkdirSync(join(vendorDir, 'corpus/odt'), { recursive: true });
    if (pptxFiles.length > 0) mkdirSync(join(vendorDir, 'corpus/pptx'), { recursive: true });
    if (odpFiles.length > 0) mkdirSync(join(vendorDir, 'corpus/odp'), { recursive: true });
    if (pdfFiles.length > 0) mkdirSync(join(vendorDir, 'corpus/pdf'), { recursive: true });

    const sha256: Record<string, string> = {};
    const writeFromGit = (rel: string): void => {
      const buf = gitBytes(sourceDir, ['show', `${commit}:${rel}`]);
      if (!buf) throw new Error(`Missing ${rel} at ${commit}`);
      writeFileSync(join(vendorDir, rel), buf);
      sha256[rel] = sha256OfBytes(buf);
    };

    if (gitBytes(sourceDir, ['show', `${commit}:LICENSE`])) {
      writeFromGit('LICENSE');
    }
    for (const file of suites) writeFromGit(`conformance/${file}`);
    for (const file of factSets) writeFromGit(`facts/${file}`);
    for (const file of docxFiles) writeFromGit(`corpus/docx/${file}`);
    for (const file of odtFiles) writeFromGit(`corpus/odt/${file}`);
    for (const file of pptxFiles) writeFromGit(`corpus/pptx/${file}`);
    for (const file of odpFiles) writeFromGit(`corpus/odp/${file}`);
    for (const file of pdfFiles) writeFromGit(`corpus/pdf/${file}`);

    const excludedSuiteCases: Record<string, number> = {};
    for (const file of excludedSuites) {
      const buf = gitBytes(sourceDir, ['show', `${commit}:conformance/${file}`]);
      if (buf) excludedSuiteCases[file] = countSuiteCases(buf);
    }

    const manifest: UpstreamManifest = {
      repository: 'https://github.com/aaronshaf/office-format-facts',
      license: 'Apache-2.0',
      commit,
      excludedSuites,
      excludedSuiteCases,
      conformanceSuites: suites,
      ...(excludedFactSets.length > 0 ? { excludedFactSets } : {}),
      ...(factSets.length > 0 ? { factSets } : {}),
      corpusDocx: docxFiles,
      corpusOdt: odtFiles,
      ...(pptxFiles.length > 0 ? { corpusPptx: pptxFiles } : {}),
      ...(odpFiles.length > 0 ? { corpusOdp: odpFiles } : {}),
      ...(pdfFiles.length > 0 ? { corpusPdf: pdfFiles } : {}),
      sha256,
    };
    writeFileSync(join(vendorDir, 'UPSTREAM.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  }

  const conformanceSrc = join(sourceDir, 'conformance');
  const factsSrc = join(sourceDir, 'facts');
  const docxSrc = join(sourceDir, 'corpus/docx');
  const odtSrc = join(sourceDir, 'corpus/odt');
  const pptxSrc = join(sourceDir, 'corpus/pptx');
  const odpSrc = join(sourceDir, 'corpus/odp');
  const pdfSrc = join(sourceDir, 'corpus/pdf');
  const licenseSrc = join(sourceDir, 'LICENSE');

  if (!existsSync(conformanceSrc) || !existsSync(docxSrc) || !existsSync(odtSrc)) {
    throw new Error(`Invalid office-format-facts checkout at ${sourceDir}`);
  }

  const allSuites = sortedFiles(conformanceSrc, '.json');
  const excludedSuites = allSuites.filter(isExcludedSuite);
  const suites = allSuites.filter((f) => !isExcludedSuite(f));
  const allFactSets = sortedFiles(factsSrc, '.json');
  const excludedFactSets = allFactSets.filter(isExcludedFactSet);
  const factSets = allFactSets.filter((f) => !isExcludedFactSet(f));
  const docxFiles = sortedFiles(docxSrc, '.docx');
  const odtFiles = sortedFiles(odtSrc, '.odt');
  const pptxFiles = sortedFiles(pptxSrc, '.pptx');
  const odpFiles = sortedFiles(odpSrc, '.odp');
  const pdfFiles = sortedFiles(pdfSrc, '.pdf');

  rmSync(vendorDir, { recursive: true, force: true });
  mkdirSync(join(vendorDir, 'conformance'), { recursive: true });
  if (factSets.length > 0) mkdirSync(join(vendorDir, 'facts'), { recursive: true });
  mkdirSync(join(vendorDir, 'corpus/docx'), { recursive: true });
  mkdirSync(join(vendorDir, 'corpus/odt'), { recursive: true });
  if (pptxFiles.length > 0) mkdirSync(join(vendorDir, 'corpus/pptx'), { recursive: true });
  if (odpFiles.length > 0) mkdirSync(join(vendorDir, 'corpus/odp'), { recursive: true });
  if (pdfFiles.length > 0) mkdirSync(join(vendorDir, 'corpus/pdf'), { recursive: true });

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
  for (const file of factSets) {
    const dst = join(vendorDir, 'facts', file);
    copyFileSync(join(factsSrc, file), dst);
    sha256[`facts/${file}`] = sha256Of(dst);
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
  for (const file of pptxFiles) {
    const dst = join(vendorDir, 'corpus/pptx', file);
    copyFileSync(join(pptxSrc, file), dst);
    sha256[`corpus/pptx/${file}`] = sha256Of(dst);
  }
  for (const file of odpFiles) {
    const dst = join(vendorDir, 'corpus/odp', file);
    copyFileSync(join(odpSrc, file), dst);
    sha256[`corpus/odp/${file}`] = sha256Of(dst);
  }
  for (const file of pdfFiles) {
    const dst = join(vendorDir, 'corpus/pdf', file);
    copyFileSync(join(pdfSrc, file), dst);
    sha256[`corpus/pdf/${file}`] = sha256Of(dst);
  }

  const excludedSuiteCases: Record<string, number> = {};
  for (const file of excludedSuites) excludedSuiteCases[file] = countSuiteCases(readFileSync(join(conformanceSrc, file)));

  const manifest: UpstreamManifest = {
    repository: 'https://github.com/aaronshaf/office-format-facts',
    license: 'Apache-2.0',
    commit: gitText(sourceDir, ['rev-parse', 'HEAD']) ?? 'unknown',
    excludedSuites,
    excludedSuiteCases,
    conformanceSuites: suites,
    ...(excludedFactSets.length > 0 ? { excludedFactSets } : {}),
    ...(factSets.length > 0 ? { factSets } : {}),
    corpusDocx: docxFiles,
    corpusOdt: odtFiles,
    ...(pptxFiles.length > 0 ? { corpusPptx: pptxFiles } : {}),
    ...(odpFiles.length > 0 ? { corpusOdp: odpFiles } : {}),
    ...(pdfFiles.length > 0 ? { corpusPdf: pdfFiles } : {}),
    sha256,
  };

  writeFileSync(join(vendorDir, 'UPSTREAM.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export async function main(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      from: { type: 'string' },
      ref: { type: 'string' },
      fetch: { type: 'boolean' },
      worktree: { type: 'boolean' },
      check: { type: 'boolean' },
      'scaffold-ledger': { type: 'boolean' },
      write: { type: 'boolean' },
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
    console.log('OK: vendored office-format-facts matches UPSTREAM.json');
    return 0;
  }

  const scaffold = values['scaffold-ledger'] === true;
  if (values.write && !scaffold) {
    console.error('--write only applies together with --scaffold-ledger');
    return 2;
  }
  const wantsSync = values.from !== undefined || values.ref !== undefined || values.fetch === true || values.worktree === true;

  // `--scaffold-ledger` alone: no sync, just scaffold against the already-vendored snapshot.
  if (scaffold && !wantsSync) {
    const { scaffoldLedger } = await import('./scaffoldLedger.js');
    return scaffoldLedger({ scaffold: true, write: values.write === true });
  }

  const sourceDir = resolve(values.from ?? join(REPO_ROOT, '../office-format-facts'));
  const manifest = syncFromCheckout(sourceDir, VENDOR_DIR, {
    ...(values.ref !== undefined ? { ref: values.ref } : {}),
    fetch: values.fetch === true,
    worktree: values.worktree === true,
  });
  console.log(
    `Synced office-format-facts @ ${manifest.commit.slice(0, 12)}: ${manifest.conformanceSuites.length} conformance suites, ${manifest.factSets?.length ?? 0} fact sets, ${manifest.corpusDocx.length} DOCX + ${manifest.corpusOdt.length} ODT + ${manifest.corpusPptx?.length ?? 0} PPTX + ${manifest.corpusOdp?.length ?? 0} ODP + ${manifest.corpusPdf?.length ?? 0} PDF fixtures`,
  );

  // Always tell the operator whether the ledger needs new rows; scaffold them on request.
  const { scaffoldLedger } = await import('./scaffoldLedger.js');
  return scaffoldLedger({ scaffold, write: values.write === true });
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('syncFacts.ts')) {
  process.exit(await main(process.argv.slice(2)));
}
