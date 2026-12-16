import { describe, expect, it } from 'bun:test';
import {
  EXTERNAL_MANIFEST_PATH,
  loadExternalCorpusManifest,
} from '../src/corpus/fetchExternalCorpus.js';

const ALLOWED_PERMISSIVE_LICENSES = new Set([
  'CC-BY-4.0',
  'CC-BY-3.0',
  'CC-BY-SA-4.0',
  'CC-BY-SA-3.0',
  'CC0-1.0',
  'MIT',
  'Apache-2.0',
]);

describe('external open-license dissertations manifest', () => {
  const manifest = loadExternalCorpusManifest(EXTERNAL_MANIFEST_PATH);

  it('contains 500 real open-licensed academic entries, 100 per DOCX, ODT, PDF, PPTX, and ODP', () => {
    expect(manifest.version).toBe(1);
    expect(manifest.entries.length).toBe(500);
    expect(manifest.count).toBe(manifest.entries.length);
    expect(manifest.byFormat['docx']).toBe(100);
    expect(manifest.byFormat['odt']).toBe(100);
    expect(manifest.byFormat['pdf']).toBe(100);
    expect(manifest.byFormat['pptx']).toBe(100);
    expect(manifest.byFormat['odp']).toBe(100);
    for (const fmt of ['docx', 'odt', 'pdf', 'pptx', 'odp']) {
      expect(manifest.entries.filter((e) => e.format === fmt).length, `${fmt} entries`).toBe(100);
    }
  });

  it('uses strictly permissive open-access licenses, HTTPS URLs, unique IDs, and checksums', () => {
    const ids = new Set<string>();
    for (const entry of manifest.entries) {
      expect(ids.has(entry.id), `duplicate id ${entry.id}`).toBe(false);
      ids.add(entry.id);
      expect(
        ALLOWED_PERMISSIVE_LICENSES.has(entry.license),
        `${entry.id} has disallowed license ${entry.license}`,
      ).toBe(true);
      expect(entry.sourceUrl.startsWith('https://'), `${entry.id} sourceUrl`).toBe(true);
      expect(entry.downloadUrl.startsWith('https://'), `${entry.id} downloadUrl`).toBe(true);
      expect(entry.bytes, `${entry.id} bytes`).toBeGreaterThan(10_000);
      expect(Boolean(entry.md5 || entry.sha256), `${entry.id} missing checksum`).toBe(true);
    }
  });
});
