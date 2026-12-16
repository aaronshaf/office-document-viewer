import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { planAffectedChecks, type CheckStep, type Mode } from '../src/ci/runAffected.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '../../..');

const ids = (checks: readonly CheckStep[]): string[] => checks.map((check) => check.id);

const PRECOMMIT_ALL_IDS = ['typecheck:all', 'unit:all', 'spec', 'facts', 'tear:all', 'spock:all', 'coverage'];
const NIGHTLY_ALL_IDS = [...PRECOMMIT_ALL_IDS, 'build', 'oracle', 'oracle:pdfjs-parity', 'e2e'];

describe('planAffectedChecks: docs and research', () => {
  it.each<Mode>(['precommit', 'nightly'])('research-only change runs nothing (%s)', (mode) => {
    const plan = planAffectedChecks(['research/ooxml-coverage-gaps.md'], mode);
    expect(plan.checks).toEqual([]);
    expect(plan.reason).toMatch(/docs\/research only/);
  });

  it.each<Mode>(['precommit', 'nightly'])('markdown and .gitignore changes run nothing (%s)', (mode) => {
    expect(planAffectedChecks(['README.md', 'packages/core/README.md', '.gitignore'], mode).checks).toEqual([]);
  });

  it('an empty change set runs nothing', () => {
    expect(planAffectedChecks([], 'precommit').checks).toEqual([]);
  });

  it('a docs-only plan reports every mode check as skipped', () => {
    const plan = planAffectedChecks(['research/ooxml-coverage-gaps.md'], 'nightly');
    expect(plan.skipped).toEqual(expect.arrayContaining(['typecheck:core', 'e2e', 'oracle', 'spock:load_coordinator']));
  });
});

describe('planAffectedChecks: specs', () => {
  it('specs/paginator.spock runs spock + spock-trace only (precommit)', () => {
    const plan = planAffectedChecks(['specs/paginator.spock'], 'precommit');
    expect(ids(plan.checks)).toEqual(['unit:spock-trace', 'spock:all']);
    expect(plan.skipped).toEqual(expect.arrayContaining(['typecheck:core', 'tear:coordinator', 'coverage']));
    expect(plan.skipped).not.toContain('spock:all');
  });

  it('specs/paginator.spock skips core, renderer, e2e and oracle (nightly)', () => {
    const plan = planAffectedChecks(['specs/paginator.spock'], 'nightly');
    expect(ids(plan.checks)).toEqual(['unit:spock-trace', 'spock:all']);
    for (const skipped of ['typecheck:core', 'typecheck:renderer', 'tear:coordinator', 'e2e', 'oracle', 'build']) {
      expect(plan.skipped).toContain(skipped);
    }
  });
});

describe('planAffectedChecks: packages/paginator', () => {
  it('paginate.ts runs paginator tests + paginator spock only (precommit)', () => {
    const plan = planAffectedChecks(['packages/paginator/src/paginate.ts'], 'precommit');
    expect(ids(plan.checks)).toEqual(['typecheck:paginator', 'unit:paginator', 'spec', 'facts', 'spock:paginator']);
    for (const skipped of ['typecheck:core', 'typecheck:renderer', 'tear:coordinator', 'coverage']) {
      expect(plan.skipped).toContain(skipped);
    }
  });

  it('paginate.ts skips core, renderer and e2e, but adds build and e2e for the paginator (nightly)', () => {
    const plan = planAffectedChecks(['packages/paginator/src/paginate.ts'], 'nightly');
    expect(ids(plan.checks)).toEqual([
      'typecheck:paginator',
      'unit:paginator',
      'spec',
      'facts',
      'spock:paginator',
      'build',
      'e2e',
    ]);
    expect(plan.skipped).toEqual(expect.arrayContaining(['typecheck:core', 'typecheck:renderer', 'tear:coordinator', 'oracle']));
  });
});

describe('planAffectedChecks: apps/viewer', () => {
  it('App.tsx runs only the viewer typecheck in precommit (no browser)', () => {
    const plan = planAffectedChecks(['apps/viewer/src/App.tsx'], 'precommit');
    expect(ids(plan.checks)).toEqual(['typecheck:viewer']);
    for (const skipped of ['typecheck:core', 'tear:coordinator', 'spock:load_coordinator', 'coverage']) {
      expect(plan.skipped).toContain(skipped);
    }
  });

  it('App.tsx runs build + e2e in nightly and skips core, tear, spock and oracle', () => {
    const plan = planAffectedChecks(['apps/viewer/src/App.tsx'], 'nightly');
    expect(ids(plan.checks)).toEqual(['build', 'e2e']);
    for (const skipped of ['typecheck:core', 'tear:coordinator', 'spock:load_coordinator', 'oracle', 'coverage']) {
      expect(plan.skipped).toContain(skipped);
    }
  });
});

