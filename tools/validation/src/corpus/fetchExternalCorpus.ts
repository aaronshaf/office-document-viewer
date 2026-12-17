#!/usr/bin/env bun
/**
 * Fetches open-licensed external dissertations, theses, and defense decks listed in
 * `tools/validation/corpus/external-dissertations.json` into the gitignored local cache
 * `tools/validation/.cache/external-corpus/`.
 *
 * Zero binary blobs are committed to Git; every downloaded file is checksum-verified.
 *
 * Usage:
 *   bun tools/validation/src/corpus/fetchExternalCorpus.ts [options]
 *     --format <docx|odt|pdf|pptx|odp|pages|key|xps>  Filter by format (repeatable or comma-separated)
 *     --limit <N>                       Fetch at most N entries
 *     --concurrency <N>                 Parallel downloads (default: 4)
 *     --ids <id1,id2>                   Fetch specific manifest entry IDs
 *     --check                           Report cached vs missing counts without downloading
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
export const VALIDATION_ROOT = resolve(here, '../..');
export const EXTERNAL_MANIFEST_PATH = join(VALIDATION_ROOT, 'corpus/external-dissertations.json');
export const EXTERNAL_CACHE_DIR = join(VALIDATION_ROOT, '.cache/external-corpus');

export type ExternalCorpusFormat = 'docx' | 'odt' | 'pdf' | 'pptx' | 'odp' | 'pages' | 'key' | 'xps';

export interface ExternalCorpusEntry {
  readonly id: string;
  readonly title: string;
  readonly authors: readonly string[];
  readonly degree: 'doctoral' | 'masters' | 'thesis';
  readonly format: ExternalCorpusFormat;
  readonly license: string;
  readonly sourceUrl: string;
  readonly downloadUrl: string;
  readonly fileName: string;
  readonly bytes: number;
  readonly md5?: string;
  readonly sha256?: string;
  readonly publicationDate?: string;
  readonly language?: string;
  readonly resourceType?: string;
}

export interface ExternalCorpusManifest {
  readonly version: number;
  readonly description: string;
  readonly allowedLicenses: readonly string[];
  readonly count: number;
  readonly byFormat: Readonly<Record<string, number>>;
  readonly entries: readonly ExternalCorpusEntry[];
}

export function loadExternalCorpusManifest(
  manifestPath: string = EXTERNAL_MANIFEST_PATH,
): ExternalCorpusManifest {
  const raw = readFileSync(manifestPath, 'utf8');
  return JSON.parse(raw) as ExternalCorpusManifest;
}

function xpsCacheExtension(entry: Pick<ExternalCorpusEntry, 'fileName'>): '.xps' | '.oxps' {
  const match = entry.fileName?.match(/\.(oxps|xps)$/i)?.[1]?.toLowerCase();
  return match === 'oxps' ? '.oxps' : '.xps';
}

export function externalCachePath(
  entry: Pick<ExternalCorpusEntry, 'id' | 'format' | 'fileName'>,
  cacheDir: string = EXTERNAL_CACHE_DIR,
): string {
  if (entry.format === 'xps') {
    return join(cacheDir, 'xps', `${entry.id}${xpsCacheExtension(entry)}`);
  }
  return join(cacheDir, entry.format, `${entry.id}.${entry.format}`);
}

/** Resolves a cached external file, tolerating `.xps` / `.oxps` interchangeably for XPS entries. */
export function resolveExternalCachePath(
  entry: ExternalCorpusEntry,
  cacheDir: string = EXTERNAL_CACHE_DIR,
): string | null {
  const primary = externalCachePath(entry, cacheDir);
  if (existsSync(primary)) return primary;
  if (entry.format === 'xps') {
    const altExt = xpsCacheExtension(entry) === '.xps' ? '.oxps' : '.xps';
    const alt = join(cacheDir, 'xps', `${entry.id}${altExt}`);
    if (existsSync(alt)) return alt;
  }
  return null;
}

export function verifyFileChecksum(filePath: string, entry: Pick<ExternalCorpusEntry, 'md5' | 'sha256'>): boolean {
  if (!existsSync(filePath)) return false;
  const bytes = readFileSync(filePath);
  if (bytes.length === 0) return false;
  if (entry.sha256 && entry.sha256.length > 0) {
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== entry.sha256.toLowerCase()) return false;
  }
  if (entry.md5 && entry.md5.length > 0) {
    const actual = createHash('md5').update(bytes).digest('hex');
    if (actual !== entry.md5.toLowerCase()) return false;
  }
  return true;
}

export function isEntryCached(
  entry: ExternalCorpusEntry,
  cacheDir: string = EXTERNAL_CACHE_DIR,
  verifyHash = false,
): boolean {
  const target = resolveExternalCachePath(entry, cacheDir);
  if (target === null) return false;
  if (verifyHash) return verifyFileChecksum(target, entry);
  const st = statSync(target);
  return st.isFile() && st.size > 0 && (entry.bytes <= 0 || st.size === entry.bytes);
}

