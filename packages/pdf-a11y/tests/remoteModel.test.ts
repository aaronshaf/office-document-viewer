import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  loadGbdtModelFromManifest,
  loadGbdtModelFromUrl,
  parseLineRoleModelManifest,
} from '../src/model/remoteModel.js';

const model = {
  format: 'odv-gbdt-v1',
  objective: 'multiclass',
  numClass: 2,
  classes: ['a', 'b'],
  featureNames: ['x'],
  trees: [
    { classIndex: 0, split: [], threshold: [], defaultLeft: [], left: [], right: [], leafValue: [0.1] },
    { classIndex: 1, split: [], threshold: [], defaultLeft: [], left: [], right: [], leafValue: [0.2] },
  ],
  meta: { trainedAt: '2026-12-18T03:25:17Z', numTrees: 2, schemaVersion: 2 },
};
const bytes = new TextEncoder().encode(JSON.stringify(model));
const sha = createHash('sha256').update(bytes).digest('hex');
const sha256 = async (d: Uint8Array) => createHash('sha256').update(d).digest('hex');
const respond = (body: Uint8Array, status = 200) => async () => ({
  ok: status < 300,
  status,
  arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer,
});

describe('loadGbdtModelFromUrl', () => {
  it('loads when sha256 and size match', async () => {
    const m = await loadGbdtModelFromUrl('u', { sha256: sha, sizeBytes: bytes.length }, { fetchImpl: respond(bytes), sha256 });
    expect(m.numClass).toBe(2);
  });
  it('rejects a sha256 mismatch', async () => {
    await expect(
      loadGbdtModelFromUrl('u', { sha256: '0'.repeat(64) }, { fetchImpl: respond(bytes), sha256 }),
    ).rejects.toThrow(/sha256 mismatch/);
  });
  it('rejects a size mismatch, HTTP errors and a schemaVersion mismatch', async () => {
    await expect(loadGbdtModelFromUrl('u', { sha256: sha, sizeBytes: 1 }, { fetchImpl: respond(bytes), sha256 })).rejects.toThrow(/size mismatch/);
    await expect(loadGbdtModelFromUrl('u', { sha256: sha }, { fetchImpl: respond(bytes, 404), sha256 })).rejects.toThrow(/HTTP 404/);
    await expect(
      loadGbdtModelFromUrl('u', { sha256: sha }, { fetchImpl: respond(bytes), sha256, expectedSchemaVersion: 3 }),
    ).rejects.toThrow(/schemaVersion/);
  });
  it('rejects oversized payloads before hashing', async () => {
    await expect(loadGbdtModelFromUrl('u', { sha256: sha }, { fetchImpl: respond(new Uint8Array(1_000_000)), sha256 })).rejects.toThrow(/outside/);
  });
  it('works with default WebCrypto', async () => {
    const m = await loadGbdtModelFromUrl('u', { sha256: sha }, { fetchImpl: respond(bytes) });
    expect(m.classes).toEqual(['a', 'b']);
  });
});

describe('loadGbdtModelFromManifest', () => {
  const manifest = { modelVersion: `2026-12-18-${sha.slice(0, 8)}`, url: 'line-role-x.json', sha256: sha, sizeBytes: bytes.length, schemaVersion: 2 };
  it('resolves the model URL next to the manifest', async () => {
    const urls: string[] = [];
    const mbytes = new TextEncoder().encode(JSON.stringify(manifest));
    const fetchImpl = async (u: string) => {
      urls.push(u);
      return respond(u.endsWith('manifest.json') ? mbytes : bytes)();
    };
    const out = await loadGbdtModelFromManifest('/app/models/line-role.manifest.json', { fetchImpl, sha256 });
    expect(urls).toEqual(['/app/models/line-role.manifest.json', '/app/models/line-role-x.json']);
    expect(out.manifest.modelVersion).toBe(manifest.modelVersion);
  });
  it('rejects malformed manifests', () => {
    expect(() => parseLineRoleModelManifest({ ...manifest, sha256: 'zz' })).toThrow(/invalid/);
    expect(() => parseLineRoleModelManifest(null)).toThrow(/invalid/);
  });
});