describe('planAffectedChecks: packages/wasm-*', () => {
  it('wasm-media edits run wasm unit tests, size budget, core tests, spec and facts (precommit)', () => {
    const plan = planAffectedChecks(['packages/wasm-media/src/font.rs'], 'precommit');
    expect(ids(plan.checks)).toEqual([
      'typecheck:core',
      'unit:wasm-media',
      'unit:wasm-crypto',
      'unit:wasm-shaper',
      'unit:wasm-size',
      'unit:core',
      'spec',
      'facts',
      'unit:facts-ledger',
    ]);
    expect(plan.reason).toMatch(/wasm/);
  });

  it('wasm-crypto and wasm-shaper route to wasm with build + e2e on main', () => {
    const plan = planAffectedChecks(['packages/wasm-crypto/src/lib.rs', 'packages/wasm-shaper/src/lib.rs'], 'main');
    expect(ids(plan.checks)).toEqual(
      expect.arrayContaining(['unit:wasm-media', 'unit:wasm-crypto', 'unit:wasm-shaper', 'unit:wasm-size', 'build', 'e2e']),
    );
  });
});

describe('planAffectedChecks: packages/pdf-a11y', () => {
  it('layout.ts routes to core (pdf-a11y) checks in precommit', () => {
    const plan = planAffectedChecks(['packages/pdf-a11y/src/layout.ts'], 'precommit');
    expect(ids(plan.checks)).toEqual([
      'typecheck:core',
      'unit:core',
      'spec',
      'facts',
      'unit:facts-ledger',
      'tear:coordinator',
      'spock:load_coordinator',
      'coverage',
    ]);
    expect(plan.reason).toMatch(/core/);
  });

  it('layout.ts adds nightly build, oracle and e2e like other core changes', () => {
    const plan = planAffectedChecks(['packages/pdf-a11y/src/layout.ts'], 'nightly');
    expect(ids(plan.checks)).toEqual([
      'typecheck:core',
      'unit:core',
      'spec',
      'facts',
      'unit:facts-ledger',
      'tear:coordinator',
      'spock:load_coordinator',
      'coverage',
      'build',
      'oracle',
      'oracle:pdfjs-parity',
      'e2e',
    ]);
  });
});

describe('planAffectedChecks: packages/core', () => {
  it('styles.ts runs core tests, coordinator tear, load_coordinator spock and coverage (precommit)', () => {
    const plan = planAffectedChecks(['packages/core/src/formats/docx/styles.ts'], 'precommit');
    expect(ids(plan.checks)).toEqual([
      'typecheck:core',
      'unit:core',
      'spec',
      'facts',
      'unit:facts-ledger',
      'tear:coordinator',
      'spock:load_coordinator',
      'coverage',
    ]);
    expect(plan.checks.find((check) => check.id === 'tear:coordinator')?.args).toContain('40');
  });

  it('core changes add 500-run tear, build, oracle and e2e in nightly', () => {
    const plan = planAffectedChecks(['packages/core/src/formats/docx/styles.ts'], 'nightly');
    expect(ids(plan.checks)).toEqual([
      'typecheck:core',
      'unit:core',
      'spec',
      'facts',
      'unit:facts-ledger',
      'tear:coordinator',
      'spock:load_coordinator',
      'coverage',
      'build',
      'oracle',
      'oracle:pdfjs-parity',
      'e2e',
    ]);
    expect(plan.checks.find((check) => check.id === 'tear:coordinator')?.args).toContain('500');
    expect(plan.skipped).toEqual(expect.arrayContaining(['tear:assets', 'spock:asset_registry', 'unit:renderer']));
  });
});

describe('planAffectedChecks: packages/renderer', () => {
  it('assets.tear.ts is routed to the renderer tear, not the core tear', () => {
    const plan = planAffectedChecks(['packages/renderer/tests/assets.tear.ts'], 'precommit');
    expect(ids(plan.checks)).toEqual(['typecheck:renderer', 'unit:renderer', 'spec', 'facts', 'unit:facts-ledger', 'tear:assets', 'spock:asset_registry']);
    expect(plan.skipped).not.toContain('tear:assets');
    expect(plan.skipped).toContain('tear:coordinator');
  });
});

