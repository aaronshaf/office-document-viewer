import { describe, expect, it } from 'vitest';

import { classify, fullPlan, planAffectedChecks, type CheckStep } from '../src/ci/runAffected.js';

const ids = (checks: readonly CheckStep[]): string[] => checks.map((check) => check.id);

describe('classify: packages/wasm-jpx', () => {
  it('maps wasm-jpx paths to the wasm area', () => {
    expect(classify('packages/wasm-jpx/src/lib.rs')).toEqual({ kind: 'area', area: 'wasm' });
    expect(classify('packages/wasm-jpx/Cargo.toml')).toEqual({ kind: 'area', area: 'wasm' });
  });
});

describe('planAffectedChecks: nightly PDF.js parity gate', () => {
  it('includes oracle:pdfjs-parity when core changes in nightly mode', () => {
    const plan = planAffectedChecks(['packages/core/src/formats/docx/foo.ts'], 'nightly');
    expect(ids(plan.checks)).toContain('oracle:pdfjs-parity');
    expect(ids(plan.checks)).toContain('oracle');
  });

  it('includes oracle:pdfjs-parity when wasm (wasm-jpx) changes in nightly mode', () => {
    const plan = planAffectedChecks(['packages/wasm-jpx/src/decode.rs'], 'nightly');
    expect(plan.reason).toMatch(/wasm/);
    expect(ids(plan.checks)).toContain('oracle:pdfjs-parity');
  });

  it('does not include oracle:pdfjs-parity for core changes in pr or precommit', () => {
    for (const mode of ['pr', 'precommit'] as const) {
      const plan = planAffectedChecks(['packages/core/src/formats/docx/foo.ts'], mode);
      expect(ids(plan.checks)).not.toContain('oracle:pdfjs-parity');
      expect(ids(plan.checks)).not.toContain('oracle');
    }
  });

  it('includes oracle:pdfjs-parity in the nightly full suite (--all)', () => {
    const plan = fullPlan('nightly', 'test');
    expect(ids(plan.checks)).toContain('oracle:pdfjs-parity');
  });
});