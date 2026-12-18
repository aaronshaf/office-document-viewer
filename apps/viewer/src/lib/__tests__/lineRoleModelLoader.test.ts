import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

import {
  ensureLineRoleModel,
  isLineRoleModelEnabled,
  loadAndRegisterLineRoleModel,
  resetLineRoleModelCache,
} from '../lineRoleModelLoader';
import { getPdfLineRoleModel, setPdfLineRoleModel } from '@office-document-viewer/core';
import { releaseUrl, shortSha } from '../../components/status/lineRoleModelHelpers';

const FIXTURE = resolve(__dirname, '../../../../../tools/validation/ml/fixtures/parity-model.json');

function mkFetch(opts: { tamper?: boolean; manifest404?: boolean; schemaVersion?: number; noHybrid?: boolean } = {}) {
  const spec = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { meta: Record<string, unknown> };
  spec.meta['schemaVersion'] = 2;
  if (!opts.noHybrid) {
    spec.meta['hybrid'] = {
      version: 1,
      minProb: { body: 0.5 },
      headingOverride: 0.8,
      headingDemote: 0.8,
    };
  }
  const bytes = Buffer.from(JSON.stringify(spec));
  const sha = createHash('sha256').update(bytes).digest('hex');
  const manifest = {
    modelVersion: `2026-01-01-${sha.slice(0, 8)}`,
    url: 'line-role-test.json',
    sha256: opts.tamper ? '0'.repeat(64) : sha,
    sizeBytes: bytes.length,
    schemaVersion: opts.schemaVersion ?? 2,
    releaseTag: 'model-line-role-test',
  };
  const calls: string[] = [];
  const fetchImpl = async (url: string): Promise<Response> => {
    calls.push(url);
    if (url.endsWith('line-role.manifest.json')) {
      if (opts.manifest404) return new Response('', { status: 404 });
      return new Response(JSON.stringify(manifest), { status: 200 });
    }
    return new Response(bytes, { status: 200 });
  };
  return { fetchImpl, calls, manifest };
}

afterEach(() => {
  setPdfLineRoleModel(null);
  resetLineRoleModelCache();
});

describe('line-role model flag', () => {
  it('is ON by default', () => {
    expect(isLineRoleModelEnabled('')).toBe(true);
    expect(isLineRoleModelEnabled('?x=1', undefined)).toBe(true);
    expect(isLineRoleModelEnabled('?lineRoleModel=1')).toBe(true);
  });
  it('kill switch via query or build env', () => {
    expect(isLineRoleModelEnabled('?lineRoleModel=0')).toBe(false);
    expect(isLineRoleModelEnabled('?lineRoleModel=false', '1')).toBe(false);
    expect(isLineRoleModelEnabled('', '0')).toBe(false);
    expect(isLineRoleModelEnabled('?lineRoleModel=1', '0')).toBe(true);
  });
  it('does no network when disabled and clears the registered model', async () => {
    const t = mkFetch();
    const out = await ensureLineRoleModel(false, '/', t.fetchImpl);
    expect(out.state).toBe('disabled');
    expect(t.calls).toHaveLength(0);
    expect(getPdfLineRoleModel()).toBeNull();
  });
});

describe('loadAndRegisterLineRoleModel', () => {
  it('registers a verified model and carries the release tag/sha', async () => {
    const t = mkFetch();
    const out = await loadAndRegisterLineRoleModel('/odv/', t.fetchImpl);
    expect(out.state).toBe('active');
    expect(t.calls[0]).toBe('/odv/models/line-role.manifest.json');
    expect(t.calls[1]).toBe('/odv/models/line-role-test.json');
    expect(getPdfLineRoleModel()?.info).toMatchObject({
      releaseTag: 'model-line-role-test',
      sha256: t.manifest.sha256,
      modelVersion: t.manifest.modelVersion,
    });
  });
  it('falls back (and registers nothing) when the model ships no hybrid thresholds', async () => {
    const t = mkFetch({ noHybrid: true });
    const out = await loadAndRegisterLineRoleModel('/', t.fetchImpl);
    expect(out).toMatchObject({ state: 'unavailable' });
    expect(getPdfLineRoleModel()).toBeNull();
  });
  it('memoises a successful load', async () => {
    const t = mkFetch();
    await ensureLineRoleModel(true, '/m/', t.fetchImpl);
    await ensureLineRoleModel(true, '/m/', t.fetchImpl);
    expect(t.calls).toHaveLength(2); // manifest + model, once
  });
  it('falls back on 404', async () => {
    const t = mkFetch({ manifest404: true });
    const out = await loadAndRegisterLineRoleModel('/', t.fetchImpl);
    expect(out).toMatchObject({ state: 'unavailable' });
    expect(getPdfLineRoleModel()).toBeNull();
  });
  it('falls back on sha256 mismatch', async () => {
    const t = mkFetch({ tamper: true });
    const out = await loadAndRegisterLineRoleModel('/', t.fetchImpl);
    expect(out).toMatchObject({ state: 'unavailable' });
    expect((out as { reason: string }).reason).toMatch(/sha256/);
  });
  it('falls back when offline (fetch rejects)', async () => {
    const out = await loadAndRegisterLineRoleModel('/', async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(out).toMatchObject({ state: 'unavailable' });
  });
});

describe('release helpers', () => {
  it('formats release link and short sha', () => {
    const r = { repository: 'o/r', modelVersion: 'v', releaseTag: 'model-line-role-v1', assetName: 'a', sha256: 'a'.repeat(64), sizeBytes: 1 };
    expect(releaseUrl(r)).toBe('https://github.com/o/r/releases/tag/model-line-role-v1');
    expect(shortSha(r.sha256)).toBe('aaaaaaaaaaaa');
  });
});
