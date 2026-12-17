#!/usr/bin/env bun
/**
 * Change-aware validation runner.
 *
 * Maps changed files to the checks they can actually affect, so pre-commit and
 * nightly runs only pay for what a change could break:
 *
 *   bun tools/validation/src/ci/runAffected.ts --mode precommit [--dry-run]
 *   bun tools/validation/src/ci/runAffected.ts --mode nightly --base <sha>
 *   bun tools/validation/src/ci/runAffected.ts --mode nightly --all
 *
 * `planAffectedChecks` is pure and exported for unit tests; the CLI at the
 * bottom is the only part that touches git or spawns processes.
 */
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runStagedLargeFileGuard } from './stagedLargeFileGuard.js';

export type Mode = 'precommit' | 'pr' | 'main' | 'nightly';

export type Stage = 'typecheck' | 'unit' | 'tear' | 'spock' | 'coverage' | 'build' | 'oracle' | 'e2e';

/** Topological order: cheap, dependency-free checks run before the slower ones. */
const STAGE_ORDER: readonly Stage[] = [
  'typecheck',
  'unit',
  'tear',
  'spock',
  'coverage',
  'build',
  'oracle',
  'e2e',
];

export interface CheckStep {
  /** Stable id: de-duplication key and the name used in the skipped list. */
  readonly id: string;
  readonly label: string;
  readonly stage: Stage;
  readonly command: string;
  readonly args: readonly string[];
}

export interface AffectedPlan {
  readonly checks: CheckStep[];
  /** Ids of checks for this mode that the plan does not cover. */
  readonly skipped: string[];
  readonly reason: string;
}

type Area = 'wasm' | 'core' | 'paginator' | 'renderer' | 'viewer' | 'specs' | 'validation';

/** Process order of areas; keeps the plan deterministic regardless of file order. */
const AREA_ORDER: readonly Area[] = ['wasm', 'core', 'paginator', 'renderer', 'viewer', 'specs', 'validation'];

/** Root-level files whose change can alter every check: run the full suite. */
const ROOT_CONFIG_FILES: ReadonlySet<string> = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'vitest.config.ts',
]);

/** Tooling directories whose change can alter what gets run: run the full suite. */
const TOOLING_PREFIXES: readonly string[] = ['.github/', '.githooks/'];

const AREA_PREFIXES: readonly (readonly [string, Area])[] = [
  ['packages/wasm-media/', 'wasm'],
  ['packages/wasm-jpx/', 'wasm'],
  ['packages/wasm-crypto/', 'wasm'],
  ['packages/wasm-shaper/', 'wasm'],
  ['packages/pdf-a11y/', 'core'],
  ['packages/core/', 'core'],
  ['packages/paginator/', 'paginator'],
  ['packages/renderer/', 'renderer'],
  ['apps/viewer/', 'viewer'],
  ['specs/', 'specs'],
  ['tools/validation/', 'validation'],
];

/**
 * A `<family>:all` check covers every `<family>:*` check in a plan, so the
 * narrower ones are dropped when the broad one is present.
 */
const SUBSUMERS: readonly (readonly [prefix: string, allId: string])[] = [
  ['typecheck:', 'typecheck:all'],
  ['unit:', 'unit:all'],
  ['tear:', 'tear:all'],
  ['spock:', 'spock:all'],
];

const PACKAGE_FILTER: Readonly<Record<'core' | 'paginator' | 'renderer' | 'viewer' | 'validation', string>> = {
  core: '@office-document-viewer/core',
  paginator: '@office-document-viewer/paginator',
  renderer: '@office-document-viewer/renderer',
  viewer: '@office-document-viewer/viewer',
  validation: '@office-document-viewer/validation',
};

const TEAR_TARGETS = {
  coordinator: 'packages/core/tests/tear/coordinator.tear.ts',
  assets: 'packages/renderer/tests/assets.tear.ts',
} as const;

