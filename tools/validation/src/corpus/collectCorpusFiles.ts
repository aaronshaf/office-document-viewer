import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** File types the corpus runners understand. Shared so coverage and the oracle never disagree. */
export const CORPUS_EXTENSIONS = ['.docx', '.odt', '.pptx', '.odp'] as const;

export interface CorpusFile {
  /** Stable, `/`-separated path relative to the corpus root, prefixed when requested. */
  readonly label: string;
  readonly path: string;
  readonly bytes: Uint8Array;
}

/**
 * Recursively collects corpus documents under `dir`.
 *
 * Labels are `prefix/relative/path` (or just the relative path when `prefix` is empty), e.g.
 * `corpus/test1.docx` or `corpus/academic/ucl-thesis-template.docx`. Results are sorted by label
 * using plain code-unit order so runs are deterministic on every platform.
 */
export function collectCorpusFiles(dir: string, prefix: string): CorpusFile[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current)) {
      const full = join(current, entry);
      if (statSync(full).isDirectory()) {
        walk(full);
      } else if (CORPUS_EXTENSIONS.some((ext) => entry.toLowerCase().endsWith(ext))) {
        found.push(full);
      }
    }
  };
  walk(dir);

  const entries = found.map((path) => {
    const rel = relative(dir, path).split(sep).join('/');
    const label = prefix === '' ? rel : `${prefix}/${rel}`;
    return { label, path, bytes: readFileSync(path) };
  });
  return entries.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
}
