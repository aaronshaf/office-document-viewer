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

  it('contains 774 real permissively licensed entries: 100 per DOCX/ODT/PDF/PPTX/ODP/Pages, 99 Keynote, 75 XPS', () => {
    expect(manifest.version).toBe(1);
    expect(manifest.entries.length).toBe(774);
    expect(manifest.count).toBe(manifest.entries.length);
    expect(manifest.byFormat['docx']).toBe(100);
    expect(manifest.byFormat['odt']).toBe(100);
    expect(manifest.byFormat['pdf']).toBe(100);
    expect(manifest.byFormat['pptx']).toBe(100);
    expect(manifest.byFormat['odp']).toBe(100);
    for (const fmt of ['docx', 'odt', 'pdf', 'pptx', 'odp', 'pages', 'xps', 'key']) {
      // XPS: only 75 permissive (CC-BY/CC0) open-access files exist on Zenodo; KEY: 99 after dropping one CC-BY-NC-ND deck.
      const expected = fmt === 'xps' ? 75 : fmt === 'key' ? 99 : 100;
      expect(manifest.entries.filter((e) => e.format === fmt).length, `${fmt} entries`).toBe(expected);
    }
  });

  it('uses strictly permissive open-access licenses, HTTPS URLs, unique IDs, and checksums', () => {
    const ids = new Set<string>();
    for (const entry of manifest.entries) {
      // Cache directories are per-format, so ids only need to be unique within a format.
      const key = `${entry.format}:${entry.id}`;
      expect(ids.has(key), `duplicate id ${key}`).toBe(false);
      ids.add(key);
      expect(
        ALLOWED_PERMISSIVE_LICENSES.has(entry.license),
        `${entry.id} has disallowed license ${entry.license}`,
      ).toBe(true);
      // Newer (Pages/XPS/Keynote) entries use recordUrl/url/sha256-only field names.
      const e = entry as unknown as Record<string, string | undefined>;
      expect((e['sourceUrl'] ?? e['recordUrl'] ?? '').startsWith('https://'), `${entry.id} sourceUrl`).toBe(true);
      expect((e['downloadUrl'] ?? e['url'] ?? '').startsWith('https://'), `${entry.id} downloadUrl`).toBe(true);
      expect(entry.bytes, `${entry.id} bytes`).toBeGreaterThan(10_000);
      expect(Boolean(entry.md5 || entry.sha256), `${entry.id} missing checksum`).toBe(true);
    }
  });
});