function step(id: string, stage: Stage, label: string, args: readonly string[]): CheckStep {
  return { id, stage, label, command: 'pnpm', args };
}

function typecheck(name: keyof typeof PACKAGE_FILTER): CheckStep {
  return step(`typecheck:${name}`, 'typecheck', `${name} typecheck`, [
    '--filter',
    PACKAGE_FILTER[name],
    'typecheck',
  ]);
}

function unit(name: string, target: string): CheckStep {
  return step(`unit:${name}`, 'unit', `${name} Vitest`, ['exec', 'vitest', 'run', '--maxWorkers=2', target]);
}

function tear(mode: Mode, name: keyof typeof TEAR_TARGETS): CheckStep {
  const runs = mode === 'nightly' ? 500 : 40;
  return {
    id: `tear:${name}`,
    stage: 'tear',
    label: `${name} tear (${runs} runs)`,
    command: 'pnpm',
    args: ['exec', 'tear', 'test', TEAR_TARGETS[name], '--runs', String(runs)],
  };
}

function spock(name: string): CheckStep {
  return {
    id: `spock:${name}`,
    stage: 'spock',
    label: `spock ${name}`,
    command: 'pnpm',
    args: ['exec', 'spock', 'check', '--workers', '2', `specs/${name}.spock`],
  };
}

const SPOCK_ALL = step('spock:all', 'spock', 'spock check (all specs)', [
  'exec',
  'spock',
  'check',
  '--workers',
  '2',
  'specs/',
]);

const SPOCK_TRACE = unit('spock-trace', 'packages/core/tests/tear/spock-trace.test.ts');

const COVERAGE = step('coverage', 'coverage', 'coverage gate', ['run', 'validate:coverage']);
const SPEC = step('spec', 'unit', 'ECMA-376 spec conformance (160 clauses)', ['run', 'validate:spec']);
const FACTS_CHECK = step('facts:check', 'unit', 'office-format-facts checksum check', ['run', 'sync:facts', '--', '--check']);
const FACTS = step('facts', 'unit', 'office-format-facts Lean conformance (29 suites)', ['run', 'validate:facts']);
const FACTS_LEDGER = unit('facts-ledger', 'tools/validation/tests/factsLedger.test.ts');
const BUILD = step('build', 'build', 'build (all packages)', ['run', 'build']);
const ORACLE = step('oracle', 'oracle', 'LibreOffice oracle', ['run', 'validate:oracle']);
const ORACLE_PDFJS_PARITY: CheckStep = {
  id: 'oracle:pdfjs-parity',
  stage: 'oracle',
  label: 'PDF.js visual parity',
  command: 'bun',
  args: ['tools/validation/src/visual/runPdfjsParity.ts'],
};
const E2E = step('e2e', 'e2e', 'viewer E2E (Playwright)', ['run', 'test:e2e']);

const NIGHTLY_ORACLE_CHECKS: readonly CheckStep[] = [ORACLE, ORACLE_PDFJS_PARITY];