export function listCachedExternalEntries(
  manifestPath: string = EXTERNAL_MANIFEST_PATH,
  cacheDir: string = EXTERNAL_CACHE_DIR,
): Array<{ entry: ExternalCorpusEntry; localPath: string }> {
  const manifest = loadExternalCorpusManifest(manifestPath);
  const out: Array<{ entry: ExternalCorpusEntry; localPath: string }> = [];
  for (const entry of manifest.entries) {
    const localPath = resolveExternalCachePath(entry, cacheDir);
    if (localPath !== null && isEntryCached(entry, cacheDir, false)) {
      out.push({ entry, localPath });
    }
  }
  return out;
}

async function downloadEntry(
  entry: ExternalCorpusEntry,
  cacheDir: string,
): Promise<{ status: 'cached' | 'downloaded' | 'failed'; error?: string }> {
  const target = externalCachePath(entry, cacheDir);
  if (isEntryCached(entry, cacheDir, true)) {
    return { status: 'cached' };
  }
  mkdirSync(dirname(target), { recursive: true });
  const tmpPath = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    const res = await fetch(entry.downloadUrl, {
      headers: { 'User-Agent': 'office-document-viewer-external-corpus/1.0' },
      redirect: 'follow',
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      return { status: 'failed', error: `HTTP ${res.status} ${res.statusText}` };
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length === 0) {
      return { status: 'failed', error: 'empty response body' };
    }
    if (entry.md5 && entry.md5.length > 0) {
      const actualMd5 = createHash('md5').update(buf).digest('hex');
      if (actualMd5 !== entry.md5.toLowerCase()) {
        return { status: 'failed', error: `md5 mismatch: expected ${entry.md5}, got ${actualMd5}` };
      }
    }
    if (entry.sha256 && entry.sha256.length > 0) {
      const actualSha = createHash('sha256').update(buf).digest('hex');
      if (actualSha !== entry.sha256.toLowerCase()) {
        return { status: 'failed', error: `sha256 mismatch: expected ${entry.sha256}, got ${actualSha}` };
      }
    }
    writeFileSync(tmpPath, buf);
    renameSync(tmpPath, target);
    return { status: 'downloaded' };
  } catch (err) {
    if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    return { status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      format: { type: 'string', multiple: true },
      limit: { type: 'string' },
      concurrency: { type: 'string' },
      ids: { type: 'string' },
      check: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });

  const manifest = loadExternalCorpusManifest();
  const formatFilter = new Set(
    (values.format ?? [])
      .flatMap((s) => s.split(','))
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const idFilter = new Set(
    (values.ids ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );

  let selected = manifest.entries.filter((e) => {
    if (formatFilter.size > 0 && !formatFilter.has(e.format)) return false;
    if (idFilter.size > 0 && !idFilter.has(e.id)) return false;
    return true;
  });
  if (values.limit !== undefined) {
    const n = Number.parseInt(values.limit, 10);
    if (Number.isFinite(n) && n >= 0) selected = selected.slice(0, n);
  }

  if (values.check) {
    let cached = 0;
    const byFmt: Record<string, { cached: number; total: number }> = {};
    for (const entry of selected) {
      byFmt[entry.format] ??= { cached: 0, total: 0 };
      byFmt[entry.format]!.total += 1;
      if (isEntryCached(entry, EXTERNAL_CACHE_DIR, false)) {
        cached += 1;
        byFmt[entry.format]!.cached += 1;
      }
    }
    console.log(
      `External dissertation cache (${EXTERNAL_CACHE_DIR}): ${cached}/${selected.length} cached`,
    );
    for (const [fmt, stats] of Object.entries(byFmt)) {
      console.log(`  ${fmt.padEnd(5)} ${stats.cached}/${stats.total}`);
    }
    return 0;
  }

  const concurrency = Math.max(1, Math.min(8, Number.parseInt(values.concurrency ?? '4', 10) || 4));
  let idx = 0;
  let downloaded = 0;
  let cached = 0;
  let failed = 0;

  const worker = async (): Promise<void> => {
    while (idx < selected.length) {
      const entry = selected[idx++]!;
      const res = await downloadEntry(entry, EXTERNAL_CACHE_DIR);
      if (res.status === 'cached') {
        cached += 1;
      } else if (res.status === 'downloaded') {
        downloaded += 1;
        console.log(`  [ok] ${entry.format.padEnd(4)} ${(entry.bytes / 1024).toFixed(0).padStart(5)} KB  ${entry.id}`);
      } else {
        failed += 1;
        console.error(`  [fail] ${entry.id}: ${res.error}`);
      }
    }
  };

  console.log(`Fetching ${selected.length} external dissertations (concurrency=${concurrency})...`);
  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, () => worker()));
  console.log(`Done: downloaded=${downloaded}, cached=${cached}, failed=${failed}, total=${selected.length}`);
  return failed > 0 && downloaded + cached === 0 ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('fetchExternalCorpus.ts')) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
