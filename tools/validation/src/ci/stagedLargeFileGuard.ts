/**
 * Pre-commit guard: reject staging large or disallowed binary/dataset paths unless allowlisted.
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

export const STAGED_MAX_BYTES = 1_048_576;
export const STAGED_JSONL_MAX_BYTES = 204_800;

export const BLOCKED_EXTENSIONS = new Set(
  [
    'pdf',
    'docx',
    'odt',
    'pptx',
    'odp',
    'key',
    'pages',
    'xps',
    'oxps',
    'parquet',
    'pkl',
    'bin',
    'onnx',
    'npz',
    'pt',
    'safetensors',
  ].map((e) => `.${e}`),
);

/**
 * Trained model weights never go in git: they are published as GitHub Release assets and referenced by the
 * pointer file `tools/validation/ml/model-release.json` (see tools/validation/ml/README.md). Tiny parity
 * fixtures under `tools/validation/ml/fixtures/**` are allowlisted and skip this rule.
 */
export const MODEL_WEIGHT_PATH_RE = /(^|\/)(odv-gbdt-v1[^/]*\.json(\.gz)?|line-role-[^/]*\.json(\.gz)?|apps\/viewer\/public\/models\/.*)$/;

const ALLOWLIST_PATH = join(dirname(fileURLToPath(import.meta.url)), 'large-file-allowlist.txt');

/** `**` spans `/`; `*` does not cross `/`. */
export function globMatch(pattern: string, path: string): boolean {
  const normPattern = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const normPath = path.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normPattern === normPath) return true;

  const re = globToRegExp(normPattern);
  return re.test(normPath);
}

function globToRegExp(pattern: string): RegExp {
  // `*.ext` matches any path segment (e.g. `apps/x.pdf`), not only at repo root.
  if (pattern.startsWith('*.') && !pattern.includes('/')) {
    const re = `(^|/)${globToRegExpSegment(pattern)}$`;
    return new RegExp(re);
  }
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          re += '(?:.+/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if (/[\\^$+.|(){}[\]]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re);
}

function globToRegExpSegment(pattern: string): string {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else if (/[\\^$+.|(){}[\]]/.test(ch)) re += `\\${ch}`;
    else re += ch;
  }
  return re;
}

export function loadAllowlistPatterns(allowlistFile = ALLOWLIST_PATH): readonly string[] {
  let raw: string;
  try {
    raw = readFileSync(allowlistFile, 'utf8');
  } catch {
    return [];
  }
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

export function isAllowlisted(path: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => globMatch(p, path));
}

export interface StagedFileViolation {
  readonly path: string;
  readonly reason: string;
}

export interface StagedGuardResult {
  readonly ok: boolean;
  readonly violations: readonly StagedFileViolation[];
}

export function checkStagedPaths(
  stagedPaths: readonly string[],
  patterns: readonly string[],
  repoRoot: string,
): StagedGuardResult {
  const violations: StagedFileViolation[] = [];
  for (const rel of stagedPaths) {
    const path = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (path === '' || isAllowlisted(path, patterns)) continue;

    if (MODEL_WEIGHT_PATH_RE.test(path)) {
      violations.push({
        path,
        reason:
          'model weights are distributed via GitHub Releases, not git (publish with tools/validation/src/models/publishLineRoleModel.mjs; see tools/validation/ml/README.md)',
      });
      continue;
    }

    const dot = path.lastIndexOf('.');
    const ext = dot >= 0 ? path.slice(dot).toLowerCase() : '';
    if (BLOCKED_EXTENSIONS.has(ext)) {
      violations.push({ path, reason: `extension ${ext} is not allowed in git (add to large-file-allowlist.txt if intentional)` });
      continue;
    }

    const abs = join(repoRoot, path);
    let size: number;
    try {
      size = statSync(abs).size;
    } catch {
      continue;
    }

    if (ext === '.jsonl' && size > STAGED_JSONL_MAX_BYTES) {
      violations.push({
        path,
        reason: `jsonl size ${size} exceeds ${STAGED_JSONL_MAX_BYTES} bytes`,
      });
      continue;
    }
    if (size > STAGED_MAX_BYTES) {
      violations.push({
        path,
        reason: `size ${size} exceeds ${STAGED_MAX_BYTES} bytes (1 MB)`,
      });
    }
  }
  return { ok: violations.length === 0, violations };
}

export function listStagedPaths(repoRoot: string): string[] {
  const result = spawnSync('git', ['diff', '--cached', '--name-only', '-z'], { cwd: repoRoot, encoding: 'utf8' });
  if (result.status !== 0 || result.error) return [];
  return result.stdout.split('\0').filter((e) => e.length > 0);
}

export function runStagedLargeFileGuard(repoRoot: string): StagedGuardResult {
  const patterns = loadAllowlistPatterns();
  const staged = listStagedPaths(repoRoot);
  return checkStagedPaths(staged, patterns, repoRoot);
}