function areaChecks(area: Area, mode: Mode): CheckStep[] {
  const nightly = mode === 'nightly';
  const postMerge = mode === 'main';
  const ciFast = mode === 'pr';
  switch (area) {
    case 'wasm':
      return [
        unit('wasm-media', 'packages/wasm-media/tests'),
        unit('wasm-crypto', 'packages/wasm-crypto/tests'),
        unit('wasm-shaper', 'packages/wasm-shaper/tests'),
        unit('wasm-size', 'tools/validation/tests/wasmSizeBudget.test.ts'),
        typecheck('core'),
        unit('core', 'packages/core/tests'),
        SPEC,
        FACTS,
        FACTS_LEDGER,
        ...(postMerge ? [BUILD, E2E] : []),
        ...(nightly ? [BUILD, ...NIGHTLY_ORACLE_CHECKS, E2E] : []),
      ];
    case 'core':
      return [
        typecheck('core'),
        unit('core', 'packages/core/tests'),
        SPEC,
        FACTS,
        FACTS_LEDGER,
        tear(mode, 'coordinator'),
        ...(ciFast || postMerge ? [] : [spock('load_coordinator')]),
        COVERAGE,
        ...(postMerge ? [BUILD, E2E] : []),
        ...(nightly ? [BUILD, ...NIGHTLY_ORACLE_CHECKS, E2E] : []),
      ];
    case 'paginator':
      return [
        typecheck('paginator'),
        unit('paginator', 'packages/paginator/tests'),
        SPEC,
        FACTS,
        ...(ciFast || postMerge ? [] : [spock('paginator')]),
        ...(postMerge ? [BUILD, E2E] : []),
        ...(nightly ? [BUILD, E2E] : []),
      ];
    case 'renderer':
      return [
        typecheck('renderer'),
        unit('renderer', 'packages/renderer/tests'),
        SPEC,
        FACTS,
        FACTS_LEDGER,
        tear(mode, 'assets'),
        ...(ciFast || postMerge ? [] : [spock('asset_registry')]),
        ...(postMerge ? [BUILD, E2E] : []),
        ...(nightly ? [BUILD, ...NIGHTLY_ORACLE_CHECKS, E2E] : []),
      ];
    case 'viewer':
      if (nightly) return [BUILD, E2E];
      if (postMerge) return [typecheck('viewer'), unit('viewer', 'apps/viewer/src'), BUILD, E2E];
      if (ciFast) return [typecheck('viewer'), unit('viewer', 'apps/viewer/src')];
      // Precommit stays browser-free: the viewer typecheck is the only cheap gate.
      return [typecheck('viewer')];
    case 'specs':
      return [SPOCK_ALL, SPOCK_TRACE];
    case 'validation':
      return [
        typecheck('validation'),
        unit('validation', 'tools/validation/tests'),
        ...(ciFast || postMerge ? [FACTS_CHECK] : []),
        SPEC,
        FACTS,
        FACTS_LEDGER,
        COVERAGE,
        ...(nightly ? [...NIGHTLY_ORACLE_CHECKS] : []),
      ];
  }
}

/** The complete suite for a mode: what runs when the change could affect anything. */
export function fullSuite(mode: Mode): CheckStep[] {
  const nightly = mode === 'nightly';
  const postMerge = mode === 'main';
  const ciFast = mode === 'pr';
  const checks: CheckStep[] = [
    step('typecheck:all', 'typecheck', 'workspace typecheck', ['typecheck']),
    step('unit:all', 'unit', 'full Vitest suite', ['test']),
    ...(ciFast || postMerge ? [FACTS_CHECK] : []),
    SPEC,
    FACTS,
    step('tear:all', 'tear', nightly ? 'tear (500 runs)' : 'tear (40 runs)', [
      'run',
      nightly ? 'test:tear:deep' : 'test:tear',
    ]),
    ...(ciFast || postMerge ? [] : [SPOCK_ALL]),
    COVERAGE,
  ];
  if (postMerge) return [...checks, BUILD, E2E];
  return nightly ? [...checks, BUILD, ...NIGHTLY_ORACLE_CHECKS, E2E] : checks;
}

export function fullPlan(mode: Mode, reason: string): AffectedPlan {
  const checks = fullSuite(mode);
  return { checks, skipped: skippedIds(checks, mode), reason };
}

/** Every area-level check for a mode, minus the `:all` aggregates (covered by their parts). */
function universe(mode: Mode): CheckStep[] {
  const byId = new Map<string, CheckStep>();
  for (const area of AREA_ORDER) {
    for (const check of areaChecks(area, mode)) {
      if (SUBSUMERS.some(([, allId]) => allId === check.id)) continue;
      if (!byId.has(check.id)) byId.set(check.id, check);
    }
  }
  return [...byId.values()];
}