describe('planAffectedChecks: tools/validation', () => {
  it('validation source runs its typecheck, tests and coverage in precommit', () => {
    const plan = planAffectedChecks(['tools/validation/src/ci/runAffected.ts'], 'precommit');
    expect(ids(plan.checks)).toEqual(['typecheck:validation', 'unit:validation', 'spec', 'facts', 'unit:facts-ledger', 'coverage']);
  });

  it('validation changes add the oracle in nightly', () => {
    const plan = planAffectedChecks(['tools/validation/src/ci/runAffected.ts'], 'nightly');
    expect(ids(plan.checks)).toEqual(['typecheck:validation', 'unit:validation', 'spec', 'facts', 'unit:facts-ledger', 'coverage', 'oracle', 'oracle:pdfjs-parity']);
  });

  it('nested academic corpus documents map to the validation area (precommit: coverage)', () => {
    const plan = planAffectedChecks(['tools/validation/corpus/academic/ucl-thesis-template.docx'], 'precommit');
    expect(ids(plan.checks)).toEqual(['typecheck:validation', 'unit:validation', 'spec', 'facts', 'unit:facts-ledger', 'coverage']);
    expect(plan.reason).toMatch(/validation/);
    expect(plan.skipped).not.toContain('coverage');
  });

  it('nested academic corpus documents run the oracle in nightly', () => {
    const plan = planAffectedChecks(
      ['tools/validation/corpus/academic/pandoc-lecture-speaker-notes.pptx', 'tools/validation/corpus/academic/SOURCES.md'],
      'nightly',
    );
    expect(ids(plan.checks)).toEqual(['typecheck:validation', 'unit:validation', 'spec', 'facts', 'unit:facts-ledger', 'coverage', 'oracle', 'oracle:pdfjs-parity']);
    expect(plan.skipped).not.toContain('oracle');
  });
});

describe('planAffectedChecks: full-suite triggers', () => {
  it.each<Mode>(['precommit', 'nightly'])('root package.json runs the full %s suite', (mode) => {
    const plan = planAffectedChecks(['package.json'], mode);
    expect(ids(plan.checks)).toEqual(mode === 'nightly' ? NIGHTLY_ALL_IDS : PRECOMMIT_ALL_IDS);
    expect(plan.skipped).toEqual([]);
  });

  it.each<Mode>(['precommit', 'nightly'])('lockfile, workspace, tsconfig and vitest config run the full %s suite', (mode) => {
    for (const file of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.base.json', 'vitest.config.ts']) {
      expect(ids(planAffectedChecks([file], mode).checks)).toEqual(
        mode === 'nightly' ? NIGHTLY_ALL_IDS : PRECOMMIT_ALL_IDS,
      );
    }
  });

  it('CI workflows and hooks run the full suite', () => {
    expect(ids(planAffectedChecks(['.github/workflows/nightly.yml'], 'precommit').checks)).toEqual(PRECOMMIT_ALL_IDS);
    expect(ids(planAffectedChecks(['.githooks/pre-commit'], 'precommit').checks)).toEqual(PRECOMMIT_ALL_IDS);
  });

  it('an unmapped path falls back to the full suite instead of being skipped', () => {
    const plan = planAffectedChecks(['some-new-top-level/thing.ts'], 'precommit');
    expect(ids(plan.checks)).toEqual(PRECOMMIT_ALL_IDS);
    expect(plan.reason).toMatch(/unmapped/);
  });

  it('a full-suite trigger wins over any area files in the same change', () => {
    const plan = planAffectedChecks(['apps/viewer/src/App.tsx', 'package.json'], 'precommit');
    expect(ids(plan.checks)).toEqual(PRECOMMIT_ALL_IDS);
  });
});

describe('planAffectedChecks: de-duplication and ordering', () => {
  it('shared checks appear once when several areas change', () => {
    const plan = planAffectedChecks(
      ['packages/core/src/a.ts', 'packages/renderer/src/b.ts', 'packages/paginator/src/c.ts'],
      'nightly',
    );
    const all = ids(plan.checks);
    expect(new Set(all).size).toBe(all.length);
    expect(all.filter((id) => id === 'build')).toHaveLength(1);
    expect(all.filter((id) => id === 'e2e')).toHaveLength(1);
    expect(all.filter((id) => id === 'oracle')).toHaveLength(1);
    expect(all.filter((id) => id === 'coverage')).toHaveLength(1);
  });

  it('spock:all subsumes the per-file spock checks', () => {
    const plan = planAffectedChecks(['specs/paginator.spock', 'packages/paginator/src/x.ts'], 'precommit');
    expect(ids(plan.checks)).toEqual(['typecheck:paginator', 'unit:paginator', 'spec', 'facts', 'unit:spock-trace', 'spock:all']);
  });

  it('runs checks in topological stage order', () => {
    const plan = planAffectedChecks(
      ['apps/viewer/src/App.tsx', 'packages/core/src/a.ts', 'packages/renderer/src/b.ts'],
      'nightly',
    );
    const order = ['typecheck', 'unit', 'tear', 'spock', 'coverage', 'build', 'oracle', 'e2e'];
    const ranks = plan.checks.map((check) => order.indexOf(check.stage));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(ids(plan.checks).at(-1)).toBe('e2e');
  });

  it('is independent of input order and duplicates', () => {
    const a = planAffectedChecks(['packages/core/src/a.ts', 'apps/viewer/src/App.tsx'], 'precommit');
    const b = planAffectedChecks(['apps/viewer/src/App.tsx', 'packages/core/src/a.ts', 'packages/core/src/a.ts'], 'precommit');
    expect(ids(b.checks)).toEqual(ids(a.checks));
  });

  it('normalises ./ and Windows separators', () => {
    const plan = planAffectedChecks(['./packages\\paginator\\src\\paginate.ts'], 'precommit');
    expect(ids(plan.checks)).toEqual(['typecheck:paginator', 'unit:paginator', 'spec', 'facts', 'spock:paginator']);
  });
});

