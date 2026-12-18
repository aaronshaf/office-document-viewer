#!/usr/bin/env node
/**
 * Package + publish the PDF line-role SEQUENCE model to a GitHub Release and rewrite `model-release-seq.json`.
 * NEVER runs automatically. Explicit invocation only:
 *
 *   node tools/validation/src/models/publishLineRoleSeqModel.mjs <export dir with manifest.json + weights.int8.bin>
 *        --metrics <seq-metrics.json> [--feature-names <seq-runtime-fixture.json>] [--tag model-line-role-seq-vN]
 *        [--repo owner/name] [--dry-run] [--yes]
 *
 * The exporter's manifest has no feature names; they come from the dataset that was trained on (the committed runtime
 * fixture by default). Without `--dry-run` it requires `--yes`.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CACHE_DIR,
  DEFAULT_REPOSITORY,
  SEQ_FIXTURE_PATH,
  SEQ_POINTER_PATH,
  SEQ_TAG_RE,
  buildSeqPointer,
  nextSeqReleaseTag,
  packContainer,
  seqSiteAssetName,
  validateSeqContainer,
} from './lineRoleSeqRelease.mjs';

export function parseArgs(argv) {
  const opts = { dir: null, metrics: null, features: SEQ_FIXTURE_PATH, tag: null, repo: DEFAULT_REPOSITORY, dryRun: false, yes: false, writeAsset: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--yes') opts.yes = true;
    else if (a === '--write-asset') opts.writeAsset = true;
    else if (a === '--metrics') opts.metrics = argv[++i];
    else if (a === '--feature-names') opts.features = argv[++i];
    else if (a === '--tag') opts.tag = argv[++i];
    else if (a === '--repo') opts.repo = argv[++i];
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else if (opts.dir === null) opts.dir = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  if (opts.dir === null || opts.metrics === null) throw new Error('usage: publishLineRoleSeqModel.mjs <export dir> --metrics <seq-metrics.json> [--tag t] [--dry-run] [--yes]');
  if (opts.tag !== null && !SEQ_TAG_RE.test(opts.tag)) throw new Error(`--tag must match ${SEQ_TAG_RE}`);
  if (!/^[\w.-]+\/[\w.-]+$/.test(opts.repo)) throw new Error('--repo must be owner/name');
  return opts;
}

/** Builds the container from an export dir; pure given the files. */
export function buildAsset(opts, readFile = readFileSync) {
  const dir = resolve(opts.dir);
  const manifest = JSON.parse(readFile(join(dir, 'manifest.json'), 'utf8'));
  if (manifest.format !== 'int8') throw new Error(`export format must be int8, got ${JSON.stringify(manifest.format)}`);
  const weights = readFile(join(dir, 'weights.int8.bin'));
  const metrics = JSON.parse(readFile(resolve(opts.metrics), 'utf8'));
  const featureNames = JSON.parse(readFile(resolve(opts.features), 'utf8')).featureNames;
  const out = {
    format: 'odv-seq-v1',
    cfg: manifest.cfg,
    nFeat: manifest.nFeat,
    norm: { ...manifest.norm, featureNames },
    classes: ['body', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'list_item', 'caption', 'footnote', 'artifact', 'table_cell', 'formula', 'other', 'code'],
    tensors: manifest.tensors,
    meta: { trainedAt: metrics.trainedAt, schemaVersion: 3, splitVersion: metrics.splitVersion, weights: 'int8 rows + fp16 scales' },
  };
  const bytes = packContainer(out, weights);
  return { bytes, info: validateSeqContainer(bytes, metrics) };
}

export function planPublish(opts, existingTags, readFile = readFileSync) {
  const { bytes, info } = buildAsset(opts, readFile);
  const releaseTag = opts.tag ?? nextSeqReleaseTag(existingTags);
  if (existingTags.includes(releaseTag)) throw new Error(`release tag ${releaseTag} already exists; releases are immutable, pick a new tag`);
  const assetName = seqSiteAssetName(info.modelVersion);
  return { bytes, info, releaseTag, assetName, pointer: buildSeqPointer({ info, releaseTag, assetName, repository: opts.repo }) };
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let existing = [];
  try {
    existing = gh(['release', 'list', '--repo', opts.repo, '--limit', '200', '--json', 'tagName', '--jq', '.[].tagName'])
      .split('\n').map((s) => s.trim()).filter((t) => SEQ_TAG_RE.test(t));
  } catch (error) {
    if (!opts.dryRun) throw error;
    console.warn(`warning: could not list releases (${error.message}); assuming none for the dry run`);
  }
  const plan = planPublish(opts, existing);
  const assetPath = join(CACHE_DIR, plan.assetName);
  const notes = `PDF line-role sequence model (odv-seq-v1, BiGRU+text, int8) ${plan.info.modelVersion}\nsha256 ${plan.info.sha256}\nsplitVersion ${plan.info.splitVersion}, macroF1 ${plan.info.metrics.macroF1}, headingF1 ${plan.info.metrics.headingF1}\nOpt-in only (?lineRoleModel=seq); the GBDT model-line-role-v1 stays the default.`;
  console.log(`modelVersion ${plan.info.modelVersion}\nsha256       ${plan.info.sha256}\nsize         ${plan.info.sizeBytes} bytes\nrelease tag  ${plan.releaseTag} (repo ${opts.repo})\nasset        ${plan.assetName}\npointer      ${SEQ_POINTER_PATH}`);
  console.log(`would run:\n  gh release create ${plan.releaseTag} ${assetPath} --repo ${opts.repo} --title "Line-role seq model ${plan.info.modelVersion}" --notes "<below>"\nnotes:\n${notes}\npointer content:\n${JSON.stringify(plan.pointer, null, 2)}`);
  if (opts.dryRun && opts.writeAsset) {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(assetPath, plan.bytes);
    console.log(`\nwrote ${assetPath} (local cache only; nothing uploaded)`);
  }
  if (opts.dryRun) {
    console.log('\n--dry-run: nothing was uploaded and the pointer was not modified.');
    return;
  }
  if (!opts.yes) throw new Error('refusing to publish without --yes (use --dry-run to preview)');
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(assetPath, plan.bytes);
  gh(['release', 'create', plan.releaseTag, assetPath, '--repo', opts.repo, '--title', `Line-role seq model ${plan.info.modelVersion}`, '--notes', notes]);
  writeFileSync(SEQ_POINTER_PATH, `${JSON.stringify(plan.pointer, null, 2)}\n`);
  console.log(`\npublished ${plan.releaseTag}; pointer rewritten. Review and commit model-release-seq.json.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`error: ${error.message}`);
    process.exit(1);
  }
}