function isCovered(id: string, selected: ReadonlySet<string>): boolean {
  if (selected.has(id)) return true;
  return SUBSUMERS.some(([prefix, allId]) => id.startsWith(prefix) && id !== allId && selected.has(allId));
}

function skippedIds(checks: readonly CheckStep[], mode: Mode): string[] {
  const selected = new Set(checks.map((check) => check.id));
  return universe(mode)
    .filter((check) => !isCovered(check.id, selected))
    .sort((a, b) => stageRank(a.stage) - stageRank(b.stage))
    .map((check) => check.id);
}

function stageRank(stage: Stage): number {
  return STAGE_ORDER.indexOf(stage);
}

export function normalizePath(file: string): string {
  return file.trim().replace(/\\/g, '/').replace(/^\.\//, '');
}

type Classification =
  | { readonly kind: 'full' }
  | { readonly kind: 'docs' }
  | { readonly kind: 'area'; readonly area: Area }
  | { readonly kind: 'unknown' };

export function classify(file: string): Classification {
  const path = normalizePath(file);
  if (ROOT_CONFIG_FILES.has(path) || TOOLING_PREFIXES.some((prefix) => path.startsWith(prefix))) {
    return { kind: 'full' };
  }
  if (
    path === '.gitignore' ||
    path === 'LICENSE' ||
    path === 'NOTICE' ||
    path.toLowerCase().endsWith('.md') ||
    path.startsWith('docs/') ||
    path.startsWith('research/')
  ) {
    return { kind: 'docs' };
  }
  const hit = AREA_PREFIXES.find(([prefix]) => path.startsWith(prefix));
  if (hit) return { kind: 'area', area: hit[1] };
  return { kind: 'unknown' };
}

/**
 * Pure planner: which checks a set of changed files can affect in a given mode.
 * Unmapped paths fall back to the full suite rather than silently skipping.
 */
export function planAffectedChecks(changedFiles: readonly string[], mode: Mode): AffectedPlan {
  const files = [...new Set(changedFiles.map(normalizePath).filter((file) => file.length > 0))].sort();
  if (files.length === 0) {
    return { checks: [], skipped: skippedIds([], mode), reason: 'no changed files' };
  }

  const fullTriggers: string[] = [];
  const unmapped: string[] = [];
  const areas = new Set<Area>();
  for (const file of files) {
    const result = classify(file);
    if (result.kind === 'full') fullTriggers.push(file);
    else if (result.kind === 'area') areas.add(result.area);
    else if (result.kind === 'unknown') unmapped.push(file);
  }

  if (fullTriggers.length > 0) {
    return fullPlan(mode, `root/tooling config changed (${fullTriggers.join(', ')}): full ${mode} suite`);
  }
  if (unmapped.length > 0) {
    return fullPlan(mode, `unmapped path(s) (${unmapped.join(', ')}): full ${mode} suite`);
  }
  if (areas.size === 0) {
    return { checks: [], skipped: skippedIds([], mode), reason: 'docs/research only: nothing to run' };
  }

  const byId = new Map<string, CheckStep>();
  for (const area of AREA_ORDER) {
    if (!areas.has(area)) continue;
    for (const check of areaChecks(area, mode)) {
      if (!byId.has(check.id)) byId.set(check.id, check);
    }
  }
  for (const [prefix, allId] of SUBSUMERS) {
    if (!byId.has(allId)) continue;
    for (const id of [...byId.keys()]) {
      if (id !== allId && id.startsWith(prefix)) byId.delete(id);
    }
  }

  const checks = [...byId.values()].sort((a, b) => stageRank(a.stage) - stageRank(b.stage));
  return {
    checks,
    skipped: skippedIds(checks, mode),
    reason: `affected areas: ${AREA_ORDER.filter((area) => areas.has(area)).join(', ')}`,
  };
}

/* ------------------------------------------------------------------ CLI -- */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

type DiffResult =
  | { readonly kind: 'files'; readonly files: readonly string[]; readonly source: string }
  | { readonly kind: 'fallback'; readonly reason: string };

/** Splits `-z` git output (NUL-terminated entries) and drops empties. */
function splitNul(output: string): string[] {
  return output.split('\0').filter((entry) => entry.length > 0);
}

/** Parses `git status --porcelain -z`: `XY path`, with renames followed by an extra original-path token. */
export function parsePorcelainZ(output: string): string[] {
  const tokens = output.split('\0');
  const files: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i] ?? '';
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    files.push(entry.slice(3));
    if (code.startsWith('R') || code.startsWith('C')) i++;
  }
  return files;
}

