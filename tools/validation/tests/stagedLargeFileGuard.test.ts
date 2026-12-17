import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';

import {
  BLOCKED_EXTENSIONS,
  checkStagedPaths,
  globMatch,
  loadAllowlistPatterns,
  STAGED_JSONL_MAX_BYTES,
  STAGED_MAX_BYTES,
} from '../src/ci/stagedLargeFileGuard.js';

describe('stagedLargeFileGuard', () => {
  it('globMatch handles ** and *', () => {
    expect(globMatch('tools/validation/vendor/**', 'tools/validation/vendor/office-format-facts/corpus/x.pdf')).toBe(
      true,
    );
    expect(globMatch('*.pdf', 'apps/x.pdf')).toBe(true);
    expect(globMatch('*.pdf', 'apps/nested/x.pdf')).toBe(true);
  });

  it('rejects blocked extensions when not allowlisted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-guard-'));
    writeFileSync(join(dir, 'secret.pdf'), 'x');
    const res = checkStagedPaths(['secret.pdf'], [], dir);
    expect(res.ok).toBe(false);
    expect(res.violations[0]?.reason).toContain('.pdf');
  });

  it('allowlists vendored corpus paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-guard-'));
    const rel = 'tools/validation/vendor/office-format-facts/corpus/docx/t01.docx';
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), 'x');
    const patterns = loadAllowlistPatterns();
    const res = checkStagedPaths([rel], patterns, dir);
    expect(res.ok).toBe(true);
  });

  it('rejects oversized staged files and large jsonl', () => {
    const dir = mkdtempSync(join(tmpdir(), 'odv-guard-'));
    writeFileSync(join(dir, 'big.ts'), 'x'.repeat(STAGED_MAX_BYTES + 1));
    writeFileSync(join(dir, 'dump.jsonl'), 'x'.repeat(STAGED_JSONL_MAX_BYTES + 1));
    const big = checkStagedPaths(['big.ts'], [], dir);
    expect(big.ok).toBe(false);
    const jsonl = checkStagedPaths(['dump.jsonl'], [], dir);
    expect(jsonl.ok).toBe(false);
  });

  it('documents blocked extension set', () => {
    expect(BLOCKED_EXTENSIONS.has('.onnx')).toBe(true);
    expect(BLOCKED_EXTENSIONS.has('.wasm')).toBe(false);
  });
});