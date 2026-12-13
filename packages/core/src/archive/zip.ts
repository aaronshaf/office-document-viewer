import { strFromU8, unzipSync } from 'fflate';
import { DocumentParseError } from '../errors.js';

export interface ZipLimits {
  /** Maximum number of entries (files + directories) in the archive. */
  readonly maxEntries: number;
  /** Maximum total uncompressed size in bytes. */
  readonly maxTotalBytes: number;
  /** Maximum uncompressed:compressed ratio (applied once the data exceeds 1 MiB). */
  readonly maxExpansionRatio: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 2000,
  maxTotalBytes: 150 * 1024 * 1024,
  maxExpansionRatio: 100,
};

/** Ratio checks are skipped below this size; tiny XML parts legitimately compress >100x. */
const RATIO_CHECK_MIN_BYTES = 1024 * 1024;

export interface Archive {
  /** Normalized part path (forward slashes, no leading slash) -> uncompressed bytes. */
  readonly parts: ReadonlyMap<string, Uint8Array>;
  readonly totalBytes: number;
  /** Lowercased path -> canonical path, for OPC's case-insensitive part names. */
  readonly lowerIndex: ReadonlyMap<string, string>;
}

/**
 * Normalizes a ZIP entry name. Backslashes become `/`; names that are absolute, contain NUL,
 * drive letters, or `..` segments are rejected with `UNSAFE_PATH`.
 */
export function normalizeEntryName(raw: string): string {
  if (raw.includes('\0')) {
    throw new DocumentParseError('UNSAFE_PATH', 'ZIP entry name contains a NUL byte');
  }
  const name = raw.replace(/\\/g, '/');
  if (name.startsWith('/')) {
    throw new DocumentParseError('UNSAFE_PATH', `ZIP entry has an absolute path: ${JSON.stringify(raw)}`);
  }
  if (/^[a-zA-Z]:/.test(name)) {
    throw new DocumentParseError('UNSAFE_PATH', `ZIP entry has a drive-letter path: ${JSON.stringify(raw)}`);
  }
  for (const segment of name.split('/')) {
    if (segment === '..') {
      throw new DocumentParseError('UNSAFE_PATH', `ZIP entry escapes the archive root: ${JSON.stringify(raw)}`);
    }
  }
  return name;
}

function limitError(message: string): DocumentParseError {
  return new DocumentParseError('ZIP_LIMIT_EXCEEDED', message);
}

/**
 * Safely unzips a package. Limits are enforced from central-directory metadata BEFORE each
 * entry is inflated, and re-verified against the actual inflated sizes afterward.
 */
export function readArchive(bytes: Uint8Array, limits: Partial<ZipLimits> = {}): Archive {
  const lim: ZipLimits = { ...DEFAULT_ZIP_LIMITS, ...limits };

  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new DocumentParseError('INVALID_ZIP', 'Input is not a ZIP archive');
  }

  let entryCount = 0;
  let declaredTotal = 0;

  let unzipped: Record<string, Uint8Array>;
  try {
    unzipped = unzipSync(bytes, {
      filter: (file) => {
        const name = normalizeEntryName(file.name);
        entryCount += 1;
        if (entryCount > lim.maxEntries) {
          throw limitError(`Archive has more than ${lim.maxEntries} entries`);
        }
        if (name.endsWith('/')) return false;
        declaredTotal += file.originalSize;
        if (declaredTotal > lim.maxTotalBytes) {
          throw limitError(`Archive expands beyond ${lim.maxTotalBytes} bytes`);
        }
        if (file.originalSize > RATIO_CHECK_MIN_BYTES) {
          const entryRatio = file.size > 0 ? file.originalSize / file.size : Number.POSITIVE_INFINITY;
          if (entryRatio > lim.maxExpansionRatio) {
            throw limitError(`Entry ${JSON.stringify(name)} exceeds the expansion ratio limit of ${lim.maxExpansionRatio}`);
          }
        }
        if (declaredTotal > RATIO_CHECK_MIN_BYTES && declaredTotal / bytes.length > lim.maxExpansionRatio) {
          throw limitError(`Archive exceeds the expansion ratio limit of ${lim.maxExpansionRatio}`);
        }
        return true;
      },
    });
  } catch (error) {
    if (error instanceof DocumentParseError) throw error;
    throw new DocumentParseError('INVALID_ZIP', 'Failed to read ZIP archive', { cause: error });
  }

  const parts = new Map<string, Uint8Array>();
  const lowerIndex = new Map<string, string>();
  let actualTotal = 0;
  for (const [rawName, data] of Object.entries(unzipped)) {
    const name = normalizeEntryName(rawName);
    actualTotal += data.length;
    if (actualTotal > lim.maxTotalBytes) {
      throw limitError(`Archive expands beyond ${lim.maxTotalBytes} bytes`);
    }
    parts.set(name, data);
    const lower = name.toLowerCase();
    if (!lowerIndex.has(lower)) lowerIndex.set(lower, name);
  }
  if (actualTotal > RATIO_CHECK_MIN_BYTES && actualTotal / bytes.length > lim.maxExpansionRatio) {
    throw limitError(`Archive exceeds the expansion ratio limit of ${lim.maxExpansionRatio}`);
  }

  return { parts, totalBytes: actualTotal, lowerIndex };
}

function canonicalPath(archive: Archive, path: string): string | undefined {
  const p = path.startsWith('/') ? path.slice(1) : path;
  if (archive.parts.has(p)) return p;
  return archive.lowerIndex.get(p.toLowerCase());
}

export function hasPart(archive: Archive, path: string): boolean {
  return canonicalPath(archive, path) !== undefined;
}

export function getPartBytes(archive: Archive, path: string): Uint8Array {
  const key = canonicalPath(archive, path);
  const bytes = key === undefined ? undefined : archive.parts.get(key);
  if (bytes === undefined) {
    throw new DocumentParseError('MISSING_PART', `Missing package part: ${path}`, { part: path });
  }
  return bytes;
}

export function getPartText(archive: Archive, path: string): string {
  return strFromU8(getPartBytes(archive, path));
}

/** Like `getPartText` but returns `undefined` when the part is absent. */
export function tryGetPartText(archive: Archive, path: string): string | undefined {
  return hasPart(archive, path) ? getPartText(archive, path) : undefined;
}
