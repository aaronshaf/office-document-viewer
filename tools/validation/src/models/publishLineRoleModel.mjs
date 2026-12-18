#!/usr/bin/env node
/**
 * Publish the PDF line-role GBDT model to a GitHub Release and rewrite the pointer file.
 *
 * NEVER runs automatically. Explicit invocation only:
 *
 *   node tools/validation/src/models/publishLineRoleModel.mjs <odv-gbdt-v1.json> [--metrics <metrics.json>]
 *        [--tag model-line-role-vN] [--repo owner/name] [--gzip] [--dry-run] [--yes]
 *
 * Without `--dry-run` it requires `--yes` (so a stray invocation cannot publish).
 * The trainer's `metrics.json` (default: sibling of the export) supplies the parity result and splitVersion.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CACHE_DIR,
  DEFAULT_REPOSITORY,
  POINTER_PATH,
  TAG_RE,
  buildPointer,
  nextReleaseTag,
  siteAssetName,
  validateModelBytes,
} from './lineRoleRelease.mjs';

export function parseArgs(argv) {
  const opts = { file: null, metrics: null, tag: null, repo: DEFAULT_REPOSITORY, gzip: false, dryRun: false, yes: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--yes') opts.yes = true;
    else if (a === '--gzip') opts.gzip = true;
    else if (a === '--metrics') opts.metrics = argv[++i];
    else if (a === '--tag') opts.tag = argv[++i];
    else if (a === '--repo') opts.repo = argv[++i];
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else if (opts.file === null) opts.file = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  if (opts.file === null) throw new Error('usage: publishLineRoleModel.mjs <odv-gbdt-v1.json> [--metrics f] [--tag t] [--gzip] [--dry-run] [--yes]');
  if (opts.tag !== null && !TAG_RE.test(opts.tag)) throw new Error(`--tag must match ${TAG_RE}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(opts.repo)) throw new Error('--repo must be owner/name');
  return opts;
}

/** Plans the publish without touching the network. Pure given `existingTags`. */
export function planPublish(opts, existingTags, { readFile = readFileSync } = {}) {
  const file = resolve(opts.file);
  const metricsPath = resolve(opts.metrics ?? join(dirname(file), 'metrics.json'));
  const bytes = readFile(file);
  let metrics;
  try {
    metrics = JSON.parse(readFile(metricsPath, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read metrics file ${metricsPath}: ${error.message}`);
  }
  const info = validateModelBytes(bytes, metrics);
  const releaseTag = opts.tag ?? nextReleaseTag(existingTags);
  if (existingTags.includes(releaseTag)) throw new Error(`release tag ${releaseTag} already exists; releases are immutable, pick a new tag`);
  const assetName = siteAssetName(info.modelVersion);
  const pointer = buildPointer({ info, releaseTag, assetName, repository: opts.repo });
  const gzipAsset = opts.gzip ? `${assetName}.gz` : null;
  return { file, bytes, info, pointer, releaseTag, assetName, gzipAsset };
}

function gh(args, options = {}) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], ...options });
}

function listModelTags(repo) {
  const out = gh(['release', 'list', '--repo', repo, '--limit', '200', '--json', 'tagName', '--jq', '.[].tagName']);
  return out.split('\n').map((s) => s.trim()).filter((t) => TAG_RE.test(t));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const existingTags = (() => {
    try {
      return listModelTags(opts.repo);
    } catch (error) {
      if (opts.dryRun) {
        console.warn(`warning: could not list releases (${error.message}); assuming none for the dry run`);
        return [];
      }
      throw error;
    }
  })();
  const plan = planPublish(opts, existingTags);
  const gzPath = plan.gzipAsset ? join(CACHE_DIR, plan.gzipAsset) : null;
  const assetPath = join(CACHE_DIR, plan.assetName);
  const notes = `PDF line-role GBDT (odv-gbdt-v1) ${plan.info.modelVersion}\nsha256 ${plan.info.sha256}\nschemaVersion ${plan.info.schemaVersion}, splitVersion ${plan.info.splitVersion}, macroF1 ${plan.info.metrics.macroF1}`;
  const cmds = [
    `gh release create ${plan.releaseTag} ${assetPath}${gzPath ? ` ${gzPath}` : ''} --repo ${opts.repo} --title "Line-role model ${plan.info.modelVersion}" --notes "<see below>"`,
  ];
  console.log(`model        ${plan.file}`);
  console.log(`modelVersion ${plan.info.modelVersion}`);
  console.log(`sha256       ${plan.info.sha256}`);
  console.log(`size         ${plan.info.sizeBytes} bytes`);
  console.log(`release tag  ${plan.releaseTag} (repo ${opts.repo})`);
  console.log(`asset        ${plan.assetName}${plan.gzipAsset ? ` (+ ${plan.gzipAsset})` : ''}`);
  console.log(`pointer      ${POINTER_PATH}`);
  console.log(`would run:\n  ${cmds.join('\n  ')}\nnotes:\n${notes}\npointer content:\n${JSON.stringify(plan.pointer, null, 2)}`);
  if (opts.dryRun) {
    console.log('\n--dry-run: nothing was uploaded and the pointer was not modified.');
    return;
  }
  if (!opts.yes) throw new Error('refusing to publish without --yes (use --dry-run to preview)');

  mkdirSync(CACHE_DIR, { recursive: true });
  copyFileSync(plan.file, assetPath);
  const args = ['release', 'create', plan.releaseTag, assetPath, '--repo', opts.repo, '--title', `Line-role model ${plan.info.modelVersion}`, '--notes', notes];
  if (gzPath) {
    writeFileSync(gzPath, gzipSync(plan.bytes, { level: 9 }));
    args.splice(4, 0, gzPath);
  }
  gh(args);
  writeFileSync(POINTER_PATH, `${JSON.stringify(plan.pointer, null, 2)}\n`);
  console.log(`\npublished ${plan.releaseTag}; pointer rewritten. Review and commit ${basename(POINTER_PATH)}.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exit(1);
  }
}