describe('workflow and package wiring', () => {
  it('nightly.yml is triggered only by schedule and workflow_dispatch', () => {
    const workflow = readFileSync(join(repoRoot, '.github/workflows/nightly.yml'), 'utf8');
    expect(workflow).not.toMatch(/^\s*(push|pull_request|pull_request_target)\s*:/m);
    expect(workflow).toMatch(/^\s*schedule\s*:/m);
    expect(workflow).toMatch(/^\s*workflow_dispatch\s*:/m);
    expect(workflow).toContain("if: ${{ vars.CI_RUNNER != '' }}");
    expect(workflow).toContain('runs-on: ${{ vars.CI_RUNNER }}');
  });

  it('package.json exposes validate:affected and routes precommit/nightly through it', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['validate:affected']).toBe('bun tools/validation/src/ci/runAffected.ts');
    expect(pkg.scripts['validate:precommit']).toContain('validate:affected --mode precommit');
    expect(pkg.scripts['validate:nightly']).toContain('validate:affected --mode nightly');
  });

  it('ci.yml uses selective planAffectedChecks for PRs and post-merge master, and full-suite.yml is manual-only', () => {
    const ci = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
    expect(ci).toContain('--plan-json');
    expect(ci).toContain('MODE="pr"');
    expect(ci).toContain('MODE="main"');

    const full = readFileSync(join(repoRoot, '.github/workflows/full-suite.yml'), 'utf8');
    expect(full).toMatch(/^\s*workflow_dispatch\s*:/m);
    expect(full).not.toMatch(/^\s*(push|pull_request|schedule)\s*:/m);
  });
});

describe('planAffectedChecks: selective CI modes (pr and main)', () => {
  it('docs and LICENSE changes run nothing in pr and main modes', () => {
    for (const mode of ['pr', 'main'] as const) {
      expect(
        planAffectedChecks(['README.md', 'LICENSE', 'docs/ci.md', 'research/facts-compliance-matrix.md'], mode).checks,
      ).toEqual([]);
    }
  });

  it('pr mode stays fast and browser-free for viewer and core changes', () => {
    const viewerPlan = planAffectedChecks(['apps/viewer/src/components/Viewer.tsx'], 'pr');
    expect(ids(viewerPlan.checks)).toEqual(['typecheck:viewer', 'unit:viewer']);
    expect(ids(viewerPlan.checks)).not.toContain('e2e');

    const corePlan = planAffectedChecks(['packages/core/src/formats/docx/styles.ts'], 'pr');
    expect(ids(corePlan.checks)).toEqual([
      'typecheck:core',
      'unit:core',
      'spec',
      'facts',
      'unit:facts-ledger',
      'tear:coordinator',
      'coverage',
    ]);
    expect(ids(corePlan.checks)).not.toContain('e2e');
  });

  it('main mode is broader yet selective: runs E2E for viewer/renderer/core, skips E2E for validation-only', () => {
    const viewerMain = planAffectedChecks(['apps/viewer/src/components/Viewer.tsx'], 'main');
    expect(ids(viewerMain.checks)).toEqual(['typecheck:viewer', 'unit:viewer', 'build', 'e2e']);

    const validationMain = planAffectedChecks(['tools/validation/src/spec/runSpecCompliance.ts'], 'main');
    expect(ids(validationMain.checks)).toEqual([
      'typecheck:validation',
      'unit:validation',
      'facts:check',
      'spec',
      'facts',
      'unit:facts-ledger',
      'coverage',
    ]);
    expect(ids(validationMain.checks)).not.toContain('e2e');
  });
});