function git(args: readonly string[]): { ok: true; stdout: string } | { ok: false; error: string } {
  const result = spawnSync('git', [...args], { cwd: REPO_ROOT, encoding: 'utf8' });
  if (result.error) return { ok: false, error: result.error.message };
  if (result.status !== 0) {
    const firstLine = result.stderr.trim().split('\n')[0] ?? '';
    return { ok: false, error: firstLine || `git exited ${result.status}` };
  }
  return { ok: true, stdout: result.stdout };
}

const ZERO_SHA = '0000000000000000000000000000000000000000';

function resolveChangedFiles(mode: Mode, base: string | undefined, all: boolean): DiffResult {
  if (all) return { kind: 'fallback', reason: '--all requested' };

  if (mode === 'nightly' || mode === 'pr' || mode === 'main') {
    const effectiveBase =
      base === undefined || base === '' || base === ZERO_SHA ? undefined : base;
    if (effectiveBase === undefined) {
      // On initial/force push where GitHub passes ZERO_SHA, diff against HEAD~1 when available.
      const prev = git(['rev-parse', '--verify', 'HEAD~1']);
      if (prev.ok) {
        const diff = git(['diff', '--name-only', '-z', `${prev.stdout.trim()}...HEAD`]);
        if (diff.ok) {
          return { kind: 'files', files: splitNul(diff.stdout), source: 'git diff HEAD~1...HEAD' };
        }
      }
      return { kind: 'fallback', reason: 'no --base given' };
    }
    const diff = git(['diff', '--name-only', '-z', `${effectiveBase}...HEAD`]);
    if (!diff.ok) {
      const twoDot = git(['diff', '--name-only', '-z', effectiveBase, 'HEAD']);
      if (twoDot.ok) {
        return { kind: 'files', files: splitNul(twoDot.stdout), source: `git diff ${effectiveBase} HEAD` };
      }
      return { kind: 'fallback', reason: `could not diff against ${effectiveBase} (${diff.error})` };
    }
    return { kind: 'files', files: splitNul(diff.stdout), source: `git diff ${effectiveBase}...HEAD` };
  }

  const staged = git(['diff', '--cached', '--name-only', '-z']);
  if (!staged.ok) return { kind: 'fallback', reason: `could not read staged files (${staged.error})` };
  const stagedFiles = splitNul(staged.stdout);
  if (stagedFiles.length > 0) {
    return { kind: 'files', files: stagedFiles, source: 'git diff --cached' };
  }

  const status = git(['status', '--porcelain', '-z', '--untracked-files=all']);
  if (!status.ok) return { kind: 'fallback', reason: `could not read working tree (${status.error})` };
  return { kind: 'files', files: parsePorcelainZ(status.stdout), source: 'git status --porcelain' };
}

function isMode(value: string): value is Mode {
  return value === 'precommit' || value === 'pr' || value === 'main' || value === 'nightly';
}

const USAGE = `Usage: bun tools/validation/src/ci/runAffected.ts --mode precommit|pr|main|nightly [options]

Options:
  --mode <precommit|pr|main|nightly>  Which suite to plan (default: precommit)
  --base <sha>                        pr/main/nightly: diff base...HEAD; omitted -> HEAD~1 or full suite
  --all                               Ignore changes and run the full suite for the mode
  --skip-stage <stage>                Exclude checks in this stage (repeatable, e.g. --skip-stage e2e)
  --concurrency <n>                   Max checks to run concurrently (default: 1)
  --plan-json                         Print machine-readable JSON plan and exit 0
  --dry-run                           Print the plan without running anything
  -h, --help                          Show this help`;

function printPlan(
  plan: AffectedPlan,
  mode: Mode,
  changedFiles: readonly string[] | undefined,
  source: string,
): void {
  console.log(`== Mode: ${mode}  (${source})`);
  console.log(`== Changed files${changedFiles ? ` (${changedFiles.length})` : ''}:`);
  if (changedFiles === undefined) console.log('  (not inspected)');
  else if (changedFiles.length === 0) console.log('  (none)');
  else for (const file of changedFiles) console.log(`  - ${file}`);

  console.log(`== Running checks (${plan.checks.length}): ${plan.reason}`);
  if (plan.checks.length === 0) console.log('  (none)');
  plan.checks.forEach((check, index) => {
    console.log(`  ${index + 1}. ${check.label}  -> ${check.command} ${check.args.join(' ')}`);
  });

  console.log(`== Skipped checks (${plan.skipped.length}):`);
  console.log(plan.skipped.length === 0 ? '  (none)' : `  ${plan.skipped.join(', ')}`);
}

export function main(argv: readonly string[]): number {
  let values: {
    mode?: string;
    base?: string;
    all?: boolean;
    'dry-run'?: boolean;
    'plan-json'?: boolean;
    'skip-stage'?: string[];
    concurrency?: string;
    help?: boolean;
  };
  try {
    ({ values } = parseArgs({
      args: [...argv],
      options: {
        mode: { type: 'string' },
        base: { type: 'string' },
        all: { type: 'boolean' },
        'dry-run': { type: 'boolean' },
        'plan-json': { type: 'boolean' },
        'skip-stage': { type: 'string', multiple: true },
        concurrency: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    return 2;
  }

  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  const modeArg = values.mode ?? 'precommit';
  if (!isMode(modeArg)) {
    console.error(`Unknown --mode "${modeArg}" (expected precommit, pr, main, or nightly)`);
    return 2;
  }
  const mode: Mode = modeArg;
  if (values.base !== undefined && mode === 'precommit') {
    console.error('--base is only valid with --mode pr, main, or nightly');
    return 2;
  }

  if (mode === 'precommit' && values['dry-run'] !== true && values['plan-json'] !== true) {
    const guard = runStagedLargeFileGuard(REPO_ROOT);
    if (!guard.ok) {
      console.error('== Staged file guard failed (large binaries/datasets must not be committed):');
      for (const v of guard.violations) {
        console.error(`  - ${v.path}: ${v.reason}`);
      }
      console.error('Allowlist: tools/validation/src/ci/large-file-allowlist.txt');
      return 1;
    }
  }

  const skipStages = new Set(values['skip-stage'] ?? []);
  const filterStages = (plan: AffectedPlan): AffectedPlan =>
    skipStages.size === 0
      ? plan
      : {
          ...plan,
          checks: plan.checks.filter((check) => !skipStages.has(check.stage)),
        };

  const diff = resolveChangedFiles(mode, values.base, values.all === true);
  const rawPlan =
    diff.kind === 'fallback'
      ? fullPlan(mode, `${diff.reason}: full ${mode} suite`)
      : planAffectedChecks(diff.files, mode);

  if (values['plan-json'] === true) {
    const verifyChecks = rawPlan.checks.filter((c) => c.stage !== 'e2e');
    const needsE2e = rawPlan.checks.some((c) => c.stage === 'e2e');
    console.log(
      JSON.stringify({
        mode,
        reason: rawPlan.reason,
        source: diff.kind === 'fallback' ? 'full suite' : diff.source,
        changedFiles: diff.kind === 'fallback' ? [] : diff.files,
        checks: rawPlan.checks.map((c) => c.id),
        hasVerify: verifyChecks.length > 0,
        needsE2e,
        isEmpty: rawPlan.checks.length === 0,
      }),
    );
    return 0;
  }

  const plan = filterStages(rawPlan);
  printPlan(
    plan,
    mode,
    diff.kind === 'fallback' ? undefined : diff.files,
    diff.kind === 'fallback' ? 'full suite' : diff.source,
  );
  const concurrency = Math.max(1, Number.parseInt(values.concurrency ?? '1', 10) || 1);
  return runPlan(plan, values['dry-run'] === true, concurrency);
}

function isSpockAvailable(): boolean {
  return spawnSync('spock', ['--version'], { stdio: 'ignore' }).status === 0;
}

function runPlan(plan: AffectedPlan, dryRun: boolean, concurrency = 1): number {
  if (dryRun) {
    console.log('== Dry run: nothing executed.');
    return 0;
  }
  if (plan.checks.length === 0) {
    console.log('== Nothing to run.');
    return 0;
  }

  const hasSpock = plan.checks.some((c) => c.stage === 'spock') ? isSpockAvailable() : true;
  const runnable = plan.checks.filter((check) => {
    if (check.stage === 'spock' && !hasSpock) {
      console.log(`>> ${check.label} (skipped: spock CLI not installed)`);
      return false;
    }
    return true;
  });
  if (runnable.length === 0) {
    console.log('== Nothing to run.');
    return 0;
  }

  if (concurrency <= 1 || runnable.length <= 1) {
    const total = runnable.length;
    for (const [index, check] of runnable.entries()) {
      console.log(`\n>> [${index + 1}/${total}] ${check.label}`);
      const result = spawnSync(check.command, [...check.args], { cwd: REPO_ROOT, stdio: 'inherit' });
      if (result.error) {
        console.error(`xx ${check.label}: could not start (${result.error.message})`);
        return 1;
      }
      if (result.status !== 0) {
        console.error(`xx ${check.label} failed (${result.status === null ? `signal ${result.signal}` : `exit ${result.status}`})`);
        return result.status ?? 1;
      }
    }
    console.log(`\n== All ${total} affected check(s) passed.`);
    return 0;
  }

  // Keep synchronous `main()` deterministic; async CLI entrypoint uses `runPlanAsync` when concurrency > 1.
  const total = runnable.length;
  for (const [index, check] of runnable.entries()) {
    console.log(`\n>> [${index + 1}/${total}] ${check.label}`);
    const result = spawnSync(check.command, [...check.args], { cwd: REPO_ROOT, stdio: 'inherit' });
    if (result.error) {
      console.error(`xx ${check.label}: could not start (${result.error.message})`);
      return 1;
    }
    if (result.status !== 0) {
      console.error(`xx ${check.label} failed (${result.status === null ? `signal ${result.signal}` : `exit ${result.status}`})`);
      return result.status ?? 1;
    }
  }
  console.log(`\n== All ${total} affected check(s) passed.`);
  return 0;
}

function runCheckAsync(check: CheckStep): Promise<{ code: number; output: string }> {
  return new Promise((resolveDone) => {
    const child = spawn(check.command, [...check.args], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', (err) => {
      resolveDone({ code: 1, output: `could not start: ${err.message}\n` });
    });
    child.on('close', (code, signal) => {
      const output = Buffer.concat(chunks).toString('utf8');
      resolveDone({
        code: code ?? (signal ? 1 : 0),
        output,
      });
    });
  });
}

async function runPlanAsync(plan: AffectedPlan, dryRun: boolean, concurrency: number): Promise<number> {
  if (dryRun || concurrency <= 1) {
    return runPlan(plan, dryRun, 1);
  }
  const hasSpock = plan.checks.some((c) => c.stage === 'spock') ? isSpockAvailable() : true;
  const runnable = plan.checks.filter((check) => {
    if (check.stage === 'spock' && !hasSpock) {
      console.log(`>> ${check.label} (skipped: spock CLI not installed)`);
      return false;
    }
    return true;
  });
  if (runnable.length === 0) {
    console.log('== Nothing to run.');
    return 0;
  }

  // Group into parallelizable read-only checks before `build`/`e2e`/`oracle`, and sequential after.
  const preBuild = runnable.filter((c) => c.stage !== 'build' && c.stage !== 'oracle' && c.stage !== 'e2e');
  const postBuild = runnable.filter((c) => c.stage === 'build' || c.stage === 'oracle' || c.stage === 'e2e');
  const total = runnable.length;
  let completed = 0;

  if (preBuild.length > 0) {
    let cursor = 0;
    let firstFailure = 0;
    const worker = async (): Promise<void> => {
      while (cursor < preBuild.length && firstFailure === 0) {
        const check = preBuild[cursor++]!;
        const started = Date.now();
        const { code, output } = await runCheckAsync(check);
        completed++;
        const sec = ((Date.now() - started) / 1000).toFixed(1);
        if (code !== 0) {
          console.error(`\nxx [${completed}/${total}] ${check.label} failed (exit ${code}, ${sec}s)`);
          if (output.trim()) process.stderr.write(output);
          if (firstFailure === 0) firstFailure = code;
          return;
        }
        console.log(`>> [${completed}/${total}] ${check.label} passed (${sec}s)`);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, preBuild.length) }, () => worker()));
    if (firstFailure !== 0) return firstFailure;
  }

  for (const check of postBuild) {
    completed++;
    console.log(`\n>> [${completed}/${total}] ${check.label}`);
    const result = spawnSync(check.command, [...check.args], { cwd: REPO_ROOT, stdio: 'inherit' });
    if (result.error) {
      console.error(`xx ${check.label}: could not start (${result.error.message})`);
      return 1;
    }
    if (result.status !== 0) {
      console.error(`xx ${check.label} failed (${result.status === null ? `signal ${result.signal}` : `exit ${result.status}`})`);
      return result.status ?? 1;
    }
  }
  console.log(`\n== All ${total} affected check(s) passed.`);
  return 0;
}

async function runCli(argv: readonly string[]): Promise<number> {
  const idx = argv.indexOf('--concurrency');
  const hasParallel = idx !== -1 && Number.parseInt(argv[idx + 1] ?? '1', 10) > 1;
  if (!hasParallel || argv.includes('--dry-run') || argv.includes('--plan-json') || argv.includes('--help') || argv.includes('-h')) {
    return main(argv);
  }
  // Parse args identically to main(), then execute via runPlanAsync.
  const { values } = parseArgs({
    args: [...argv],
    options: {
      mode: { type: 'string' },
      base: { type: 'string' },
      all: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      'plan-json': { type: 'boolean' },
      'skip-stage': { type: 'string', multiple: true },
      concurrency: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
    strict: true,
    allowPositionals: false,
  });
  const modeArg = values.mode ?? 'precommit';
  if (!isMode(modeArg)) return main(argv);
  const mode: Mode = modeArg;
  const skipStages = new Set(values['skip-stage'] ?? []);
  const diff = resolveChangedFiles(mode, values.base, values.all === true);
  const rawPlan =
    diff.kind === 'fallback'
      ? fullPlan(mode, `${diff.reason}: full ${mode} suite`)
      : planAffectedChecks(diff.files, mode);
  const plan =
    skipStages.size === 0
      ? rawPlan
      : { ...rawPlan, checks: rawPlan.checks.filter((check) => !skipStages.has(check.stage)) };
  printPlan(
    plan,
    mode,
    diff.kind === 'fallback' ? undefined : diff.files,
    diff.kind === 'fallback' ? 'full suite' : diff.source,
  );
  const concurrency = Math.max(1, Number.parseInt(values.concurrency ?? '1', 10) || 1);
  return runPlanAsync(plan, false, concurrency);
}

function isEntrypoint(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return realpathSync(resolve(script)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
